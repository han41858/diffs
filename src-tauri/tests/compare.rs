use diffs::{compare, read_text};
use std::fs::{self, File};
use tempfile::tempdir;

#[test]
fn queries_real_volume_space_for_directories_only() {
    let temp = tempdir().unwrap();
    let left = temp.path().join("왼쪽");
    let right = temp.path().join("오른쪽");
    fs::create_dir(&left).unwrap();
    fs::create_dir(&right).unwrap();
    let file = left.join("sample");
    fs::write(&file, b"test").unwrap();

    // Siblings share a volume, but other processes can change available bytes
    // between calls, and a full volume can legitimately report zero.
    diffs::available_space(&left).unwrap();
    diffs::available_space(&right).unwrap();
    assert!(diffs::available_space(&file).is_err());
    assert!(diffs::available_space(&right.join("missing")).is_err());
}

#[test]
fn folder_parent_stops_at_the_root() {
    let temp = tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let child = root.join("child");
    fs::create_dir(&child).unwrap();
    assert_eq!(diffs::folder_parent(&child).unwrap(), Some(root.as_path()));
    let volume_root = root.ancestors().last().unwrap();
    assert_eq!(diffs::folder_parent(volume_root).unwrap(), None);
    #[cfg(windows)]
    assert_eq!(
        diffs::folder_parent(std::path::Path::new(r"C:\")).unwrap(),
        None
    );
}

#[test]
fn failed_replacement_keeps_the_previous_session_and_transfer_baseline() {
    use diffs::copy::Copies;
    use std::sync::Mutex;

    let temp = tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let left = root.join("left");
    let right = root.join("right");
    let new = root.join("new");
    for side in [&left, &right, &new] {
        fs::create_dir(side).unwrap();
        fs::write(side.join("item"), b"same").unwrap();
    }
    let copies = Mutex::new(Copies::default());
    let sessions = copies.lock().unwrap().comparisons();
    let previous = sessions
        .begin()
        .unwrap()
        .run(&copies, &left, &right, true)
        .unwrap();
    assert!(Copies::replace_comparison(&copies, &new.join("item"), &right, true).is_err());
    // The requested replacement root is valid, but the pair cannot be scanned.
    assert!(Copies::replace_comparison(&copies, &new, &root.join("missing"), true).is_err());
    assert_eq!(
        sessions.resolve(&previous.id, "item").unwrap().row.status,
        "same"
    );
    assert!(copies
        .lock()
        .unwrap()
        .prepare(&left, &right, vec!["item".into()])
        .is_ok());

    let next = Copies::replace_comparison(&copies, &new, &right, true).unwrap();
    assert!(sessions.resolve(&previous.id, "item").is_err());
    assert_eq!(
        sessions.resolve(&next.id, "item").unwrap().row.status,
        "same"
    );
}

#[test]
fn resuming_a_saved_comparison_commits_only_after_a_successful_local_scan() {
    use diffs::copy::Copies;
    use std::sync::Mutex;

    let temp = tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let left = root.join("left");
    let right = root.join("right");
    let next = root.join("next");
    for folder in [&left, &right, &next] {
        fs::create_dir(folder).unwrap();
        fs::write(folder.join("same"), b"same").unwrap();
        fs::create_dir(folder.join("skip")).unwrap();
        fs::write(folder.join("skip/item"), b"hidden").unwrap();
    }
    let copies = Mutex::new(Copies::default());
    let sessions = copies.lock().unwrap().comparisons();
    let old = sessions
        .begin()
        .unwrap()
        .run(&copies, &left, &right, true)
        .unwrap();
    assert!(Copies::validate_session_folder(&next).is_ok());
    assert!(Copies::validate_session_folder(&next.join("same")).is_err());
    assert!(Copies::resume_comparison(&copies, &next, &root.join("missing"), vec![]).is_err());
    assert!(Copies::resume_comparison(&copies, &next, &right, vec!["../skip".into()]).is_err());
    assert_eq!(
        sessions.resolve(&old.id, "same").unwrap().row.status,
        "same"
    );
    assert!(copies
        .lock()
        .unwrap()
        .prepare(&left, &right, vec!["same".into()])
        .is_ok());

    fs::write(next.join("new"), b"new").unwrap();
    let reopened = Copies::resume_comparison(&copies, &next, &right, vec!["skip".into()]).unwrap();
    assert!(sessions.resolve(&old.id, "same").is_err());
    assert!(reopened.rows.iter().any(|row| row.path == "new"));
    assert!(!reopened.rows.iter().any(|row| row.path.starts_with("skip")));
    assert_eq!(reopened.omitted, vec!["skip".to_string()]);
    assert!(copies.lock().unwrap().require_folder_write(&next).is_err());
}

#[test]
fn compares_bytes_and_relative_paths() {
    let a = tempdir().unwrap();
    let b = tempdir().unwrap();
    let (a, b) = (a.path(), b.path());
    let stamp = std::time::SystemTime::now();
    for root in [a, b] {
        fs::create_dir(root.join("src")).unwrap();
        fs::write(root.join("same"), [0, 1]).unwrap();
        let mut content = vec![0; 65537];
        content[65536] = if root == a { 1 } else { 2 };
        let path = root.join("src/data");
        fs::write(&path, content).unwrap();
        File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(stamp)
            .unwrap();
    }
    fs::write(a.join("left"), "a").unwrap();
    fs::write(b.join("right"), "b").unwrap();
    let rows = compare(a, b).unwrap();
    assert_eq!(
        rows.iter()
            .map(|r| (r.path.as_str(), r.status))
            .collect::<Vec<_>>(),
        [
            ("left", "left"),
            ("right", "right"),
            ("same", "same"),
            ("src", "same"),
            ("src/data", "changed")
        ]
    );
    assert!(rows[0].right.is_none());
    assert!(rows[1].left.is_none());
    assert!(compare(a, &b.join("missing")).is_err());
}

#[test]
fn reports_each_directorys_own_mtime_without_changing_equality() {
    use std::{
        path::Path,
        time::{Duration, UNIX_EPOCH},
    };

    fn set_directory_mtime(path: &Path, seconds: u64) {
        #[cfg(unix)]
        let dir = File::open(path).unwrap();
        #[cfg(windows)]
        let dir = {
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::Storage::FileSystem::{
                FILE_FLAG_BACKUP_SEMANTICS, FILE_WRITE_ATTRIBUTES,
            };
            File::options()
                .access_mode(FILE_WRITE_ATTRIBUTES)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
                .open(path)
                .unwrap()
        };
        dir.set_modified(UNIX_EPOCH + Duration::from_secs(seconds))
            .unwrap();
    }

    const BASE: u64 = 1_700_000_000;
    let a = tempdir().unwrap();
    let b = tempdir().unwrap();
    let (a, b) = (a.path(), b.path());
    for (root, offset) in [(a, 0), (b, 100)] {
        fs::create_dir_all(root.join("parent/empty")).unwrap();
        let file = root.join("parent/item");
        fs::write(&file, b"same").unwrap();
        File::options()
            .write(true)
            .open(file)
            .unwrap()
            .set_modified(UNIX_EPOCH + Duration::from_secs(BASE + offset + 60))
            .unwrap();
        set_directory_mtime(&root.join("parent/empty"), BASE + offset + 10);
        set_directory_mtime(&root.join("parent"), BASE + offset);
    }
    for path in ["only", "collision"] {
        fs::create_dir(a.join(path)).unwrap();
        set_directory_mtime(&a.join(path), BASE + 20);
    }
    fs::write(b.join("collision"), b"file").unwrap();

    let ms = |seconds| Some(((BASE + seconds) * 1000) as i64);
    let rows = compare(a, b).unwrap();
    for (path, left, right, status) in [
        ("parent", ms(0), ms(100), "same"),
        ("parent/empty", ms(10), ms(110), "same"),
        ("parent/item", None, None, "same"),
        ("only", ms(20), None, "left"),
        ("collision", ms(20), None, "error"),
    ] {
        let row = rows.iter().find(|row| row.path == path).unwrap();
        assert_eq!(row.status, status, "{path}");
        assert_eq!(
            [row.left_dir_modified, row.right_dir_modified],
            [left, right]
        );
    }
    let collision = rows.iter().find(|row| row.path == "collision").unwrap();
    assert!(collision.left_dir && collision.left.is_none() && collision.right.is_some());

    set_directory_mtime(&a.join("parent"), BASE + 200);
    let refreshed = compare(b, a).unwrap();
    let parent = refreshed.iter().find(|row| row.path == "parent").unwrap();
    assert_eq!(parent.status, "same");
    assert_eq!(parent.left_dir_modified, ms(100));
    assert_eq!(parent.right_dir_modified, ms(200));
}

#[test]
fn metadata_snapshot_supports_priority_paths_and_rejects_stale_requests() {
    use diffs::copy::Copies;
    use std::sync::Mutex;

    let left = tempdir().unwrap();
    let right = tempdir().unwrap();
    let (left, right) = (left.path(), right.path());
    let stamp = std::time::SystemTime::now();
    for (root, contents) in [(left, b"abc"), (right, b"xyz")] {
        let path = root.join("z-priority");
        fs::write(&path, contents).unwrap();
        File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(stamp)
            .unwrap();
        fs::write(root.join("a-equal"), b"same").unwrap();
        fs::write(root.join("removed"), b"gone").unwrap();
    }
    fs::write(left.join("size"), b"1").unwrap();
    fs::write(right.join("size"), b"12").unwrap();
    fs::write(left.join("only"), b"1").unwrap();
    fs::create_dir(left.join("collision")).unwrap();
    fs::write(right.join("collision"), b"file").unwrap();

    let copies = Mutex::new(Copies::default());
    let sessions = copies.lock().unwrap().comparisons();
    let old = sessions.begin().unwrap();
    let first = sessions
        .begin()
        .unwrap()
        .run(&copies, left, right, true)
        .unwrap();
    assert_eq!(
        first
            .rows
            .iter()
            .map(|r| (r.path.as_str(), r.status))
            .collect::<Vec<_>>(),
        [
            ("a-equal", "pending"),
            ("collision", "error"),
            ("only", "left"),
            ("removed", "pending"),
            ("size", "changed"),
            ("z-priority", "pending"),
        ]
    );
    assert!(old.run(&copies, right, left, true).is_err());
    let resolved = sessions.resolve(&first.id, "z-priority").unwrap();
    assert_eq!(resolved.id, first.id);
    assert_eq!(resolved.row.path, "z-priority");
    assert_eq!(resolved.row.status, "changed");
    assert_eq!(
        sessions.resolve(&first.id, "a-equal").unwrap().row.status,
        "same"
    );
    assert!(sessions.resolve(&first.id, "size").is_err());
    assert!(sessions.resolve(&first.id, "../z-priority").is_err());
    fs::remove_file(right.join("removed")).unwrap();
    let removed = sessions.resolve(&first.id, "removed").unwrap().row;
    assert_eq!(removed.path, "removed");
    assert_eq!(removed.status, "error");
    assert!(removed.error.is_some());

    // A replacement with the same size, bytes and timestamp is not the
    // file recorded by the metadata scan.
    let path = right.join("a-equal");
    let modified = fs::metadata(&path).unwrap().modified().unwrap();
    fs::rename(&path, right.join("old-equal")).unwrap();
    fs::write(&path, b"same").unwrap();
    File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(modified)
        .unwrap();
    assert_eq!(
        sessions.resolve(&first.id, "a-equal").unwrap().row.status,
        "error"
    );

    let second = sessions
        .begin()
        .unwrap()
        .run(&copies, right, left, true)
        .unwrap();
    assert_ne!(first.id, second.id);
    assert!(sessions.cancel(&first.id).is_err());
    assert!(sessions.resolve(&first.id, "a-equal").is_err());
    assert_eq!(
        sessions.resolve(&second.id, "a-equal").unwrap().row.status,
        "same"
    );
    sessions.cancel(&second.id).unwrap();
    assert!(sessions.resolve(&second.id, "a-equal").is_err());

    let complete = sessions
        .begin()
        .unwrap()
        .run(&copies, left, right, false)
        .unwrap();
    assert!(complete.rows.iter().all(|row| row.status != "pending"));
    assert_eq!(
        complete.rows.last().unwrap().status,
        compare(left, right).unwrap().last().unwrap().status
    );
}

#[test]
fn rejects_non_text_and_missing_files() {
    let root = tempdir().unwrap();
    let file = root.path().join("sample");
    assert!(read_text(&file).is_err());
    for bytes in [vec![0], vec![255], vec![1; 5242881]] {
        fs::write(&file, bytes).unwrap();
        assert!(read_text(&file).is_err());
    }
    fs::write(&file, "안녕\n").unwrap();
    assert_eq!(read_text(&file).unwrap(), "안녕\n");
}

#[test]
#[cfg(unix)]
fn reports_collisions_and_skips_links() {
    let a = tempdir().unwrap();
    let b = tempdir().unwrap();
    fs::create_dir(a.path().join("sub")).unwrap();
    fs::write(b.path().join("sub"), "data").unwrap();
    std::os::unix::fs::symlink(a.path(), a.path().join("cycle")).unwrap();
    let rows = compare(a.path(), b.path()).unwrap();
    assert_eq!(rows.len(), 2);
    assert!(rows
        .iter()
        .all(|r| r.status == "error" && r.error.is_some()));
}

#[test]
#[cfg(any(
    windows,
    target_os = "macos",
    all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    )
))]
fn image_reads_only_bounded_regular_files_under_the_root() {
    use diffs::{read_image, read_image_file};
    use std::path::{Path, MAIN_SEPARATOR_STR};

    let temp = tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    fs::create_dir(root.join("sub")).unwrap();
    let path = root.join("sub").join("pixel.PNG");
    // This test exercises byte transport; image decoding is tested in the browser.
    let signature = b"\x89PNG\r\n\x1a\n";
    fs::write(&path, signature).unwrap();
    assert_eq!(
        read_image(&root, "sub/pixel.PNG").unwrap().as_slice(),
        signature
    );
    assert_eq!(read_image_file(&path).unwrap().as_slice(), signature);

    fs::create_dir(root.join("directory.png")).unwrap();
    fs::write(root.join("sub").join("unsupported.gif"), signature).unwrap();
    for key in [
        "",
        "directory.png",
        "missing.png",
        "sub/unsupported.gif",
        "sub/../sub/pixel.PNG",
        "sub/./pixel.PNG",
        "/sub/pixel.PNG",
        "sub//pixel.PNG",
        "sub/pixel.PNG/",
    ] {
        assert!(read_image(&root, key).is_err(), "{key}");
    }
    assert!(read_image(Path::new("sub"), "pixel.PNG").is_err());
    assert!(read_image_file(Path::new("sub/pixel.PNG")).is_err());
    for key in [
        "directory.png",
        "sub/unsupported.gif",
        "sub/../sub/pixel.PNG",
        "sub/pixel.PNG/",
        "sub/pixel.PNG/.",
    ] {
        // Append raw components so joining a verbatim Windows path cannot normalize them.
        let mut candidate = root.as_os_str().to_os_string();
        candidate.push(MAIN_SEPARATOR_STR);
        candidate.push(key.replace('/', MAIN_SEPARATOR_STR));
        let candidate = Path::new(&candidate);
        assert!(read_image_file(candidate).is_err(), "{candidate:?}");
    }

    let limit = 16 * 1024 * 1024;
    for size in [limit, limit + 1] {
        File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(size)
            .unwrap();
        for result in [read_image(&root, "sub/pixel.PNG"), read_image_file(&path)] {
            if size == limit {
                assert_eq!(result.unwrap().len() as u64, limit);
            } else {
                assert!(result.is_err());
            }
        }
    }
}

