use super::{ancestors, execute, folders::Folder, inspect, Outcome, Preview, Request};
use crate::comparison::{
    CompareRequest, CompareSessions, Comparison, ComparisonPhase, ComparisonProgress,
    ComparisonResult, ProgressReport,
};
mod refresh;
mod rename;
mod review;
pub use refresh::Patch;
pub use rename::Renamed;
pub use review::{ActivatedTransfer, TransferReview, TransferReviews};
use serde::Serialize;
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
mod trash;
pub use trash::{TrashPlan, TrashResult};

#[derive(Serialize)]
pub struct Confirmation {
    pub id: u32,
    pub files: Vec<Choice>,
}
#[derive(Serialize)]
pub struct Choice {
    pub path: String,
    pub target: String,
    pub changed: bool,
    pub exists: bool,
    pub size: u64,
    pub error: Option<String>,
    pub directory: bool,
    pub parents: Vec<String>,
}

use crate::scan::ReadRoot;

#[derive(Clone)]
struct Side {
    root: PathBuf,
    read: ReadRoot,
    identity: Option<String>,
    entries: HashMap<String, Option<String>>,
    directories: HashMap<String, Option<String>>,
    unconfirmed: HashSet<String>,
}
#[derive(PartialEq)]
struct Pending {
    source: usize,
    moving: bool,
    items: Vec<Preview>,
    folders: Vec<Folder>,
    rejected: HashSet<String>,
}

// Keep the compared paths and revisions in Rust. The webview can approve overwrites
// only for members of the most recent, single-use confirmation.
#[derive(Default)]
pub struct Copies {
    pair: Option<Arc<[Side; 2]>>,
    baseline_id: Option<String>,
    reviews: TransferReviews,
    activated: Option<String>,
    pending: Option<Pending>,
    trash: Option<trash::Approval>,
    serial: u32,
    published: HashMap<String, [String; 2]>,
    affected: std::collections::BTreeSet<String>,
    comparisons: CompareSessions,
}

fn comparison_pair(roots: &[ReadRoot; 2]) -> [Side; 2] {
    roots.each_ref().map(|read| Side {
        root: read.path.clone(),
        read: read.clone(),
        // A failed identity check disables transfers without preventing comparison.
        identity: read.transfer_dir().and_then(|dir| super::id(&dir.0)).ok(),
        entries: HashMap::new(),
        directories: HashMap::new(),
        unconfirmed: HashSet::new(),
    })
}

fn pin_transfer(pair: &[Side; 2]) -> Result<Option<[super::Dir; 2]>, String> {
    if !pair.iter().any(|s| s.read.is_share()) {
        return Ok(None);
    }
    let open = |side: &Side| {
        let dir = side.read.transfer_dir()?;
        if Some(super::id(&dir.0)?) != side.identity {
            return Err(super::changed_error());
        }
        Ok(dir)
    };
    let [a, b] = pair
        .each_ref()
        .map(|side| open(side).map_err(super::describe_error));
    let dirs = [a?, b?];
    #[cfg(windows)]
    super::platform::check_disjoint(&dirs).map_err(super::describe_error)?;
    Ok(Some(dirs))
}

fn require_local(pair: &[Side; 2]) -> Result<(), String> {
    if pair.iter().any(|side| side.read.is_share()) {
        Err("네트워크 공유가 포함된 비교에서는 이 작업을 지원하지 않습니다.".into())
    } else {
        Ok(())
    }
}

#[cfg(windows)]
pub struct ShareDetail {
    root: ReadRoot,
    key: String,
    revision: String,
}

#[cfg(windows)]
impl ShareDetail {
    fn read<T>(self, read: impl FnOnce(&std::fs::File) -> Result<T, String>) -> Result<T, String> {
        let checked = || {
            let file = self
                .root
                .open_share_file(&self.key)?
                .ok_or("공유 파일이 아닙니다.")?;
            if super::revision(&file).map_err(|e| self.root.read_error(e).to_string())?
                != self.revision
            {
                return Err("비교 이후 공유 파일이 변경되었습니다. 새로 고침하세요.".into());
            }
            Ok::<_, String>(file)
        };
        let file = checked()?;
        let result = read(&file)?;
        if super::revision(&file).map_err(|e| self.root.read_error(e).to_string())? != self.revision
        {
            return Err("읽는 중 공유 파일이 변경되었습니다. 새로 고침하세요.".into());
        }
        checked()?;
        Ok(result)
    }

