//! A preview describes one filesystem snapshot. Execution can rename to a vacant
//! destination; only a completed sibling temporary file can replace an existing one.
use crate::scan::ReadRoot;
use crate::transfer::{Progress, Transfer};
use serde::Serialize;
mod direct;
mod folders;
mod metadata;
#[cfg(any(feature = "native-trash", test))]
pub mod recycle;
mod session;
pub use session::{
    ActivatedTransfer, Confirmation, Copies, Patch, Renamed, TransferReview, TransferReviews,
};
use std::{
    fs::File,
    io::{self, ErrorKind},
    path::Path,
};
#[cfg(unix)]
#[path = "copy/unix.rs"]
mod platform;
#[cfg(windows)]
#[path = "copy/windows.rs"]
mod platform;
#[path = "copy/text.rs"]
pub mod text;
use platform::{actual, id, Dir};
#[cfg(windows)]
pub(crate) use platform::{id as read_identity, revision_from_metadata as read_revision};
pub use session::{TrashPlan, TrashResult};

#[derive(Debug, PartialEq)]
struct Preview {
    pub path: String,
    pub target: String,
    size: u64,
    pub source_revision: String,
    pub target_revision: Option<String>,
    source_parent: String,
    parents: Vec<String>,
}

struct Request {
    pub preview: Preview,
    pub overwrite: bool,
}
#[derive(Serialize, Debug)]
pub struct Outcome {
    pub path: String,
    #[serde(skip)]
    target: String,
    #[serde(skip)]
    creating: bool,
    pub changed: bool,
    pub published: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub policy: Option<&'static str>,
    pub notes: Vec<String>,
    #[serde(skip)]
    revisions: Option<[String; 2]>,
    pub status: &'static str,
    pub error: Option<String>,
}

fn invalid(msg: &str) -> io::Error {
    io::Error::other(msg)
}
fn validate(root: &Path, key: &str) -> io::Result<()> {
    if !root.is_absolute()
        || key.split('/').any(|part| {
            #[cfg(windows)]
            if !crate::image::platform::valid_name(part) {
                return true;
            }
            matches!(part, "" | "." | "..") || part.contains(['\\', '\0'])
        })
    {
        return Err(invalid("안전한 상대 파일 경로가 필요합니다."));
    }
    Ok(())
}

pub(crate) fn revision(file: &File) -> io::Result<String> {
    let m = file.metadata()?;
    if !m.is_file() {
        return Err(io::Error::new(
            ErrorKind::InvalidData,
            "일반 파일만 복사할 수 있습니다.",
        ));
    }
    #[cfg(unix)]
    return Ok(platform::revision(&m));
    #[cfg(windows)]
    platform::revision(file)
}

pub(crate) fn compared_revision(path: &Path, m: &std::fs::Metadata) -> Option<String> {
    if !m.is_file() {
        return None;
    }
    #[cfg(unix)]
    {
        let _ = path;
        Some(platform::revision(m))
    }
    #[cfg(windows)]
    {
        platform::compared_revision(path).ok()
    }
}

pub(crate) fn compared_directory(path: &Path, m: &std::fs::Metadata) -> crate::scan::DirectoryInfo {
    #[cfg(unix)]
    {
        let _ = path;
        crate::scan::DirectoryInfo {
            revision: Some(platform::revision(m)),
            modified: crate::directory_modified(m),
        }
    }
    #[cfg(windows)]
    {
        // Directory enumeration can return a cached last-write time. Prefer
        // the same no-follow handle used to capture the transfer revision.
        platform::compared_directory(path).unwrap_or_else(|_| crate::scan::DirectoryInfo {
            revision: None,
            modified: crate::directory_modified(m),
        })
    }
}

fn directory_revision(dir: &Dir) -> io::Result<String> {
    #[cfg(unix)]
    return Ok(platform::revision(&dir.0.metadata()?));
    #[cfg(windows)]
    platform::revision(&dir.0)
}

struct Inspection {
    preview: Preview,
    source: File,
    destination: Option<Dir>,
}

impl ReadRoot {
    fn transfer_dir(&self) -> io::Result<Dir> {
        // A partial inventory cannot authorize filesystem changes or folder cleanup.
        if self.scope.is_limited() {
            return Err(invalid(
                "제한된 탐색에서는 폴더 비교를 읽기 전용으로 사용합니다.",
            ));
        }
        #[cfg(test)]
        if let Some(state) = &self.simulated_share {
            if let Some(kind) = *state.lock().unwrap() {
                return Err(kind.into());
            }
        }
        #[cfg(windows)]
        if let Some(share) = &self.share {
            return Dir::share(share);
        }
        Dir::root(&self.path)
    }
}

