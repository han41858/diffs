pub mod comparison;
pub mod copy;
pub mod selected_file;
#[cfg(windows)]
pub mod source_picker;
pub mod transfer;
use serde::Serialize;

mod image;
mod scan;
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub left_dir_modified: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub right_dir_modified: Option<i64>,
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

fn directory_modified(metadata: &fs::Metadata) -> Option<i64> {
    let nanos = match metadata.modified().ok()?.duration_since(UNIX_EPOCH) {
        Ok(elapsed) => elapsed.as_nanos() as i128,
        Err(before_epoch) => -(before_epoch.duration().as_nanos() as i128),
    };
    i64::try_from(nanos.div_euclid(1_000_000)).ok()
}

pub fn compare(left: &Path, right: &Path) -> Result<Vec<Row>, String> {
    let checkpoint = || Ok(());
    comparison::Comparison::scan(left, right, &checkpoint)?.complete(&checkpoint)
}

fn metadata_rows(
    roots: &[scan::ReadRoot; 2],
    checkpoint: &(impl Fn() -> io::Result<()> + Sync),
    mut progress: Option<&mut comparison::ProgressReport<'_>>,
) -> Result<(Vec<Row>, Vec<String>), String> {
    use comparison::ComparisonPhase::Metadata;

    let scan_progress = progress
        .as_mut()
        .map(|report| move |phase| report(phase, &[]));
    let scans = scan::scan_prepared(roots, checkpoint, scan_progress)?;
    let [left, right] = scans.each_ref().map(|(inventory, _)| inventory);
    let mut paths = BTreeSet::new();
    for key in left
        .files
        .union(&right.files)
        .chain(left.dirs.keys())
        .chain(right.dirs.keys())
    {
        checkpoint().map_err(|e| e.to_string())?;
        paths.insert(key);
    }
    checkpoint().map_err(|e| e.to_string())?;
    let total = paths.len();
    if let Some(report) = &mut progress {
        report(
            Metadata {
                completed: 0,
                total,
            },
            &[],
        );
    }
    let mut rows = Vec::with_capacity(total);
    let mut batch_start = 0;
    paths
        .into_iter()
        .enumerate()
        .try_for_each(|(index, key)| -> Result<(), String> {
            checkpoint().map_err(|e| e.to_string())?;
            let left_dir = left.dirs.get(key);
            let right_dir = right.dirs.get(key);
            let mut row = Row {
                path: key.clone(),
                left_dir: left_dir.is_some(),
                right_dir: right_dir.is_some(),
                left_dir_modified: left_dir.and_then(|dir| dir.modified),
                right_dir_modified: right_dir.and_then(|dir| dir.modified),
                directory_revisions: [
                    left_dir.and_then(|dir| dir.revision.clone()),
                    right_dir.and_then(|dir| dir.revision.clone()),
                ],
                left: None,
                right: None,
                metadata_incomplete: [false; 2],
                status: "error",
                error: None,
            };
            let result = (|| -> Result<&'static str, String> {
                let side_info = |side: usize| {
                    if let Some(files) = &scans[side].1 {
                        Ok(files.get(key).cloned())
                    } else {
                        info(
                            &roots[side].path.join(key),
                            scans[side].0.files.contains(key),
                        )
                    }
                };
                let (left_info, right_info) = (side_info(0), side_info(1));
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
            rows.push(row);
            let completed = index + 1;
            if completed % PROGRESS_BATCH == 0 || completed == total {
                checkpoint().map_err(|e| e.to_string())?;
                if let Some(report) = &mut progress {
                    report(Metadata { completed, total }, &rows[batch_start..]);
                }
                batch_start = completed;
            }
            Ok(())
        })?;
    for root in roots {
        checkpoint().map_err(|e| e.to_string())?;
        root.verify()?;
    }
    checkpoint().map_err(|e| e.to_string())?;
    let omitted = left.omitted.union(&right.omitted).cloned().collect();
    Ok((rows, omitted))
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
