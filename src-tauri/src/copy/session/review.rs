//! Read-only snapshots and approvals never acquire the filesystem mutation gate.
use super::{ancestors, Choice, Copies, Pending, Side};
use crate::copy::{actual, describe_error, directory_revision, id, Dir};
use serde::Serialize;
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    path::Path,
    sync::{Arc, Mutex},
};

const RECHECK: &str = "전송 범위를 다시 검토하고 승인하세요.";
const REFRESH: &str = "이전 전송의 결과를 갱신한 뒤 다시 시도하세요.";
const UNCERTAIN: &str = "전송 기준을 확인할 수 없습니다. 전체 목록을 새로 고침하세요.";

#[derive(Serialize)]
pub struct TransferReview {
    pub id: Option<String>,
    pub files: Vec<Choice>,
    pub status: &'static str,
    pub reason: Option<&'static str>,
    pub available: Option<u64>,
}

#[derive(Serialize)]
pub struct ActivatedTransfer {
    pub id: u32,
    pub required: u64,
    pub available: Option<u64>,
}

#[derive(Clone, Default)]
pub struct TransferReviews(Arc<Mutex<State>>);

type Scope = HashSet<String>;
type ParentRevisions = Vec<[Vec<String>; 2]>;

fn scope<'a>(paths: impl IntoIterator<Item = &'a str>) -> Scope {
    // A child write can change its ancestors. Treat the whole first component
    // as affected, including case variants on case-insensitive volumes.
    paths.into_iter().map(|path| branch(path)).collect()
}

fn branch(path: &str) -> String {
    path.split('/').next().unwrap_or_default().to_uppercase()
}

struct Snapshot {
    baseline: String,
    pair: Arc<[Side; 2]>,
}

