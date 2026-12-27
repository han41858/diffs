use crate::image::platform::{valid_name, volume_root};
use std::{
    fs::{self, File, OpenOptions},
    io,
    os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    },
    path::{Component, Path, PathBuf, Prefix},
    sync::Arc,
};
use windows_sys::Win32::Storage::FileSystem::*;

pub struct Dir(pub File, PathBuf, Vec<Arc<File>>);

fn file_info(f: &File) -> io::Result<BY_HANDLE_FILE_INFORMATION> {
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: file owns the handle and the output struct lives through the call.
    if unsafe { GetFileInformationByHandle(f.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(info)
}

pub(super) fn link_count(f: &File) -> io::Result<u32> {
    Ok(file_info(f)?.nNumberOfLinks)
}

pub fn id(f: &File) -> io::Result<String> {
    let info = file_info(f)?;
    Ok(format!(
        "{}:{}:{}",
        info.dwVolumeSerialNumber, info.nFileIndexHigh, info.nFileIndexLow
    ))
}

pub fn revision(f: &File) -> io::Result<String> {
    revision_from_metadata(f, &f.metadata()?)
}

pub(crate) fn revision_from_metadata(f: &File, m: &fs::Metadata) -> io::Result<String> {
    Ok(format!(
        "{}:{}:{}:{}:{}",
        id(f)?,
        m.file_size(),
        m.creation_time(),
        m.last_write_time(),
        m.file_attributes()
    ))
}

pub fn actual(f: &File, _: &str) -> io::Result<String> {
    let mut buf = vec![0u16; 32768];
    // SAFETY: the writable buffer has the stated capacity, and the handle is live.
    let len = unsafe {
        GetFinalPathNameByHandleW(f.as_raw_handle(), buf.as_mut_ptr(), buf.len() as u32, 0)
    } as usize;
    if len == 0 || len >= buf.len() {
        return Err(io::Error::last_os_error());
    }
    let path = String::from_utf16(&buf[..len]).map_err(io::Error::other)?;
    Ok(path.rsplit('\\').next().unwrap().into())
}

// File identity requires a handle on stable Rust. Do not request content access
// merely to snapshot a directory entry for a later copy.
pub(super) fn compared_revision(path: &Path) -> io::Result<String> {
    let file = OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    revision(&file)
}

pub(super) fn compared_directory(path: &Path) -> io::Result<crate::scan::DirectoryInfo> {
    let dir = checked(path, true, false)?;
    let metadata = dir.metadata()?;
    Ok(crate::scan::DirectoryInfo {
        revision: revision_from_metadata(&dir, &metadata).ok(),
        modified: crate::directory_modified(&metadata),
    })
}

fn checked(path: &Path, dir: bool, writable: bool) -> io::Result<File> {
    let mut options = OpenOptions::new();
    // Pin ancestors without delete sharing. Open the final component itself, never a reparse target.
    options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS);
    if dir {
        options
            .access_mode(FILE_READ_ATTRIBUTES | if writable { FILE_WRITE_ATTRIBUTES } else { 0 })
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE);
    } else {
        options.read(true).write(writable);
    }
    let file = options.open(path)?;
    let m = file.metadata()?;
    if m.file_attributes() & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DEVICE) != 0
        || m.is_dir() != dir
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "정션, 링크 또는 잘못된 파일 형식입니다.",
        ));
    }
    Ok(file)
}

