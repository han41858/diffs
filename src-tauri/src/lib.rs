pub mod copy;
pub mod transfer;
use serde::Serialize;

mod image;
pub use image::{read_image, read_image_file};
use std::{
    collections::BTreeSet,
    fs,
    io::{self, Read},
    path::Path,
    time::UNIX_EPOCH,
};

pub fn double_click_interval_ms() -> u32 {
    #[cfg(target_os = "macos")]
    {
        (objc2_app_kit::NSEvent::doubleClickInterval() * 1000.0).ceil() as u32
    }
    #[cfg(windows)]
    {
        // SAFETY: GetDoubleClickTime reads a system setting and has no preconditions.
        unsafe { windows_sys::Win32::UI::Input::KeyboardAndMouse::GetDoubleClickTime() }
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        500
    }
}

#[derive(Serialize, Debug)]
pub struct Info {
    size: u64,
    modified: u128,
    #[serde(skip)]
    revision: Option<String>,
}

#[derive(Serialize, Debug)]
pub struct Row {
    pub path: String,
    pub left_dir: bool,
    pub right_dir: bool,
    pub left: Option<Info>,
    pub right: Option<Info>,
    pub status: &'static str,
    pub error: Option<String>,
}

fn reparse(m: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        m.file_attributes() & 0x400 != 0
    }
    #[cfg(unix)]
    {
        m.is_symlink()
    }
}

fn metadata(path: &Path) -> Result<fs::Metadata, String> {
    let m = fs::symlink_metadata(path).map_err(|e| format!("{}: {e}", path.display()))?;
    if reparse(&m) || (!m.is_dir() && !m.is_file()) {
        return Err(format!(
            "링크 또는 특수 파일은 지원하지 않습니다: {}",
            path.display()
        ));
    }
    Ok(m)
}

pub fn directory(path: &Path) -> Result<bool, String> {
    Ok(metadata(path)?.is_dir())
}

pub fn available_space(path: &Path) -> io::Result<u64> {
    if !fs::metadata(path)?.is_dir() {
        return Err(io::Error::other("폴더를 선택하세요."));
    }
    volume_available_space(path)
}

#[cfg(unix)]
fn volume_available_space(path: &Path) -> io::Result<u64> {
    let stats = rustix::fs::statvfs(path)?;
    stats
        .f_bavail
        .checked_mul(stats.f_frsize)
        .ok_or_else(|| io::Error::other("여유 공간을 바이트로 나타낼 수 없습니다."))
}