impl Snapshot {
    fn order(&self, baseline: &str, roots: [&Path; 2]) -> Result<usize, String> {
        if baseline == self.baseline {
            for first in 0..2 {
                if self.pair[first].root == roots[0] && self.pair[1 - first].root == roots[1] {
                    return Ok(first);
                }
            }
        }
        Err(RECHECK.into())
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum ReviewKind {
    Normal,
    Sync,
    MirrorTrash,
}

struct Evidence {
    pending: Pending,
    paths: Vec<String>,
    parents: ParentRevisions,
    kind: ReviewKind,
}

struct Ticket {
    evidence: Arc<Evidence>,
    scope: Scope,
    overwrite: Option<HashSet<String>>,
    activated: bool,
}

struct Flight {
    id: u32,
    reviewed: bool,
    scope: Scope,
}

#[derive(Default)]
struct State {
    snapshot: Option<Arc<Snapshot>>,
    tickets: HashMap<String, Ticket>,
    next: u64,
    flight: Option<Flight>,
    uncertain: bool,
}

impl State {
    fn invalidate(&mut self, scope: &Scope) {
        self.tickets
            .retain(|_, ticket| scope.is_disjoint(&ticket.scope));
    }

    fn taint(&mut self) {
        self.uncertain = true;
        self.tickets.clear();
    }

    fn ready(&self) -> Result<(), String> {
        if self.flight.is_some() {
            Err(REFRESH.into())
        } else if self.uncertain {
            Err(UNCERTAIN.into())
        } else {
            Ok(())
        }
    }
}

impl TransferReviews {
    pub fn prepare(
        &self,
        baseline: &str,
        roots: [&Path; 2],
        paths: Vec<String>,
        moving: bool,
    ) -> Result<TransferReview, String> {
        self.prepare_kind(baseline, roots, paths, moving, ReviewKind::Normal)
    }

    pub fn prepare_sync(
        &self,
        baseline: &str,
        roots: [&Path; 2],
        paths: Vec<String>,
        mirror_trash: bool,
    ) -> Result<TransferReview, String> {
        let kind = if mirror_trash {
            ReviewKind::MirrorTrash
        } else {
            ReviewKind::Sync
        };
        self.prepare_kind(baseline, roots, paths, false, kind)
    }

    fn prepare_kind(
        &self,
        baseline: &str,
        roots: [&Path; 2],
        paths: Vec<String>,
        moving: bool,
        kind: ReviewKind,
    ) -> Result<TransferReview, String> {
        let snapshot = self.snapshot()?;
        snapshot.order(baseline, roots)?;
        let (pending, mut files, parents) =
            inspect_plan(&snapshot.pair, roots, paths, moving, None)?;
        let inspected = files.iter().all(|choice| choice.error.is_none());
        if inspected {
            check_sync_scope(&snapshot.pair, pending.source, &files, kind)?;
        }
        let paths = files
            .iter()
            .map(|choice| choice.path.clone())
            .collect::<Vec<_>>();
        let footprint = scope(
            files
                .iter()
                .flat_map(|c| [c.path.as_str(), c.target.as_str()]),
        );
        let available = if kind == ReviewKind::MirrorTrash {
            None
        } else {
            crate::available_space(roots[1]).ok()
        };

        // No filesystem work while holding the registry lock. A patch or pair
        // change racing this inspection cannot install a ticket for an old snapshot.
        let mut state = self.0.lock().unwrap();
        let reason = if state.uncertain {
            Some(UNCERTAIN)
        } else if !state
            .snapshot
            .as_ref()
            .is_some_and(|now| Arc::ptr_eq(now, &snapshot))
            || state
                .flight
                .as_ref()
                .is_some_and(|flight| !flight.scope.is_disjoint(&footprint))
            || !inspected
        {
            Some(RECHECK)
        } else {
            None
        };
        if let Some(reason) = reason {
            for file in &mut files {
                file.error.get_or_insert_with(|| reason.into());
            }
            return Ok(TransferReview {
                id: None,
                files,
                status: "reconfirmation_required",
                reason: Some(reason),
                available,
            });
        }
        if state.tickets.len() >= 64 {
            return Err("검토 한도에 도달했습니다. 사용하지 않는 검토를 취소하세요.".into());
        }
        state.next = state
            .next
            .checked_add(1)
            .ok_or("전송 검토 번호가 소진되었습니다.")?;
        let id = state.next.to_string();
        state.tickets.insert(
            id.clone(),
            Ticket {
                evidence: Arc::new(Evidence {
                    pending,
                    paths,
                    parents,
                    kind,
                }),
                scope: footprint,
                overwrite: None,
                activated: false,
            },
        );
        Ok(TransferReview {
            id: Some(id),
            files,
            status: "ready",
            reason: None,
            available,
        })
    }

    pub fn approve(&self, id: &str, overwrite: HashSet<String>) -> Result<(), String> {
        let mut state = self.0.lock().unwrap();
        let ticket = state.tickets.get_mut(id).ok_or(RECHECK)?;
        if ticket.overwrite.is_some()
            || overwrite.iter().any(|key| {
                !ticket
                    .evidence
                    .pending
                    .items
                    .iter()
                    .any(|item| &item.path == key && item.target_revision.is_some())
            })
            || (ticket.evidence.kind == ReviewKind::Sync
                && ticket
                    .evidence
                    .pending
                    .items
                    .iter()
                    .any(|item| item.target_revision.is_some() && !overwrite.contains(&item.path)))
        {
            return Err(RECHECK.into());
        }
        ticket.overwrite = Some(overwrite);
        Ok(())
    }

    pub fn cancel(&self, id: &str) -> Result<(), String> {
        self.0
            .lock()
            .unwrap()
            .tickets
            .remove(id)
            .map(|_| ())
            .ok_or_else(|| RECHECK.into())
    }

    pub fn with_local_entry_path<T>(
        &self,
        baseline: &str,
        roots: [&Path; 2],
        side: usize,
        key: &str,
        action: impl FnOnce(&Path) -> Result<T, String>,
    ) -> Result<T, String> {
        let snapshot = self.snapshot()?;
        let first = snapshot.order(baseline, roots)?;
        Copies::verified_entry_path(&snapshot.pair, first, side, key, false, action)
    }

    fn snapshot(&self) -> Result<Arc<Snapshot>, String> {
        self.0
            .lock()
            .unwrap()
            .snapshot
            .clone()
            .ok_or_else(|| RECHECK.into())
    }

    fn approved(
        &self,
        id: &str,
        activated: bool,
    ) -> Result<(Arc<Evidence>, HashSet<String>), String> {
        let state = self.0.lock().unwrap();
        state.ready()?;
        let ticket = state
            .tickets
            .get(id)
            .filter(|ticket| ticket.activated == activated)
            .ok_or(RECHECK)?;
        Ok((
            ticket.evidence.clone(),
            ticket.overwrite.clone().ok_or(RECHECK)?,
        ))
    }

    pub(super) fn reset(&self) {
        let mut state = self.0.lock().unwrap();
        let next = state.next;
        *state = State {
            next,
            ..State::default()
        };
    }

    pub(super) fn require_reviewed_patch(&self) -> Result<(), String> {
        if self
            .0
            .lock()
            .unwrap()
            .flight
            .as_ref()
            .is_some_and(|flight| flight.reviewed)
        {
            return Err(REFRESH.into());
        }
        Ok(())
    }

    pub(super) fn before_legacy_prepare(&self) -> Result<(), String> {
        self.require_reviewed_patch()?;
        let mut state = self.0.lock().unwrap();
        // The single-item API historically permits dropping an uncollected patch.
        // That does not make its old baseline usable for queued approvals.
        if state.flight.take().is_some() {
            state.taint();
        }
        Ok(())
    }

    pub(super) fn start(
        &self,
        id: u32,
        reviewed: bool,
        pending: &Pending,
        affected: &BTreeSet<String>,
    ) {
        let paths = pending
            .items
            .iter()
            .flat_map(|x| [x.path.as_str(), x.target.as_str()])
            .chain(
                pending
                    .folders
                    .iter()
                    .flat_map(|x| [x.path.as_str(), x.target.as_str()]),
            )
            .chain(pending.rejected.iter().chain(affected).map(String::as_str));
        let scope = scope(paths);
        let mut state = self.0.lock().unwrap();
        state.invalidate(&scope);
        state.flight = Some(Flight {
            id,
            reviewed,
            scope,
        });
    }

    pub(super) fn invalidate_paths<'a>(
        &self,
        paths: impl IntoIterator<Item = &'a str>,
        reliable: bool,
    ) {
        let scope = scope(paths);
        let mut state = self.0.lock().unwrap();
        state.invalidate(&scope);
        if !reliable {
            state.taint();
        }
    }

    pub(super) fn taint(&self) {
        self.0.lock().unwrap().taint();
    }

    pub(super) fn finish(&self, id: u32, reliable: bool) -> bool {
        let mut state = self.0.lock().unwrap();
        if state.flight.as_ref().is_some_and(|flight| flight.id == id) {
            state.flight = None;
        }
        if !reliable {
            state.taint();
        }
        !state.uncertain
    }
}

impl Copies {
    pub fn transfer_reviews(&self) -> TransferReviews {
        self.reviews.clone()
    }