#[test]
#[cfg(any(
    target_os = "macos",
    all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    )
))]
fn image_reads_reject_unix_symlinks_and_sockets() {
    use diffs::{read_image, read_image_file};
    use std::os::unix::{fs::symlink, net::UnixListener};

    let temp = tempdir().unwrap();
    let base = temp.path().canonicalize().unwrap();
    let root = base.join("root");
    fs::create_dir_all(root.join("sub")).unwrap();
    let path = root.join("sub/pixel.PNG");
    fs::write(&path, [0]).unwrap();
    symlink(&path, root.join("link.png")).unwrap();
    symlink(root.join("sub"), root.join("alias")).unwrap();
    symlink(&root, base.join("root-link")).unwrap();
    let _socket = UnixListener::bind(root.join("socket.png")).unwrap();
    for key in ["link.png", "alias/pixel.PNG", "socket.png"] {
        assert!(read_image(&root, key).is_err(), "{key}");
        assert!(read_image_file(&root.join(key)).is_err(), "{key}");
    }
    let root_link = base.join("root-link");
    assert!(read_image(&root_link, "sub/pixel.PNG").is_err());
    assert!(read_image_file(&root_link.join("sub/pixel.PNG")).is_err());
}

#[test]
#[cfg(windows)]
fn image_reads_windows_drive_paths_and_rejects_ambiguous_names() {
    use diffs::{read_image, read_image_file};
    use std::path::Path;

    let temp = tempdir().unwrap();
    let canonical = temp.path().canonicalize().unwrap();
    let plain = canonical.to_str().unwrap().strip_prefix(r"\\?\").unwrap();
    let nested = canonical.join(r"한 글\중첩");
    fs::create_dir_all(&nested).unwrap();
    fs::write(nested.join("pixel.PNG"), [1, 2, 3]).unwrap();

    let key = "한 글/중첩/pixel.PNG";
    for root in [canonical.as_path(), Path::new(plain)] {
        assert_eq!(read_image(root, key).unwrap(), [1, 2, 3]);
        assert_eq!(
            read_image_file(&root.join(r"한 글\중첩\pixel.PNG")).unwrap(),
            [1, 2, 3]
        );
    }

    // The stream really exists and has a supported-looking suffix.
    let stream = r"한 글\중첩\pixel.PNG:preview.png";
    fs::write(canonical.join(stream), [4]).unwrap();
    for name in [stream, r"한 글\중첩\NUL.png", r"한 글 \중첩\pixel.PNG"] {
        assert!(read_image_file(&canonical.join(name)).is_err(), "{name}");
        assert!(
            read_image(&canonical, &name.replace('\\', "/")).is_err(),
            "{name}"
        );
    }
    for invalid in [
        r"한 글\중첩\pixel.PNG",
        r"..\pixel.PNG",
        "C:pixel.PNG",
        "C:/pixel.PNG",
    ] {
        assert!(read_image(&canonical, invalid).is_err(), "{invalid}");
    }
    let dotted = format!(r"{plain}\한 글\.");
    assert!(read_image(Path::new(&dotted), "중첩/pixel.PNG").is_err());
    assert!(read_image_file(Path::new(&format!(r"{dotted}\중첩\pixel.PNG"))).is_err());
    for root in [
        r"C:",
        r"\\.\C:\",
        r"\\server\share\",
        r"\\?\UNC\server\share\",
    ] {
        assert!(read_image(Path::new(root), "pixel.PNG").is_err(), "{root}");
        let candidate = Path::new(root).join("pixel.PNG");
        assert!(read_image_file(&candidate).is_err(), "{candidate:?}");
    }
}

#[test]
#[cfg(windows)]
fn image_reads_reject_windows_junctions() {
    use diffs::{read_image, read_image_file};
    use std::path::Path;
    use std::process::Command;

    let temp = tempdir().unwrap();
    let canonical = temp.path().canonicalize().unwrap();
    let base = Path::new(canonical.to_str().unwrap().strip_prefix(r"\\?\").unwrap());
    let root = base.join("root");
    let target = base.join("outside");
    let alias = root.join("alias.png");
    fs::create_dir(&root).unwrap();
    fs::create_dir(&target).unwrap();
    fs::write(target.join("pixel.PNG"), [1]).unwrap();

    // A directory junction on NTFS doesn't need the symbolic-link privilege.
    let result = Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "New-Item -ItemType Junction -Path $env:DIFFS_TEST_ALIAS -Target $env:DIFFS_TEST_TARGET -ErrorAction Stop | Out-Null",
        ])
        .env("DIFFS_TEST_ALIAS", &alias)
        .env("DIFFS_TEST_TARGET", &target)
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    assert_eq!(fs::read(alias.join("pixel.PNG")).unwrap(), [1]);

    assert!(read_image(&root, "alias.png/pixel.PNG").is_err());
    assert!(read_image(&alias, "pixel.PNG").is_err());
    assert!(read_image_file(&alias.join("pixel.PNG")).is_err());
    assert!(read_image(&root, "alias.png").is_err());
    assert!(read_image_file(&alias).is_err());
    fs::remove_dir(&alias).unwrap();
}

#[test]
#[cfg(not(any(
    windows,
    target_os = "macos",
    all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    )
)))]
fn image_reads_fail_on_unsupported_platforms() {
    use diffs::{read_image, read_image_file};

    let temp = tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let path = root.join("pixel.png");
    fs::write(&path, [0]).unwrap();
    assert!(read_image(&root, "pixel.png").is_err());
    assert!(read_image_file(&path).is_err());
}

#[test]
fn records_empty_and_nested_folders_on_each_side() {
    let a = tempdir().unwrap();
    let b = tempdir().unwrap();
    fs::create_dir_all(a.path().join("common/empty")).unwrap();
    fs::create_dir_all(b.path().join("common/other")).unwrap();
    let rows = compare(a.path(), b.path()).unwrap();
    assert_eq!(
        rows.iter()
            .map(|r| (r.path.as_str(), r.left_dir, r.right_dir))
            .collect::<Vec<_>>(),
        [
            ("common", true, true),
            ("common/empty", true, false),
            ("common/other", false, true)
        ]
    );
}
