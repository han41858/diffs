use diffs::{compare, copy::text};
use std::{fs, time::SystemTime};
use tempfile::tempdir;

#[test]
fn saves_twice_preserving_format_and_refreshes_comparison() {
    let temp = tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let left = root.join("left");
    let right = root.join("right");
    for side in [&left, &right] {
        fs::create_dir_all(side.join("nested")).unwrap();
    }
    let key = "nested/sample.txt";
    let file = left.join(key);
    fs::write(&file, "\u{feff}left\r\nline\r\n").unwrap();
    fs::write(right.join(key), "\u{feff}right\r\nline\r\n").unwrap();
    let old = SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
    fs::File::options()
        .write(true)
        .open(&file)
        .unwrap()
        .set_modified(old)
        .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&file, fs::Permissions::from_mode(0o751)).unwrap();
    }
    let file_status = || {
        compare(&left, &right)
            .unwrap()
            .into_iter()
            .find(|row| row.path == key)
            .unwrap()
            .status
    };
    assert_eq!(file_status(), "changed");
    let before = text::open(&left, Some(key)).unwrap();
    let saved = text::save(&left, Some(key), &before, "right\nline\n").unwrap();
    assert_eq!(fs::read(&file).unwrap(), b"\xef\xbb\xbfright\r\nline\r\n");
    assert_eq!(file_status(), "same");
    assert!(fs::metadata(&file).unwrap().modified().unwrap() > old);
    assert!(text::save(&left, Some(key), &before, "stale\n").is_err());
    text::save(&file, None, &saved, "again\n").unwrap();
    assert_eq!(fs::read(&file).unwrap(), b"\xef\xbb\xbfagain\r\n");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&file).unwrap().permissions().mode() & 0o777,
            0o751
        );
    }
    assert_eq!(fs::read_dir(file.parent().unwrap()).unwrap().count(), 1);
}

#[test]
fn rejects_external_changes_invalid_text_paths_and_readonly_files() {
    let temp = tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let file = root.join("sample.txt");
    fs::write(&file, "old\n").unwrap();
    let before = text::open(&file, None).unwrap();
    fs::write(&file, "new\n").unwrap();
    assert!(text::save(&file, None, &before, "mine\n").is_err());
    assert_eq!(fs::read_to_string(&file).unwrap(), "new\n");
    let current = text::open(&file, None).unwrap();
    assert!(text::save(&root, Some("../sample.txt"), &current, "mine\n").is_err());
    assert!(text::save(&file, None, &current, "\0").is_err());
    assert!(text::save(&file, None, &current, &"x".repeat(5 * 1024 * 1024 + 1)).is_err());
    text::save(&file, None, &current, "plain\r\n").unwrap();
    assert_eq!(fs::read(&file).unwrap(), b"plain\n");
    let original_permissions = fs::metadata(&file).unwrap().permissions();
    let mut permissions = original_permissions.clone();
    permissions.set_readonly(true);
    fs::set_permissions(&file, permissions).unwrap();
    let readonly = text::open(&file, None).unwrap();
    let rejected = text::save(&file, None, &readonly, "mine\n");
    fs::set_permissions(&file, original_permissions).unwrap();
    assert_eq!(
        rejected.err().unwrap().kind(),
        std::io::ErrorKind::PermissionDenied
    );
    assert_eq!(fs::read(&file).unwrap(), b"plain\n");
    fs::write(&file, "mixed\r\nline\n").unwrap();
    let mixed = text::open(&file, None).unwrap();
    assert!(text::save(&file, None, &mixed, "mine\n").is_err());
    assert_eq!(fs::read(&file).unwrap(), b"mixed\r\nline\n");
    assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
}

#[cfg(unix)]
#[test]
fn rejects_linked_paths_replaced_entries_and_special_files() {
    use std::os::unix::fs::symlink;

    let temp = tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let folder = root.join("real");
    fs::create_dir(&folder).unwrap();
    let path = folder.join("sample.txt");
    let external = root.join("external.txt");
    fs::write(&path, "old").unwrap();
    fs::write(&external, "outside").unwrap();
    let before = text::open(&path, None).unwrap();
    fs::remove_file(&path).unwrap();
    symlink(&external, &path).unwrap();
    assert!(text::save(&path, None, &before, "mine").is_err());
    assert!(text::open(&path, None).is_err());
    let alias = root.join("alias");
    symlink(&folder, &alias).unwrap();
    assert!(text::open(&alias, Some("sample.txt")).is_err());
    fs::remove_file(&path).unwrap();
    fs::hard_link(&external, &path).unwrap();
    let hard_link = text::open(&path, None).unwrap();
    assert!(text::save(&path, None, &hard_link, "mine").is_err());
    assert_eq!(fs::read_to_string(external).unwrap(), "outside");
    let socket = root.join("socket");
    let _listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
    assert!(text::open(&socket, None).is_err());
}