    pub(super) fn publish_snapshot(&self) {
        let snapshot = self
            .baseline_id
            .as_ref()
            .zip(self.pair.as_ref())
            .map(|(baseline, pair)| {
                Arc::new(Snapshot {
                    baseline: baseline.clone(),
                    pair: pair.clone(),
                })
            });
        self.reviews.0.lock().unwrap().snapshot = snapshot;
    }

    pub(super) fn discard_activation(&mut self) {
        if let Some(id) = self.activated.take() {
            let _ = self.reviews.cancel(&id);
        }
    }

    pub fn activate_transfer_review(&mut self, id: &str) -> Result<ActivatedTransfer, String> {
        let (evidence, overwrite) = self.reviews.approved(id, false)?;
        if !self.affected.is_empty() {
            return Err(REFRESH.into());
        }
        let (_, required, available) = match self.validate_review(&evidence, &overwrite) {
            Ok(validated) => validated,
            Err(error) => {
                let _ = self.reviews.cancel(id);
                return Err(error);
            }
        };
        self.reviews
            .0
            .lock()
            .unwrap()
            .tickets
            .get_mut(id)
            .ok_or(RECHECK)?
            .activated = true;
        let serial = self.next_serial()?;
        self.discard_activation();
        self.pending = None;
        self.trash = None;
        self.activated = Some(id.into());
        Ok(ActivatedTransfer {
            id: serial,
            required,
            available,
        })
    }

    pub(super) fn take_reviewed_plan(
        &mut self,
        overwrite: &HashSet<String>,
    ) -> Result<(Pending, bool, ReviewKind), String> {
        let id = self.activated.take().ok_or(RECHECK)?;
        let (evidence, approved) = self.reviews.approved(&id, true)?;
        let validated = if approved == *overwrite {
            self.validate_review(&evidence, overwrite)
        } else {
            Err(RECHECK.into())
        };
        // Cancellation can still win while the read-only validation is running.
        self.reviews.cancel(&id)?;
        let (pending, required, available) = validated?;
        Ok((
            pending,
            available.is_some_and(|bytes| bytes < required),
            evidence.kind,
        ))
    }