fn inspect(
    from: &ReadRoot,
    to: &ReadRoot,
    key: &str,
    mut created: Option<&mut metadata::Created>,
) -> io::Result<Inspection> {
    validate(&from.path, key)?;
    validate(&to.path, key)?;
    let mut src = from.transfer_dir()?;
    let root = to.transfer_dir()?;
    let mut parents = vec![id(&src.0)?, id(&root.0)?];
    let mut dest = Some(root);
    let mut names = key.split('/').collect::<Vec<_>>();
    let name = names.pop().unwrap();
    let mut target = Vec::new();
    for part in names {
        src = src.child(part, false)?;
        if let Some(dir) = dest.take() {
            let child = match dir.child(part, false) {
                Err(e) if e.kind() == ErrorKind::NotFound && created.is_some() => {
                    let snapshot = src.0.metadata()?;
                    let next = dir.child(part, true)?;
                    let mut path = target.clone();
                    path.push(actual(&next.0, part)?);
                    created
                        .as_mut()
                        .unwrap()
                        .record(path.join("/"), &next, snapshot)?;
                    Ok(next)
                }
                other => other,
            };
            match child {
                Ok(next) => {
                    parents.push(id(&next.0)?);
                    target.push(actual(&next.0, part)?);
                    dest = Some(next);
                    continue;
                }
                Err(e) if created.is_none() && e.kind() == ErrorKind::NotFound => {}
                Err(e) => return Err(e),
            }
        }
        target.push(part.to_owned());
    }
    let source = src.file(name)?;
    let source_revision = revision(&source)?;
    let existing = match dest.as_ref().map(|dir| dir.file(name)).transpose() {
        Err(e) if e.kind() == ErrorKind::NotFound => None,
        r => r?,
    };

    let target_revision = if let Some(file) = existing {
        if id(&file)? == id(&source)? {
            return Err(invalid("자기 자신에게 복사할 수 없습니다."));
        }
        target.push(actual(&file, name)?);
        Some(revision(&file)?)
    } else {
        target.push(name.to_owned());
        None
    };
    Ok(Inspection {
        preview: Preview {
            path: key.into(),
            target: target.join("/"),
            size: source.metadata()?.len(),
            source_revision,
            target_revision,
            source_parent: id(&src.0)?,
            parents,
        },
        source,
        destination: dest,
    })
}

fn describe_error(e: io::Error) -> String {
    #[cfg(windows)]
    if matches!(e.raw_os_error(), Some(32 | 33)) {
        return "다른 프로그램이 파일을 잠갔습니다. 잠금을 해제한 뒤 새로 고침하세요.".into();
    }
    e.to_string()
}

fn external_change(error: &io::Error) -> bool {
    #[cfg(unix)]
    if error.raw_os_error() == Some(rustix::io::Errno::LOOP.raw_os_error()) {
        return true;
    }
    matches!(
        error.kind(),
        ErrorKind::NotFound
            | ErrorKind::AlreadyExists
            | ErrorKind::UnexpectedEof
            | ErrorKind::InvalidData
            | ErrorKind::NotADirectory
            | ErrorKind::IsADirectory
    )
}
fn changed_error() -> io::Error {
    io::Error::new(ErrorKind::InvalidData, "내용을 확인한 뒤 다시 선택하세요.")
}

fn copy_one(
    from: &ReadRoot,
    to: &ReadRoot,
    expected: &Preview,
    created: &mut metadata::Created,
    outcome: &mut Outcome,
    transfer: &mut Transfer<impl FnMut(Progress)>,
) -> io::Result<File> {
    let key = &expected.path;

    let mut current = inspect(from, to, key, None)?;
    let matches = |p: &Preview, created: &metadata::Created| {
        verify_parents(p, expected, created)?;
        if p.source_parent != expected.source_parent
            || p.source_revision != expected.source_revision
            || p.target_revision != expected.target_revision
            || p.target != expected.target
        {
            return Err(changed_error());
        }
        Ok(())
    };
    matches(&current.preview, created)?;
    if current.destination.is_none() {
        outcome.creating = true;
        current = inspect(from, to, key, Some(created))?;
        matches(&current.preview, created)?;
    }
    let Inspection {
        preview,
        source,
        destination,
    } = current;
    let size = expected.size;
    let name = expected.target.rsplit('/').next().unwrap();
    let snapshot = source.metadata()?;
    let published = destination.ok_or_else(changed_error)?.publish(
        name,
        preview.target_revision.is_some(),
        |temp| {
            if let Err(error) = transfer.write(key, &source, &mut *temp, size) {
                transfer.fail(key);
                return Err(error);
            }
            metadata::apply(&snapshot, temp, &mut outcome.notes)?;
            temp.sync_all()?;
            transfer.checkpoint()?;
            if revision(&source)? != expected.source_revision
                || inspect(from, to, key, None)?.preview != preview
            {
                return Err(changed_error());
            }
            Ok(())
        },
    )?;
    if from.is_share() || to.is_share() {
        outcome.published = true;
        let verify = || -> io::Result<()> {
            let after = inspect(from, to, key, None)?;
            verify_parents(&after.preview, expected, created)?;
            if after.preview.target_revision != Some(revision(&published)?)
                || after.preview.source_revision != expected.source_revision
            {
                return Err(changed_error());
            }
            Ok(())
        };
        verify().map_err(|e| io::Error::other(format!("대상 반영 확인 불가 · 원본 유지 · {e}")))?;
    }
    Ok(published)
}

