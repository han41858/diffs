//! Bounded discovery of the two comparison roots.
use crate::{
    comparison::{ComparisonPhase, ScanEntry, ScanSide},
    copy, directory, reparse, PROGRESS_BATCH,
};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs, io,
    path::Path,
    sync::{mpsc, Arc, OnceLock},
    thread,
};

const INTERRUPTED: &str = "폴더 탐색 작업이 중단되었습니다.";

/// Explicit root-relative subtree roots, not display globs. Match the spelling
/// from enumeration; never resolve a user-supplied path through the filesystem.
#[derive(Clone, Default)]
pub(crate) struct ScanScope(Arc<BTreeSet<String>>);

impl ScanScope {
    pub(crate) fn new(paths: Vec<String>) -> Result<Self, String> {
        if paths.len() > 128
            || paths.iter().any(|path| {
                path.len() > 1024
                    || !path.split('/').all(|part| {
                        !part.is_empty()
                            && !part.ends_with('.')
                            && part.bytes().all(|byte| {
                                byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-')
                            })
                    })
            })
        {
            return Err("탐색 제외에는 /로 구분한 정확한 상대 경로를 입력하세요.".into());
        }
        Ok(Self(Arc::new(paths.into_iter().collect())))
    }

    pub(crate) fn is_limited(&self) -> bool {
        !self.0.is_empty()
    }

    pub(crate) fn excludes(&self, key: &str) -> bool {
        self.0.contains(key)
            || key
                .match_indices('/')
                .any(|(end, _)| self.0.contains(&key[..end]))
    }
}

#[derive(Default)]
#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
pub(super) struct Inventory {
    pub(super) files: BTreeSet<String>,
    pub(super) dirs: BTreeMap<String, DirectoryInfo>,
    pub(super) omitted: BTreeSet<String>,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct DirectoryInfo {
    pub(super) revision: Option<String>,
    pub(super) modified: Option<i64>,
}

struct ScanControl<'a, C> {
    checkpoint: &'a C,
    failure: OnceLock<String>,
}

impl<C: Fn() -> io::Result<()>> ScanControl<'_, C> {
    fn checkpoint(&self) -> io::Result<()> {
        if let Some(error) = self.failure.get() {
            return Err(io::Error::other(error.clone()));
        }
        (self.checkpoint)()
    }
}

struct StopOnUnwind<'a>(&'a OnceLock<String>);

impl Drop for StopOnUnwind<'_> {
    fn drop(&mut self) {
        if thread::panicking() {
            let _ = self.0.set(INTERRUPTED.into());
        }
    }
}

#[derive(Clone)]
pub(crate) struct ReadRoot {
    pub(crate) path: std::path::PathBuf,
    pub(crate) scope: ScanScope,
    #[cfg(test)]
    pub(crate) simulated_share: Option<std::sync::Arc<std::sync::Mutex<Option<io::ErrorKind>>>>,
    #[cfg(windows)]
    pub(crate) share: Option<crate::selected_file::folder::ShareFolder>,
}

impl ReadRoot {
    pub(crate) fn discover(path: &Path) -> Result<Self, String> {
        Ok(Self {
            path: path.into(),
            scope: ScanScope::default(),
            #[cfg(test)]
            simulated_share: None,
            #[cfg(windows)]
            share: crate::selected_file::folder::ShareFolder::discover(path)?,
        })
    }

    pub(crate) fn is_share(&self) -> bool {
        #[cfg(test)]
        if self.simulated_share.is_some() {
            return true;
        }
        #[cfg(windows)]
        return self.share.is_some();
        #[cfg(not(windows))]
        false
    }

    pub(crate) fn recheck(self) -> Result<Self, String> {
        if self.is_share() {
            self.verify()?;
            return Ok(self);
        }
        let mut current = Self::discover(&self.path)?;
        if current.is_share() {
            return Err("비교 폴더가 공유 드라이브로 변경되었습니다. 다시 선택하세요.".into());
        }
        current.scope = self.scope;
        Ok(current)
    }

    pub(crate) fn verify(&self) -> Result<(), String> {
        #[cfg(windows)]
        if let Some(share) = &self.share {
            share.verify()?;
        }
        Ok(())
    }

    pub(crate) fn open_share_file(&self, _key: &str) -> Result<Option<fs::File>, String> {
        #[cfg(windows)]
        if let Some(share) = &self.share {
            return share.open_file(_key).map(Some);
        }
        Ok(None)
    }

