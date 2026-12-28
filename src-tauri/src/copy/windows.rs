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

use crate::{
    image::platform::{open_relative, Access},
    selected_file::folder::ShareFolder,
};

pub struct Dir(pub File, PathBuf, Vec<Arc<File>>, Option<String>);

pub(super) fn check_disjoint(dirs: &[Dir; 2]) -> io::Result<()> {
    for (a, b) in [(&dirs[0], &dirs[1]), (&dirs[1], &dirs[0])] {
        let root = id(&a.0)?;
        for ancestor in b.2.iter().map(Arc::as_ref).chain([&b.0]) {
            if id(ancestor)? == root {
                return Err(io::Error::other(
                    "같거나 포함 관계인 폴더 사이에는 전송할 수 없습니다.",
                ));
            }
        }
    }
    Ok(())
}

fn reliable_id(file: &File) -> io::Result<()> {
    let info = file_info(file)?;
    if info.nFileIndexHigh == 0 && info.nFileIndexLow == 0 {
        return Err(super::changed_error());
    }
    Ok(())
}

fn file_info(f: &File) -> io::Result<BY_HANDLE_FILE_INFORMATION> {
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: file owns the handle and the output struct lives through the call.
    if unsafe { GetFileInformationByHandle(f.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(info)
}

fn local_move_volume(dir: &Dir) -> Option<&str> {
    let path = dir.1.to_str()?;
    let device = path.strip_prefix(r"\\?\GLOBALROOT\Device\HarddiskVolume")?;
    let volume = device.split('\\').next()?;
    (!volume.is_empty() && volume.bytes().all(|b| b.is_ascii_digit())).then_some(volume)
}

fn authority(path: &str) -> &str {
    // Dir::share and its children carry the checked physical server and share.
    path.match_indices('\\')
        .nth(1)
        .map_or(path, |(end, _)| &path[..end])
}

fn smb_move_handle(file: &File) -> bool {
    let mut info = FILE_REMOTE_PROTOCOL_INFO::default();
    // SAFETY: the handle and writable output buffer are live through the call.
    let ok = unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FileRemoteProtocolInfo,
            (&mut info as *mut FILE_REMOTE_PROTOCOL_INFO).cast(),
            std::mem::size_of::<FILE_REMOTE_PROTOCOL_INFO>() as u32,
        )
    };
    const LANMAN: u32 = 0x0002_0000;
    const OFFLINE: u32 = 0x0000_0002;
    ok != 0
        && info.Protocol == LANMAN
        && matches!(info.ProtocolMajorVersion, 2 | 3)
        && info.Flags & OFFLINE == 0
}

