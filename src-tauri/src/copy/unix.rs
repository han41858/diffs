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

#[cfg(target_os = "linux")]
fn session_filesystem(kind: u32) -> bool {
    // ext, XFS, Btrfs, tmpfs, overlay, FAT, exFAT, NTFS and F2FS. A mount
    // with unknown backing or a network filesystem must not persist paths.
    matches!(
        kind,
        0xef53
            | 0x5846_5342
            | 0x9123_683e
            | 0x0102_1994
            | 0x794c_7630
            | 0x4d44
            | 0x2011_bab0
            | 0x5346_544e
            | 0xf2f5_2010
    )
}

#[cfg(all(target_os = "linux", test))]
#[test]
fn sessions_reject_remote_filesystems() {
    for kind in [0x6969, 0xff53_4d42, 0xfe53_4d42, 0x6573_5546, 0] {
        assert!(!session_filesystem(kind));
    }
    assert!(session_filesystem(0xef53));
}

pub(super) fn local_session_folder(path: &Path) -> io::Result<bool> {
    let dir = Dir::root(path)?;
    #[cfg(target_os = "linux")]
    return Ok(session_filesystem(fs::fstatfs(&dir.0)?.f_type as u32));
    #[cfg(not(target_os = "linux"))]
    Ok(local_move_fs(&dir.0))
}

#[cfg(target_os = "linux")]
fn local_move_fs(file: &File) -> bool {
    fs::fstatfs(file).is_ok_and(|stat| {
        // ext2/3/4, XFS, Btrfs and tmpfs. Exclude network, FUSE and overlay
        // filesystems (an overlay rename may copy up the file).
        matches!(
            stat.f_type as u32,
            0xef53 | 0x5846_5342 | 0x9123_683e | 0x0102_1994
        )
    })
}

#[cfg(target_os = "macos")]
pub(super) fn local_move_fs(file: &File) -> bool {
    use std::os::fd::AsRawFd;

    #[repr(C)]
    struct AttrList {
        count: u16,
        reserved: u16,
        common: u32,
        volume: u32,
        directory: u32,
        file: u32,
        fork: u32,
    }
    unsafe extern "C" {
        fn fgetattrlist(
            fd: std::ffi::c_int,
            attrs: *mut AttrList,
            buffer: *mut std::ffi::c_void,
            size: usize,
            options: std::ffi::c_ulong,
        ) -> std::ffi::c_int;
    }
    const ATTR_VOL_INFO: u32 = 0x8000_0000;
    const ATTR_VOL_MOUNTFLAGS: u32 = 0x0000_4000;
    const MNT_LOCAL: u32 = 0x1000;
    let mut attrs = AttrList {
        count: 5,
        reserved: 0,
        common: 0,
        volume: ATTR_VOL_INFO | ATTR_VOL_MOUNTFLAGS,
        directory: 0,
        file: 0,
        fork: 0,
    };
    // Returned byte length, then mount flags.
    let mut result = [0u32; 2];
    // SAFETY: the open fd, attrlist and writable fixed-size buffer live through the call.
    let status = unsafe {
        fgetattrlist(
            file.as_raw_fd(),
            &mut attrs,
            result.as_mut_ptr().cast(),
            std::mem::size_of_val(&result),
            0,
        )
    };
    status == 0 && result[0] == 8 && result[1] & MNT_LOCAL != 0
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn local_move_fs(_: &File) -> bool {
    false
}

pub(super) fn same_move_volume(dirs: [&Dir; 4], source: &File) -> io::Result<bool> {
    let metadata = source.metadata()?;
    if metadata.nlink() != 1 || !local_move_fs(source) {
        return Ok(false);
    }
    for dir in dirs {
        if dir.0.metadata()?.dev() != metadata.dev() || !local_move_fs(&dir.0) {
            return Ok(false);
        }
    }
    Ok(true)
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

    pub(super) fn move_to(
        &self,
        destination: &Self,
        name: &str,
        new_name: &str,
        expected: &str,
    ) -> io::Result<Option<File>> {
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        {
            use rustix::io::Errno;
            if !self.has_name(name)? {
                return Err(super::changed_error());
            }
            let file = self.check_rename_source(name, false, expected)?;
            // The kernel guards the destination independently of the last source check.
            match fs::renameat_with(
                &self.0,
                name,
                &destination.0,
                new_name,
                fs::RenameFlags::NOREPLACE,
            ) {
                Ok(()) => Ok(Some(file)),
                Err(Errno::XDEV | Errno::NOSYS | Errno::INVAL | Errno::ACCESS | Errno::PERM) => {
                    Ok(None)
                }
                Err(error) => {
                    let error = io::Error::from(error);
                    match error.kind() {
                        io::ErrorKind::Unsupported => Ok(None),
                        io::ErrorKind::AlreadyExists | io::ErrorKind::NotFound => Err(error),
                        _ => Err(super::direct::uncertain(error)),
                    }
                }
            }
        }
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        {
            let _ = (destination, name, new_name, expected);
            Ok(None)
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
