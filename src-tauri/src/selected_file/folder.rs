//! Read-only share traversal. The walker is independent of the Windows calls.
use crate::{
    scan::{DirectoryInfo, Discovery, ScanScope},
    Info,
};
use std::{
    collections::{BTreeMap, BTreeSet},
    io,
};

#[derive(Default)]
pub(crate) struct ShareInventory {
    pub(crate) files: BTreeMap<String, Info>,
    pub(crate) dirs: BTreeMap<String, DirectoryInfo>,
    pub(crate) omitted: BTreeSet<String>,
}

type Visit<'a> = dyn FnMut(&str, bool) -> Result<(), String> + 'a;

trait ShareTree {
    type Handle;

    fn list(&self, dir: &Self::Handle, visit: &mut Visit<'_>) -> Result<(), String>;
    fn open(
        &self,
        parent: &Self::Handle,
        name: &str,
        directory: bool,
        key: &str,
    ) -> Result<Self::Handle, String>;
    fn directory(&self, dir: &Self::Handle) -> Result<DirectoryInfo, String>;
    fn file(&self, file: &Self::Handle) -> Result<Info, String>;
}

fn walk<T: ShareTree>(
    tree: &T,
    root: &T::Handle,
    checkpoint: &impl Fn() -> io::Result<()>,
    mut report: Option<&mut Discovery<'_>>,
    scope: &ScanScope,
) -> Result<ShareInventory, String> {
    fn recurse<T: ShareTree>(
        tree: &T,
        dir: &T::Handle,
        prefix: &str,
        inventory: &mut ShareInventory,
        checkpoint: &impl Fn() -> io::Result<()>,
        report: &mut Option<&mut Discovery<'_>>,
        scope: &ScanScope,
    ) -> Result<(), String> {
        checkpoint().map_err(|e| e.to_string())?;
        if prefix.bytes().filter(|&byte| byte == b'/').count() >= 256 {
            return Err("공유 폴더의 중첩 깊이가 지원 범위를 넘었습니다.".into());
        }
        let before = tree.directory(dir)?;
        if !prefix.is_empty() {
            if let Some(report) = report.as_deref_mut() {
                report(inventory.files.len(), prefix, Some(true));
                checkpoint().map_err(|e| e.to_string())?;
            }
        }
        tree.list(dir, &mut |name, directory| {
            checkpoint().map_err(|e| e.to_string())?;
            if matches!(name, "." | "..") {
                return Ok(());
            }
            if !super::path::valid_name(name) {
                return Err(super::path::Error::Invalid.message().into());
            }
            let key = if prefix.is_empty() {
                name.to_string()
            } else {
                format!("{prefix}/{name}")
            };
            if inventory.files.contains_key(&key)
                || inventory.dirs.contains_key(&key)
                || inventory.omitted.contains(&key)
            {
                return Err("탐색 중 공유 폴더 목록이 변경되었습니다.".into());
            }
            if scope.excludes(&key) {
                inventory.omitted.insert(key);
                return Ok(());
            }
            let child = tree.open(dir, name, directory, &key)?;
            if directory {
                recurse(tree, &child, &key, inventory, checkpoint, report, scope)?;
            } else {
                let info = tree.file(&child)?;
                if let Some(report) = report.as_deref_mut() {
                    report(inventory.files.len() + 1, &key, Some(false));
                }
                inventory.files.insert(key, info);
            }
            Ok(())
        })?;
        checkpoint().map_err(|e| e.to_string())?;
        let after = tree.directory(dir)?;
        if before != after {
            return Err("탐색 중 공유 폴더가 변경되었습니다. 새로 고침하세요.".into());
        }
        if !prefix.is_empty() {
            inventory.dirs.insert(prefix.into(), after);
        }
        Ok(())
    }

    let mut inventory = ShareInventory::default();
    recurse(
        tree,
        root,
        "",
        &mut inventory,
        checkpoint,
        &mut report,
        scope,
    )?;
    Ok(inventory)
}

#[cfg(windows)]
mod platform {
    use super::*;
    use crate::{
        copy::{read_identity, read_revision},
        selected_file::{
            path::{valid_name, Error, SharePath},
            windows::{open_checked, pin_folder, query},
        },
    };
    use std::{fs::File, os::windows::io::AsRawHandle, path::Path};
    use windows_sys::Win32::Storage::FileSystem::{
        FileFullDirectoryInfo, GetFileInformationByHandleEx, FILE_ATTRIBUTE_DIRECTORY,
    };