#[cfg(windows)]
fn volume_available_space(path: &Path) -> io::Result<u64> {
    use std::{os::windows::ffi::OsStrExt, ptr::null_mut};
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;

    // Pass the directory itself; a drive letter alone can miss a mounted volume.
    let mut path: Vec<u16> = path.as_os_str().encode_wide().collect();
    if !matches!(path.last(), Some(47 | 92)) {
        path.push(b'\\' as u16);
    }
    path.push(0);
    let mut available = 0;
    // SAFETY: the validated path is NUL-terminated and the output is writable.
    if unsafe { GetDiskFreeSpaceExW(path.as_ptr(), &mut available, null_mut(), null_mut()) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(available)
}

pub fn read_text(path: &Path) -> Result<String, String> {
    let m = metadata(path)?;
    if !m.is_file() || m.len() > 5 * 1024 * 1024 {
        return Err("5 MiB 이하의 일반 파일만 열 수 있습니다.".into());
    }
    let bytes = fs::read(path).map_err(|e| format!("{}: {e}", path.display()))?;
    if bytes.contains(&0) {
        return Err("바이너리 파일은 열 수 없습니다.".into());
    }
    String::from_utf8(bytes).map_err(|_| "UTF-8로 읽을 수 없습니다.".into())
}

fn scan(
    root: &Path,
    dir: &Path,
    files: &mut BTreeSet<String>,
    dirs: &mut BTreeSet<String>,
) -> Result<(), String> {
    // Fail the scan as a whole if directory membership is unknown.
    let fail = |e: io::Error| format!("{}: {e}", dir.display());
    for entry in fs::read_dir(dir).map_err(fail)? {
        let entry = entry.map_err(fail)?;
        let path = entry.path();
        let relative = path
            .strip_prefix(root)
            .unwrap()
            .to_str()
            .ok_or("UTF-8 경로가 아닙니다.")?;
        if entry.file_type().map_err(fail)?.is_dir() && !reparse(&entry.metadata().map_err(fail)?) {
            dirs.insert(relative.replace(std::path::MAIN_SEPARATOR, "/"));
            scan(root, &path, files, dirs)?;
        } else {
            files.insert(relative.replace(std::path::MAIN_SEPARATOR, "/"));
        }
    }
    Ok(())
}

fn same(a: &Path, b: &Path, size: u64) -> io::Result<bool> {
    let mut a = fs::File::open(a)?;
    let mut b = fs::File::open(b)?;
    same_bytes(&mut a, &mut b, size)
}
fn same_bytes(mut a: impl Read, mut b: impl Read, size: u64) -> io::Result<bool> {
    let mut x = [0; 32768];
    let mut y = [0; 32768];
    let mut remaining = size;
    while remaining > 0 {
        let n = remaining.min(x.len() as u64) as usize;
        a.read_exact(&mut x[..n])?;
        b.read_exact(&mut y[..n])?;
        if x[..n] != y[..n] {
            return Ok(false);
        }
        remaining -= n as u64;
    }
    if a.read(&mut x)? != 0 || b.read(&mut y)? != 0 {
        return Err(io::Error::other("비교 중 크기가 변경되었습니다."));
    }
    Ok(true)
}

fn info(path: &Path, present: bool) -> Result<Option<Info>, String> {
    if !present {
        return Ok(None);
    }
    let m = metadata(path)?;
    file_info(&m, copy::compared_revision(path, &m)).map(Some)
}
fn file_info(m: &fs::Metadata, revision: Option<String>) -> Result<Info, String> {
    let modified = m
        .modified()
        .map_err(|e| e.to_string())?
        .duration_since(UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis();
    Ok(Info {
        revision,
        size: m.len(),
        modified,
    })
}

pub fn compare(left: &Path, right: &Path) -> Result<Vec<Row>, String> {
    let mut a = BTreeSet::new();
    let mut b = BTreeSet::new();
    let mut left_dirs = BTreeSet::new();
    let mut right_dirs = BTreeSet::new();
    for (root, files, dirs) in [
        (left, &mut a, &mut left_dirs),
        (right, &mut b, &mut right_dirs),
    ] {
        if !directory(root)? {
            return Err("폴더를 선택하세요.".into());
        }
        scan(root, root, files, dirs)?;
    }
    let paths: BTreeSet<_> = a.union(&b).chain(left_dirs.union(&right_dirs)).collect();
    Ok(paths
        .into_iter()
        .map(|key| {
            let x = left.join(key);
            let y = right.join(key);
            let mut row = Row {
                path: key.clone(),
                left_dir: left_dirs.contains(key),
                right_dir: right_dirs.contains(key),
                left: None,
                right: None,
                status: "error",
                error: None,
            };
            let result = (|| -> Result<&'static str, String> {
                row.left = info(&x, a.contains(key))?;
                row.right = info(&y, b.contains(key))?;
                row_status(&row, |size| same(&x, &y, size))
            })();
            match result {
                Ok(status) => row.status = status,
                Err(e) => row.error = Some(e),
            }
            row
        })
        .collect())
}

fn row_status(
    row: &Row,
    equal: impl FnOnce(u64) -> io::Result<bool>,
) -> Result<&'static str, String> {
    if row.left_dir || row.right_dir {
        if row.left.is_some() || row.right.is_some() {
            return Err("파일과 폴더의 경로가 겹칩니다.".into());
        }
        return Ok(if !row.left_dir {
            "right"
        } else if !row.right_dir {
            "left"
        } else {
            "same"
        });
    }
    match (&row.left, &row.right) {
        (Some(l), Some(r)) => Ok(
            if l.size == r.size && equal(l.size).map_err(|e| e.to_string())? {
                "same"
            } else {
                "changed"
            },
        ),
        (Some(_), None) => Ok("left"),
        (None, Some(_)) => Ok("right"),
        _ => Err("파일 정보를 확인할 수 없습니다.".into()),
    }
}
