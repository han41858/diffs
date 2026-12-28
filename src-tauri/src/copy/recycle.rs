//! Single-item OS trash adapter. Call only with a comparison snapshot, under
//! the caller's mutation lock. Selection, confirmation and refresh belong to the caller.
use super::{actual, changed_error, directory_revision, invalid, revision, validate, Dir};
use std::{
    fs, io,
    path::{Path, PathBuf},
};

#[cfg(windows)]
mod shell;

pub(super) struct Target<'a> {
    path: PathBuf,
    directory: bool,
    expected: &'a str,
}

impl Target<'_> {
    // Never let the OS recurse over children that were outside the approved set.
    fn check(&self) -> io::Result<()> {
        let parent = self.path.parent().ok_or_else(changed_error)?;
        let name = self
            .path
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(changed_error)?;
        let dir = Dir::root(parent)?;
        let current = if self.directory {
            let child = dir.child(name, false)?;
            if actual(&child.0, name)? != name
                || fs::read_dir(&self.path)?.next().transpose()?.is_some()
            {
                return Err(invalid("폴더가 변경되었거나 비어 있지 않습니다."));
            }
            directory_revision(&child)?
        } else {
            let file = dir.file(name)?;
            if actual(&file, name)? != name {
                return Err(changed_error());
            }
            revision(&file)?
        };
        if current != self.expected {
            return Err(changed_error());
        }
        Ok(())
    }
}

/// Read-only, conservative eligibility check for mirror deletion candidates.
/// This does not reserve a trash operation or guarantee that a later one succeeds.
#[cfg(any(target_os = "macos", windows))]
pub fn preview_available(roots: [&Path; 2], target: usize, paths: &[(String, bool)]) -> bool {
    fn check(roots: [&Path; 2], target: usize, paths: &[(String, bool)]) -> io::Result<bool> {
        let Some(root) = roots.get(target).copied() else {
            return Ok(false);
        };
        if paths.is_empty() {
            return Ok(false);
        }
        let dirs = [Dir::root(roots[0])?, Dir::root(roots[1])?];
        #[cfg(target_os = "macos")]
        if dirs
            .iter()
            .any(|dir| !super::platform::local_move_fs(&dir.0))
        {
            return Ok(false);
        }
        for i in 0..2 {
            let other = super::id(&dirs[1 - i].0)?;
            for ancestor in roots[i].ancestors().filter(|path| path.is_absolute()) {
                if super::id(&Dir::root(ancestor)?.0)? == other {
                    return Ok(false);
                }
            }
        }
        let mut checked = std::collections::HashSet::new();
        #[cfg(target_os = "macos")]
        let device = {
            use std::os::unix::fs::MetadataExt;
            dirs[target].0.metadata()?.dev()
        };
        for (key, directory) in paths {
            validate(root, key)?;
            let relative = Path::new(key);
            let dir = if *directory {
                relative
            } else {
                relative.parent().unwrap_or_else(|| Path::new(""))
            };
            if checked.insert(dir) {
                let dir = Dir::root(&root.join(dir))?;
                #[cfg(target_os = "macos")]
                {
                    use std::os::unix::fs::MetadataExt;
                    if dir.0.metadata()?.dev() != device || !super::platform::local_move_fs(&dir.0)
                    {
                        return Ok(false);
                    }
                }
                #[cfg(windows)]
                let _ = dir;
            }
        }
        Ok(volume_trash_available(root))
    }
    check(roots, target, paths).unwrap_or(false)
}

#[cfg(target_os = "macos")]
fn volume_trash_available(root: &Path) -> bool {
    use objc2_foundation::{
        NSFileManager, NSSearchPathDirectory, NSSearchPathDomainMask, NSString, NSURL,
    };
    let Some(path) = root.to_str() else {
        return false;
    };
    let url = NSURL::fileURLWithPath_isDirectory(&NSString::from_str(path), true);
    NSFileManager::defaultManager()
        .URLForDirectory_inDomain_appropriateForURL_create_error(
            NSSearchPathDirectory::TrashDirectory,
            NSSearchPathDomainMask::UserDomainMask,
            Some(&url),
            false,
        )
        .is_ok()
}

#[cfg(windows)]
fn volume_trash_available(root: &Path) -> bool {
    use std::path::{Component, Prefix};
    let Some(Component::Prefix(prefix)) = root.components().next() else {
        return false;
    };
    let (Prefix::Disk(drive) | Prefix::VerbatimDisk(drive)) = prefix.kind() else {
        return false;
    };
    shell::volume_trash_available(drive)
}

