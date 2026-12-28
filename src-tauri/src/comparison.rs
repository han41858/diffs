//! Metadata snapshots and cancellable, path-addressed byte comparisons.
use crate::{copy, directory, info, metadata_rows, same_bytes_checked, scan::ReadRoot, Info, Row};
use serde::Serialize;
use std::{
    collections::HashMap,
    fs::File,
    io,
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, MutexGuard,
    },
};

const STALE: &str = "만료된 폴더 비교 요청입니다.";
const CHANGED: &str = "비교 중 파일이 변경되었습니다. 새로 고침하세요.";

#[derive(Clone, Default)]
pub struct CompareSessions(Arc<Mutex<State>>);

#[derive(Default)]
struct State {
    generation: u64,
    active: Option<Active>,
    parked: Option<Arc<Comparison>>,
    // A changed path must never fall back to the original scan's metadata.
    patched: HashMap<String, Option<Row>>,
}

struct Active {
    cancelled: Arc<AtomicBool>,
    snapshot: Option<Arc<Comparison>>,
}

impl State {
    fn retire(&mut self) {
        if let Some(active) = self.active.take() {
            active.cancelled.store(true, Ordering::Release);
        }
    }
}

pub struct CompareRequest {
    sessions: CompareSessions,
    generation: u64,
    cancelled: Arc<AtomicBool>,
}