    pub(crate) fn read_error(&self, error: io::Error) -> io::Error {
        #[cfg(windows)]
        if self.is_share() && error.raw_os_error().is_some() {
            return io::Error::other(crate::selected_file::network_error(error));
        }
        error
    }
}

// Only native share enumeration supplies file metadata alongside the listing.
pub(super) type Scanned = (Inventory, Option<BTreeMap<String, crate::Info>>);

// A candidate without a validated kind advances only the file count.
pub(crate) type Discovery<'a> = dyn FnMut(usize, &str, Option<bool>) + 'a;

pub(super) fn scan_prepared(
    roots: &[ReadRoot; 2],
    checkpoint: &(impl Fn() -> io::Result<()> + Sync),
    progress: Option<impl FnMut(ComparisonPhase)>,
) -> Result<[Scanned; 2], String> {
    scan_pair(checkpoint, progress, |side, control, report| {
        let root = &roots[side];
        let checkpoint = || control.checkpoint();
        #[cfg(windows)]
        if let Some(share) = &root.share {
            let inventory = share.scan(&checkpoint, report, &root.scope)?;
            return Ok((
                Inventory {
                    files: inventory.files.keys().cloned().collect(),
                    dirs: inventory.dirs,
                    omitted: inventory.omitted,
                },
                Some(inventory.files),
            ));
        }
        scan_root_scoped(&root.path, &checkpoint, report, &root.scope)
            .map(|listing| (listing, None))
    })
}

#[cfg(test)]
fn scan_roots(
    roots: [&Path; 2],
    checkpoint: &(impl Fn() -> io::Result<()> + Sync),
    progress: impl FnMut(ComparisonPhase),
) -> Result<[Inventory; 2], String> {
    let roots = [ReadRoot::discover(roots[0])?, ReadRoot::discover(roots[1])?];
    Ok(scan_prepared(&roots, checkpoint, Some(progress))?.map(|(listing, _)| listing))
}

