pub mod comparison;
pub mod copy;
pub mod transfer;
use serde::Serialize;

mod image;
pub use image::{read_image, read_image_file};
use std::{
    collections::{BTreeMap, BTreeSet},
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

#[derive(Clone, Serialize, Debug)]
pub struct Info {
    size: u64,
    modified: u128,
    #[serde(skip)]
    revision: Option<String>,
}

#[derive(Clone, Serialize, Debug)]
pub struct Row {
    pub path: String,
    pub left_dir: bool,
    pub right_dir: bool,
    #[serde(skip)]
    directory_revisions: [Option<String>; 2],
    pub left: Option<Info>,
    pub right: Option<Info>,
    pub metadata_incomplete: [bool; 2],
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

pub(crate) fn validate_folder_path(path: &Path) -> Result<(), String> {
    if !path.is_absolute()
        || path
            .components()
            .any(|part| part == std::path::Component::ParentDir)
    {
        return Err("상위 참조(..)가 없는 절대 폴더 경로를 입력하세요.".into());
    }
    // Removing redundant separators and dots lets symlink_metadata inspect each
    // directory itself rather than follow a link because of a trailing slash.
    let normalized: std::path::PathBuf = path.components().collect();
    for dir in normalized.ancestors() {
        if !directory(dir)? {
            return Err(format!("폴더가 아닙니다: {}", dir.display()));
        }
    }
    Ok(())
}

pub fn folder_parent(path: &Path) -> Result<Option<&Path>, String> {
    let Some(parent) = path.parent().filter(|parent| parent.is_absolute()) else {
        return Ok(None);
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata(path)?.dev() != metadata(parent)?.dev() {
            return Ok(None);
        }
    }
    Ok(Some(parent))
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

const PROGRESS_BATCH: usize = 128;

fn scan(
    root: &Path,
    dir: &Path,
    files: &mut BTreeSet<String>,
    dirs: &mut BTreeMap<String, Option<String>>,
    checkpoint: &impl Fn() -> io::Result<()>,
    report_files: &mut impl FnMut(usize),
) -> Result<(), String> {
    // Fail the scan as a whole if directory membership is unknown.
    let fail = |e: io::Error| format!("{}: {e}", dir.display());
    checkpoint().map_err(|e| e.to_string())?;
    let mut entries = fs::read_dir(dir).map_err(fail)?;
    loop {
        checkpoint().map_err(|e| e.to_string())?;
        let Some(entry) = entries.next() else {
            break;
        };
        let entry = entry.map_err(fail)?;
        let path = entry.path();
        let relative = path
            .strip_prefix(root)
            .unwrap()
            .to_str()
            .ok_or("UTF-8 경로가 아닙니다.")?;
        let key = relative.replace(std::path::MAIN_SEPARATOR, "/");
        if entry.file_type().map_err(fail)?.is_dir() {
            let metadata = entry.metadata().map_err(fail)?;
            if metadata.is_dir() && !reparse(&metadata) {
                dirs.insert(key, copy::compared_directory_revision(&path, &metadata));
                scan(root, &path, files, dirs, checkpoint, report_files)?;
                continue;
            }
        }
        if files.insert(key) && files.len() % PROGRESS_BATCH == 0 {
            report_files(files.len());
        }
    }
    Ok(())
}

fn same_bytes(a: impl Read, b: impl Read, size: u64) -> io::Result<bool> {
    same_bytes_checked(a, b, size, &|| Ok(()))
}

fn same_bytes_checked(
    mut a: impl Read,
    mut b: impl Read,
    size: u64,
    checkpoint: &impl Fn() -> io::Result<()>,
) -> io::Result<bool> {
    let mut x = [0; 32768];
    let mut y = [0; 32768];
    let mut remaining = size;
    while remaining > 0 {
        checkpoint()?;
        let n = remaining.min(x.len() as u64) as usize;
        a.read_exact(&mut x[..n])?;
        b.read_exact(&mut y[..n])?;
        if x[..n] != y[..n] {
            return Ok(false);
        }
        remaining -= n as u64;
    }
    checkpoint()?;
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
    if !m.is_file() {
        return Err(format!("일반 파일이 아닙니다: {}", path.display()));
    }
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
    let checkpoint = || Ok(());
    comparison::Comparison::scan(left, right, &checkpoint)?.complete(&checkpoint)
}

fn metadata_rows(
    left: &Path,
    right: &Path,
    checkpoint: &impl Fn() -> io::Result<()>,
    mut progress: impl FnMut(comparison::ComparisonPhase),
) -> Result<Vec<Row>, String> {
    use comparison::ComparisonPhase::{Metadata, Scanning};

    let mut a = BTreeSet::new();
    let mut b = BTreeSet::new();
    let mut left_dirs = BTreeMap::new();
    let mut right_dirs = BTreeMap::new();
    let mut found = [0, 0];
    progress(Scanning { left: 0, right: 0 });
    for (side, (root, files, dirs)) in [
        (left, &mut a, &mut left_dirs),
        (right, &mut b, &mut right_dirs),
    ]
    .into_iter()
    .enumerate()
    {
        checkpoint().map_err(|e| e.to_string())?;
        if !directory(root)? {
            return Err("폴더를 선택하세요.".into());
        }
        let mut report_files = |count| {
            if found[side] != count {
                found[side] = count;
                progress(Scanning {
                    left: found[0],
                    right: found[1],
                });
            }
        };
        scan(root, root, files, dirs, checkpoint, &mut report_files)?;
        report_files(files.len());
    }
    let mut paths = BTreeSet::new();
    for key in a.union(&b).chain(left_dirs.keys()).chain(right_dirs.keys()) {
        checkpoint().map_err(|e| e.to_string())?;
        paths.insert(key);
    }
    checkpoint().map_err(|e| e.to_string())?;
    let total = paths.len();
    progress(Metadata {
        completed: 0,
        total,
    });
    let rows = paths
        .into_iter()
        .enumerate()
        .map(|(index, key)| {
            checkpoint().map_err(|e| e.to_string())?;
            let x = left.join(key);
            let y = right.join(key);
            let mut row = Row {
                path: key.clone(),
                left_dir: left_dirs.contains_key(key),
                right_dir: right_dirs.contains_key(key),
                directory_revisions: [
                    left_dirs.get(key).cloned().flatten(),
                    right_dirs.get(key).cloned().flatten(),
                ],
                left: None,
                right: None,
                metadata_incomplete: [false; 2],
                status: "error",
                error: None,
            };
            let result = (|| -> Result<&'static str, String> {
                let left_info = info(&x, a.contains(key));
                let right_info = info(&y, b.contains(key));
                row.metadata_incomplete = [left_info.is_err(), right_info.is_err()];
                row.left = left_info.as_ref().ok().cloned().flatten();
                row.right = right_info.as_ref().ok().cloned().flatten();
                left_info?;
                right_info?;
                let status = metadata_status(&row)?;
                if status == "pending"
                    && [&row.left, &row.right]
                        .iter()
                        .any(|side| side.as_ref().is_none_or(|info| info.revision.is_none()))
                {
                    return Err("비교할 파일의 식별 정보를 읽을 수 없습니다.".into());
                }
                Ok(status)
            })();
            match result {
                Ok(status) => row.status = status,
                Err(e) => row.error = Some(e),
            }
            let completed = index + 1;
            if completed % PROGRESS_BATCH == 0 || completed == total {
                checkpoint().map_err(|e| e.to_string())?;
                progress(Metadata { completed, total });
            }
            Ok(row)
        })
        .collect::<Result<_, String>>()?;
    checkpoint().map_err(|e| e.to_string())?;
    Ok(rows)
}

fn row_status(
    row: &Row,
    equal: impl FnOnce(u64) -> io::Result<bool>,
) -> Result<&'static str, String> {
    match metadata_status(row)? {
        "pending" => equal(row.left.as_ref().unwrap().size)
            .map(|same| if same { "same" } else { "changed" })
            .map_err(|e| e.to_string()),
        status => Ok(status),
    }
}

fn metadata_status(row: &Row) -> Result<&'static str, String> {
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
        (Some(l), Some(r)) => Ok(if l.size == r.size {
            "pending"
        } else {
            "changed"
        }),
        (Some(_), None) => Ok("left"),
        (None, Some(_)) => Ok("right"),
        _ => Err("파일 정보를 확인할 수 없습니다.".into()),
    }
}