    pub fn text(self, cancelled: &dyn Fn() -> bool) -> Result<super::text::Snapshot, String> {
        self.read(|file| {
            super::text::open_read_only(file, cancelled).map_err(|e| {
                if e.raw_os_error().is_some() {
                    crate::selected_file::network_error(e).into()
                } else {
                    e.to_string()
                }
            })
        })
    }

    pub fn binary(self, cancelled: &dyn Fn() -> bool) -> Result<Vec<u8>, String> {
        self.read(|file| {
            crate::selected_file::binary::read(file, cancelled)
                .map_err(crate::selected_file::binary_share_error)
        })
    }

    pub fn image(self) -> Result<Vec<u8>, String> {
        crate::image::validate_extension(Path::new(&self.key))?;
        self.read(|file| {
            crate::image::read_open_image(file, |e| crate::selected_file::network_error(e).into())
        })
    }
}

fn record_row(pair: &mut [Side; 2], first: usize, key: &str, row: Option<&crate::Row>) {
    for (side, index) in [(0, first), (1, 1 - first)] {
        let baseline = &mut pair[index];
        if row.is_some_and(|r| r.metadata_incomplete[side] || r.error.is_some()) {
            baseline.unconfirmed.insert(key.into());
        } else {
            baseline.unconfirmed.remove(key);
        }
        let info = row.and_then(|r| [&r.left, &r.right][side].as_ref());
        if let Some(info) = info {
            baseline.entries.insert(key.into(), info.revision.clone());
        } else {
            baseline.entries.remove(key);
        }
        if let Some(dir) = row.filter(|r| [r.left_dir, r.right_dir][side]) {
            baseline
                .directories
                .insert(key.into(), dir.directory_revisions[side].clone());
        } else {
            baseline.directories.remove(key);
        }
    }
}

fn record_rows(pair: &mut [Side; 2], rows: &[crate::Row]) {
    for row in rows {
        record_row(pair, 0, &row.path, Some(row));
    }
}

impl CompareRequest {
    pub fn run(
        self,
        copies: &Mutex<Copies>,
        left: &Path,
        right: &Path,
        metadata_only: bool,
    ) -> Result<ComparisonResult, String> {
        self.run_reporting(copies, [left, right], metadata_only, false, None, None)
    }

    /// Progress runs outside the state locks and can cancel the request synchronously.
    pub fn run_with_progress(
        self,
        copies: &Mutex<Copies>,
        left: &Path,
        right: &Path,
        metadata_only: bool,
        mut progress: impl FnMut(ComparisonProgress),
    ) -> Result<ComparisonResult, String> {
        self.run_reporting(
            copies,
            [left, right],
            metadata_only,
            false,
            None,
            Some(&mut progress),
        )
    }

    pub fn run_refresh(
        self,
        copies: &Mutex<Copies>,
        left: &Path,
        right: &Path,
        mut progress: impl FnMut(ComparisonProgress),
    ) -> Result<ComparisonResult, String> {
        self.run_reporting(copies, [left, right], true, true, None, Some(&mut progress))
    }

    pub fn run_scoped(
        self,
        copies: &Mutex<Copies>,
        paths: [&Path; 2],
        refresh: bool,
        exclusions: Vec<String>,
        mut progress: impl FnMut(ComparisonProgress),
    ) -> Result<ComparisonResult, String> {
        let scope = crate::scan::ScanScope::new(exclusions)?;
        self.run_reporting(
            copies,
            paths,
            true,
            refresh,
            Some(scope),
            Some(&mut progress),
        )
    }