fn scan_pair<T: Send, C: Fn() -> io::Result<()> + Sync>(
    checkpoint: &C,
    mut progress: Option<impl FnMut(ComparisonPhase)>,
    walk: impl Fn(usize, &ScanControl<'_, C>, Option<&mut Discovery<'_>>) -> Result<T, String> + Sync,
) -> Result<[T; 2], String> {
    use ComparisonPhase::Scanning;

    let reporting = progress.is_some();
    if let Some(progress) = &mut progress {
        progress(Scanning {
            left: 0,
            right: 0,
            entries: Vec::new(),
        });
    }
    checkpoint().map_err(|e| e.to_string())?;
    let control = ScanControl {
        checkpoint,
        failure: OnceLock::new(),
    };
    thread::scope(|scope| {
        // Keep progress on the caller thread and bound the queued updates.
        let (sender, receiver) = mpsc::sync_channel(2);
        let _guard = StopOnUnwind(&control.failure);
        let spawn = |side| {
            let sender = sender.clone();
            let control = &control;
            let walk = &walk;
            thread::Builder::new().spawn_scoped(scope, move || {
                let _guard = StopOnUnwind(&control.failure);
                let mut count = 0;
                let mut sent_count = 0;
                let mut sent_entry = false;
                let mut entries = Vec::new();
                let flush = |count, entries: &mut Vec<ScanEntry>| {
                    let _ = sender.send((side, count, std::mem::take(entries)));
                };
                let mut discover = |files, path: &str, directory: Option<bool>| {
                    count = files;
                    if let Some(directory) = directory {
                        entries.push(ScanEntry {
                            side: [ScanSide::Left, ScanSide::Right][side],
                            path: path.into(),
                            directory,
                        });
                    }
                    if (!sent_entry && !entries.is_empty())
                        || entries.len() == PROGRESS_BATCH
                        || count - sent_count >= PROGRESS_BATCH
                    {
                        sent_entry |= !entries.is_empty();
                        flush(count, &mut entries);
                        sent_count = count;
                    }
                };
                let report = reporting.then_some(&mut discover as &mut Discovery<'_>);
                let result = walk(side, control, report);
                // Publish the original failure before a peer can stop because of it.
                if let Err(error) = &result {
                    let _ = control.failure.set(error.clone());
                } else if count != sent_count || !entries.is_empty() {
                    flush(count, &mut entries);
                }
                result
            })
        };
        let left = spawn(0).map_err(|e| e.to_string())?;
        let right = spawn(1).map_err(|e| {
            let error = e.to_string();
            let _ = control.failure.set(error.clone());
            error
        })?;
        drop(sender);

        let mut found = [0, 0];
        for (side, count, entries) in receiver {
            if let Err(error) = control.checkpoint() {
                let _ = control.failure.set(error.to_string());
                // Dropping the receiver also releases any blocked sender.
                break;
            }
            found[side] = count;
            if let Some(progress) = &mut progress {
                progress(Scanning {
                    left: found[0],
                    right: found[1],
                    entries,
                });
            }
        }
        let left = left.join();
        let right = right.join();
        control.checkpoint().map_err(|e| e.to_string())?;
        let panicked = |_| INTERRUPTED.to_owned();
        Ok([left.map_err(panicked)??, right.map_err(panicked)??])
    })
}

#[cfg(test)]
fn scan_root(
    root: &Path,
    checkpoint: &impl Fn() -> io::Result<()>,
    report: Option<&mut Discovery<'_>>,
) -> Result<Inventory, String> {
    scan_root_scoped(root, checkpoint, report, &ScanScope::default())
}

fn scan_root_scoped(
    root: &Path,
    checkpoint: &impl Fn() -> io::Result<()>,
    mut report: Option<&mut Discovery<'_>>,
    scope: &ScanScope,
) -> Result<Inventory, String> {
    checkpoint().map_err(|e| e.to_string())?;
    if !directory(root)? {
        return Err("폴더를 선택하세요.".into());
    }
    let mut inventory = Inventory::default();
    scan(root, root, &mut inventory, checkpoint, &mut report, scope)?;
    Ok(inventory)
}

fn scan(
    root: &Path,
    dir: &Path,
    inventory: &mut Inventory,
    checkpoint: &impl Fn() -> io::Result<()>,
    report: &mut Option<&mut Discovery<'_>>,
    scope: &ScanScope,
) -> Result<(), String> {
    // Fail the scan as a whole if directory membership is unknown.
    let fail = |e: io::Error| format!("{}: {e}", dir.display());
    checkpoint().map_err(|e| e.to_string())?;
    let mut entries = fs::read_dir(dir).map_err(fail)?;
    loop {
        checkpoint().map_err(|e| e.to_string())?;
        let Some(entry) = entries.next() else {
            break;
        };
        let entry = entry.map_err(fail)?;
        let path = entry.path();
        let relative = path
            .strip_prefix(root)
            .unwrap()
            .to_str()
            .ok_or("UTF-8 경로가 아닙니다.")?;
        let key = relative.replace(std::path::MAIN_SEPARATOR, "/");
        if scope.excludes(&key) {
            inventory.omitted.insert(key);
            continue;
        }
        let file_type = entry.file_type().map_err(fail)?;
        if file_type.is_dir() {
            let metadata = entry.metadata().map_err(fail)?;
            if metadata.is_dir() && !reparse(&metadata) {
                let info = copy::compared_directory(&path, &metadata);
                if let Some(report) = report.as_deref_mut() {
                    if !inventory.dirs.contains_key(&key) {
                        report(inventory.files.len(), &key, Some(true));
                    }
                }
                inventory.dirs.insert(key, info);
                scan(root, &path, inventory, checkpoint, report, scope)?;
                continue;
            }
        }
        if let Some(report) = report.as_deref_mut() {
            if !inventory.files.contains(&key) {
                let regular = file_type.is_file();
                // Windows DirEntry metadata uses cached enumeration attributes.
                #[cfg(windows)]
                let regular =
                    regular && entry.metadata().is_ok_and(|m| m.is_file() && !reparse(&m));
                report(inventory.files.len() + 1, &key, regular.then_some(false));
            }
        }
        inventory.files.insert(key);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        path::PathBuf,
        sync::{
            atomic::{AtomicBool, AtomicUsize, Ordering},
            Mutex,
        },
        time::{Duration, Instant},
    };

    const WATCHDOG: Duration = Duration::from_secs(10);

    struct Rendezvous {
        entered: [mpsc::Sender<()>; 2],
        peer: [Mutex<mpsc::Receiver<()>>; 2],
        active: AtomicUsize,
        peak: AtomicUsize,
    }

    impl Rendezvous {
        fn new() -> Self {
            let (left, from_left) = mpsc::channel();
            let (right, from_right) = mpsc::channel();
            Self {
                entered: [left, right],
                peer: [Mutex::new(from_right), Mutex::new(from_left)],
                active: AtomicUsize::new(0),
                peak: AtomicUsize::new(0),
            }
        }

        fn enter(&self, side: usize) -> Active<'_> {
            let count = self.active.fetch_add(1, Ordering::SeqCst) + 1;
            let active = Active(&self.active);
            self.peak.fetch_max(count, Ordering::SeqCst);
            self.entered[side].send(()).unwrap();
            self.peer[side]
                .lock()
                .unwrap()
                .recv_timeout(WATCHDOG)
                .expect("the peer must enter before this job can leave");
            active
        }

        fn assert_joined(&self) {
            assert_eq!(self.active.load(Ordering::SeqCst), 0);
            assert_eq!(self.peak.load(Ordering::SeqCst), 2);
        }
    }

    struct Active<'a>(&'a AtomicUsize);

    impl Drop for Active<'_> {
        fn drop(&mut self) {
            self.0.fetch_sub(1, Ordering::SeqCst);
        }
    }

    fn fixture(root: &Path, groups: usize, files: usize) -> [PathBuf; 2] {
        ["left", "right"].map(|side| {
            let root = root.join(side);
            fs::create_dir_all(root.join("empty")).unwrap();
            fs::write(root.join(format!("{side}-only")), b"test").unwrap();
            for group in 0..groups {
                let dir = root.join(format!("group-{group}/nested"));
                fs::create_dir_all(&dir).unwrap();
                for file in 0..files {
                    fs::write(dir.join(format!("item-{file}")), b"test").unwrap();
                }
            }
            #[cfg(unix)]
            std::os::unix::fs::symlink("group-0", root.join("link")).unwrap();
            root
        })
    }

    fn serial(roots: [&Path; 2]) -> [Inventory; 2] {
        roots.map(|root| scan_root(root, &|| Ok(()), None).unwrap())
    }

    #[test]
    fn explicit_scope_is_literal_and_symmetric() {
        let temp = tempfile::tempdir().unwrap();
        let paths = fixture(&temp.path().canonicalize().unwrap(), 1, 1);
        fs::create_dir(paths[0].join("excluded-only-left")).unwrap();
        fs::write(paths[1].join("excluded-only-left"), b"also outside scope").unwrap();
        // APFS rejects invalid UTF-8 at file creation.
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::ffi::OsStrExt;
            let invalid = std::ffi::OsStr::from_bytes(b"invalid-\xff");
            fs::write(paths[0].join("group-0/nested").join(invalid), b"unvisited").unwrap();
            assert!(scan_root(&paths[0], &|| Ok(()), None).is_err());
        }
        for invalid in ["./nested", "../nested", "**/nested", "a\\b", "a//b"] {
            assert!(ScanScope::new(vec![invalid.into()]).is_err());
        }
        let scope = ScanScope::new(vec![
            "group-0/nested".into(),
            "excluded-only-left".into(),
            "missing".into(),
            "EMPTY".into(),
        ])
        .unwrap();
        assert!(scope.is_limited());
        assert!(scope.excludes("group-0/nested/file"));
        assert!(!scope.excludes("group-0/nested-other"));
        // Adding children under an omitted root must not add any scan steps.
        let steps = || {
            let count = std::cell::Cell::new(0);
            scan_root_scoped(
                &paths[0],
                &|| {
                    count.set(count.get() + 1);
                    Ok(())
                },
                None,
                &scope,
            )
            .unwrap();
            count.get()
        };
        let before = steps();
        fs::create_dir_all(paths[0].join("excluded-only-left/deep/subtree")).unwrap();
        assert_eq!(steps(), before);
        let roots = paths.map(|path| {
            let mut root = ReadRoot::discover(&path).unwrap();
            root.scope = scope.clone();
            root
        });
        let comparison =
            crate::comparison::Comparison::scan_prepared(roots, &|| Ok(()), None).unwrap();
        assert_eq!(comparison.omitted, ["excluded-only-left", "group-0/nested"]);
        let rows = comparison.complete(&|| Ok(())).unwrap();
        assert!(rows
            .iter()
            .any(|row| row.path == "empty" && row.left_dir && row.right_dir));
        assert!(rows
            .iter()
            .any(|row| row.path == "left-only" && row.status == "left"));
        assert!(rows.iter().all(|row| !scope.excludes(&row.path)));
    }

    #[test]
    fn two_root_jobs_overlap_and_match_serial_discovery() {
        let temp = tempfile::tempdir().unwrap();
        let roots = fixture(temp.path(), 3, 50);
        let roots = roots.each_ref().map(PathBuf::as_path);
        let rendezvous = Rendezvous::new();
        let mut counts = [0, 0];
        let inventories = scan_pair(
            &|| Ok(()),
            Some(|phase| {
                if let ComparisonPhase::Scanning {
                    left,
                    right,
                    entries,
                } = phase
                {
                    counts = [left, right];
                    assert!(entries.iter().all(|entry| entry.path != "link"));
                }
            }),
            |side, control, report| {
                let _active = rendezvous.enter(side);
                scan_root(roots[side], &|| control.checkpoint(), report)
            },
        )
        .unwrap();
        rendezvous.assert_joined();
        assert_eq!(inventories, serial(roots));
        assert_eq!(counts, inventories.each_ref().map(|side| side.files.len()));
        assert!(inventories[0].files.contains("left-only"));
        assert!(inventories[1].files.contains("right-only"));
        assert!(inventories
            .iter()
            .all(|side| side.dirs.contains_key("empty")));
        #[cfg(unix)]
        for side in &inventories {
            assert!(side.files.contains("link"));
            assert!(!side.dirs.contains_key("link"));
            assert!(!side.dirs.contains_key("link/nested"));
        }
    }

    fn wait_for_stop(checkpoint: impl Fn() -> io::Result<()>) -> String {
        let deadline = Instant::now() + WATCHDOG;
        loop {
            if let Err(error) = checkpoint() {
                return error.to_string();
            }
            assert!(Instant::now() < deadline, "the worker did not stop");
            thread::sleep(Duration::from_millis(1));
        }
    }

    #[test]
    fn cancellation_or_either_root_error_stops_and_joins_the_workers() {
        let temp = tempfile::tempdir().unwrap();
        let roots = fixture(temp.path(), 2, 2);
        let roots = roots.each_ref().map(PathBuf::as_path);
        let missing = temp.path().join("missing");
        let root_error = scan_root(&missing, &|| Ok(()), None).unwrap_err();
        let expected_inventory = serial(roots);
        for fail_side in [None, Some(0), Some(1)] {
            let rendezvous = Rendezvous::new();
            let cancelled = AtomicBool::new(false);
            let stopped = AtomicUsize::new(0);
            let expected = if fail_side.is_some() {
                root_error.as_str()
            } else {
                "합성 취소"
            };
            let result = scan_pair(
                &|| {
                    if cancelled.load(Ordering::Acquire) {
                        return Err(io::Error::other("합성 취소"));
                    }
                    Ok(())
                },
                Some(|phase| {
                    if let ComparisonPhase::Scanning {
                        left: 0,
                        right: 0,
                        entries,
                    } = phase
                    {
                        if !entries.is_empty() {
                            assert_eq!(
                                entries,
                                [ScanEntry {
                                    side: ScanSide::Left,
                                    path: "empty".into(),
                                    directory: true,
                                }]
                            );
                            cancelled.store(true, Ordering::Release);
                        }
                    }
                }),
                |side, control, report| {
                    let _active = rendezvous.enter(side);
                    if fail_side == Some(side) {
                        return scan_root(&missing, &|| control.checkpoint(), report);
                    }
                    // Neither worker returns until the first discovery cancels the scan.
                    if fail_side.is_none() && side == 0 {
                        report.unwrap()(0, "empty", Some(true));
                    }
                    let error = wait_for_stop(|| control.checkpoint());
                    assert_eq!(error, expected);
                    stopped.fetch_add(1, Ordering::SeqCst);
                    Err(error)
                },
            );
            assert_eq!(result.unwrap_err(), expected);
            rendezvous.assert_joined();
            assert_eq!(
                stopped.load(Ordering::SeqCst),
                if fail_side.is_some() { 1 } else { 2 }
            );
            assert_eq!(
                scan_roots(roots, &|| Ok(()), |_| {}).unwrap(),
                expected_inventory
            );
        }
    }

    #[test]
    #[ignore = "manual discovery timing, no speed threshold"]
    fn compare_scan_timings() {
        let temp = tempfile::tempdir().unwrap();
        let roots = fixture(temp.path(), 100, 100);
        let roots = roots.each_ref().map(PathBuf::as_path);
        let parallel = || scan_roots(roots, &|| Ok(()), |_| {}).unwrap();
        assert_eq!(serial(roots), parallel());

        fn measure(scan: impl FnOnce() -> [Inventory; 2]) -> ([Inventory; 2], Duration) {
            let start = Instant::now();
            let result = scan();
            (result, start.elapsed())
        }

        for run in 0..6 {
            let ((serial_result, serial_time), (parallel_result, parallel_time)) = if run % 2 == 0 {
                (measure(|| serial(roots)), measure(parallel))
            } else {
                let parallel = measure(parallel);
                (measure(|| serial(roots)), parallel)
            };
            assert_eq!(serial_result, parallel_result);
            eprintln!(
                "{}: serial {serial_time:?}, parallel {parallel_time:?}",
                run + 1
            );
        }
    }
}
