//! Text saves share the transfer layer's pinned directories and staging protocol.
use super::{id, invalid, revision, validate, Dir};
use serde::{Deserialize, Serialize};
use std::{
    fs::{File, Metadata},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    time::SystemTime,
};

const LIMIT: usize = 5 * 1024 * 1024;
const VIEW_LIMIT: usize = 8 * 1024 * 1024;
const BOM: char = '\u{feff}';

#[derive(Serialize, Deserialize)]
pub struct Snapshot {
    pub value: String,
    #[serde(default)]
    pub large: bool,
    parent: String,
    // None means publishing succeeded but a new revision could not be read.
    revision: Option<String>,
}

fn target(root: &Path, key: Option<&str>) -> io::Result<(PathBuf, String)> {
    let path = match key {
        Some(key) => {
            validate(root, key)?;
            root.join(key)
        }
        None => root.to_owned(),
    };
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| invalid("안전한 파일 이름이 필요합니다."))?;
    let parent = path
        .parent()
        .ok_or_else(|| invalid("파일의 상위 폴더가 필요합니다."))?;
    validate(parent, name)?;
    Ok((parent.to_owned(), name.into()))
}

fn checked_text(
    file: &File,
    limit: usize,
    cancelled: &dyn Fn() -> bool,
) -> io::Result<(String, String, Metadata)> {
    let before = revision(file)?;
    let metadata = file.metadata()?;
    if metadata.len() > limit as u64 {
        return Err(invalid(if limit == LIMIT {
            "5 MiB를 넘는 파일은 저장할 수 없습니다."
        } else {
            "텍스트는 파일당 8 MiB까지 비교할 수 있습니다."
        }));
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    let mut reader = file.take(limit as u64 + 1);
    let mut chunk = vec![0u8; 64 * 1024];
    loop {
        if cancelled() {
            return Err(invalid("텍스트 읽기를 취소했습니다."));
        }
        let n = reader.read(&mut chunk)?;
        if n == 0 {
            break;
        }
        bytes.extend_from_slice(&chunk[..n]);
    }
    if bytes.len() > limit || revision(file)? != before {
        return Err(conflict());
    }
    if bytes.contains(&0) {
        return Err(invalid("바이너리 파일은 열 수 없습니다."));
    }
    let value = String::from_utf8(bytes).map_err(|_| invalid("UTF-8로 읽을 수 없습니다."))?;
    Ok((value, before, metadata))
}

pub(crate) fn with_read_target<T>(
    root: &Path,
    key: Option<&str>,
    read: impl FnOnce(&File, &Dir) -> io::Result<T>,
) -> io::Result<T> {
    let (parent, name) = target(root, key)?;
    let dir = Dir::root(&parent)?;
    read(&dir.file(&name)?, &dir)
}

pub fn open(root: &Path, key: Option<&str>) -> io::Result<Snapshot> {
    open_cancellable(root, key, &|| false)
}

pub fn open_cancellable(
    root: &Path,
    key: Option<&str>,
    cancelled: &dyn Fn() -> bool,
) -> io::Result<Snapshot> {
    with_read_target(root, key, |file, dir| {
        let (value, rev, _) = checked_text(file, VIEW_LIMIT, cancelled)?;
        if value.len() > LIMIT {
            return Ok(Snapshot {
                large: true,
                value,
                parent: String::new(),
                revision: None,
            });
        }
        Ok(Snapshot {
            large: false,
            value,
            parent: id(&dir.0)?,
            revision: Some(rev),
        })
    })
}

#[cfg(any(windows, test))]
pub(crate) fn open_read_only(file: &File, cancelled: &dyn Fn() -> bool) -> io::Result<Snapshot> {
    let (value, _, _) = checked_text(file, VIEW_LIMIT, cancelled)?;
    Ok(Snapshot {
        large: value.len() > LIMIT,
        value,
        parent: String::new(),
        revision: None,
    })
}

fn conflict() -> io::Error {
    invalid("파일이나 상위 경로가 외부에서 변경되었습니다. 편집 내용을 보관한 뒤 다시 비교하세요.")
}

fn encoded(original: &str, value: &str) -> io::Result<String> {
    let mut crlf = false;
    let mut lf = false;
    let mut bytes = original.bytes().peekable();
    while let Some(byte) = bytes.next() {
        match byte {
            b'\r' if bytes.next_if_eq(&b'\n').is_some() => crlf = true,
            b'\r' => return Err(invalid("CR 줄바꿈을 사용하는 파일은 저장할 수 없습니다.")),
            b'\n' => lf = true,
            _ => (),
        }
    }
    if lf && crlf {
        return Err(invalid("줄바꿈 형식이 혼합된 파일은 저장할 수 없습니다."));
    }
    if value.len() > LIMIT || value.contains('\0') || value.starts_with(BOM) {
        return Err(invalid(
            "5 MiB 이하의 UTF-8 텍스트만 저장할 수 있습니다. NUL과 추가 BOM은 지원하지 않습니다.",
        ));
    }
    let normalized = value.replace("\r\n", "\n").replace('\r', "\n");
    let mut output = String::new();
    if original.starts_with(BOM) {
        output.push(BOM);
    }
    if crlf {
        output.push_str(&normalized.replace('\n', "\r\n"));
    } else {
        output.push_str(&normalized);
    }
    if output.len() > LIMIT {
        return Err(invalid(
            "저장할 파일은 BOM과 줄바꿈을 포함해 5 MiB 이하여야 합니다.",
        ));
    }
    Ok(output)
}

fn verify(dir: &Dir, name: &str, expected: &Snapshot) -> io::Result<Metadata> {
    if id(&dir.0)? != expected.parent {
        return Err(conflict());
    }
    let file = dir.file(name)?;
    let (value, rev, metadata) = checked_text(&file, LIMIT, &|| false)?;
    if Some(&rev) != expected.revision.as_ref() || value != expected.value {
        return Err(conflict());
    }
    #[cfg(unix)]
    let singly_linked = {
        use std::os::unix::fs::MetadataExt;
        metadata.nlink() == 1
    };
    #[cfg(windows)]
    let singly_linked = super::platform::link_count(&file)? == 1;
    if !singly_linked {
        return Err(invalid("하드 링크가 있는 파일은 저장할 수 없습니다."));
    }
    if metadata.permissions().readonly() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "읽기 전용 파일에는 저장할 수 없습니다.",
        ));
    }
    // Replacement alone checks directory access, not permission to edit the file.
    if revision(&dir.writable_file(name)?)? != rev {
        return Err(conflict());
    }
    Ok(metadata)
}