    fn run_reporting(
        self,
        copies: &Mutex<Copies>,
        paths: [&Path; 2],
        metadata_only: bool,
        refresh: bool,
        scope: Option<crate::scan::ScanScope>,
        mut progress: Option<&mut dyn FnMut(ComparisonProgress)>,
    ) -> Result<ComparisonResult, String> {
        let lock_error = "복사 상태를 읽을 수 없습니다.";
        let previous = {
            let mut copies = copies.lock().map_err(|_| lock_error)?;
            if !self.belongs_to(&copies.comparisons) {
                return Err(lock_error.into());
            }
            copies.reviews.require_reviewed_patch()?;
            self.if_current(|_| copies.reset_comparison())??;
            paths.map(|path| refresh.then(|| copies.read_root(path)).flatten())
        };
        let checkpoint = || self.checkpoint();
        let id = self.id();
        let reporting = progress.is_some();
        let mut report = |phase, rows: &[crate::Row]| {
            if let Some(progress) = &mut progress {
                progress(ComparisonProgress {
                    id: id.clone(),
                    phase,
                    rows: rows.to_vec(),
                });
            }
        };
        checkpoint().map_err(|e| e.to_string())?;
        report(ComparisonPhase::Started, &[]);
        let [old_left, old_right] = previous;
        let root = |old: Option<ReadRoot>, path| {
            checkpoint().map_err(|e| e.to_string())?;
            let mut root = match old {
                Some(root) => root.recheck(),
                None if refresh => Err("갱신할 비교 폴더를 확인할 수 없습니다.".into()),
                None => ReadRoot::discover(path),
            }?;
            if let Some(scope) = &scope {
                root.scope = scope.clone();
            }
            Ok::<_, String>(root)
        };
        let roots = [root(old_left, paths[0])?, root(old_right, paths[1])?];
        let mut pair = comparison_pair(&roots);
        let report = reporting.then_some(&mut report as &mut ProgressReport<'_>);
        let comparison = Comparison::scan_prepared(roots, &checkpoint, report)?;
        let omitted = comparison.omitted.clone();
        for row in &comparison.rows {
            checkpoint().map_err(|e| e.to_string())?;
            record_row(&mut pair, 0, &row.path, Some(row));
        }
        let (rows, snapshot) = if metadata_only {
            (comparison.rows.clone(), Some(Arc::new(comparison)))
        } else {
            (comparison.complete(&checkpoint)?, None)
        };
        let mut copies = copies.lock().map_err(|_| lock_error)?;
        self.if_current(|active| {
            // A confirmation made while reading belongs to the old baseline.
            copies.reviews.require_reviewed_patch()?;
            copies.reset_comparison()?;
            copies.pair = Some(Arc::new(pair));
            copies.baseline_id = Some(self.id());
            copies.publish_snapshot();
            *active = snapshot;
            Ok::<(), String>(())
        })??;
        Ok(ComparisonResult {
            id: self.id(),
            rows,
            omitted,
        })
    }
}

impl Copies {
    pub fn require_folder_write(&self, root: &Path) -> Result<(), String> {
        if self
            .read_root(root)
            .is_some_and(|root| root.scope.is_limited())
        {
            return Err("제한된 탐색에서는 폴더 비교를 읽기 전용으로 사용합니다.".into());
        }
        Ok(())
    }

    fn read_root(&self, path: &Path) -> Option<ReadRoot> {
        self.pair
            .as_ref()?
            .iter()
            .find(|side| side.root == path)
            .map(|side| side.read.clone())
    }

    #[cfg(windows)]
    pub fn share_detail(&self, root: &Path, key: &str) -> Result<Option<ShareDetail>, String> {
        let Some(side) = self.pair.as_ref().and_then(|pair| {
            pair.iter()
                .find(|side| side.root == root && side.read.is_share())
        }) else {
            return Ok(None);
        };
        let revision = side
            .entries
            .get(key)
            .and_then(Option::as_ref)
            .ok_or("공유 폴더 비교에서 확인한 파일만 열 수 있습니다.")?;
        Ok(Some(ShareDetail {
            root: side.read.clone(),
            key: key.into(),
            revision: revision.clone(),
        }))
    }

