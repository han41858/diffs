use std::{
    io::Read,
    path::{Component, Path},
};

const LIMIT: u64 = 16 * 1024 * 1024;
const READ_ERROR: &str = "이미지 파일을 읽을 수 없습니다.";
const SIZE_ERROR: &str = "16 MiB 이하의 일반 이미지 파일만 열 수 있습니다.";

pub fn read_image_file(path: &Path) -> Result<Vec<u8>, String> {
    let invalid = "지원하는 이미지의 절대 경로가 필요합니다.";
    #[cfg(windows)]
    let (root, key) = platform::split_file_path(path).ok_or(invalid)?;
    #[cfg(not(windows))]
    let (root, key) = {
        let root = path
            .parent()
            .filter(|root| root.is_absolute())
            .ok_or(invalid)?;
        // Keep the final component as supplied, including an empty or dot component.
        let key = path
            .to_str()
            .and_then(|value| value.rsplit(std::path::is_separator).next())
            .ok_or(invalid)?;
        (root, key)
    };
    read_image(root, key)
}

pub(crate) fn validate_extension(path: &Path) -> Result<(), String> {
    if path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            ["png", "jpg", "jpeg", "webp"]
                .iter()
                .any(|supported| ext.eq_ignore_ascii_case(supported))
        })
    {
        Ok(())
    } else {
        Err("지원하는 이미지의 상대 경로가 필요합니다.".into())
    }
}

pub fn read_image(root: &Path, key: &str) -> Result<Vec<u8>, String> {
    if !root.is_absolute()
        || key
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return Err("지원하는 이미지의 상대 경로가 필요합니다.".into());
    }
    validate_extension(Path::new(key))?;
    if root
        .components()
        .any(|part| matches!(part, Component::ParentDir | Component::CurDir))
    {
        return Err("잘못된 이미지 폴더 경로입니다.".into());
    }

    let file = platform::open(root, key)?;
    read_open_image(&file, |_| READ_ERROR.into())
}

pub(crate) fn read_open_image(
    file: &std::fs::File,
    error: impl Fn(std::io::Error) -> String,
) -> Result<Vec<u8>, String> {
    let info = file.metadata().map_err(&error)?;
    if !info.is_file() || info.len() > LIMIT {
        return Err(SIZE_ERROR.into());
    }

    let mut bytes = Vec::with_capacity(info.len() as usize);
    // Read one byte beyond the limit to detect growth after the metadata check.
    file.take(LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(error)?;
    if bytes.len() as u64 > LIMIT {
        return Err(SIZE_ERROR.into());
    }
    Ok(bytes)
}

#[cfg(any(
    target_os = "macos",
    all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    )
))]
mod platform {
    use super::READ_ERROR;
    use std::{
        ffi::{c_char, c_int, CString, OsStr},
        fs::File,
        os::{
            fd::{AsRawFd, FromRawFd},
            unix::ffi::OsStrExt,
        },
        path::{Component, Path},
    };

    // openat flags from the Darwin and Linux fcntl headers.
    #[cfg(target_os = "macos")]
    const FLAGS: c_int = 0x0100_0104; // CLOEXEC | NOFOLLOW | NONBLOCK
    #[cfg(target_os = "macos")]
    const DIRECTORY: c_int = 0x0010_0000;
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    const FLAGS: c_int = 0x000a_0800;
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    const DIRECTORY: c_int = 0x0001_0000;
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    const FLAGS: c_int = 0x0008_8800;
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    const DIRECTORY: c_int = 0x0000_4000;

    unsafe extern "C" {
        fn openat(fd: c_int, path: *const c_char, flags: c_int, ...) -> c_int;
    }

    fn child(dir: &File, name: &OsStr, flags: c_int) -> Result<File, String> {
        let name = CString::new(name.as_bytes()).map_err(|_| "잘못된 이미지 경로입니다.")?;
        // SAFETY: dir and name remain valid for the call. No creation flag is used.
        let fd = unsafe { openat(dir.as_raw_fd(), name.as_ptr(), FLAGS | flags) };
        if fd < 0 {
            return Err(
                "이미지 경로를 열 수 없습니다. 링크, 파일 종류 및 접근 권한을 확인하세요.".into(),
            );
        }
        // SAFETY: a successful openat returns a new descriptor owned by the caller.
        Ok(unsafe { File::from_raw_fd(fd) })
    }

    pub(super) fn open(root: &Path, key: &str) -> Result<File, String> {
        // Open each component relative to its already-open parent without following links.
        let mut dir = File::open("/").map_err(|_| READ_ERROR)?;
        for part in root.components() {
            if let Component::Normal(name) = part {
                dir = child(&dir, name, DIRECTORY)?;
            }
        }
        let mut parts = key.split('/').peekable();
        while let Some(part) = parts.next() {
            let name = OsStr::new(part);
            if parts.peek().is_some() {
                dir = child(&dir, name, DIRECTORY)?;
            } else {
                return child(&dir, name, 0);
            }
        }
        Err("이미지 경로가 비어 있습니다.".into())
    }
}

#[cfg(windows)]
#[path = "image/windows.rs"]
pub(crate) mod platform;

#[cfg(not(any(
    windows,
    target_os = "macos",
    all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    )
)))]
mod platform {
    use std::{fs::File, path::Path};

    pub(super) fn open(_: &Path, _: &str) -> Result<File, String> {
        Err("이 운영체제에서는 안전한 이미지 읽기를 지원하지 않습니다.".into())
    }
}
