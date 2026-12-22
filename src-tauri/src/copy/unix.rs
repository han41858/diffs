use rustix::fs::{self, AtFlags, Mode, OFlags};
use std::{
    fs::File,
    io,
    os::unix::fs::MetadataExt,
    path::{Component, Path},
};

pub struct Dir(pub File);
const FLAGS: OFlags = OFlags::RDONLY
    .union(OFlags::CLOEXEC)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::NONBLOCK);

pub fn id(file: &File) -> io::Result<String> {
    let m = file.metadata()?;
    Ok(format!("{}:{}", m.dev(), m.ino()))
}
pub(super) fn ordinary_mode(file: &File) -> io::Result<Mode> {
    // Never transfer setuid, setgid or sticky bits to replacement content.
    Ok(Mode::from_raw_mode((file.metadata()?.mode() & 0o777) as _))
}

pub fn revision(m: &std::fs::Metadata) -> String {
    format!(
        "{}:{}:{}:{}:{}:{}:{}",
        m.dev(),
        m.ino(),
        m.len(),
        m.mtime(),
        m.mtime_nsec(),
        m.ctime(),
        m.ctime_nsec()
    )
}

#[cfg(target_os = "macos")]
pub fn actual(file: &File, _: &str) -> io::Result<String> {
    use std::{ffi::OsStr, os::unix::ffi::OsStrExt};
    let path = fs::getpath(file)?;
    Path::new(OsStr::from_bytes(path.as_bytes()))
        .file_name()
        .and_then(OsStr::to_str)
        .map(String::from)
        .ok_or_else(|| io::Error::other("파일 이름을 확인할 수 없습니다."))
}
#[cfg(not(target_os = "macos"))]
pub fn actual(_: &File, name: &str) -> io::Result<String> {
    Ok(name.into())
}

impl Dir {
    pub fn root(path: &Path) -> io::Result<Self> {
        let mut dir = Self(File::open("/")?);
        for part in path.components() {
            match part {
                Component::RootDir => {}
                Component::Normal(name) => {
                    dir = Self(
                        fs::openat(&dir.0, name, FLAGS | OFlags::DIRECTORY, Mode::empty())?.into(),
                    )
                }
                _ => return Err(io::Error::other("잘못된 폴더 경로입니다.")),
            }
        }
        Ok(dir)
    }
    pub fn child(&self, name: &str, create: bool) -> io::Result<Self> {
        let open = || fs::openat(&self.0, name, FLAGS | OFlags::DIRECTORY, Mode::empty());
        let fd = match open() {
            Err(rustix::io::Errno::NOENT) if create => {
                match fs::mkdirat(&self.0, name, Mode::RWXU | Mode::RWXG | Mode::RWXO) {
                    Ok(()) | Err(rustix::io::Errno::EXIST) => {}
                    Err(e) => return Err(e.into()),
                }
                open()?
            }
            result => result?,
        };
        Ok(Self(fd.into()))
    }
    pub fn file(&self, name: &str) -> io::Result<File> {
        Ok(fs::openat(&self.0, name, FLAGS, Mode::empty())?.into())
    }
    pub fn remove_file(&self, name: &str, expected: &str) -> io::Result<()> {
        let current = self.file(name)?;
        if super::revision(&current)? != expected {
            return Err(io::Error::other("복사한 원본과 현재 파일이 다릅니다."));
        }
        // Unix does not offer unlink-by-handle. Keep the parent pinned and
        // check the entry immediately before unlinking relative to it.
        fs::unlinkat(&self.0, name, AtFlags::empty())?;
        Ok(())
    }
    pub fn publish(
        &self,
        name: &str,
        preview: &super::Preview,
        write: impl FnOnce(&mut File) -> io::Result<()>,
    ) -> io::Result<()> {
        let replace = preview.target_revision.is_some();
        let random = getrandom::u64().map_err(|_| io::Error::other("임시 이름 생성 실패"))?;
        let temp = format!(".diffs-{random:016x}.tmp");
        let mut file: File = fs::openat(
            &self.0,
            temp.as_str(),
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC,
            // Let the kernel apply umask to new files. Keep replacements private
            // until writing and final validation have both succeeded.
            if replace {
                Mode::RUSR | Mode::WUSR
            } else {
                preview.mode
            },
        )?
        .into();
        let result = write(&mut file).and_then(|()| {
            // The directory descriptor stays pinned even if its path is exchanged.
            if fs::statat(&self.0, temp.as_str(), AtFlags::SYMLINK_NOFOLLOW)?.st_ino
                != file.metadata()?.ino()
            {
                return Err(io::Error::other("임시 파일이 변경되었습니다."));
            }
            if replace {
                fs::fchmod(&file, preview.mode)?;
                fs::renameat(&self.0, temp.as_str(), &self.0, name)?;
            } else {
                #[cfg(any(target_os = "linux", target_os = "macos"))]
                fs::renameat_with(
                    &self.0,
                    temp.as_str(),
                    &self.0,
                    name,
                    fs::RenameFlags::NOREPLACE,
                )?;
                #[cfg(not(any(target_os = "linux", target_os = "macos")))]
                {
                    fs::linkat(&self.0, temp.as_str(), &self.0, name, AtFlags::empty())?;
                    let _ = fs::unlinkat(&self.0, temp.as_str(), AtFlags::empty());
                }
            }
            Ok(())
        });
        if result.is_err() {
            let _ = fs::unlinkat(&self.0, temp.as_str(), AtFlags::empty());
        }
        result
    }
}