impl Dir {
    pub fn root(path: &Path) -> io::Result<Self> {
        let mut parts = path.components();
        let invalid = || io::Error::other("직접 연결된 로컬 드라이브의 절대 경로만 지원합니다.");
        let Some(Component::Prefix(prefix)) = parts.next() else {
            return Err(invalid());
        };
        let (Prefix::Disk(drive) | Prefix::VerbatimDisk(drive)) = prefix.kind() else {
            return Err(invalid());
        };
        if parts.next() != Some(Component::RootDir) {
            return Err(invalid());
        }
        let volume = volume_root(drive).map_err(|_| invalid())?;
        let root = PathBuf::from(format!(r"\\?\GLOBALROOT{volume}"));
        let mut dir = Self(checked(&root, true, false)?, root, vec![]);
        for part in parts {
            let Component::Normal(name) = part else {
                return Err(invalid());
            };
            let name = name
                .to_str()
                .filter(|s| valid_name(s))
                .ok_or_else(invalid)?;
            dir = dir.child(name, false)?;
        }
        Ok(dir)
    }
    pub fn child(&self, name: &str, create: bool) -> io::Result<Self> {
        let path = self.1.join(name);
        if create {
            fs::create_dir(&path)?;
        }
        let f = checked(&path, true, create)?;
        let mut ancestors = self.2.clone();
        ancestors.push(Arc::new(self.0.try_clone()?));
        Ok(Self(f, path, ancestors))
    }
    pub fn file(&self, name: &str) -> io::Result<File> {
        checked(&self.1.join(name), false, false)
    }
    pub(super) fn writable_file(&self, name: &str) -> io::Result<File> {
        checked(&self.1.join(name), false, true)
    }
    pub fn has_name(&self, _: &str) -> io::Result<bool> {
        // The handle-based `actual` check already tests the stored spelling.
        Ok(true)
    }