    fn validate_review(
        &self,
        evidence: &Evidence,
        overwrite: &HashSet<String>,
    ) -> Result<(Pending, u64, Option<u64>), String> {
        let pair = self.pair.as_deref().ok_or(RECHECK)?;
        let source = evidence.pending.source;
        let roots = [&*pair[source].root, &*pair[1 - source].root];
        let mirror = evidence.kind == ReviewKind::MirrorTrash;
        let (pending, choices, parents) = inspect_plan(
            pair,
            roots,
            evidence.paths.clone(),
            evidence.pending.moving,
            (!mirror).then_some(overwrite),
        )?;
        if let Some(error) = choices.iter().find_map(|choice| choice.error.as_ref()) {
            return Err(format!("{RECHECK} {error}"));
        }
        if pending != evidence.pending || parents != evidence.parents {
            return Err(RECHECK.into());
        }
        check_sync_scope(pair, source, &choices, evidence.kind)?;
        if mirror {
            return Ok((pending, 0, None));
        }
        let mut writes = pending
            .items
            .iter()
            .filter(|item| item.target_revision.is_none() || overwrite.contains(&item.path))
            .peekable();
        if writes.peek().is_none() && pending.folders.is_empty() {
            return Err("실행할 전송 항목이 없습니다.".into());
        }
        let required = writes
            .try_fold(0u64, |total, item| total.checked_add(item.size))
            .ok_or("전송 용량을 계산할 수 없습니다.")?;
        let available = crate::available_space(roots[1]).ok();
        Ok((pending, required, available))
    }
}

pub(super) fn checked_roots(pair: &[Side; 2]) -> Result<[Dir; 2], String> {
    let open = |side: &Side| {
        let dir = side.read.transfer_dir().map_err(describe_error)?;
        if side.identity.as_ref() != Some(&id(&dir.0).map_err(describe_error)?) {
            return Err(RECHECK.into());
        }
        Ok::<_, String>(dir)
    };
    let dirs = [open(&pair[0])?, open(&pair[1])?];
    #[cfg(windows)]
    crate::copy::platform::check_disjoint(&dirs).map_err(describe_error)?;
    #[cfg(unix)]
    super::rename::check_distinct(pair).map_err(describe_error)?;
    Ok(dirs)
}

fn check_sync_scope(
    pair: &[Side; 2],
    source: usize,
    choices: &[Choice],
    kind: ReviewKind,
) -> Result<(), String> {
    if kind == ReviewKind::Normal {
        return Ok(());
    }
    if choices
        .iter()
        .any(|choice| choice.path != choice.target || (choice.directory && choice.exists))
    {
        return Err(RECHECK.into());
    }
    if kind == ReviewKind::MirrorTrash {
        return super::trash::verify_mirror(pair, source, choices);
    }
    let folders: HashSet<_> = choices
        .iter()
        .filter(|choice| choice.directory)
        .map(|choice| choice.path.as_str())
        .collect();
    if choices
        .iter()
        .flat_map(|choice| &choice.parents)
        .any(|parent| !folders.contains(parent.as_str()))
    {
        return Err(RECHECK.into());
    }
    Ok(())
}

pub(super) fn mirror_absent(side: &Side, path: &str) -> std::io::Result<()> {
    use std::io::{self, ErrorKind};
    if side.entries.contains_key(path) || side.directories.contains_key(path) {
        return Err(crate::copy::changed_error());
    }
    let present = ancestors(path)
        .take_while(|key| side.directories.contains_key(*key))
        .count();
    let (dir, _) = checked_parents(side, path, present).map_err(io::Error::other)?;
    #[cfg(target_os = "macos")]
    if !crate::copy::platform::local_move_fs(&dir.0) {
        return Err(io::ErrorKind::Unsupported.into());
    }
    if present < ancestors(path).count() {
        return Ok(());
    }
    match dir.file(path.rsplit('/').next().unwrap()) {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
        Ok(_) => Err(crate::copy::changed_error()),
    }
}

fn checked_parents(side: &Side, path: &str, present: usize) -> Result<(Dir, Vec<String>), String> {
    let mut dir = side.read.transfer_dir().map_err(describe_error)?;
    if Some(&id(&dir.0).map_err(describe_error)?) != side.identity.as_ref()
        || side.unconfirmed.contains(path)
    {
        return Err(RECHECK.into());
    }
    let mut revisions = Vec::new();
    for (index, key) in ancestors(path).enumerate() {
        if side.unconfirmed.contains(key) || side.entries.contains_key(key) {
            return Err(RECHECK.into());
        }
        if index < present {
            let name = key.rsplit('/').next().unwrap();
            dir = dir.child(name, false).map_err(describe_error)?;
            let revision = directory_revision(&dir).map_err(describe_error)?;
            if actual(&dir.0, name).map_err(describe_error)? != name
                || side.directories.get(key).and_then(Option::as_ref) != Some(&revision)
            {
                return Err(RECHECK.into());
            }
            revisions.push(revision);
        } else if side.directories.contains_key(key) {
            return Err(RECHECK.into());
        } else if index == present {
            let name = key.rsplit('/').next().unwrap();
            match dir.child(name, false) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
                _ => return Err(RECHECK.into()),
            }
        }
    }
    Ok((dir, revisions))
}

