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

pub fn id(f: &File) -> io::Result<String> {
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: file owns the handle and the output struct lives through the call.
    if unsafe { GetFileInformationByHandle(f.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(format!(
        "{}:{}:{}",
        info.dwVolumeSerialNumber, info.nFileIndexHigh, info.nFileIndexLow
    ))
}

pub fn revision(f: &File) -> io::Result<String> {
    let m = f.metadata()?;
    Ok(format!(
        "{}:{}:{}:{}",
        id(f)?,
        m.file_size(),
        m.creation_time(),
        m.last_write_time()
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

fn checked(path: &Path, dir: bool) -> io::Result<File> {
    let mut options = OpenOptions::new();
    // Pin ancestors without delete sharing. Open the final component itself, never a reparse target.
    options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS);
    if dir {
        options
            .access_mode(FILE_READ_ATTRIBUTES)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE);
    } else {
        options.read(true);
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
        let mut dir = Self(checked(&root, true)?, root, vec![]);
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
        let f = match checked(&path, true) {
            Err(e) if create && e.kind() == io::ErrorKind::NotFound => {
                fs::create_dir(&path)?;
                checked(&path, true)?
            }
            r => r?,
        };
        let mut ancestors = self.2.clone();
        ancestors.push(Arc::new(self.0.try_clone()?));
        Ok(Self(f, path, ancestors))
    }
    pub fn file(&self, name: &str) -> io::Result<File> {
        checked(&self.1.join(name), false)
    }
    pub fn remove_file(&self, name: &str, expected: &str) -> io::Result<()> {
        const DELETE_ACCESS: u32 = 0x0001_0000;
        let file = OpenOptions::new()
            .access_mode(DELETE_ACCESS | FILE_READ_ATTRIBUTES)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(self.1.join(name))?;
        let metadata = file.metadata()?;
        if metadata.file_attributes() & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DEVICE) != 0
            || !metadata.is_file()
            || revision(&file)? != expected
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
        preview: &super::Preview,
        write: impl FnOnce(&mut File) -> io::Result<()>,
    ) -> io::Result<()> {
        let mut tmp = tempfile::Builder::new()
            .prefix(".diffs-")
            .tempfile_in(&self.1)?;
        write(tmp.as_file_mut())?;
        let path = self.1.join(name);
        if preview.target_revision.is_some() {
            tmp.persist(path)
        } else {
            tmp.persist_noclobber(path)
        }
        .map_err(|e| e.error)?;
        Ok(())
    }
}