#[derive(Serialize)]
pub struct ComparisonResult {
    pub id: String,
    pub rows: Vec<Row>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub omitted: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct ComparisonProgress {
    pub id: String,
    #[serde(flatten)]
    pub phase: ComparisonPhase,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub rows: Vec<Row>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ScanSide {
    Left,
    Right,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ScanEntry {
    pub side: ScanSide,
    pub path: String,
    pub directory: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "phase", rename_all = "snake_case")]
pub enum ComparisonPhase {
    Started,
    Scanning {
        left: usize,
        right: usize,
        #[serde(skip_serializing_if = "Vec::is_empty")]
        entries: Vec<ScanEntry>,
    },
    Metadata {
        completed: usize,
        total: usize,
    },
}

pub(crate) type ProgressReport<'a> = dyn FnMut(ComparisonPhase, &[Row]) + 'a;

#[derive(Serialize)]
pub struct PrecisionResult {
    pub id: String,
    pub row: Row,
}

impl CompareSessions {
    fn lock(&self) -> Result<MutexGuard<'_, State>, String> {
        self.0
            .lock()
            .map_err(|_| "폴더 비교 상태를 읽을 수 없습니다.".into())
    }

    pub fn begin(&self) -> Result<CompareRequest, String> {
        let mut state = self.lock()?;
        let generation = state
            .generation
            .checked_add(1)
            .ok_or("폴더 비교 세대 번호를 다시 사용할 수 없습니다.")?;
        state.retire();
        state.parked = None;
        state.patched.clear();
        state.generation = generation;
        let cancelled = Arc::new(AtomicBool::new(false));
        state.active = Some(Active {
            cancelled: cancelled.clone(),
            snapshot: None,
        });
        Ok(CompareRequest {
            sessions: self.clone(),
            generation,
            cancelled,
        })
    }

    pub fn cancel(&self, id: &str) -> Result<(), String> {
        let mut state = self.lock()?;
        if state.generation.to_string() != id || (state.active.is_none() && state.parked.is_none())
        {
            return Err(STALE.into());
        }
        state.retire();
        state.parked = None;
        state.patched.clear();
        Ok(())
    }

    pub(crate) fn invalidate(&self) -> Result<(), String> {
        let mut state = self.lock()?;
        state.retire();
        state.parked = None;
        state.patched.clear();
        Ok(())
    }

    pub(crate) fn interrupt_for_transfer(&self) -> Result<(), String> {
        let mut state = self.lock()?;
        state.parked = state
            .active
            .as_ref()
            .and_then(|active| active.snapshot.clone());
        state.retire();
        Ok(())
    }

    pub(crate) fn finish_patch(
        &self,
        paths: impl IntoIterator<Item = String>,
        left: &Path,
        rows: &[Row],
    ) -> Result<Option<String>, String> {
        let mut state = self.lock()?;
        if state.active.is_some() || state.parked.is_some() {
            state
                .patched
                .extend(paths.into_iter().map(|path| (path, None)));
        }
        let Some(snapshot) = state.parked.take() else {
            return Ok(None);
        };
        for row in rows.iter().filter(|row| row.status == "pending") {
            let mut row = row.clone();
            if snapshot.roots[0].path != left {
                std::mem::swap(&mut row.left, &mut row.right);
            }
            state.patched.insert(row.path.clone(), Some(row));
        }
        state.generation = state
            .generation
            .checked_add(1)
            .ok_or("폴더 비교 세대 번호를 다시 사용할 수 없습니다.")?;
        state.active = Some(Active {
            cancelled: Arc::new(AtomicBool::new(false)),
            snapshot: Some(snapshot),
        });
        Ok(Some(state.generation.to_string()))
    }

    pub fn resolve(&self, id: &str, path: &str) -> Result<PrecisionResult, String> {
        self.resolve_with(id, path, || Ok(()))
    }

    fn resolve_with(
        &self,
        id: &str,
        path: &str,
        on_chunk: impl Fn() -> io::Result<()>,
    ) -> Result<PrecisionResult, String> {
        let active = |state: &State| -> Result<(Arc<Comparison>, Arc<AtomicBool>), String> {
            if state.generation.to_string() != id
                || state.patched.get(path).is_some_and(Option::is_none)
            {
                return Err(STALE.into());
            }
            let session = state.active.as_ref().ok_or(STALE)?;
            let snapshot = session.snapshot.as_ref().ok_or(STALE)?;
            Ok((snapshot.clone(), session.cancelled.clone()))
        };
        let (snapshot, cancelled, patched) = {
            let state = self.lock()?;
            let (snapshot, cancelled) = active(&state)?;
            (
                snapshot,
                cancelled,
                state.patched.get(path).cloned().flatten(),
            )
        };
        let row = match patched {
            Some(row) => row,
            None => {
                let index = snapshot
                    .rows
                    .binary_search_by(|row| row.path.as_str().cmp(path))
                    .map_err(|_| "비교 목록에 없는 경로입니다.")?;
                snapshot.rows[index].clone()
            }
        };
        if snapshot.roots.iter().any(|root| root.scope.excludes(path)) {
            return Err("탐색 범위 밖의 경로입니다.".into());
        }
        if row.status != "pending" {
            return Err("정밀 비교 대기 파일이 아닙니다.".into());
        }
        let row = refine(&snapshot.roots, row, &|| {
            checkpoint(&cancelled)?;
            on_chunk()
        });
        // The caller must also match the ID when applying a delivered result.
        // The session can change after this check, while IPC is delivering it.
        let state = self.lock()?;
        active(&state)?;
        Ok(PrecisionResult { id: id.into(), row })
    }
}

impl CompareRequest {
    pub fn id(&self) -> String {
        self.generation.to_string()
    }

    pub(crate) fn belongs_to(&self, sessions: &CompareSessions) -> bool {
        Arc::ptr_eq(&self.sessions.0, &sessions.0)
    }

    pub(crate) fn checkpoint(&self) -> io::Result<()> {
        checkpoint(&self.cancelled)
    }