fn inspect_plan(
    pair: &[Side; 2],
    roots: [&Path; 2],
    paths: Vec<String>,
    moving: bool,
    overwrite: Option<&HashSet<String>>,
) -> Result<(Pending, Vec<Choice>, ParentRevisions), String> {
    if paths.is_empty() {
        return Err("검토할 상대 경로가 없습니다.".into());
    }
    let _pins = checked_roots(pair).map_err(|error| format!("{RECHECK} {error}"))?;
    let (pending, mut choices) = Copies::draft(pair, roots[0], roots[1], paths, moving)?;
    let mut parent_revisions = Vec::with_capacity(choices.len());
    let mut spelling = HashMap::<String, String>::new();
    for choice in choices.iter_mut().filter(|choice| choice.error.is_none()) {
        let check = || -> Result<[Vec<String>; 2], String> {
            let (source, src_revs) = checked_parents(
                &pair[pending.source],
                &choice.path,
                ancestors(&choice.path).count(),
            )?;
            let (dest, dest_revs) = checked_parents(
                &pair[1 - pending.source],
                &choice.target,
                ancestors(&choice.target).count() - choice.parents.len(),
            )?;
            if let Some(overwrite) = overwrite {
                if !choice.exists || choice.directory || overwrite.contains(&choice.path) {
                    if !choice.exists || !choice.directory {
                        dest.check_create_access(choice.directory || !choice.parents.is_empty())
                            .map_err(describe_error)?;
                    }
                    if choice.exists && !choice.directory {
                        dest.check_remove_access(choice.target.rsplit('/').next().unwrap(), false)
                            .map_err(describe_error)?;
                    }
                    if moving {
                        source
                            .check_remove_access(
                                choice.path.rsplit('/').next().unwrap(),
                                choice.directory,
                            )
                            .map_err(describe_error)?;
                    }
                }
            }
            Ok([src_revs, dest_revs])
        };
        let ambiguous = ancestors(&choice.target)
            .chain([choice.target.as_str()])
            .any(|target| {
                spelling
                    .entry(target.to_uppercase())
                    .or_insert_with(|| target.into())
                    != target
            });
        match if ambiguous {
            Err("대상 경로의 이름이 겹칩니다.".into())
        } else {
            check()
        } {
            Ok(revisions) => parent_revisions.push(revisions),
            Err(error) => {
                choice.changed = true;
                choice.error = Some(error);
            }
        }
    }
    Ok((pending, choices, parent_revisions))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transfer::{Action, Control};
    use std::{fs, io::ErrorKind, path::PathBuf, sync::mpsc, time::Duration};

    fn setup() -> (tempfile::TempDir, [PathBuf; 2], Mutex<Copies>, String) {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let roots = [root.join("a"), root.join("b")];
        for dir in &roots {
            fs::create_dir(dir).unwrap();
        }
        for name in ["done", "pause", "next", "other"] {
            fs::write(roots[0].join(name), b"source").unwrap();
        }
        fs::write(roots[1].join("next"), b"old").unwrap();
        let copies = Mutex::new(Copies::default());
        let request = copies.lock().unwrap().begin_comparison().unwrap();
        let baseline = request.run(&copies, &roots[0], &roots[1], true).unwrap().id;
        (tmp, roots, copies, baseline)
    }

    #[test]
    fn paused_worker_keeps_its_id_and_patch_while_disjoint_reviews_are_approved() {
        let (_tmp, [a, b], copies, baseline) = setup();
        let reviews = copies.lock().unwrap().transfer_reviews();
        let plan = copies
            .lock()
            .unwrap()
            .prepare_transfer(&a, &b, vec!["done".into(), "pause".into()], true)
            .unwrap();
        let control = Control::default();
        let (tx, rx) = mpsc::channel();
        let (next, other) = std::thread::scope(|thread| {
            let worker = thread.spawn(|| {
                copies
                    .lock()
                    .unwrap()
                    .execute(plan.id, HashSet::new(), &control, |p| {
                        if p.path == "pause" {
                            control.change(plan.id, Action::Pause).unwrap();
                            tx.send(()).unwrap();
                        }
                    })
                    .unwrap()
            });
            rx.recv_timeout(Duration::from_secs(10)).unwrap();
            // Always release the worker before asserting results, even if a check failed.
            let held = copies.try_lock().is_err();
            let recovery_blocked =
                Copies::recover_transfer_comparison(&copies, &baseline, &a, &b).is_err();
            let next = reviews.prepare(&baseline, [&a, &b], vec!["next".into()], false);
            let other = reviews.prepare(&baseline, [&a, &b], vec!["other".into()], false);
            let overlap = reviews.prepare(&baseline, [&a, &b], vec!["pause".into()], false);
            let local = reviews.with_local_entry_path(&baseline, [&a, &b], 0, "next", |path| {
                Ok(path == a.join("next"))
            });
            let gone = reviews.with_local_entry_path(&baseline, [&a, &b], 0, "done", |_| Ok(()));
            let approval = next
                .as_ref()
                .ok()
                .and_then(|plan| plan.id.as_ref())
                .map(|id| reviews.approve(id, HashSet::from(["next".into()])));
            control.change(plan.id, Action::Cancel).unwrap();
            let results = worker.join().unwrap();
            assert_eq!(
                results.iter().map(|r| r.status).collect::<Vec<_>>(),
                ["moved", "cancelled"]
            );
            assert!(held && recovery_blocked && local.unwrap() && gone.is_err());
            assert_eq!(overlap.unwrap().status, "reconfirmation_required");
            assert_eq!(approval.unwrap(), Ok(()));
            (next.unwrap().id.unwrap(), other.unwrap().id.unwrap())
        });
        let mut copies = copies.lock().unwrap();
        assert!(copies.activate_transfer_review(&next).is_err());
        let patch = copies.refresh_transfer(plan.id, &a, &b).unwrap();
        assert!(patch.errors.is_empty());
        assert!(patch
            .rows
            .iter()
            .any(|row| row.path == "done" && row.left.is_none() && row.right.is_some()));
        assert!(a.join("pause").exists() && !b.join("pause").exists());
        let next = copies.activate_transfer_review(&next).unwrap();
        assert_eq!(next.required, 6);
        let approved = HashSet::from(["next".into()]);
        assert_eq!(
            copies
                .execute(next.id, approved.clone(), &control, |_| {})
                .unwrap()[0]
                .status,
            "copied"
        );
        assert!(copies.execute(next.id, approved, &control, |_| {}).is_err());
        reviews.approve(&other, HashSet::new()).unwrap();
        assert!(copies.activate_transfer_review(&other).is_err());
        assert!(copies.prepare(&a, &b, vec!["other".into()]).is_err());
        copies.refresh_transfer(next.id, &a, &b).unwrap();
        assert!(copies.activate_transfer_review(&other).is_ok());
    }

    #[test]
    fn activation_and_execution_never_expand_or_reuse_an_approval() {
        let (_tmp, [a, b], copies, baseline) = setup();
        let mut copies = copies.lock().unwrap();
        let reviews = copies.transfer_reviews();
        let prepare = |name: &str| {
            reviews
                .prepare(&baseline, [&a, &b], vec![name.into()], false)
                .unwrap()
                .id
                .unwrap()
        };
        let control = Control::default();
        let next = prepare("next");
        assert!(reviews
            .approve(&next, HashSet::from(["other".into()]))
            .is_err());
        reviews.approve(&next, HashSet::new()).unwrap();
        assert!(reviews
            .approve(&next, HashSet::from(["next".into()]))
            .is_err());
        assert!(copies.activate_transfer_review(&next).is_err());
        assert_eq!(fs::read(b.join("next")).unwrap(), b"old");
        let next = prepare("next");
        reviews
            .approve(&next, HashSet::from(["next".into()]))
            .unwrap();
        let plan = copies.activate_transfer_review(&next).unwrap();
        assert!(copies
            .execute(plan.id, HashSet::new(), &control, |_| {})
            .is_err());
        assert!(copies
            .execute(plan.id, HashSet::from(["next".into()]), &control, |_| {})
            .is_err());

        let other = prepare("other");
        reviews.approve(&other, HashSet::new()).unwrap();
        let plan = copies.activate_transfer_review(&other).unwrap();
        fs::write(b.join("other"), b"new conflict").unwrap();
        assert!(copies
            .execute(plan.id, HashSet::new(), &control, |_| {})
            .is_err());
        assert_eq!(fs::read(b.join("other")).unwrap(), b"new conflict");
        assert_eq!(
            reviews
                .prepare(&baseline, [&a, &b], vec!["other".into()], false)
                .unwrap()
                .status,
            "reconfirmation_required"
        );

        let done = prepare("done");
        reviews.approve(&done, HashSet::new()).unwrap();
        let plan = copies.activate_transfer_review(&done).unwrap();
        reviews.cancel(&done).unwrap();
        assert!(copies
            .execute(plan.id, HashSet::new(), &control, |_| {})
            .is_err());
        let pause = prepare("pause");
        reviews.approve(&pause, HashSet::new()).unwrap();
        fs::rename(a.join("pause"), a.join("renamed")).unwrap();
        assert!(copies.activate_transfer_review(&pause).is_err());
        let done = prepare("done");
        reviews.approve(&done, HashSet::new()).unwrap();
        copies.compare(&b, &a).unwrap();
        assert!(copies.activate_transfer_review(&done).is_err());
    }

    #[test]
    fn reviewed_paths_are_not_expanded_and_replaced_parent_invalidates_the_plan() {
        let (_tmp, [a, b], copies, _) = setup();
        let src = a.join("folder");
        fs::create_dir(&src).unwrap();
        fs::write(src.join("selected"), b"selected").unwrap();
        fs::write(src.join("filtered"), b"filtered").unwrap();
        let request = copies.lock().unwrap().begin_comparison().unwrap();
        let baseline = request.run(&copies, &a, &b, true).unwrap().id;
        let mut copies = copies.lock().unwrap();
        let reviews = copies.transfer_reviews();
        let prepare = || {
            let ticket = reviews
                .prepare(&baseline, [&a, &b], vec!["folder/selected".into()], false)
                .unwrap()
                .id
                .unwrap();
            reviews.approve(&ticket, HashSet::new()).unwrap();
            ticket
        };
        let plan = copies.activate_transfer_review(&prepare()).unwrap();
        let results = copies
            .execute(plan.id, HashSet::new(), &Control::default(), |_| {})
            .unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].status, "copied");
        let dest = b.join("folder");
        assert_eq!(fs::read(dest.join("selected")).unwrap(), b"selected");
        assert!(!dest.join("filtered").exists());
        let patch = copies.refresh_transfer(plan.id, &a, &b).unwrap();
        assert!(patch.errors.is_empty(), "{:?}", patch.errors);
        let ticket = reviews
            .prepare(&baseline, [&a, &b], vec!["folder/filtered".into()], false)
            .unwrap()
            .id
            .unwrap();
        reviews.approve(&ticket, HashSet::new()).unwrap();
        fs::rename(&dest, b.join("previous")).unwrap();
        fs::create_dir(&dest).unwrap();
        assert!(copies.activate_transfer_review(&ticket).is_err());
        assert!(!dest.join("filtered").exists());
        assert_eq!(fs::read(src.join("filtered")).unwrap(), b"filtered");
    }

    #[test]
    fn denied_share_at_activation_or_execution_consumes_the_approval_without_writing() {
        for at_execution in [false, true] {
            let (_tmp, [a, b], copies, baseline) = setup();
            let mut copies = copies.lock().unwrap();
            let connection = Arc::new(Mutex::new(None));
            Arc::make_mut(copies.pair.as_mut().unwrap())[1]
                .read
                .simulated_share = Some(connection.clone());
            copies.publish_snapshot();
            let reviews = copies.transfer_reviews();
            let id = reviews
                .prepare(&baseline, [&a, &b], vec!["next".into()], true)
                .unwrap()
                .id
                .unwrap();
            let overwrite = HashSet::from(["next".into()]);
            reviews.approve(&id, overwrite.clone()).unwrap();
            let active = at_execution.then(|| copies.activate_transfer_review(&id).unwrap());
            *connection.lock().unwrap() = Some(ErrorKind::PermissionDenied);
            if let Some(plan) = &active {
                assert!(copies
                    .execute(plan.id, overwrite.clone(), &Control::default(), |_| {})
                    .is_err());
            } else {
                assert!(copies.activate_transfer_review(&id).is_err());
            }
            *connection.lock().unwrap() = None;
            assert!(copies.activate_transfer_review(&id).is_err());
            if let Some(plan) = active {
                assert!(copies
                    .execute(plan.id, overwrite, &Control::default(), |_| {})
                    .is_err());
            }
            assert_eq!(fs::read(a.join("next")).unwrap(), b"source");
            assert_eq!(fs::read(b.join("next")).unwrap(), b"old");
        }
    }

    #[test]
    fn simulated_connection_loss_preserves_completed_data_and_invalidates_queued_approval() {
        let (_tmp, [a, b], state, baseline) = setup();
        let mut copies = state.lock().unwrap();
        let connection = Arc::new(Mutex::new(None));
        Arc::make_mut(copies.pair.as_mut().unwrap())[1]
            .read
            .simulated_share = Some(connection.clone());
        copies.publish_snapshot();
        let reviews = copies.transfer_reviews();
        assert!(reviews
            .with_local_entry_path(&baseline, [&a, &b], 0, "other", |_| Ok(()))
            .is_err());
        let next = reviews
            .prepare(&baseline, [&a, &b], vec!["other".into()], false)
            .unwrap()
            .id
            .unwrap();
        reviews.approve(&next, HashSet::new()).unwrap();
        let plan = copies
            .prepare_transfer(&a, &b, vec!["done".into(), "pause".into()], true)
            .unwrap();
        let outcomes = copies
            .execute(plan.id, HashSet::new(), &Control::default(), |progress| {
                if progress.path == "pause" {
                    *connection.lock().unwrap() = Some(ErrorKind::ConnectionReset);
                }
            })
            .unwrap();
        assert_eq!(
            outcomes.iter().map(|item| item.status).collect::<Vec<_>>(),
            ["moved", "failed"]
        );
        assert_eq!(fs::read(b.join("done")).unwrap(), b"source");
        assert_eq!(fs::read(a.join("pause")).unwrap(), b"source");
        assert!(!b.join("pause").exists());
        let patch = copies.refresh_transfer(plan.id, &a, &b).unwrap();
        assert!(!patch.errors.is_empty());
        assert!(patch.recovery_required && patch.comparison_id.is_none());
        drop(copies);
        for _ in 0..2 {
            assert!(Copies::recover_transfer_comparison(&state, &baseline, &a, &b).is_err());
        }
        *connection.lock().unwrap() = None;
        assert!(state
            .lock()
            .unwrap()
            .activate_transfer_review(&next)
            .is_err());
        assert_eq!(
            reviews
                .prepare(&baseline, [&a, &b], vec!["other".into()], false)
                .unwrap()
                .reason,
            Some(UNCERTAIN)
        );
        fs::write(a.join("other"), b"changed source").unwrap();
        fs::write(b.join("other"), b"new conflict").unwrap();
        let current = Copies::recover_transfer_comparison(&state, &baseline, &b, &a).unwrap();
        assert_ne!(current.id, baseline);
        let row = current.rows.iter().find(|row| row.path == "other").unwrap();
        assert_eq!(row.left.as_ref().unwrap().size, 12);
        assert_eq!(row.right.as_ref().unwrap().size, 14);
        assert!(reviews.approve(&next, HashSet::new()).is_err());
        let fresh = reviews
            .prepare(&current.id, [&a, &b], vec!["other".into()], false)
            .unwrap();
        assert_eq!(fresh.files.len(), 1);
        assert!(fresh.files[0].exists);
        assert_eq!(fresh.files[0].size, 14);
        let fresh = fresh.id.unwrap();
        assert_ne!(fresh, next);
        reviews.approve(&fresh, HashSet::new()).unwrap();
        let mut copies = state.lock().unwrap();
        assert!(copies.activate_transfer_review(&fresh).is_err());
        assert!(copies.refresh_transfer(plan.id, &a, &b).is_err());
        assert_eq!(fs::read(b.join("other")).unwrap(), b"new conflict");
        assert_eq!(fs::read(a.join("other")).unwrap(), b"changed source");
        assert_eq!(fs::read(b.join("done")).unwrap(), b"source");
        assert_eq!(fs::read(a.join("pause")).unwrap(), b"source");

        let ticket = reviews
            .prepare(&current.id, [&a, &b], vec!["other".into()], false)
            .unwrap()
            .id
            .unwrap();
        let overwrite = HashSet::from(["other".into()]);
        reviews.approve(&ticket, overwrite.clone()).unwrap();
        let approved = copies.activate_transfer_review(&ticket).unwrap();
        let outcomes = copies
            .execute(approved.id, overwrite, &Control::default(), |_| {})
            .unwrap();
        assert_eq!(outcomes.len(), 1);
        assert_eq!(outcomes[0].path, "other");
        assert_eq!(outcomes[0].status, "copied");
        assert_eq!(fs::read(b.join("other")).unwrap(), b"changed source");
        assert_eq!(fs::read(a.join("other")).unwrap(), b"changed source");
        assert!(!a.join("done").exists() && !b.join("pause").exists());
    }

    #[test]
    fn sync_approval_is_exact_and_late_conflict_stops_later_writes() {
        let (_tmp, [a, b], state, baseline) = setup();
        let mut copies = state.lock().unwrap();
        let reviews = copies.transfer_reviews();
        let prepare = |paths: &[&str]| {
            reviews
                .prepare_sync(
                    &baseline,
                    [&a, &b],
                    paths.iter().map(|path| (*path).into()).collect(),
                    false,
                )
                .unwrap()
                .id
                .unwrap()
        };
        let cancelled = prepare(&["next"]);
        assert!(reviews.approve(&cancelled, HashSet::new()).is_err());
        reviews
            .approve(&cancelled, HashSet::from(["next".into()]))
            .unwrap();
        reviews.cancel(&cancelled).unwrap();
        assert!(copies.activate_transfer_review(&cancelled).is_err());
        let ticket = prepare(&["done", "other", "pause"]);
        reviews.approve(&ticket, HashSet::new()).unwrap();
        let plan = copies.activate_transfer_review(&ticket).unwrap();
        let outcomes = copies
            .execute(plan.id, HashSet::new(), &Control::default(), |progress| {
                if progress.path == "other" {
                    fs::write(b.join("other"), b"outside").unwrap();
                }
            })
            .unwrap();
        assert_eq!(
            outcomes.iter().map(|item| item.status).collect::<Vec<_>>(),
            ["copied", "failed", "cancelled"]
        );
        assert_eq!(fs::read(b.join("other")).unwrap(), b"outside");
        assert_eq!(fs::read(b.join("next")).unwrap(), b"old");
        assert!(!b.join("pause").exists());
        assert!(
            !copies
                .refresh_transfer(plan.id, &a, &b)
                .unwrap()
                .recovery_required
        );
    }

    #[test]
    fn recovery_after_a_lost_reviewed_patch_requires_the_original_root_identity() {
        let (tmp, [a, b], state, baseline) = setup();
        let mut copies = state.lock().unwrap();
        let reviews = copies.transfer_reviews();
        let ticket = reviews
            .prepare(&baseline, [&a, &b], vec!["done".into()], true)
            .unwrap()
            .id
            .unwrap();
        reviews.approve(&ticket, HashSet::new()).unwrap();
        let plan = copies.activate_transfer_review(&ticket).unwrap();
        assert_eq!(
            copies
                .execute(plan.id, HashSet::new(), &Control::default(), |_| {})
                .unwrap()[0]
                .status,
            "moved"
        );
        assert!(copies.begin_comparison().is_err());
        assert!(Copies::recover_transfer_comparison(&state, &baseline, &a, &b).is_err());
        drop(copies);
        let retained = tmp.path().join("retained");
        fs::rename(&b, &retained).unwrap();
        fs::create_dir(&b).unwrap();
        assert!(Copies::recover_transfer_comparison(&state, &baseline, &a, &b).is_err());
        fs::remove_dir(&b).unwrap();
        fs::rename(retained, &b).unwrap();
        let current = Copies::recover_transfer_comparison(&state, &baseline, &a, &b).unwrap();
        assert!(Copies::recover_transfer_comparison(&state, &baseline, &a, &b).is_err());
        assert_ne!(current.id, baseline);
        let mut copies = state.lock().unwrap();
        assert!(copies.refresh_transfer(plan.id, &a, &b).is_err());
        assert!(copies
            .execute(plan.id, HashSet::new(), &Control::default(), |_| {})
            .is_err());
        assert!(!a.join("done").exists());
        assert_eq!(fs::read(b.join("done")).unwrap(), b"source");
    }
}