    fn message(error: io::Error) -> String {
        Error::from_io(error).message().into()
    }

    #[derive(Clone)]
    pub(crate) struct ShareFolder {
        share: SharePath,
        identity: String,
        original: std::sync::Arc<File>,
    }

    impl ShareFolder {
        pub(crate) fn discover(root: &Path) -> Result<Option<Self>, String> {
            let raw = root.to_str().ok_or(Error::Invalid.message())?;
            let Some(share) = SharePath::classify_folder(raw, query).map_err(Error::message)?
            else {
                return Ok(None);
            };
            let chain = pin_folder(&share, false).map_err(Error::message)?;
            let identity = read_identity(chain.last().unwrap()).map_err(message)?;
            Ok(Some(Self {
                share,
                identity,
                original: std::sync::Arc::new(chain.into_iter().last().unwrap()),
            }))
        }

        fn root(&self, list: bool) -> Result<Vec<File>, String> {
            let chain = pin_folder(&self.share, list).map_err(Error::message)?;
            if read_identity(chain.last().unwrap()).map_err(message)? != self.identity {
                return Err(Error::Changed.message().into());
            }
            Ok(chain)
        }

        pub(crate) fn check_child(file: &File, physical: &str, directory: bool) -> io::Result<()> {
            use crate::selected_file::{path::verify_physical, windows::physical_name};
            physical_name(file)
                .and_then(|actual| verify_physical(&actual, physical, directory))
                .map_err(|e| io::Error::other(e.message()))
        }

        pub(crate) fn transfer_root(&self) -> io::Result<(Vec<File>, String)> {
            // A fresh connection with the same path must not silently replace
            // a disconnected session handle.
            if read_identity(&self.original)? != self.identity {
                return Err(io::Error::other(Error::Changed.message()));
            }
            Self::check_child(&self.original, &self.share.physical(), true)?;
            Ok((
                self.root(false).map_err(io::Error::other)?,
                self.share.physical(),
            ))
        }

        pub(crate) fn verify(&self) -> Result<(), String> {
            self.root(false).map(drop)
        }

        pub(crate) fn scan(
            &self,
            checkpoint: &impl Fn() -> io::Result<()>,
            report: Option<&mut Discovery<'_>>,
            scope: &ScanScope,
        ) -> Result<ShareInventory, String> {
            let chain = self.root(true)?;
            let tree = NativeTree(self.share.physical());
            let result = walk(&tree, chain.last().unwrap(), checkpoint, report, scope);
            checkpoint().map_err(|e| e.to_string())?;
            let inventory = result?;
            self.verify()?;
            Ok(inventory)
        }

        pub(crate) fn open_file(&self, key: &str) -> Result<File, String> {
            if !key.split('/').all(valid_name) {
                return Err(Error::Invalid.message().into());
            }
            self.share
                .while_current(query, || {
                    let mut chain = self.root(false)?;
                    let mut physical = self.share.physical();
                    let mut parts = key.split('/').peekable();
                    while let Some(name) = parts.next() {
                        physical.push('\\');
                        physical.push_str(name);
                        let file = open_checked(
                            chain.last(),
                            name,
                            parts.peek().is_some(),
                            &physical,
                            false,
                            false,
                        )
                        .map_err(Error::message)?;
                        chain.push(file);
                    }
                    Ok(chain.pop().unwrap())
                })
                .map_err(Error::message)?
        }
    }

    struct NativeTree(String);

    impl ShareTree for NativeTree {
        type Handle = File;

