//! A preview describes one filesystem snapshot. No file is opened for writing until
//! execution; only a completed sibling temporary file can replace the destination.
use crate::transfer::{Progress, Transfer};
use serde::Serialize;
mod metadata;
mod session;
pub use session::{Confirmation, Copies, Patch};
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

struct Inspection {
    preview: Preview,
    source: File,
    destination: Option<Dir>,
}

fn inspect(
    from: &Path,
    to: &Path,
    key: &str,
    mut created: Option<&mut metadata::Created>,
) -> io::Result<Inspection> {
    validate(from, key)?;
    validate(to, key)?;
    let mut src = Dir::root(from)?;
    let root = Dir::root(to)?;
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
    from: &Path,
    to: &Path,
    expected: &Preview,
    created: &mut metadata::Created,
    outcome: &mut Outcome,
    transfer: &mut Transfer<impl FnMut(Progress)>,
) -> io::Result<File> {
    let key = &expected.path;

    let mut current = inspect(from, to, key, None)?;
    // Earlier items in this batch may have created previously missing directories.
    let matches = |p: &Preview| {
        p.parents.starts_with(&expected.parents)
            && p.source_parent == expected.source_parent
            && p.source_revision == expected.source_revision
            && p.target_revision == expected.target_revision
            && p.target == expected.target
    };
    if !matches(&current.preview) {
        return Err(changed_error());
    }
    if current.destination.is_none() {
        outcome.creating = true;
        current = inspect(from, to, key, Some(created))?;
        if !matches(&current.preview) {
            return Err(changed_error());
        }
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
            transfer.write(key, &source, &mut *temp, size)?;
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
    Ok(published)
}

fn remove_source(from: &Path, expected: &Preview, copied: &File) -> io::Result<()> {
    let mut dir = Dir::root(from)?;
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

fn execute(
    from: &Path,
    to: &Path,
    moving: bool,
    items: Vec<Request>,
    transfer: &mut Transfer<impl FnMut(Progress)>,
) -> Vec<Outcome> {
    let mut results = Vec::with_capacity(items.len());
    let mut created = metadata::Created::default();
    let mut moves = vec![];
    for Request { preview, overwrite } in items {
        let mut item = Outcome {
            path: preview.path.clone(),
            target: preview.target.clone(),
            creating: false,
            changed: false,
            published: false,
            policy: None,
            notes: vec![],
            revisions: None,
            status: "skipped",
            error: None,
        };
        if preview.target_revision.is_none() || overwrite {
            let result = transfer.checkpoint().and_then(|_| {
                transfer.begin(&preview.path);
                transfer.checkpoint()?;
                copy_one(from, to, &preview, &mut created, &mut item, transfer)
            });
            match result {
                Ok(file) => {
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
                            finish_move(from, to, &preview, &mut item, transfer);
                        }
                    }
                }
                Err(e) if e.kind() == ErrorKind::Interrupted => item.status = "cancelled",
                Err(e) => {
                    item.status = "failed";
                    item.changed = external_change(&e);
                    item.error = Some(describe_error(e));
                }
            }
        }
        results.push(item);
    }
    // The command returns a list. Attach the platform-wide notice only once.
    if let Some(item) = results.iter_mut().find(|r| r.published || r.creating) {
        item.policy = Some(metadata::POLICY);
    }
    created.finish(to, &mut results);
    // Publishing is not move success. Check both files again after folder finalization.
    for (index, expected) in moves {
        let item = &mut results[index];
        if item.status == "failed" {
            continue;
        }
        finish_move(from, to, &expected, item, transfer);
    }
    results
}

fn finish_move(
    from: &Path,
    to: &Path,
    expected: &Preview,
    item: &mut Outcome,
    transfer: &mut Transfer<impl FnMut(Progress)>,
) {
    let result = (|| {
        transfer.checkpoint()?;
        let current = inspect(from, to, &expected.path, None)?;
        let revisions = item.revisions.as_ref().ok_or_else(changed_error)?;
        if current.preview.target != expected.target
            || current.preview.target_revision.as_ref() != Some(&revisions[1])
            || current.preview.source_revision != expected.source_revision
            || !current.preview.parents.starts_with(&expected.parents)
        {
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