    pub(crate) fn if_current<T>(
        &self,
        action: impl FnOnce(&mut Option<Arc<Comparison>>) -> T,
    ) -> Result<T, String> {
        let mut state = self.sessions.lock()?;
        if state.generation != self.generation {
            return Err(STALE.into());
        }
        let active = state.active.as_mut().ok_or(STALE)?;
        Ok(action(&mut active.snapshot))
    }
}

fn checkpoint(cancelled: &AtomicBool) -> io::Result<()> {
    if cancelled.load(Ordering::Acquire) {
        return Err(io::Error::other(STALE));
    }
    Ok(())
}

pub(crate) struct Comparison {
    roots: [ReadRoot; 2],
    pub(crate) rows: Vec<Row>,
    pub(crate) omitted: Vec<String>,
}

impl Comparison {
    pub(crate) fn scan(
        left: &Path,
        right: &Path,
        checkpoint: &(impl Fn() -> io::Result<()> + Sync),
    ) -> Result<Self, String> {
        let roots = [ReadRoot::discover(left)?, ReadRoot::discover(right)?];
        Self::scan_prepared(roots, checkpoint, None)
    }

    pub(crate) fn scan_prepared(
        roots: [ReadRoot; 2],
        checkpoint: &(impl Fn() -> io::Result<()> + Sync),
        progress: Option<&mut ProgressReport<'_>>,
    ) -> Result<Self, String> {
        let (rows, omitted) = metadata_rows(&roots, checkpoint, progress)?;
        Ok(Self {
            roots,
            rows,
            omitted,
        })
    }

