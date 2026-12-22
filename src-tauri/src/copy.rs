//! A preview describes one filesystem snapshot. No file is opened for writing until
//! execution; only a completed sibling temporary file can replace the destination.
use crate::transfer::{Progress, Transfer};
use serde::Serialize;
mod session;
pub use session::{Confirmation, Copies};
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
use platform::{actual, id, Dir};

#[derive(Debug, PartialEq)]
struct Preview {
    pub path: String,
    pub target: String,
    size: u64,
    #[cfg(unix)]
    mode: rustix::fs::Mode,
    pub source_revision: String,
    pub target_revision: Option<String>,
    parents: Vec<String>,
}

struct Request {
    pub preview: Preview,
    pub overwrite: bool,
}
#[derive(Serialize, Debug)]
pub struct Outcome {
    pub path: String,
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

fn revision(file: &File) -> io::Result<String> {
    let m = file.metadata()?;
    if !m.is_file() {
        return Err(invalid("일반 파일만 복사할 수 있습니다."));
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

fn inspect(from: &Path, to: &Path, key: &str, create: bool) -> io::Result<Inspection> {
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
            match dir.child(part, create) {
                Ok(next) => {
                    parents.push(id(&next.0)?);
                    target.push(actual(&next.0, part)?);
                    dest = Some(next);
                    continue;
                }
                Err(e) if !create && e.kind() == ErrorKind::NotFound => {}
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
    #[cfg(unix)]
    let mode = platform::ordinary_mode(existing.as_ref().unwrap_or(&source))?;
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
            #[cfg(unix)]
            mode,
            source_revision,
            target_revision,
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

fn prepare(from: &Path, to: &Path, path: &str) -> Result<Preview, String> {
    inspect(from, to, path, false)
        .map(|s| s.preview)
        .map_err(|e| {
            format!(
                "경로와 파일 상태를 확인하세요. 링크·정션은 허용하지 않습니다. {}",
                describe_error(e)
            )
        })
}

fn copy_one(
    from: &Path,
    to: &Path,
    expected: &Preview,
    transfer: &mut Transfer<impl FnMut(Progress)>,
) -> io::Result<()> {
    let key = &expected.path;
    let changed =
        || invalid("확인 이후 원본 또는 대상이 변경되었습니다. 새로 고침 후 다시 선택하세요.");
    let mut current = inspect(from, to, key, false)?;
    // Earlier items in this batch may have created previously missing directories.
    let matches = |p: &Preview| {
        p.parents.starts_with(&expected.parents)
            && p.source_revision == expected.source_revision
            && p.target_revision == expected.target_revision
            && p.target == expected.target
    };
    if !matches(&current.preview) {
        return Err(changed());
    }
    if current.destination.is_none() {
        current = inspect(from, to, key, true)?;
        if !matches(&current.preview) {
            return Err(changed());
        }
    }
    let Inspection {
        preview,
        source,
        destination,
    } = current;
    let size = expected.size;
    let name = expected.target.rsplit('/').next().unwrap();
    destination
        .ok_or_else(changed)?
        .publish(name, &preview, |temp| {
            transfer.write(key, &source, &mut *temp, size)?;
            temp.sync_all()?;
            transfer.checkpoint()?;
            if revision(&source)? != expected.source_revision
                || inspect(from, to, key, false)?.preview != preview
            {
                return Err(changed());
            }
            Ok(())
        })
}

fn execute(
    from: &Path,
    to: &Path,
    items: Vec<Request>,
    transfer: &mut Transfer<impl FnMut(Progress)>,
) -> Vec<Outcome> {
    items
        .into_iter()
        .map(|Request { preview, overwrite }| {
            let (status, error) = if preview.target_revision.is_some() && !overwrite {
                ("skipped", None)
            } else {
                match transfer
                    .checkpoint()
                    .and_then(|_| copy_one(from, to, &preview, transfer))
                {
                    Ok(()) => {
                        transfer.commit(&preview.path, preview.size);
                        ("copied", None)
                    }
                    Err(e) if e.kind() == ErrorKind::Interrupted => ("cancelled", None),
                    Err(e) => ("failed", Some(describe_error(e))),
                }
            };
            Outcome {
                path: preview.path,
                status,
                error,
            }
        })
        .collect()
}