#[cfg(not(any(target_os = "macos", windows)))]
pub fn preview_available(_: [&Path; 2], _: usize, _: &[(String, bool)]) -> bool {
    false
}

/// Move one verified file or empty directory to the OS trash. Never retry a
/// failure with an ordinary delete. The expected revision must come from Rust.
pub fn send(root: &Path, key: &str, directory: bool, expected: &str) -> io::Result<()> {
    checked_send(root, key, directory, expected, platform_send)
}

pub(super) fn checked_send(
    root: &Path,
    key: &str,
    directory: bool,
    expected: &str,
    backend: impl FnOnce(&Target<'_>) -> io::Result<()>,
) -> io::Result<()> {
    validate(root, key)?;
    let target = Target {
        path: root.join(key),
        directory,
        expected,
    };
    target.check()?;
    backend(&target)
}

#[cfg(not(any(target_os = "macos", windows)))]
fn platform_send(_: &Target<'_>) -> io::Result<()> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "이 환경에서는 휴지통을 지원하지 않습니다.",
    ))
}

#[cfg(target_os = "macos")]
fn platform_send(target: &Target<'_>) -> io::Result<()> {
    use objc2_foundation::{NSFileManager, NSString, NSURL};
    let path = target.path.to_str().ok_or_else(changed_error)?;
    let url = NSURL::fileURLWithPath_isDirectory(&NSString::from_str(path), target.directory);
    NSFileManager::defaultManager()
        .trashItemAtURL_resultingItemURL_error(&url, None)
        .map_err(|e| io::Error::other(e.to_string()))
}

#[cfg(windows)]
fn platform_send(target: &Target<'_>) -> io::Result<()> {
    shell::send(target)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn rejects_changed_files_and_propagates_backend_failure() -> io::Result<()> {
        let tmp = tempdir()?;
        let root = tmp.path().canonicalize()?;
        let path = root.join("example.txt");
        fs::write(&path, b"original")?;
        let before = revision(&Dir::root(&root)?.file("example.txt")?)?;
        for kind in [io::ErrorKind::PermissionDenied, io::ErrorKind::Unsupported] {
            let result = checked_send(&root, "example.txt", false, &before, |target| {
                assert_eq!(target.path, path);
                Err(kind.into())
            });
            assert_eq!(result.unwrap_err().kind(), kind);
            assert_eq!(fs::read(&path)?, b"original");
        }
        fs::write(&path, b"external change")?;
        for key in ["example.txt", "../example.txt", "./example.txt", ""] {
            assert!(checked_send(&root, key, false, &before, |_| panic!("unsafe target")).is_err());
        }
        assert_eq!(fs::read(&path)?, b"external change");
        Ok(())
    }

    #[test]
    fn only_empty_directory_reaches_mock_trash() -> io::Result<()> {
        let tmp = tempdir()?;
        let root = tmp.path().canonicalize()?;
        let folder = root.join("folder");
        fs::create_dir(&folder)?;
        let revision_now = || directory_revision(&Dir::root(&folder)?);
        let empty = revision_now()?;
        let file = folder.join("excluded");
        fs::write(&file, b"keep")?;
        for expected in [empty, revision_now()?] {
            assert!(checked_send(&root, "folder", true, &expected, |_| panic!(
                "nonempty folder"
            ))
            .is_err());
        }
        fs::rename(&file, root.join("kept"))?;
        checked_send(&root, "folder", true, &revision_now()?, |target| {
            fs::rename(&target.path, root.join("mock-trash"))
        })?;
        assert!(root.join("mock-trash").is_dir());
        assert_eq!(fs::read(root.join("kept"))?, b"keep");
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn rejects_links_even_with_matching_revision() -> io::Result<()> {
        use std::os::unix::fs::symlink;
        let tmp = tempdir()?;
        let root = tmp.path().canonicalize()?;
        let file = root.join("original");
        fs::write(&file, b"keep")?;
        let rev = revision(&Dir::root(&root)?.file("original")?)?;
        symlink(&file, root.join("alias"))?;
        symlink(&root, root.join("parent"))?;
        for key in ["alias", "parent/original"] {
            assert!(checked_send(&root, key, false, &rev, |_| panic!("link")).is_err());
        }
        assert_eq!(fs::read(file)?, b"keep");
        Ok(())
    }
}
