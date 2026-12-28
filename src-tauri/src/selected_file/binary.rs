use crate::copy::revision;
use std::{
    fs::File,
    io::{self, Read},
};

const LIMIT: usize = 1024 * 1024;
const CHUNK: usize = 64 * 1024;
const SIZE_ERROR: &str = "Hex 비교는 파일당 1 MiB까지 읽을 수 있습니다. 비교하지 않았습니다.";
const CHANGED: &str = "읽는 중 파일이 변경되었습니다. 다시 비교하세요.";

pub(crate) fn read(file: &File, cancelled: &dyn Fn() -> bool) -> io::Result<Vec<u8>> {
    let check_cancelled = || {
        if cancelled() {
            Err(io::Error::other("Hex 읽기를 취소했습니다."))
        } else {
            Ok(())
        }
    };
    check_cancelled()?;
    let before = revision(file)?;
    let len = file.metadata()?.len();
    if len > LIMIT as u64 {
        return Err(io::Error::other(SIZE_ERROR));
    }
    // Allocate at most LIMIT, even if the file grows while open.
    let mut bytes = vec![0; len as usize];
    let mut reader = file;
    for chunk in bytes.chunks_mut(CHUNK) {
        check_cancelled()?;
        reader.read_exact(chunk).map_err(|error| {
            if error.kind() == io::ErrorKind::UnexpectedEof {
                io::Error::other(CHANGED)
            } else {
                error
            }
        })?;
    }
    check_cancelled()?;
    if reader.read(&mut [0])? != 0 || revision(file)? != before {
        return Err(io::Error::other(CHANGED));
    }
    check_cancelled()?;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::selected_file::Selections;
    use std::{cell::Cell, fs};

    #[test]
    fn reads_raw_bytes_for_direct_and_relative_selections() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        fs::create_dir(root.join("nested")).unwrap();
        let left = [0, 65, 66, 67, 255];
        let right = [1, 65, 0, 67, 128, 0];
        let path = root.join("left.bin");
        fs::write(&path, left).unwrap();
        fs::write(root.join("nested/right.bin"), right).unwrap();
        fs::write(root.join("empty.bin"), []).unwrap();
        let files = Selections::default();
        let a = files.read_binary(&path, None, None, &|| false).unwrap();
        let b = files
            .read_binary(&root, Some("nested/right.bin"), None, &|| false)
            .unwrap();
        assert_eq!(a, left);
        assert_eq!(b, right);
        let changed: Vec<_> = (0..a.len()).filter(|&i| a[i] != b[i]).collect();
        assert_eq!(changed, [0, 2, 4]);
        assert_eq!(&b[a.len()..], &[0]);
        assert!(files
            .read_binary(&root, Some("empty.bin"), None, &|| false)
            .unwrap()
            .is_empty());
        for key in ["../left.bin", "missing.bin", "nested"] {
            assert!(files
                .read_binary(&root, Some(key), None, &|| false)
                .is_err());
        }
        assert!(files
            .read_binary(&path, None, Some("invalid"), &|| false)
            .is_err());
    }

    #[test]
    fn enforces_limit_and_rejects_interrupted_reads() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().canonicalize().unwrap().join("limit.bin");
        let bytes = vec![0xa5; LIMIT];
        fs::write(&path, &bytes).unwrap();
        let files = Selections::default();
        assert_eq!(
            files.read_binary(&path, None, None, &|| false).unwrap(),
            bytes
        );
        let checks = Cell::new(0);
        let interrupted = files.read_binary(&path, None, None, &|| {
            let n = checks.get() + 1;
            checks.set(n);
            n >= 3
        });
        assert!(interrupted.unwrap_err().contains("취소"));
        fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len((LIMIT + 1) as u64)
            .unwrap();
        assert_eq!(
            files.read_binary(&path, None, None, &|| false).unwrap_err(),
            SIZE_ERROR
        );
    }
}