#[test]
fn reopens_unicode_in_each_utf8_format_and_preserves_external_edits() {
    let temp = tempdir().unwrap();
    let path = temp.path().canonicalize().unwrap().join("unicode.txt");
    for bom in ["", "\u{feff}"] {
        for eol in ["\n", "\r\n"] {
            let original = format!("{bom}원본{eol}한글{eol}");
            fs::write(&path, &original).unwrap();
            let before = text::open(&path, None).unwrap();
            assert_eq!(before.value, original);

            let expected = format!("{bom}편집{eol}한글🙂{eol}");
            let saved = text::save(&path, None, &before, "편집\n한글🙂\n").unwrap();
            assert_eq!(saved.value, expected);
            assert_eq!(fs::read(&path).unwrap(), expected.as_bytes());
            let reopened = text::open(&path, None).unwrap();
            assert_eq!(reopened.value, expected);

            let external = format!("{bom}외부{eol}한글🙂{eol}");
            assert_eq!(external.len(), expected.len());
            fs::write(&path, &external).unwrap();
            assert!(text::save(&path, None, &reopened, "덮어쓰기\n").is_err());
            assert_eq!(fs::read(&path).unwrap(), external.as_bytes());
        }
    }
    assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
}

#[test]
fn save_limit_counts_bom_and_expanded_line_endings() {
    let temp = tempdir().unwrap();
    let path = temp.path().canonicalize().unwrap().join("boundary.txt");
    let limit = 5 * 1024 * 1024;
    let original = "\u{feff}원본\r\n";
    fs::write(&path, original).unwrap();
    let before = text::open(&path, None).unwrap();
    let padding = "a".repeat(limit - "\u{feff}한글🙂\r\n".len());
    let value = format!("한글🙂{padding}\n");
    let expected = format!("\u{feff}한글🙂{padding}\r\n");
    assert_eq!(expected.len(), limit);
    assert!(text::save(&path, None, &before, &format!("{value}x")).is_err());
    assert_eq!(fs::read(&path).unwrap(), original.as_bytes());
    assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);

    let saved = text::save(&path, None, &before, &value).unwrap();
    assert_eq!(saved.value, expected);
    assert_eq!(fs::read(&path).unwrap(), expected.as_bytes());
    let reopened = text::open(&path, None).unwrap();
    assert!(!reopened.large);
    assert_eq!(reopened.value, expected);
}

#[test]
fn view_limit_does_not_authorize_saving_and_reads_can_stop() {
    let tmp = tempdir().unwrap();
    let path = tmp.path().canonicalize().unwrap().join("large.txt");
    let mib = 1024 * 1024;
    for size in [
        5 * mib - 1,
        5 * mib,
        5 * mib + 1,
        8 * mib - 1,
        8 * mib,
        8 * mib + 1,
    ] {
        let mut data = "한글".repeat(size / 6);
        data.push_str(&"a".repeat(size % 6));
        fs::write(&path, &data).unwrap();
        let start = std::time::Instant::now();
        let result = text::open(&path, None);
        eprintln!("text read: {size} bytes {:?}", start.elapsed());
        if size > 8 * mib {
            assert!(result.is_err());
            continue;
        }
        let snapshot = result.unwrap();
        assert_eq!(snapshot.value, data);
        assert_eq!(snapshot.large, size > 5 * mib);
        if size > 5 * mib {
            assert!(text::save(&path, None, &snapshot, "small").is_err());
            assert_eq!(fs::read_to_string(&path).unwrap(), data);
        } else {
            text::save(&path, None, &snapshot, "small").unwrap();
        }
    }
    fs::write(&path, vec![b'a'; 6 * mib]).unwrap();
    let calls = std::cell::Cell::new(0);
    let cancelled = text::open_cancellable(&path, None, &|| {
        calls.set(calls.get() + 1);
        calls.get() >= 3
    });
    assert!(cancelled.err().unwrap().to_string().contains("취소"));
    assert_eq!(calls.get(), 3);
    let mut data = vec![b'a'; 6 * mib];
    for invalid in [0, 255] {
        *data.last_mut().unwrap() = invalid;
        fs::write(&path, &data).unwrap();
        assert!(text::open(&path, None).is_err());
    }
}