    pub fn replace_comparison(
        copies: &Mutex<Self>,
        left: &Path,
        right: &Path,
        replace_left: bool,
    ) -> Result<ComparisonResult, String> {
        let lock_error = "복사 상태를 읽을 수 없습니다.";
        let (serial, old) = {
            let copies = copies.lock().map_err(|_| lock_error)?;
            copies.reviews.require_reviewed_patch()?;
            (
                copies.serial,
                copies.read_root(if replace_left { right } else { left }),
            )
        };
        let replace = if replace_left { left } else { right };
        let mut next = ReadRoot::discover(replace)?;
        if !next.is_share() {
            crate::validate_folder_path(replace)?;
        }
        let retained = match old {
            Some(old) => old.recheck()?,
            None => ReadRoot::discover(if replace_left { right } else { left })?,
        };
        next.scope = retained.scope.clone();
        let roots = if replace_left {
            [next, retained]
        } else {
            [retained, next]
        };
        Self::scan_replacement(copies, serial, roots)
    }

    fn session_root(path: &Path) -> Result<ReadRoot, String> {
        let root = ReadRoot::discover(path)?;
        if root.is_share() {
            return Err("비교 세션에는 로컬 폴더만 사용할 수 있습니다.".into());
        }
        crate::validate_folder_path(path)?;
        #[cfg(unix)]
        if !super::platform::local_session_folder(path).map_err(super::describe_error)? {
            return Err("비교 세션에는 로컬 폴더만 사용할 수 있습니다.".into());
        }
        Ok(root)
    }

    pub fn validate_session_folder(path: &Path) -> Result<(), String> {
        Self::session_root(path).map(|_| ())
    }

    pub fn resume_comparison(
        copies: &Mutex<Self>,
        left: &Path,
        right: &Path,
        exclusions: Vec<String>,
    ) -> Result<ComparisonResult, String> {
        let serial = {
            let copies = copies.lock().map_err(|_| "복사 상태를 읽을 수 없습니다.")?;
            copies.reviews.require_reviewed_patch()?;
            copies.serial
        };
        let scope = crate::scan::ScanScope::new(exclusions)?;
        let mut roots = [Self::session_root(left)?, Self::session_root(right)?];
        for root in &mut roots {
            root.scope = scope.clone();
        }
        Self::scan_replacement(copies, serial, roots)
    }

    fn scan_replacement(
        copies: &Mutex<Self>,
        serial: u32,
        roots: [ReadRoot; 2],
    ) -> Result<ComparisonResult, String> {
        // A failed scan must not retire the live precision session or baseline.
        let lock_error = "복사 상태를 읽을 수 없습니다.";
        let mut pair = comparison_pair(&roots);
        let comparison = Comparison::scan_prepared(roots, &|| Ok(()), None)?;
        record_rows(&mut pair, &comparison.rows);
        let rows = comparison.rows.clone();
        let omitted = comparison.omitted.clone();
        let mut copies = copies.lock().map_err(|_| lock_error)?;
        if copies.serial != serial {
            return Err("만료된 폴더 경로 변경 요청입니다.".into());
        }
        copies.reviews.require_reviewed_patch()?;
        let request = copies.comparisons.begin()?;
        request.if_current(|active| {
            copies.reset_comparison()?;
            copies.pair = Some(Arc::new(pair));
            copies.baseline_id = Some(request.id());
            copies.publish_snapshot();
            *active = Some(Arc::new(comparison));
            Ok::<(), String>(())
        })??;
        Ok(ComparisonResult {
            id: request.id(),
            rows,
            omitted,
        })
    }

    pub fn comparisons(&self) -> CompareSessions {
        self.comparisons.clone()
    }

    pub fn begin_comparison(&mut self) -> Result<CompareRequest, String> {
        self.reviews.require_reviewed_patch()?;
        let request = self.comparisons.begin()?;
        self.reset_comparison()?;
        Ok(request)
    }

    fn next_serial(&mut self) -> Result<u32, String> {
        self.serial = self
            .serial
            .checked_add(1)
            .ok_or("파일 작업 번호가 소진되었습니다.")?;
        Ok(self.serial)
    }

    fn reset_comparison(&mut self) -> Result<(), String> {
        self.next_serial()?;
        self.baseline_id = None;
        self.reviews.reset();
        self.activated = None;
        self.pending = None;
        self.trash = None;
        self.affected.clear();
        self.published.clear();
        Ok(())
    }