fn remove_source(from: &ReadRoot, expected: &Preview, copied: &File) -> io::Result<()> {
    let mut dir = from.transfer_dir()?;
    if expected.parents.first() != Some(&id(&dir.0)?) {
        return Err(changed_error());
    }
    let mut parts = expected.path.split('/').peekable();
    while let Some(name) = parts.next() {
        if parts.peek().is_none() {
            if id(&dir.0)? != expected.source_parent
                || revision(copied)? != expected.source_revision
            {
                return Err(changed_error());
            }
            return dir.remove_file(name, &expected.source_revision);
        }
        dir = dir.child(name, false)?;
    }
    Err(changed_error())
}

fn ancestors(path: &str) -> impl Iterator<Item = &str> {
    path.match_indices('/').map(|(i, _)| &path[..i])
}

fn verify_parents(
    current: &Preview,
    expected: &Preview,
    created: &metadata::Created,
) -> io::Result<()> {
    if !current.parents.starts_with(&expected.parents) {
        return Err(changed_error());
    }
    // Missing ancestors may have appeared only through this batch's mkdirs.
    for (path, identity) in ancestors(&current.target)
        .zip(current.parents.iter().skip(2))
        .skip(expected.parents.len() - 2)
    {
        if !created.contains(path, identity)? {
            return Err(changed_error());
        }
    }
    Ok(())
}

impl Outcome {
    fn new(path: &str, target: &str) -> Self {
        Self {
            path: path.into(),
            target: target.into(),
            creating: false,
            changed: false,
            published: false,
            policy: None,
            notes: vec![],
            revisions: None,
            status: "skipped",
            error: None,
        }
    }