        fn list(&self, dir: &File, visit: &mut Visit<'_>) -> Result<(), String> {
            // FILE_FULL_DIR_INFO has an aligned header followed by a counted UTF-16 name.
            const HEADER: usize = 68;
            let invalid = || Error::Invalid.message().to_string();
            let mut buffer = vec![0u64; 8192];
            let capacity = buffer.len() * size_of::<u64>();
            loop {
                // SAFETY: the directory handle is live and the buffer is aligned and writable.
                let result = unsafe {
                    GetFileInformationByHandleEx(
                        dir.as_raw_handle(),
                        FileFullDirectoryInfo,
                        buffer.as_mut_ptr().cast(),
                        capacity as u32,
                    )
                };
                if result == 0 {
                    let error = io::Error::last_os_error();
                    return if error.raw_os_error() == Some(18) {
                        Ok(()) // ERROR_NO_MORE_FILES is the only successful end of enumeration.
                    } else {
                        Err(message(error))
                    };
                }
                // SAFETY: the allocation is initialized and remains borrowed for this batch.
                let mut bytes =
                    unsafe { std::slice::from_raw_parts(buffer.as_ptr().cast::<u8>(), capacity) };
                loop {
                    let field = |offset| -> Result<usize, String> {
                        let data = bytes.get(offset..offset + 4).ok_or_else(invalid)?;
                        Ok(u32::from_le_bytes(data.try_into().unwrap()) as usize)
                    };
                    let next = field(0)?;
                    let attributes = field(56)? as u32;
                    let length = field(60)?;
                    let end = HEADER.checked_add(length).ok_or_else(invalid)?;
                    if length == 0
                        || length % 2 != 0
                        || (next != 0 && (next < end || next >= bytes.len()))
                    {
                        return Err(invalid());
                    }
                    let name = bytes.get(HEADER..end).ok_or_else(invalid)?;
                    let units: Vec<_> = name
                        .chunks_exact(2)
                        .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                        .collect();
                    let name = String::from_utf16(&units).map_err(|_| invalid())?;
                    visit(&name, attributes & FILE_ATTRIBUTE_DIRECTORY != 0)?;
                    if next == 0 {
                        break;
                    }
                    bytes = &bytes[next..];
                }
            }
        }

        fn open(
            &self,
            parent: &File,
            name: &str,
            directory: bool,
            key: &str,
        ) -> Result<File, String> {
            let physical = format!("{}\\{}", self.0, key.replace('/', "\\"));
            open_checked(Some(parent), name, directory, &physical, directory, false)
                .map_err(|error| error.message().into())
        }

        fn directory(&self, dir: &File) -> Result<DirectoryInfo, String> {
            let metadata = dir.metadata().map_err(message)?;
            Ok(DirectoryInfo {
                revision: Some(read_revision(dir, &metadata).map_err(message)?),
                modified: crate::directory_modified(&metadata),
            })
        }

        fn file(&self, file: &File) -> Result<Info, String> {
            let metadata = file.metadata().map_err(message)?;
            crate::file_info(
                &metadata,
                Some(read_revision(file, &metadata).map_err(message)?),
            )
        }
    }
}

#[cfg(windows)]
pub(crate) use platform::ShareFolder;

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    struct Synthetic {
        fail: bool,
        time: i64,
        root_reads: Cell<u8>,
        nested_listed: Cell<bool>,
        changed: bool,
    }

    impl ShareTree for Synthetic {
        type Handle = String;

        fn list(&self, dir: &String, visit: &mut Visit<'_>) -> Result<(), String> {
            match dir.as_str() {
                "" => visit("nested", true),
                "nested" => {
                    self.nested_listed.set(true);
                    visit("empty", true)?;
                    if self.fail {
                        return Err("연결 끊김".into());
                    }
                    visit("file.txt", false)
                }
                "nested/empty" => Ok(()),
                _ => unreachable!(),
            }
        }

        fn open(&self, parent: &String, name: &str, _: bool, key: &str) -> Result<String, String> {
            assert_eq!(
                key.rsplit_once('/').map_or(("", key), |parts| parts),
                (parent.as_str(), name)
            );
            Ok(key.into())
        }