    pub fn compare(&mut self, left: &Path, right: &Path) -> Result<Vec<crate::Row>, String> {
        self.reviews.require_reviewed_patch()?;
        self.comparisons.invalidate()?;
        self.reset_comparison()?;
        let roots = [ReadRoot::discover(left)?, ReadRoot::discover(right)?];
        let mut pair = comparison_pair(&roots);
        let checkpoint = || Ok(());
        let rows = Comparison::scan_prepared(roots, &checkpoint, None)?.complete(&checkpoint)?;
        record_rows(&mut pair, &rows);
        self.pair = Some(Arc::new(pair));
        Ok(rows)
    }

    pub fn prepare(
        &mut self,
        from: &Path,
        to: &Path,
        paths: Vec<String>,
    ) -> Result<Confirmation, String> {
        self.prepare_transfer(from, to, paths, false)
    }

    pub fn prepare_transfer(
        &mut self,
        from: &Path,
        to: &Path,
        paths: Vec<String>,
        moving: bool,
    ) -> Result<Confirmation, String> {
        self.reviews.before_legacy_prepare()?;
        self.next_serial()?;
        self.discard_activation();
        self.pending = None;
        self.trash = None;
        self.affected.clear();
        self.published.clear();
        let pair = self.pair.as_deref().ok_or("폴더 비교가 필요합니다.")?;
        let (pending, files) = Self::draft(pair, from, to, paths, moving)?;
        for choice in files.iter().filter(|choice| choice.changed) {
            self.affected
                .extend([choice.path.clone(), choice.target.clone()]);
        }
        self.pending = Some(pending);
        Ok(Confirmation {
            id: self.serial,
            files,
        })
    }

    fn draft(
        pair: &[Side; 2],
        from: &Path,
        to: &Path,
        paths: Vec<String>,
        moving: bool,
    ) -> Result<(Pending, Vec<Choice>), String> {
        let stale = "폴더 비교 결과가 변경되었습니다. 새로 고침하세요.";
        let source = if pair[0].root == from && pair[1].root == to {
            0
        } else if pair[1].root == from && pair[0].root == to {
            1
        } else {
            return Err(stale.into());
        };
        let _pins = pin_transfer(pair)?;
        let src = &pair[source];
        let dest = &pair[1 - source];
        let mut items = vec![];
        let mut folders = vec![];
        let mut seen = HashSet::new();
        let mut files = Vec::new();
        for path in paths.into_iter().filter(|k| seen.insert(k.clone())) {
            let mut choice = Choice {
                directory: src.directories.contains_key(&path),
                target: path.clone(),
                path,
                changed: false,
                exists: false,
                size: 0,
                error: None,
                parents: vec![],
            };
            if choice.directory {
                match check_folder(src, dest, &mut choice) {
                    Ok(folder) => {
                        choice.exists = folder.target_revision.is_some();
                        choice.parents =
                            missing_parents(&choice.target, folder.target_ids.len() - 1);
                        folders.push(folder);
                    }
                    Err(error) => choice.error = Some(error),
                }
            } else {
                match check_file(src, dest, &mut choice) {
                    Ok(preview) => {
                        choice.exists = preview.target_revision.is_some();
                        choice.size = preview.size;
                        choice.parents = missing_parents(&choice.target, preview.parents.len() - 2);
                        items.push(preview);
                    }
                    Err(error) => choice.error = Some(error),
                }
            }
            files.push(choice);
        }
        let failed_folders: HashSet<_> = files
            .iter()
            .filter(|entry| entry.directory && entry.error.is_some())
            .map(|entry| entry.path.clone())
            .collect();
        let mut rejected = HashSet::new();
        for choice in &mut files {
            if choice.error.is_none() && ancestors(&choice.path).any(|p| failed_folders.contains(p))
            {
                choice.error = Some("상위 폴더의 전송 경로를 확인할 수 없습니다.".into());
            }
            if choice.error.is_some() {
                rejected.insert(choice.path.clone());
            }
        }
        items.retain(|item| !rejected.contains(&item.path));
        folders.retain(|item| !rejected.contains(&item.path));
        folders.sort_unstable_by(|a, b| a.path.cmp(&b.path));
        Ok((
            Pending {
                source,
                moving,
                items,
                folders,
                rejected,
            },
            files,
        ))
    }