    fn fail(&mut self, error: io::Error) {
        if error.kind() == ErrorKind::Interrupted {
            self.status = "cancelled";
        } else {
            self.status = "failed";
            self.changed = external_change(&error);
            self.error = Some(describe_error(error));
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn execute(
    from: &ReadRoot,
    to: &ReadRoot,
    moving: bool,
    stop_on_failure: bool,
    items: Vec<Request>,
    folders: &[folders::Folder],
    rejected: &std::collections::HashSet<String>,
    transfer: &mut Transfer<impl FnMut(Progress)>,
) -> (Vec<Outcome>, Vec<String>) {
    use std::collections::HashSet;
    let mut results = Vec::with_capacity(items.len() + folders.len());
    let mut created = metadata::Created::default();
    let mut moves = vec![];
    let mut failed_folders = HashSet::new();
    let blocked = |path: &str, failed: &HashSet<String>| {
        if ancestors(path).any(|p| failed.contains(p)) {
            return Err(invalid("상위 폴더의 전송에 실패했습니다."));
        }
        Ok(())
    };
    // Parents precede children. No source removals take place during this pass.
    let mut stopped = false;
    for folder in folders {
        let mut item = Outcome::new(&folder.path, &folder.target);
        if stopped {
            item.status = "cancelled";
            results.push(item);
            continue;
        }
        let result = transfer.checkpoint().and_then(|_| {
            transfer.begin(&folder.path);
            transfer.checkpoint()?;
            blocked(&folder.path, &failed_folders)?;
            item.creating = folder.target_revision.is_none();
            folder.apply(from, to, &mut created)
        });
        match result {
            Ok(published) => {
                item.published = published;
                item.status = "copied";
                transfer.commit(&folder.path, 0);
            }
            Err(error) => {
                transfer.fail(&folder.path);
                item.fail(error);
                failed_folders.insert(folder.path.clone());
                stopped = stop_on_failure;
            }
        }
        results.push(item);
    }
    for Request { preview, overwrite } in items {
        let mut item = Outcome::new(&preview.path, &preview.target);
        if stopped {
            item.status = "cancelled";
        } else if preview.target_revision.is_none() || overwrite {
            let result = transfer.checkpoint().and_then(|_| {
                transfer.begin(&preview.path);
                transfer.checkpoint()?;
                blocked(&preview.path, &failed_folders)?;
                if moving
                    && !created.contains_parent(&preview.target)
                    && direct::run([from, to], &preview, || transfer.checkpoint())?
                {
                    return Ok(None);
                }
                copy_one(from, to, &preview, &mut created, &mut item, transfer).map(Some)
            });
            match result {
                Ok(None) => {
                    item.published = true;
                    item.status = "moved";
                    transfer.commit_rename(&preview.path, preview.size);
                }
                Ok(Some(file)) => {
                    item.published = true;
                    item.status = "copied";
                    item.revisions = revision(&file)
                        .ok()
                        .map(|r| [preview.source_revision.clone(), r]);
                    transfer.commit(&preview.path, preview.size);
                    if moving {
                        drop(file);
                        if created.contains_parent(&item.target) {
                            moves.push((results.len(), preview));
                        } else {
                            finish_move(from, to, &preview, &created, &mut item, transfer);
                        }
                    }
                }
                Err(error) => {
                    transfer.fail(&item.path);
                    item.fail(error);
                    stopped = stop_on_failure;
                }
            }
        }
        results.push(item);
    }
    // The command returns a list. Attach the platform-wide notice only once.
    if let Some(item) = results
        .iter_mut()
        .find(|r| (r.published || r.creating) && (r.status != "moved" || r.revisions.is_some()))
    {
        item.policy = Some(metadata::POLICY);
    }
    created.finish(to, &mut results);
    // Publishing is not move success. Check both files again after folder finalization.
    for (index, expected) in moves {
        let item = &mut results[index];
        if item.status != "failed" {
            finish_move(from, to, &expected, &created, item, transfer);
        }
    }
    if moving {
        let mut retain: HashSet<String> = rejected
            .iter()
            .map(String::as_str)
            .chain(
                results[folders.len()..]
                    .iter()
                    .filter(|item| item.status != "moved")
                    .map(|item| item.path.as_str()),
            )
            .flat_map(ancestors)
            .map(str::to_owned)
            .collect();
        for (folder, item) in folders.iter().zip(&mut results).rev() {
            if item.status == "copied" {
                let checked = transfer.checkpoint();
                if checked.is_ok() && retain.contains(&folder.path) {
                    item.status = "skipped";
                } else {
                    match checked.and_then(|_| folder.remove_source(from, to, &created)) {
                        Ok(()) => {
                            item.status = "moved";
                            item.published = true;
                        }
                        Err(e) if e.kind() == ErrorKind::DirectoryNotEmpty => {
                            item.status = "skipped"
                        }
                        Err(e) => item.fail(e),
                    }
                }
                if item.status == "skipped" {
                    item.notes
                        .push("원본 폴더에 전송하지 않은 항목이 있어 폴더를 유지했습니다.".into());
                }
            }
            if item.status != "moved" {
                retain.extend(ancestors(&folder.path).map(str::to_owned));
            }
        }
    }
    (results, created.paths().cloned().collect())
}

fn finish_move(
    from: &ReadRoot,
    to: &ReadRoot,
    expected: &Preview,
    created: &metadata::Created,
    item: &mut Outcome,
    transfer: &mut Transfer<impl FnMut(Progress)>,
) {
    let result = (|| {
        transfer.checkpoint()?;
        let current = inspect(from, to, &expected.path, None)?;
        verify_parents(&current.preview, expected, created)?;
        let revisions = item.revisions.as_ref().ok_or_else(changed_error)?;
        if current.preview.target != expected.target
            || current.preview.target_revision.as_ref() != Some(&revisions[1])
            || current.preview.source_revision != expected.source_revision
            || current.preview.size != expected.size
        {
            return Err(changed_error());
        }
        // Keep the verified target open through source removal. The completed
        // write and sync establish the transfer result; only check metadata here.
        let target = current
            .destination
            .as_ref()
            .ok_or_else(changed_error)?
            .verified_target(expected.target.rsplit('/').next().unwrap())?;
        transfer.checkpoint()?;
        if from.is_share() || to.is_share() {
            from.verify()
                .and_then(|_| to.verify())
                .map_err(io::Error::other)?;
        }
        if target.metadata()?.len() != expected.size || revision(&target)? != revisions[1] {
            return Err(changed_error());
        }
        remove_source(from, expected, &current.source)
    })();
    match result {
        Ok(()) => item.status = "moved",
        Err(e) => {
            item.status = if e.kind() == ErrorKind::Interrupted {
                "cancelled"
            } else {
                "failed"
            };
            item.changed = external_change(&e);
            item.error = Some(format!(
                "대상은 저장했지만 원본을 제거하지 못했습니다. 양쪽에 파일이 남을 수 있습니다. {}",
                describe_error(e)
            ));
        }
    }
}
