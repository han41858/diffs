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
        if create {
            fs::mkdirat(&self.0, name, Mode::RWXU)?;
        }
        let fd = open()?;
        Ok(Self(fd.into()))
    }
    pub(super) fn verified_target(&self, name: &str) -> io::Result<File> {
        self.file(name)
    }
    pub fn file(&self, name: &str) -> io::Result<File> {
        Ok(fs::openat(&self.0, name, FLAGS, Mode::empty())?.into())
    }
    pub(super) fn writable_file(&self, name: &str) -> io::Result<File> {
        let flags = (FLAGS - OFlags::RDONLY) | OFlags::WRONLY;
        Ok(fs::openat(&self.0, name, flags, Mode::empty())?.into())
    }
    pub(super) fn check_create_access(&self, _: bool) -> io::Result<()> {
        rustix::fs::accessat(
            &self.0,
            ".",
            rustix::fs::Access::WRITE_OK | rustix::fs::Access::EXEC_OK,
            AtFlags::EACCESS,
        )?;
        Ok(())
    }

    pub(super) fn check_remove_access(&self, _: &str, _: bool) -> io::Result<()> {
        self.check_create_access(false)
    }

    pub fn has_name(&self, name: &str) -> io::Result<bool> {
        // Unlike opening a path, reading directory entries checks the stored spelling.
        for entry in fs::Dir::read_from(&self.0)? {
            if entry?.file_name().to_bytes() == name.as_bytes() {
                return Ok(true);
            }
        }
        Ok(false)
    }

    pub fn check_rename_source(
        &self,
        name: &str,
        directory: bool,
        expected: &str,
    ) -> io::Result<File> {
        let stat = fs::statat(&self.0, name, AtFlags::SYMLINK_NOFOLLOW)?;
        let kind = fs::FileType::from_raw_mode(stat.st_mode);
        if (directory && kind != fs::FileType::Directory)
            || (!directory && (kind != fs::FileType::RegularFile || stat.st_nlink != 1))
        {
            return Err(super::changed_error());
        }
        let file = if directory {
            self.child(name, false)?.0
        } else {
            self.file(name)?
        };
        if actual(&file, name)? != name || revision(&file.metadata()?) != expected {
            return Err(super::changed_error());
        }
        Ok(file)
    }

    pub fn rename_entry(
        &self,
        name: &str,
        new_name: &str,
        directory: bool,
        expected: &str,
    ) -> io::Result<()> {
        if !self.has_name(name)? {
            return Err(super::changed_error());
        }
        self.check_rename_source(name, directory, expected)?;
        // Unix renames by name. Check immediately before the relative syscall;
        // the pinned parent and NOREPLACE protect the destination independently.
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        {
            fs::renameat_with(&self.0, name, &self.0, new_name, fs::RenameFlags::NOREPLACE)?;
            Ok(())
        }
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        {
            let _ = new_name;
            Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "덮어쓰기 없는 이름 변경을 지원하지 않습니다.",
            ))
        }
    }

    pub fn remove_file(&self, name: &str, expected: &str) -> io::Result<()> {
        let current = self.file(name)?;
        if super::revision(&current)? != expected {
            return Err(super::changed_error());
        }
        // Unix does not offer unlink-by-handle. Keep the parent pinned and
        // check the entry immediately before unlinking relative to it.
        fs::unlinkat(&self.0, name, AtFlags::empty())?;
        Ok(())
    }
    pub fn remove_dir(&self, name: &str, expected: &str) -> io::Result<()> {
        let current = self.child(name, false)?;
        if id(&current.0)? != expected {
            return Err(super::changed_error());
        }
        // The kernel checks emptiness as part of rmdir; never traverse or delete children here.
        fs::unlinkat(&self.0, name, AtFlags::REMOVEDIR)?;
        Ok(())
    }
    pub fn publish(
        &self,
        name: &str,
        replace: bool,
        write: impl FnOnce(&mut File) -> io::Result<()>,
    ) -> io::Result<File> {
        let random = getrandom::u64().map_err(|_| io::Error::other("임시 이름 생성 실패"))?;
        let temp = format!(".diffs-{random:016x}.tmp");
        let mut file: File = fs::openat(
            &self.0,
            temp.as_str(),
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC,
            Mode::RUSR | Mode::WUSR,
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
        result.map(|()| file)
    }
}