    pub fn execute(
        &mut self,
        id: u32,
        overwrite: HashSet<String>,
        control: &crate::transfer::Control,
        send: impl FnMut(crate::transfer::Progress),
    ) -> Result<Vec<Outcome>, String> {
        let stale = "만료된 파일 전송 요청입니다. 다시 확인하세요.";
        if self.serial != id {
            return Err(stale.into());
        }
        use review::ReviewKind;

        let reviewed = self.activated.is_some();
        let (pending, short_on_space, kind) = if reviewed {
            self.take_reviewed_plan(&overwrite)?
        } else {
            (self.pending.take().ok_or(stale)?, false, ReviewKind::Normal)
        };
        if kind == ReviewKind::Sync && short_on_space {
            return Err("동기화에 필요한 여유 공간이 부족합니다. 다시 확인하세요.".into());
        }
        let pair = self.pair.as_deref().ok_or(stale)?;
        let _pins = pin_transfer(pair)?;
        let mut transfer = control.start(id, send)?;
        // Retire in-flight verdicts. Only the patch can reopen the untouched
        // portion of the snapshot under a new comparison ID.
        self.comparisons.interrupt_for_transfer()?;
        self.reviews.start(id, reviewed, &pending, &self.affected);
        if kind == ReviewKind::MirrorTrash {
            return self.execute_mirror_trash(id, pending, &mut transfer);
        }
        let Pending {
            source,
            moving,
            items,
            folders,
            rejected,
        } = pending;
        let requests = items
            .into_iter()
            .map(|preview| Request {
                overwrite: overwrite.contains(&preview.path),
                preview,
            })
            .collect();
        let (mut results, created) = execute(
            &pair[source].read,
            &pair[1 - source].read,
            moving,
            kind == ReviewKind::Sync,
            requests,
            &folders,
            &rejected,
            &mut transfer,
        );
        self.affected.extend(created);
        for item in &results {
            if let Some(mut revisions) = item.revisions.clone() {
                if item.path == item.target {
                    if source == 1 {
                        revisions.swap(0, 1);
                    }
                    self.published.insert(item.path.clone(), revisions);
                }
            }
            if item.changed || item.published || matches!(item.status, "failed" | "cancelled") {
                self.affected
                    .extend([item.path.clone(), item.target.clone()]);
            } else if item.creating {
                self.affected.insert(item.target.clone());
            }
        }
        if pair.iter().any(|side| side.read.is_share())
            && results.iter().any(|item| item.status == "failed")
        {
            self.reviews.taint();
        }
        if short_on_space {
            if let Some(item) = results.first_mut() {
                item.notes
                    .push("실행 전 확인한 대상의 여유 공간이 전송 용량보다 부족합니다.".into());
            }
        }
        Ok(results)
    }
}

fn missing_parents(path: &str, present: usize) -> Vec<String> {
    ancestors(path).skip(present).map(str::to_owned).collect()
}

fn check_folder(src: &Side, dest: &Side, choice: &mut Choice) -> Result<Folder, String> {
    let folder = Folder::inspect(&src.read, &dest.read, &choice.path).map_err(|e| {
        choice.changed = super::external_change(&e);
        super::describe_error(e)
    })?;
    choice.target = folder.target.clone();
    let destination_matches = match dest.directories.get(&folder.target) {
        Some(Some(revision)) => folder.target_revision.as_ref() == Some(revision),
        Some(None) => false,
        None => folder.target_revision.is_none() && !dest.entries.contains_key(&folder.target),
    };
    if src.identity.as_ref() != folder.source_ids.first()
        || dest.identity.as_ref() != folder.target_ids.first()
        || src.directories.get(&folder.path).and_then(Option::as_ref)
            != Some(&folder.source_revision)
        || !destination_matches
    {
        choice.changed = true;
        return Err("비교 이후 폴더가 변경되었습니다.".into());
    }
    Ok(folder)
}

fn check_file(src: &Side, dest: &Side, choice: &mut Choice) -> Result<Preview, String> {
    let unreadable = "비교 당시 파일 정보를 읽지 못했습니다. 잠금과 권한을 확인하세요.";
    let revision = src
        .entries
        .get(&choice.path)
        .ok_or("비교한 파일만 전송할 수 있습니다.")?
        .as_ref()
        .ok_or(unreadable)?;
    let p = inspect(&src.read, &dest.read, &choice.path, None)
        .map_err(|e| {
            choice.changed = super::external_change(&e);
            format!(
                "경로와 파일 상태를 확인하세요. 링크·정션은 허용하지 않습니다. {}",
                super::describe_error(e)
            )
        })?
        .preview;
    choice.target = p.target.clone();
    if src.identity.as_ref() != p.parents.first() || dest.identity.as_ref() != p.parents.get(1) {
        choice.changed = true;
        return Err("비교 이후 폴더가 변경되었습니다.".into());
    }
    if matches!(dest.entries.get(&p.target), Some(None)) {
        return Err(unreadable.into());
    }
    if revision != &p.source_revision
        || dest.entries.get(&p.target).and_then(Option::as_ref) != p.target_revision.as_ref()
        || (p.target_revision.is_none() && dest.entries.contains_key(&choice.path))
    {
        choice.changed = true;
        return Err("비교 이후 파일이 변경되었습니다.".into());
    }
    Ok(p)
}

#[cfg(test)]
mod share_tests {
    use super::*;
    use crate::transfer::{Action, Control};
    use std::{fs, io::ErrorKind};