pub(super) fn same_move_volume(dirs: [&Dir; 4], source: &File) -> io::Result<bool> {
    let [from, to, _, _] = dirs;
    let file = file_info(source)?;
    if file.nNumberOfLinks != 1
        || (file.nFileIndexHigh == 0 && file.nFileIndexLow == 0)
        || file.dwVolumeSerialNumber == 0
    {
        return Ok(false);
    }
    for dir in dirs {
        if file_info(&dir.0)?.dwVolumeSerialNumber != file.dwVolumeSerialNumber {
            return Ok(false);
        }
    }
    match (&from.3, &to.3) {
        (None, None) => Ok(local_move_volume(from).is_some_and(|volume| {
            dirs.iter()
                .all(|dir| local_move_volume(dir) == Some(volume))
        })),
        (Some(a), Some(b)) if authority(a).eq_ignore_ascii_case(authority(b)) => {
            // A matching serial alone does not identify a share or its connection.
            let share_root = |dir: &Dir| id(dir.2.first().map_or(&dir.0, Arc::as_ref));
            Ok(share_root(from)? == share_root(to)?
                && dirs.iter().all(|dir| smb_move_handle(&dir.0))
                && smb_move_handle(source))
        }
        _ => Ok(false),
    }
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
        let mut dir = Self(checked(&root, true, false)?, root, vec![], None);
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
    pub(super) fn share(share: &ShareFolder) -> io::Result<Self> {
        let (mut chain, physical) = share.transfer_root()?;
        for dir in &chain {
            reliable_id(dir)?;
        }
        let root = chain.pop().ok_or_else(super::changed_error)?;
        Ok(Self(
            root,
            PathBuf::new(),
            chain.into_iter().map(Arc::new).collect(),
            Some(physical),
        ))
    }

    fn relative(&self, name: &str, directory: bool, mode: Access) -> io::Result<File> {
        let physical = self.3.as_ref().ok_or_else(super::changed_error)?;
        if !valid_name(name) {
            return Err(super::changed_error());
        }
        let file = open_relative(Some(&self.0), name, directory, !directory, false, mode)?;
        let checked = ShareFolder::check_child(&file, &format!(r"{physical}\{name}"), directory)
            .and_then(|_| reliable_id(&file));
        if let Err(error) = checked {
            if mode == Access::Create && !directory && Self::dispose(&file).is_err() {
                return Err(io::Error::other(format!(
                    "{error} · 공유 임시 파일 정리 확인 불가"
                )));
            }
            return Err(error);
        }
        Ok(file)
    }

    pub fn child(&self, name: &str, create: bool) -> io::Result<Self> {
        if let Some(physical) = &self.3 {
            let f = self.relative(
                name,
                true,
                if create { Access::Create } else { Access::Read },
            )?;
            let mut ancestors = self.2.clone();
            ancestors.push(Arc::new(self.0.try_clone()?));
            return Ok(Self(
                f,
                PathBuf::new(),
                ancestors,
                Some(format!(r"{physical}\{name}")),
            ));
        }
        let path = self.1.join(name);
        if create {
            fs::create_dir(&path)?;
        }
        let f = checked(&path, true, create)?;
        let mut ancestors = self.2.clone();
        ancestors.push(Arc::new(self.0.try_clone()?));
        Ok(Self(f, path, ancestors, None))
    }
    pub fn file(&self, name: &str) -> io::Result<File> {
        if self.3.is_some() {
            return self.relative(name, false, Access::Read);
        }
        checked(&self.1.join(name), false, false)
    }
    pub(super) fn verified_target(&self, name: &str) -> io::Result<File> {
        if self.3.is_some() {
            return self.relative(name, false, Access::Verify);
        }
        let file = OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(self.1.join(name))?;
        if file.metadata()?.file_attributes()
            & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DEVICE)
            != 0
        {
            return Err(super::changed_error());
        }
        Ok(file)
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
        let file = if self.3.is_some() {
            self.relative(name, directory, Access::Read)?
        } else {
            checked(&self.1.join(name), directory, false)?
        };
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
        if self.3.is_some() {
            let file = self.relative(name, directory, Access::Remove)?;
            Self::check_rename_handle(&file, name, directory, expected)?;
            return rename_sibling(&file, new_name, false);
        }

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

    pub(super) fn move_to(
        &self,
        destination: &Self,
        name: &str,
        new_name: &str,
        expected: &str,
    ) -> io::Result<Option<File>> {
        let file = if self.3.is_some() {
            self.relative(name, false, Access::Rename)?
        } else {
            self.remove_handle(name, false)?
        };
        Self::check_rename_handle(&file, name, false, expected)?;
        // No drive letter, replace flag, or copy-on-cross-volume behavior.
        // Both the verified source handle and the destination parent stay open.
        match rename_relative(&file, Some(&destination.0), new_name, false) {
            Ok(true) => Ok(Some(file)),
            Ok(false) => Ok(None),
            Err(error) => Err(super::direct::uncertain(error)),
        }
    }

    pub fn remove_file(&self, name: &str, expected: &str) -> io::Result<()> {
        self.remove(name, expected, false)
    }
    pub fn remove_dir(&self, name: &str, expected: &str) -> io::Result<()> {
        self.remove(name, expected, true)
    }
    pub(super) fn check_create_access(&self, directory: bool) -> io::Result<()> {
        use std::os::windows::io::FromRawHandle;
        use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;

        let access = if directory {
            FILE_ADD_SUBDIRECTORY
        } else {
            FILE_ADD_FILE
        };
        // Local directories are already pinned from the volume down. Request
        // just the needed permission on the physical path and verify that we
        // got the same directory. Do not create a probe file or follow links.
        if self.3.is_none() {
            let directory = OpenOptions::new()
                .access_mode(access | FILE_READ_ATTRIBUTES)
                .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
                .open(&self.1)?;
            if id(&directory)? != id(&self.0)? {
                return Err(super::changed_error());
            }
            return Ok(());
        }
        // Shared directories must be checked by handle, never via a drive
        // mapping that could have changed since the comparison.
        // SAFETY: the directory handle stays alive until the call returns.
        let handle = unsafe {
            ReOpenFile(
                self.0.as_raw_handle(),
                access,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: ReOpenFile returned a new owned handle.
        drop(unsafe { File::from_raw_handle(handle) });
        Ok(())
    }

    pub(super) fn check_remove_access(&self, name: &str, directory: bool) -> io::Result<()> {
        self.remove_handle(name, directory).map(drop)
    }

    fn remove_handle(&self, name: &str, directory: bool) -> io::Result<File> {
        const DELETE_ACCESS: u32 = 0x0001_0000;
        if self.3.is_some() {
            self.relative(name, directory, Access::Remove)
        } else {
            OpenOptions::new()
                .access_mode(DELETE_ACCESS | FILE_READ_ATTRIBUTES)
                .share_mode(FILE_SHARE_READ)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
                .open(self.1.join(name))
        }
    }

    fn remove(&self, name: &str, expected: &str, directory: bool) -> io::Result<()> {
        let file = self.remove_handle(name, directory)?;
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
        Self::dispose(&file).map_err(|error| {
            if self.3.is_some()
                && !matches!(
                    error.kind(),
                    io::ErrorKind::PermissionDenied | io::ErrorKind::DirectoryNotEmpty
                )
            {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("공유 원본 제거 여부 불확실 · 새로 고침하세요. {error}"),
                )
            } else {
                error
            }
        })
    }

    fn dispose(file: &File) -> io::Result<()> {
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
    fn publish_share(
        &self,
        name: &str,
        replace: bool,
        write: impl FnOnce(&mut File) -> io::Result<()>,
    ) -> io::Result<File> {
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let stage = format!(
            ".diffs-{}-{}-{}.tmp",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        );
        let mut file = self.relative(&stage, false, Access::Create)?;
        if let Err(error) = write(&mut file) {
            let _ = set_attributes(&file, FILE_ATTRIBUTE_NORMAL);
            if Self::dispose(&file).is_err() {
                return Err(io::Error::other(format!(
                    "{error} · 공유 임시 파일 정리 확인 불가"
                )));
            }
            return Err(error);
        }
        // Never delete by path. On a lost rename response the handle may already
        // refer to the final file. Only discard a confirmed staging entry.
        if let Err(error) = rename_sibling(&file, name, replace) {
            if self
                .relative(&stage, false, Access::Read)
                .is_ok_and(|stage_file| matches!((id(&stage_file),id(&file)),(Ok(a),Ok(b)) if a==b))
            {
                let _ = set_attributes(&file, FILE_ATTRIBUTE_NORMAL);
                if Self::dispose(&file).is_ok() {
                    return Err(error);
                }
            }
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("공유 대상 반영 여부 불확실 · 원본 유지 · 새로 고침하세요. {error}"),
            ));
        }
        Ok(file)
    }

    pub fn publish(
        &self,
        name: &str,
        replace: bool,
        write: impl FnOnce(&mut File) -> io::Result<()>,
    ) -> io::Result<File> {
        use std::os::windows::ffi::OsStrExt;
        if self.3.is_some() {
            return self.publish_share(name, replace, write);
        }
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

// A single component with a null root means rename in the same directory.
// The server receives one rename, never a remove followed by a copy.
fn rename_sibling(file: &File, name: &str, replace: bool) -> io::Result<()> {
    rename_relative(file, None, name, replace).map(drop)
}

fn rename_relative(
    file: &File,
    parent: Option<&File>,
    name: &str,
    replace: bool,
) -> io::Result<bool> {
    use std::{
        mem::{offset_of, size_of},
        os::windows::io::RawHandle,
        ptr,
    };
    #[link(name = "ntdll")]
    unsafe extern "system" {
        fn NtSetInformationFile(
            file: RawHandle,
            status: *mut [usize; 2],
            info: *const std::ffi::c_void,
            size: u32,
            class: u32,
        ) -> i32;
    }
    if !valid_name(name) {
        return Err(super::changed_error());
    }
    let wide: Vec<_> = name.encode_utf16().collect();
    let bytes = (offset_of!(FILE_RENAME_INFO, FileName) + wide.len() * 2)
        .max(size_of::<FILE_RENAME_INFO>());
    let mut storage = vec![0usize; bytes.div_ceil(size_of::<usize>())];
    let info = storage.as_mut_ptr().cast::<FILE_RENAME_INFO>();
    let mut status = [0usize; 2];
    // SAFETY: the aligned header and counted UTF-16 name fit storage, both
    // handles are live, and the synchronous status block has two pointer slots.
    let result = unsafe {
        (*info).RootDirectory = parent.map_or(ptr::null_mut(), File::as_raw_handle);
        (*info).Anonymous.ReplaceIfExists = replace as _;
        (*info).FileNameLength = (wide.len() * 2) as u32;
        ptr::copy_nonoverlapping(
            wide.as_ptr(),
            ptr::addr_of_mut!((*info).FileName).cast::<u16>(),
            wide.len(),
        );
        NtSetInformationFile(
            file.as_raw_handle(),
            &mut status,
            info.cast(),
            bytes as u32,
            10,
        )
    };
    match result as u32 {
        0 => Ok(true),
        // INVALID_DEVICE_REQUEST, INVALID_PARAMETER, NOT_SUPPORTED, NOT_SAME_DEVICE.
        // These are definitive rejections, not timeouts or transport failures.
        0xc000_0010 | 0xc000_000d | 0xc000_00bb | 0xc000_00d4 if parent.is_some() => Ok(false),
        _ if result < 0 => Err(crate::image::platform::nt_error(result)),
        _ => Err(io::Error::other(
            "이름 변경의 동기 완료를 확인할 수 없습니다.",
        )),
    }
}

#[cfg(test)]
#[test]
fn relative_staging_never_clobbers_an_unapproved_target() {
    use std::io::Write;
    let tmp = tempfile::tempdir().unwrap();
    let parent = Dir::root(&tmp.path().canonicalize().unwrap()).unwrap();
    let dir = open_relative(
        Some(&parent.0),
        "nested",
        true,
        false,
        false,
        Access::Create,
    )
    .unwrap();
    let mut file =
        open_relative(Some(&dir), "stage.tmp", false, false, false, Access::Create).unwrap();
    file.write_all(b"new").unwrap();
    file.sync_all().unwrap();
    let target = tmp.path().join("nested").join("item.txt");
    fs::write(&target, b"old").unwrap();
    assert!(rename_sibling(&file, "item.txt", false).is_err());
    assert_eq!(fs::read(&target).unwrap(), b"old");
    rename_sibling(&file, "item.txt", true).unwrap();
    drop(file);
    assert_eq!(fs::read(&target).unwrap(), b"new");
    drop(dir);
    let dir = open_relative(
        Some(&parent.0),
        "nested",
        true,
        false,
        false,
        Access::Remove,
    )
    .unwrap();
    let before = id(&dir).unwrap();
    rename_sibling(&dir, "renamed", false).unwrap();
    drop(dir);
    assert!(!tmp.path().join("nested").exists());
    let child = parent.child("renamed", false).unwrap();
    assert_eq!(id(&child.0).unwrap(), before);
    assert!(check_disjoint(&[parent, child]).is_err());
}
