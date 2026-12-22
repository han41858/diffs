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