fn apply_permissions(source: &Metadata, temp: &File) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let dest = temp.metadata()?;
        if (source.uid(), source.gid()) != (dest.uid(), dest.gid()) {
            return Err(invalid("파일의 소유자 또는 그룹을 유지할 수 없습니다."));
        }
        temp.set_permissions(std::fs::Permissions::from_mode(source.mode() & 0o777))
    }
    #[cfg(windows)]
    {
        super::platform::attributes(source, temp)
    }
}

pub fn save(
    root: &Path,
    key: Option<&str>,
    expected: &Snapshot,
    value: &str,
) -> io::Result<Snapshot> {
    if expected.value.len() > LIMIT {
        return Err(invalid("5 MiB를 넘는 파일은 읽기 전용입니다."));
    }
    if expected.parent.is_empty() {
        return Err(invalid("네트워크 공유 파일은 읽기 전용입니다."));
    }
    let (parent, name) = target(root, key)?;
    let dir = Dir::root(&parent)?;
    let metadata = verify(&dir, &name, expected)?;
    let output = encoded(&expected.value, value)?;
    let published = dir.publish(&name, true, |temp| {
        temp.write_all(output.as_bytes())?;
        apply_permissions(&metadata, temp)?;
        temp.set_modified(SystemTime::now())?;
        temp.sync_all()?;
        // Detect path swaps as well as changes to the entry in the pinned parent.
        verify(&Dir::root(&parent)?, &name, expected)?;
        Ok(())
    })?;
    Ok(Snapshot {
        large: false,
        value: output,
        parent: expected.parent.clone(),
        revision: revision(&published).ok(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_only_snapshot_cannot_save_even_to_a_valid_local_target() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().canonicalize().unwrap().join("sample.txt");
        std::fs::write(&path, "original").unwrap();
        let snapshot = open_read_only(&File::open(&path).unwrap(), &|| false).unwrap();
        assert_eq!(snapshot.value, "original");
        assert!(snapshot.revision.is_none());
        let error = save(&path, None, &snapshot, "changed").err().unwrap();
        assert!(error.to_string().contains("읽기 전용"));
        assert_eq!(std::fs::read_to_string(path).unwrap(), "original");
    }
}