    #[test]
    fn shared_moves_preserve_sources_until_publication_is_verified() {
        for scenario in [
            "copy",
            "move",
            "cancel",
            "denied",
            "disconnected",
            "replaced",
            "lost_after_publish",
            "cancel_after_publish",
            "source_resized",
            "target_resized",
            "target_replaced",
        ] {
            let tmp = tempfile::tempdir().unwrap();
            let root = tmp.path().canonicalize().unwrap();
            let a = root.join("a");
            let b = root.join("b");
            fs::create_dir_all(a.join("nested")).unwrap();
            fs::create_dir_all(b.join("nested")).unwrap();
            let key = "nested/item";
            fs::write(a.join(key), b"source").unwrap();
            fs::write(b.join(key), b"previous").unwrap();
            let mut copies = Copies::default();
            copies.compare(&a, &b).unwrap();
            let state = Arc::new(Mutex::new(None));
            let pair = Arc::make_mut(copies.pair.as_mut().unwrap());
            pair[1].read.simulated_share = Some(state.clone());
            if scenario == "move" {
                pair[0].read.simulated_share = Some(Arc::default());
            }
            assert!(require_local(pair).is_err());
            let plan = copies
                .prepare_transfer(&a, &b, vec![key.into()], scenario != "copy")
                .unwrap();
            assert!(plan.files[0].exists);
            let control = Control::default();
            let results = copies
                .execute(plan.id, HashSet::from([key.into()]), &control, |p| {
                    if p.committed > 0 {
                        match scenario {
                            "lost_after_publish" => {
                                *state.lock().unwrap() = Some(ErrorKind::ConnectionReset);
                            }
                            "cancel_after_publish" => {
                                control.change(plan.id, Action::Cancel).unwrap();
                            }
                            "source_resized" => fs::write(a.join(key), b"short").unwrap(),
                            "target_resized" => fs::write(b.join(key), b"longer!").unwrap(),
                            "target_replaced" => {
                                fs::rename(b.join(key), b.join("saved")).unwrap();
                                fs::write(b.join(key), b"source").unwrap();
                            }
                            _ => (),
                        }
                    } else if p.bytes > 0 {
                        match scenario {
                            "cancel" => control.change(plan.id, Action::Cancel).unwrap(),
                            "denied" => *state.lock().unwrap() = Some(ErrorKind::PermissionDenied),
                            "disconnected" => {
                                *state.lock().unwrap() = Some(ErrorKind::ConnectionReset)
                            }
                            "replaced" => fs::write(b.join(key), b"replacement").unwrap(),
                            _ => (),
                        }
                    }
                })
                .unwrap();
            let expected = match scenario {
                "copy" => "copied",
                "move" => "moved",
                "cancel" | "cancel_after_publish" => "cancelled",
                _ => "failed",
            };
            assert_eq!(results[0].status, expected, "{scenario}: {:?}", results[0]);
            if matches!(
                scenario,
                "source_resized" | "target_resized" | "target_replaced"
            ) {
                assert!(results[0].changed && results[0].published);
            }
            if scenario == "move" {
                assert!(!a.join(key).exists());
            } else {
                let source: &[u8] = if scenario == "source_resized" {
                    b"short"
                } else {
                    b"source"
                };
                assert_eq!(fs::read(a.join(key)).unwrap(), source);
            }
            let bytes: &[u8] = match scenario {
                "copy"
                | "move"
                | "lost_after_publish"
                | "cancel_after_publish"
                | "source_resized"
                | "target_replaced" => b"source",
                "target_resized" => b"longer!",
                "replaced" => b"replacement",
                _ => b"previous",
            };
            assert_eq!(fs::read(b.join(key)).unwrap(), bytes);
            assert_eq!(fs::read_dir(b.join("nested")).unwrap().count(), 1);
            *state.lock().unwrap() = None;
            let patch = copies.refresh_transfer(plan.id, &a, &b).unwrap();
            if matches!(scenario, "move" | "copy") {
                assert!(patch
                    .rows
                    .iter()
                    .any(|r| r.path == "nested" && r.right_dir_modified.is_some()));
            }
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn simulated_share_move_does_not_read_file_data_after_commit() {
        use std::io::Read;

        fn read_calls() -> u64 {
            let mut buf = [0; 512];
            let n = fs::File::open("/proc/thread-self/io")
                .unwrap()
                .read(&mut buf)
                .unwrap();
            std::str::from_utf8(&buf[..n])
                .unwrap()
                .lines()
                .find_map(|line| line.strip_prefix("syscr: "))
                .unwrap()
                .parse()
                .unwrap()
        }

        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let (a, b) = (root.join("a"), root.join("b"));
        fs::create_dir_all(a.join("nested")).unwrap();
        fs::create_dir(&b).unwrap();
        let key = "nested/item";
        let payload = vec![42; 256 * 1024];
        fs::write(a.join(key), &payload).unwrap();
        let mut copies = Copies::default();
        copies.compare(&a, &b).unwrap();
        Arc::make_mut(copies.pair.as_mut().unwrap())[1]
            .read
            .simulated_share = Some(Arc::default());
        copies.publish_snapshot();
        let plan = copies
            .prepare_transfer(&a, &b, vec!["nested".into(), key.into()], true)
            .unwrap();
        let mut at_commit = None;
        let results = copies
            .execute(plan.id, HashSet::new(), &Control::default(), |p| {
                if p.committed > 0 {
                    assert!(at_commit.replace(read_calls()).is_none());
                }
            })
            .unwrap();
        // The first counter sample accounts for one read after its snapshot.
        // Folder finalization and the move checks must add no further reads.
        assert_eq!(read_calls(), at_commit.unwrap() + 1);
        assert_eq!(results.len(), 2);
        assert!(results.iter().all(|r| r.status == "moved"), "{results:?}");
        assert!(!a.join("nested").exists());
        assert_eq!(fs::read(b.join(key)).unwrap(), payload);
    }

    #[test]
    fn shared_folder_move_creates_and_refreshes_nested_empty_directories() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let (a, b) = (root.join("a"), root.join("b"));
        fs::create_dir_all(a.join("one/empty")).unwrap();
        fs::create_dir(&b).unwrap();
        let mut copies = Copies::default();
        copies.compare(&a, &b).unwrap();
        Arc::make_mut(copies.pair.as_mut().unwrap())[0]
            .read
            .simulated_share = Some(Arc::default());
        let plan = copies
            .prepare_transfer(&a, &b, vec!["one".into(), "one/empty".into()], true)
            .unwrap();
        let results = copies
            .execute(plan.id, HashSet::new(), &Control::default(), |_| {})
            .unwrap();
        assert_eq!(results.len(), 2);
        assert!(results.iter().all(|r| r.status == "moved"), "{results:?}");
        assert!(!a.join("one").exists());
        assert!(b.join("one/empty").is_dir());
        let patch = copies.refresh_transfer(plan.id, &a, &b).unwrap();
        assert_eq!(patch.rows.len(), 2);
        assert!(patch.rows.iter().all(|row| row.right_dir && !row.left_dir));
    }
}
