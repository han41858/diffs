//! Native file moves never replace a destination, or retry an uncertain rename.
use super::{actual, ancestors, changed_error, id, platform, revision, validate, Dir, Preview};
use crate::scan::ReadRoot;
use std::{
    fs::File,
    io::{self, ErrorKind},
};

struct Location {
    root: Dir,
    parent: Option<Dir>,
}

impl Location {
    fn open(
        root: &ReadRoot,
        key: &str,
        root_id: &str,
        parent_ids: Option<&[String]>,
    ) -> io::Result<Self> {
        validate(&root.path, key)?;
        let root = root.transfer_dir()?;
        if id(&root.0)? != root_id {
            return Err(changed_error());
        }
        let mut here = Self { root, parent: None };
        if let Some((path, _)) = key.rsplit_once('/') {
            for (index, name) in path.split('/').enumerate() {
                let dir = here.parent().child(name, false)?;
                if actual(&dir.0, name)? != name {
                    return Err(changed_error());
                }
                if let Some(ids) = parent_ids {
                    if ids.get(index) != Some(&id(&dir.0)?) {
                        return Err(changed_error());
                    }
                }
                here.parent = Some(dir);
            }
        }
        Ok(here)
    }

    fn parent(&self) -> &Dir {
        self.parent.as_ref().unwrap_or(&self.root)
    }
}

fn vacant(dir: &Dir, name: &str) -> io::Result<()> {
    match dir.file(name) {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
        Ok(_) => Err(changed_error()),
    }
}

pub(super) fn uncertain(error: io::Error) -> io::Error {
    io::Error::new(
        ErrorKind::InvalidData,
        format!("직접 이동 반영 여부 불확실 · 다시 시도하기 전에 양쪽을 새로 고침하세요. {error}"),
    )
}

pub(super) fn run(
    roots: [&ReadRoot; 2],
    expected: &Preview,
    checkpoint: impl Fn() -> io::Result<()>,
) -> io::Result<bool> {
    run_with(
        roots,
        expected,
        &checkpoint,
        |[from, to], file, [old, new]| {
            if !platform::same_move_volume(
                [&from.root, &to.root, from.parent(), to.parent()],
                file,
            )? {
                return Ok(None);
            }
            // Check once more after the filesystem queries, before the mutation.
            checkpoint()?;
            from.parent()
                .move_to(to.parent(), old, new, &expected.source_revision)
        },
    )
}

fn run_with(
    [from, to]: [&ReadRoot; 2],
    expected: &Preview,
    checkpoint: impl Fn() -> io::Result<()>,
    rename: impl FnOnce([&Location; 2], &File, [&str; 2]) -> io::Result<Option<File>>,
) -> io::Result<bool> {
    if expected.target_revision.is_some()
        || expected.parents.len() != 2 + ancestors(&expected.target).count()
    {
        return Ok(false);
    }
    let locate = || {
        let src = Location::open(from, &expected.path, &expected.parents[0], None)?;
        let dest = Location::open(
            to,
            &expected.target,
            &expected.parents[1],
            Some(&expected.parents[2..]),
        )?;
        if id(&src.parent().0)? != expected.source_parent {
            return Err(changed_error());
        }
        Ok([src, dest])
    };
    let [src, dest] = locate()?;
    let old = expected.path.rsplit('/').next().unwrap();
    let new = expected.target.rsplit('/').next().unwrap();
    vacant(dest.parent(), new)?;
    let source = src.parent().file(old)?;
    let before = source.metadata()?;
    let identity = id(&source)?;
    if actual(&source, old)? != old
        || revision(&source)? != expected.source_revision
        || before.len() != expected.size
    {
        return Err(changed_error());
    }
    let Ok(modified) = before.modified() else {
        return Ok(false);
    };
    checkpoint()?;
    let Some(moved) = rename([&src, &dest], &source, [old, new])? else {
        return Ok(false);
    };

    // Do not checkpoint or retry after the rename: cancellation cannot undo it.
    // Reopen both paths (including any SMB mapping), not just the old handles.
    let verify = || {
        let [src, dest] = locate()?;
        vacant(src.parent(), old)?;
        let target = dest.parent().file(new)?;
        let after = target.metadata()?;
        if actual(&target, new)? != new
            || id(&target)? != identity
            || after.len() != before.len()
            || after.modified()? != modified
            || revision(&target)? != revision(&moved)?
        {
            return Err(changed_error());
        }
        Ok(true)
    };
    verify().map_err(uncertain)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::copy::inspect;
    use std::{fs, sync::Arc};

    #[test]
    fn only_an_unmodified_unsupported_attempt_allows_fallback() {
        for scenario in ["unsupported", "lost response", "remapped", "replaced"] {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path().canonicalize().unwrap();
            let (a, b) = (root.join("a"), root.join("b"));
            fs::create_dir(&a).unwrap();
            fs::create_dir(&b).unwrap();
            let (old, new) = (a.join("item"), b.join("item"));
            fs::write(&old, b"source").unwrap();
            let from = ReadRoot::discover(&a).unwrap();
            let mut to = ReadRoot::discover(&b).unwrap();
            let state = Arc::default();
            to.simulated_share = Some(Arc::clone(&state));
            let preview = inspect(&from, &to, "item", None).unwrap().preview;
            let result = run_with(
                [&from, &to],
                &preview,
                || Ok(()),
                |_, source, _| {
                    if scenario == "unsupported" {
                        return Ok(None);
                    }
                    fs::rename(&old, &new)?;
                    match scenario {
                        "lost response" => {
                            return Err(uncertain(ErrorKind::ConnectionReset.into()))
                        }
                        "remapped" => *state.lock().unwrap() = Some(ErrorKind::InvalidData),
                        "replaced" => {
                            fs::rename(&new, b.join("saved"))?;
                            fs::write(&new, b"external")?;
                        }
                        _ => unreachable!(),
                    }
                    source.try_clone().map(Some)
                },
            );
            if scenario == "unsupported" {
                assert!(!result.unwrap());
                assert_eq!(fs::read(&old).unwrap(), b"source");
                assert!(!new.exists());
            } else {
                assert!(result.unwrap_err().to_string().contains("반영 여부 불확실"));
                assert!(!old.exists());
                if scenario == "replaced" {
                    assert_eq!(fs::read(b.join("saved")).unwrap(), b"source");
                    assert_eq!(fs::read(&new).unwrap(), b"external");
                } else {
                    assert_eq!(fs::read(&new).unwrap(), b"source");
                }
            }
        }
    }
}