        fn directory(&self, dir: &String) -> Result<DirectoryInfo, String> {
            if dir.is_empty() {
                self.root_reads.set(self.root_reads.get() + 1);
            }
            let modified = self.time + i64::from(self.changed && self.root_reads.get() > 1);
            Ok(DirectoryInfo {
                revision: Some(modified.to_string()),
                modified: Some(modified),
            })
        }

        fn file(&self, _: &String) -> Result<Info, String> {
            Ok(Info {
                size: 3,
                modified: 1000,
                revision: Some("file".into()),
            })
        }
    }

    #[test]
    fn share_walk_keeps_nested_empty_folders_and_rejects_partial_results() {
        let root = String::new();
        let tree = |time, fail, changed| Synthetic {
            fail,
            time,
            root_reads: Cell::new(0),
            nested_listed: Cell::new(false),
            changed,
        };
        let full = ScanScope::default();
        let scan =
            |time, fail, changed| walk(&tree(time, fail, changed), &root, &|| Ok(()), None, &full);
        let share = tree(1000, false, false);
        let mut entries = Vec::new();
        let first = walk(
            &share,
            &root,
            &|| Ok(()),
            Some(&mut |count, path, directory| {
                if entries.is_empty() {
                    assert!(!share.nested_listed.get());
                }
                entries.push((count, path.to_owned(), directory));
            }),
            &full,
        )
        .unwrap();
        assert_eq!(
            entries,
            [
                (0, "nested".into(), Some(true)),
                (0, "nested/empty".into(), Some(true)),
                (1, "nested/file.txt".into(), Some(false)),
            ]
        );
        let unreported = scan(1000, false, false).unwrap();
        assert_eq!(first.dirs, unreported.dirs);
        assert_eq!(
            first.files.keys().collect::<Vec<_>>(),
            unreported.files.keys().collect::<Vec<_>>()
        );
        assert_eq!(first.dirs["nested/empty"].modified, Some(1000));
        assert_eq!(first.files["nested/file.txt"].size, 3);
        let refreshed = scan(2000, false, false).unwrap();
        assert_eq!(refreshed.dirs["nested/empty"].modified, Some(2000));
        assert_eq!(scan(2000, true, false).err().as_deref(), Some("연결 끊김"));
        assert!(scan(2000, false, true).is_err());

        let share = tree(1000, false, false);
        let cancelled = Cell::new(false);
        let result = walk(
            &share,
            &root,
            &|| {
                if cancelled.get() {
                    Err(io::Error::other("합성 취소"))
                } else {
                    Ok(())
                }
            },
            Some(&mut |count, path, directory| {
                assert_eq!((count, path, directory), (0, "nested", Some(true)));
                cancelled.set(true);
            }),
            &full,
        );
        assert_eq!(result.err().as_deref(), Some("합성 취소"));
        assert!(!share.nested_listed.get());

        struct RootOnly;
        impl ShareTree for RootOnly {
            type Handle = ();

            fn list(&self, _: &(), visit: &mut Visit<'_>) -> Result<(), String> {
                visit("nested", true)
            }

            fn open(&self, _: &(), _: &str, _: bool, _: &str) -> Result<(), String> {
                panic!("excluded subtree must not be opened")
            }

            fn directory(&self, _: &()) -> Result<DirectoryInfo, String> {
                Ok(DirectoryInfo {
                    revision: None,
                    modified: None,
                })
            }

            fn file(&self, _: &()) -> Result<Info, String> {
                panic!("excluded subtree must not contribute file metadata")
            }
        }
        let scope = ScanScope::new(vec!["nested".into(), "missing".into()]).unwrap();
        let limited = walk(&RootOnly, &(), &|| Ok(()), None, &scope).unwrap();
        assert_eq!(limited.omitted, BTreeSet::from(["nested".to_owned()]));
        assert!(limited.dirs.is_empty());
        assert!(limited.files.is_empty());
    }
}
