use crate::{directory, reparse};
use serde::Serialize;
use std::{
    fs, io,
    path::{Component, Path, PathBuf},
};

#[derive(Serialize)]
struct Entry {
    name: String,
    path: String,
    folder: bool,
}

#[derive(Serialize)]
pub struct Listing {
    path: Option<String>,
    parent: Option<String>,
    entries: Vec<Entry>,
    selected: Option<String>,
}

fn text(path: &Path) -> Result<String, String> {
    path.to_str()
        .map(str::to_owned)
        .ok_or_else(|| "이 경로는 문자로 표시할 수 없습니다.".into())
}

fn inspect(path: &Path) -> Result<(PathBuf, bool), String> {
    if !path.is_absolute() || path.components().any(|part| part == Component::ParentDir) {
        return Err("상위 참조(..)가 없는 절대 경로를 입력하세요.".into());
    }
    #[cfg(windows)]
    {
        use std::path::Prefix;
        if !matches!(
            path.components().next(),
            Some(Component::Prefix(prefix))
                if matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)
                    | Prefix::UNC(..) | Prefix::VerbatimUNC(..))
        ) || path.components().any(|part| {
            matches!(part, Component::Normal(name) if name.to_str().is_some_and(|name|
                name.contains(':') || name.ends_with(['.', ' '])
            ))
        }) {
            return Err("드라이브 또는 네트워크 공유의 일반 경로를 입력하세요.".into());
        }
    }
    let path: PathBuf = path.components().collect();
    // Check from the root so a rejected link is never used to inspect its descendants.
    let parents: Vec<_> = path.ancestors().skip(1).filter(|p| p.is_absolute()).collect();
    for parent in parents.into_iter().rev() {
        if !directory(parent)? {
            return Err(format!("폴더가 아닙니다: {}", parent.display()));
        }
    }
    let folder = directory(&path)?;
    Ok((path, folder))
}

fn read_dir(path: &Path) -> Result<fs::ReadDir, String> {
    fs::read_dir(path).map_err(|err| format!("{}: {err}", path.display()))
}

pub fn source(path: &Path) -> Result<bool, String> {
    let (path, folder) = inspect(path)?;
    if folder {
        read_dir(&path)?
            .next()
            .transpose()
            .map_err(|err| format!("{}: {err}", path.display()))?;
    }
    Ok(folder)
}

pub fn browse(path: &Path) -> Result<Listing, String> {
    let (target, folder) = inspect(path)?;
    let (path, selected) = if folder {
        (target.as_path(), None)
    } else {
        let parent = target
            .parent()
            .filter(|parent| parent.is_absolute())
            .ok_or_else(|| "파일의 상위 폴더를 찾을 수 없습니다.".to_owned())?;
        (parent, Some(text(&target)?))
    };
    let mut entries = Vec::new();
    for entry in read_dir(path)? {
        let entry = entry.map_err(|err| format!("{}: {err}", path.display()))?;
        let metadata = match entry.metadata() {
            Ok(metadata) => metadata,
            Err(err)
                if matches!(
                    err.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::PermissionDenied
                ) =>
            {
                continue;
            }
            Err(err) => return Err(format!("{}: {err}", entry.path().display())),
        };
        if reparse(&metadata) || (!metadata.is_file() && !metadata.is_dir()) {
            continue;
        }
        if let (Ok(name), Ok(path)) = (entry.file_name().into_string(), text(&entry.path())) {
            entries.push(Entry {
                name,
                path,
                folder: metadata.is_dir(),
            });
        }
    }
    entries.sort_by(|a, b| b.folder.cmp(&a.folder).then_with(|| a.name.cmp(&b.name)));
    Ok(Listing {
        path: Some(text(path)?),
        parent: path
            .parent()
            .filter(|parent| parent.is_absolute())
            .map(text)
            .transpose()?,
        entries,
        selected,
    })
}

pub fn locations(home: Option<PathBuf>) -> Listing {
    let mut entries = Vec::new();
    if let Some(path) = home.as_deref().and_then(|path| text(path).ok()) {
        entries.push(Entry {
            name: format!("홈 — {path}"),
            path,
            folder: true,
        });
    }
    for path in roots() {
        if !entries.iter().any(|entry| entry.path == path) {
            entries.push(Entry {
                name: path.clone(),
                path,
                folder: true,
            });
        }
    }
    Listing {
        path: None,
        parent: None,
        entries,
        selected: None,
    }
}

#[cfg(windows)]
fn roots() -> Vec<String> {
    use windows_sys::Win32::Storage::FileSystem::GetLogicalDrives;

    // SAFETY: GetLogicalDrives reads the drive mask and takes no arguments.
    let mask = unsafe { GetLogicalDrives() };
    (0..26)
        .filter(|&index| mask & (1 << index) != 0)
        .map(|index| format!("{}:\\", char::from(b'A' + index)))
        .collect()
}

#[cfg(not(windows))]
fn roots() -> Vec<String> {
    vec!["/".into()]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_one_level_and_checks_the_selected_kind() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let folder = root.join("empty");
        let file = root.join("sample.txt");
        fs::create_dir(&folder).unwrap();
        fs::write(&file, b"sample").unwrap();
        let listing = browse(&root).unwrap();
        assert_eq!(listing.entries.len(), 2);
        assert_eq!(listing.entries[0].name, "empty");
        assert!(listing.entries[0].folder);
        assert!(!listing.entries[1].folder);
        let empty = browse(&folder).unwrap();
        assert!(empty.entries.is_empty());
        assert_eq!(empty.parent, Some(text(&root).unwrap()));
        assert_eq!(browse(&file).unwrap().selected, Some(text(&file).unwrap()));
        assert!(source(&folder).unwrap());
        assert!(!source(&file).unwrap());
        assert!(source(&root.join("missing")).is_err());
        assert!(browse(&root.join("empty/..")).is_err());
        assert!(browse(Path::new("relative")).is_err());
        let volume = root.ancestors().last().unwrap();
        assert!(inspect(volume).unwrap().1);
        let locations = locations(None);
        assert!(locations.path.is_none());
        assert!(!locations.entries.is_empty());
        assert!(locations
            .entries
            .iter()
            .all(|entry| entry.folder && Path::new(&entry.path).is_absolute()));
    }

    #[cfg(unix)]
    #[test]
    fn omits_links_and_rejects_direct_paths_through_them() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let folder = root.join("folder");
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join("sample.txt"), b"sample").unwrap();
        let link = root.join("link");
        std::os::unix::fs::symlink(&folder, &link).unwrap();
        assert_eq!(browse(&root).unwrap().entries.len(), 1);
        assert!(browse(&link.join(".")).is_err());
        assert!(source(&link.join("sample.txt")).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn rejects_unreadable_folders_when_permissions_are_enforced() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let folder = root.join("denied");
        fs::create_dir(&folder).unwrap();
        fs::set_permissions(&folder, fs::Permissions::from_mode(0o000)).unwrap();
        let denied = fs::read_dir(&folder).is_err_and(|e| e.kind() == io::ErrorKind::PermissionDenied);
        let browse_result = browse(&folder);
        let source_result = source(&folder);
        fs::set_permissions(&folder, fs::Permissions::from_mode(0o700)).unwrap();
        if denied {
            assert!(browse_result.is_err());
            assert!(source_result.is_err());
        }
    }
}
