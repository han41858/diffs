use crate::copy::revision;
use std::{
    fs::File,
    io::{self, Read},
};

const LIMIT: usize = 1024 * 1024;
const CHUNK: usize = 64 * 1024;
const SIZE_ERROR: &str = "바이트 읽기는 파일당 1 MiB까지 가능합니다. 비교하지 않았습니다.";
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

    fn stored_zip(entries: &[(&str, u8)]) -> Vec<u8> {
        let mut bytes = Vec::new();
        let mut central = Vec::new();
        for (name, value) in entries {
            let crc: u32 = if *value == b'A' {
                0xd3d99e8b
            } else {
                0x4ad0cf31
            };
            let mut local = [0; 30];
            local[..4].copy_from_slice(b"PK\x03\x04");
            local[4] = 20;
            local[14..18].copy_from_slice(&crc.to_le_bytes());
            local[18] = 1;
            local[22] = 1;
            local[26..28].copy_from_slice(&(name.len() as u16).to_le_bytes());
            let mut entry = [0; 46];
            entry[..4].copy_from_slice(b"PK\x01\x02");
            entry[4] = 20;
            entry[6] = 20;
            entry[16..28].copy_from_slice(&local[14..26]);
            entry[28..30].copy_from_slice(&local[26..28]);
            entry[42..46].copy_from_slice(&(bytes.len() as u32).to_le_bytes());
            central.extend_from_slice(&entry);
            central.extend_from_slice(name.as_bytes());
            bytes.extend_from_slice(&local);
            bytes.extend_from_slice(name.as_bytes());
            bytes.push(*value);
        }
        let mut end = [0; 22];
        end[..4].copy_from_slice(b"PK\x05\x06");
        end[8..10].copy_from_slice(&(entries.len() as u16).to_le_bytes());
        end[10..12].copy_from_slice(&(entries.len() as u16).to_le_bytes());
        end[12..16].copy_from_slice(&(central.len() as u32).to_le_bytes());
        end[16..20].copy_from_slice(&(bytes.len() as u32).to_le_bytes());
        bytes.extend(central);
        bytes.extend(end);
        bytes
    }

    #[test]
    fn zip_inputs_pass_the_read_only_native_boundary_without_extraction() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let left = stored_zip(&[("body.txt", b'A'), ("left.txt", b'A')]);
        let right = stored_zip(&[("body.txt", b'B')]);
        let duplicate = stored_zip(&[("body.txt", b'A'), ("body.txt", b'B')]);
        let mut corrupt = right.clone();
        corrupt.pop();
        let mut oversized = left.clone();
        oversized.resize(LIMIT + 1, 0);
        let names: Vec<_> = (0..800)
            .map(|i| format!("folder/item-{i:04}.txt"))
            .collect();
        let entries: Vec<_> = names.iter().map(|name| (name.as_str(), b'A')).collect();
        let multi_chunk = stored_zip(&entries);
        assert!((CHUNK + 1..=LIMIT).contains(&multi_chunk.len()));
        let samples = [
            ("left.zip", left),
            ("right.zip", right),
            ("duplicate.zip", duplicate),
            ("corrupt.zip", corrupt),
            ("oversized.zip", oversized),
            ("multi-chunk.zip", multi_chunk),
        ];
        for (name, bytes) in &samples {
            fs::write(root.join(name), bytes).unwrap();
        }
        let files = Selections::default();
        // The WebView validates and compares ZIP records; the native reader
        // must deliver the original bytes, without touching archive paths.
        for (name, bytes) in &samples {
            let read = files.read_binary(&root, Some(name), None, &|| false);
            if bytes.len() > LIMIT {
                assert_eq!(read.unwrap_err(), SIZE_ERROR);
            } else {
                assert_eq!(read.unwrap().as_slice(), bytes.as_slice());
            }
        }
        assert!(files
            .read_binary(&root.join("left.zip"), None, None, &|| true)
            .is_err());
        let checks = Cell::new(0);
        let interrupted = files.read_binary(&root, Some("multi-chunk.zip"), None, &|| {
            checks.set(checks.get() + 1);
            // Check once on entry and once before each chunk.
            checks.get() >= 3
        });
        assert_eq!(checks.get(), 3);
        assert_eq!(interrupted.unwrap_err(), "Hex 읽기를 취소했습니다.");
        assert_eq!(fs::read_dir(&root).unwrap().count(), samples.len());
        for (name, bytes) in &samples {
            assert_eq!(&fs::read(root.join(name)).unwrap(), bytes);
        }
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