    fn check_rename_handle(
        file: &File,
        name: &str,
        directory: bool,
        expected: &str,
    ) -> io::Result<()> {
        let metadata = file.metadata()?;
        if metadata.file_attributes() & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DEVICE) != 0
            || (directory && !metadata.is_dir())
            || (!directory && (!metadata.is_file() || link_count(file)? != 1))
            || actual(file, name)? != name
            || revision(file)? != expected
        {
            return Err(super::changed_error());
        }
        Ok(())
    }

    pub fn check_rename_source(
        &self,
        name: &str,
        directory: bool,
        expected: &str,
    ) -> io::Result<File> {
        let file = checked(&self.1.join(name), directory, false)?;
        Self::check_rename_handle(&file, name, directory, expected)?;
        Ok(file)
    }

    pub fn rename_entry(
        &self,
        name: &str,
        new_name: &str,
        directory: bool,
        expected: &str,
    ) -> io::Result<()> {
        use std::{
            mem::{offset_of, size_of},
            os::windows::ffi::OsStrExt,
            ptr,
        };
        const DELETE_ACCESS: u32 = 0x0001_0000;
        let file = OpenOptions::new()
            .access_mode(DELETE_ACCESS | FILE_READ_ATTRIBUTES)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
            .open(self.1.join(name))?;
        Self::check_rename_handle(&file, name, directory, expected)?;

        let target = self.1.join(new_name);
        let wide: Vec<_> = target.as_os_str().encode_wide().chain(Some(0)).collect();
        let bytes = offset_of!(FILE_RENAME_INFO, FileName) + wide.len() * size_of::<u16>();
        let bytes = bytes.max(size_of::<FILE_RENAME_INFO>());
        let size = u32::try_from(bytes).map_err(io::Error::other)?;
        let mut storage = vec![0usize; bytes.div_ceil(size_of::<usize>())];
        let info = storage.as_mut_ptr().cast::<FILE_RENAME_INFO>();
        // SAFETY: the aligned zeroed buffer fits the header and complete UTF-16
        // name. RootDirectory is NULL and ReplaceIfExists is FALSE. The source
        // handle and pinned destination parent outlive the synchronous call.
        if unsafe {
            (*info).FileNameLength = (size_of::<u16>() * (wide.len() - 1)) as u32;
            ptr::copy_nonoverlapping(
                wide.as_ptr(),
                ptr::addr_of_mut!((*info).FileName).cast::<u16>(),
                wide.len(),
            );
            SetFileInformationByHandle(file.as_raw_handle(), FileRenameInfo, info.cast(), size)
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    pub fn remove_file(&self, name: &str, expected: &str) -> io::Result<()> {
        self.remove(name, expected, false)
    }
    pub fn remove_dir(&self, name: &str, expected: &str) -> io::Result<()> {
        self.remove(name, expected, true)
    }
    fn remove(&self, name: &str, expected: &str, directory: bool) -> io::Result<()> {
        const DELETE_ACCESS: u32 = 0x0001_0000;
        let file = OpenOptions::new()
            .access_mode(DELETE_ACCESS | FILE_READ_ATTRIBUTES)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
            .open(self.1.join(name))?;
        let metadata = file.metadata()?;
        if metadata.file_attributes() & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DEVICE) != 0
            || (if directory {
                !metadata.is_dir()
            } else {
                !metadata.is_file()
            })
            || (if directory {
                id(&file)?
            } else {
                revision(&file)?
            }) != expected
        {
            return Err(super::changed_error());
        }
        let mut disposition = FILE_DISPOSITION_INFO::default();
        disposition.DeleteFile = true as _;
        // SAFETY: the checked handle and the disposition buffer live through the call.
        if unsafe {
            SetFileInformationByHandle(
                file.as_raw_handle(),
                FileDispositionInfo,
                (&disposition as *const FILE_DISPOSITION_INFO).cast(),
                std::mem::size_of_val(&disposition) as u32,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
    pub fn publish(
        &self,
        name: &str,
        replace: bool,
        write: impl FnOnce(&mut File) -> io::Result<()>,
    ) -> io::Result<File> {
        use std::os::windows::ffi::OsStrExt;
        // tempfile::persist resets all attributes to NORMAL before moving.
        let mut tmp = tempfile::Builder::new()
            .prefix(".diffs-")
            .make_in(&self.1, |path| {
                OpenOptions::new()
                    .read(true)
                    .write(true)
                    .create_new(true)
                    .open(path)
            })?;
        let result = write(tmp.as_file_mut()).and_then(|()| {
            if id(tmp.as_file())? != id(&checked(tmp.path(), false, false)?)? {
                return Err(super::changed_error());
            }
            let wide = |p: &Path| {
                p.as_os_str()
                    .encode_wide()
                    .chain(Some(0))
                    .collect::<Vec<_>>()
            };
            let old = wide(tmp.path());
            let new = wide(&self.1.join(name));
            let flags = if replace {
                MOVEFILE_REPLACE_EXISTING
            } else {
                0
            };
            // SAFETY: both paths are NUL terminated, with the parent pinned.
            if unsafe { MoveFileExW(old.as_ptr(), new.as_ptr(), flags) } == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
        if let Err(error) = result {
            // A read-only staging file cannot be deleted by NamedTempFile.
            let _ = set_attributes(tmp.as_file(), FILE_ATTRIBUTE_NORMAL);
            return Err(error);
        }
        tmp.disable_cleanup(true);
        Ok(tmp.into_file())
    }
}

pub(super) fn attributes(source: &fs::Metadata, file: &File) -> io::Result<()> {
    let flags = source.file_attributes()
        & (FILE_ATTRIBUTE_READONLY
            | FILE_ATTRIBUTE_HIDDEN
            | FILE_ATTRIBUTE_SYSTEM
            | FILE_ATTRIBUTE_ARCHIVE);
    set_attributes(
        file,
        if flags == 0 {
            FILE_ATTRIBUTE_NORMAL
        } else {
            flags
        },
    )
}
fn set_attributes(file: &File, flags: u32) -> io::Result<()> {
    let info = FILE_BASIC_INFO {
        FileAttributes: flags,
        ..Default::default()
    };
    // SAFETY: the file handle and correctly sized input buffer outlive this call.
    if unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileBasicInfo,
            (&info as *const FILE_BASIC_INFO).cast(),
            std::mem::size_of_val(&info) as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(test)]
#[test]
fn directory_snapshot_uses_current_handle_even_with_old_listing_metadata() {
    use std::time::{Duration, UNIX_EPOCH};
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("dir");
    fs::create_dir(&path).unwrap();
    let old = fs::metadata(&path).unwrap();
    let stamp = UNIX_EPOCH + Duration::from_secs(1_700_000_000);
    checked(&path, true, true)
        .unwrap()
        .set_modified(stamp)
        .unwrap();
    let snapshot = super::compared_directory(&path, &old);
    assert_eq!(snapshot.modified, Some(1_700_000_000_000));
    assert_eq!(
        snapshot.revision.unwrap(),
        revision(&checked(&path, true, false).unwrap()).unwrap()
    );
}