    pub(crate) fn complete(
        self,
        checkpoint: &impl Fn() -> io::Result<()>,
    ) -> Result<Vec<Row>, String> {
        let mut rows = Vec::with_capacity(self.rows.len());
        for row in self.rows {
            checkpoint().map_err(|e| e.to_string())?;
            rows.push(if row.status == "pending" {
                refine(&self.roots, row, checkpoint)
            } else {
                row
            });
        }
        checkpoint().map_err(|e| e.to_string())?;
        Ok(rows)
    }
}

fn refine(roots: &[ReadRoot; 2], mut row: Row, checkpoint: &impl Fn() -> io::Result<()>) -> Row {
    let expected = [row.left.as_ref().unwrap(), row.right.as_ref().unwrap()];
    match compare_files(roots, &row.path, expected, checkpoint) {
        Ok(true) => row.status = "same",
        Ok(false) => row.status = "changed",
        Err(e) => {
            row.status = "error";
            row.error = Some(e.to_string());
        }
    }
    row
}

fn compare_files(
    roots: &[ReadRoot; 2],
    key: &str,
    expected: [&Info; 2],
    checkpoint: &impl Fn() -> io::Result<()>,
) -> io::Result<bool> {
    let open_share = |root: &ReadRoot| root.open_share_file(key).map_err(io::Error::other);
    let mut files = Vec::with_capacity(2);
    for (root, snapshot) in roots.iter().zip(expected) {
        let file = if let Some(file) = open_share(root)? {
            file
        } else {
            check_path(&root.path, key, snapshot)?;
            open_file(&root.path, key)?
        };
        check_handle(&file, snapshot).map_err(|e| root.read_error(e))?;
        files.push(file);
    }
    let equal = same_bytes_checked(&files[0], &files[1], expected[0].size, checkpoint);
    // Recheck even when the bytes differed or a read ended early. A changed
    // or replaced file is a path error, not a verdict on the scan snapshot.
    for ((root, file), snapshot) in roots.iter().zip(&files).zip(expected) {
        check_handle(file, snapshot).map_err(|e| root.read_error(e))?;
        if let Some(current) = open_share(root)? {
            check_handle(&current, snapshot).map_err(|e| root.read_error(e))?;
        } else {
            check_path(&root.path, key, snapshot)?;
        }
    }
    equal.map_err(|error| {
        if let Some(root) = roots.iter().find(|root| root.is_share()) {
            root.read_error(error)
        } else {
            error
        }
    })
}

fn check_handle(file: &File, expected: &Info) -> io::Result<()> {
    if expected.revision.as_ref() == Some(&copy::revision(file)?) {
        Ok(())
    } else {
        Err(io::Error::other(CHANGED))
    }
}

fn check_path(root: &Path, key: &str, expected: &Info) -> io::Result<()> {
    let mut path = root.to_path_buf();
    let mut parts = key.split('/').peekable();
    while let Some(part) = parts.next() {
        if !directory(&path).map_err(io::Error::other)? {
            return Err(io::Error::other(CHANGED));
        }
        path.push(part);
        if parts.peek().is_none() {
            break;
        }
    }
    let current = info(&path, true).map_err(io::Error::other)?;
    if current.is_some_and(|current| {
        current.size == expected.size
            && current.modified == expected.modified
            && current.revision.is_some()
            && current.revision == expected.revision
    }) {
        Ok(())
    } else {
        Err(io::Error::other(CHANGED))
    }
}

#[cfg(unix)]
fn open_file(root: &Path, key: &str) -> io::Result<File> {
    use rustix::fs::{open, openat, Mode, OFlags};

    let flags = OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK;
    let mut dir = open(root, flags | OFlags::DIRECTORY, Mode::empty())?;
    let mut parts = key.split('/').peekable();
    while let Some(part) = parts.next() {
        if parts.peek().is_none() {
            return Ok(openat(&dir, part, flags, Mode::empty())?.into());
        }
        dir = openat(&dir, part, flags | OFlags::DIRECTORY, Mode::empty())?;
    }
    Err(io::Error::other(CHANGED))
}

#[cfg(windows)]
fn open_file(root: &Path, key: &str) -> io::Result<File> {
    use std::{fs::OpenOptions, os::windows::fs::OpenOptionsExt};
    use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;

    let file = OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(root.join(key))?;
    let metadata = file.metadata()?;
    if crate::reparse(&metadata) || !metadata.is_file() {
        return Err(io::Error::other(CHANGED));
    }
    Ok(file)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::copy::Copies;
    use std::{cell::Cell, fs, time::Duration};

    #[test]
    fn mutation_between_chunks_is_a_path_error_even_when_bytes_match() {
        let left = tempfile::tempdir().unwrap();
        let right = tempfile::tempdir().unwrap();
        let changed = right.path().join("file");
        let bytes = vec![0; 65536];
        fs::write(left.path().join("file"), &bytes).unwrap();
        fs::write(&changed, &bytes).unwrap();
        let comparison = Comparison::scan(left.path(), right.path(), &|| Ok(())).unwrap();
        let chunks = Cell::new(0);
        let row = refine(&comparison.roots, comparison.rows[0].clone(), &|| {
            chunks.set(chunks.get() + 1);
            if chunks.get() == 2 {
                File::options()
                    .write(true)
                    .open(&changed)
                    .unwrap()
                    .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(1_000_000))
                    .unwrap();
            }
            Ok(())
        });
        assert_eq!(chunks.get(), 3);
        assert_eq!(row.path, "file");
        assert_eq!(row.status, "error");
        assert_eq!(row.error.as_deref(), Some(CHANGED));
    }

    #[test]
    fn running_reads_stop_at_the_next_chunk_and_cannot_return_old_verdicts() {
        let left = tempfile::tempdir().unwrap();
        let right = tempfile::tempdir().unwrap();
        let bytes = vec![0; 65536];
        for root in [left.path(), right.path()] {
            fs::write(root.join("file"), &bytes).unwrap();
        }
        let copies = Mutex::new(Copies::default());
        let sessions = copies.lock().unwrap().comparisons();
        for supersede in [false, true] {
            let scan = sessions
                .begin()
                .unwrap()
                .run(&copies, left.path(), right.path(), true)
                .unwrap();
            let chunks = Cell::new(0);
            let result = sessions.resolve_with(&scan.id, "file", || {
                chunks.set(chunks.get() + 1);
                if supersede {
                    sessions.begin().unwrap();
                } else {
                    sessions.cancel(&scan.id).unwrap();
                }
                Ok(())
            });
            assert_eq!(chunks.get(), 1);
            assert_eq!(result.err().as_deref(), Some(STALE));
            assert!(sessions.resolve(&scan.id, "file").is_err());
        }
    }
}
