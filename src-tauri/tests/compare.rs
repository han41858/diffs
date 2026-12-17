use diffs::{compare, read_text};
use std::fs::{self, File};
use tempfile::tempdir;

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
    target_os = "macos",
    all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    )
))]
fn image_reads_only_bounded_regular_files_under_the_root() {
    use diffs::{read_image, read_image_file};
    use std::os::unix::{fs::symlink, net::UnixListener};

    let temp = tempdir().unwrap();
    let base = temp.path().canonicalize().unwrap();
    let root = base.join("root");
    fs::create_dir_all(root.join("sub")).unwrap();
    let path = root.join("sub/pixel.PNG");
    // This test exercises byte transport; image decoding is tested in the browser.
    let signature = b"\x89PNG\r\n\x1a\n";
    fs::write(&path, signature).unwrap();
    assert_eq!(
        read_image(&root, "sub/pixel.PNG").unwrap().as_slice(),
        signature
    );

    assert_eq!(read_image_file(&path).unwrap().as_slice(), signature);

    symlink(&path, root.join("link.png")).unwrap();
    symlink(root.join("sub"), root.join("alias")).unwrap();
    symlink(&root, base.join("root-link")).unwrap();
    fs::create_dir(root.join("directory.png")).unwrap();
    let _socket = UnixListener::bind(root.join("socket.png")).unwrap();
    for key in [
        "link.png",
        "alias/pixel.PNG",
        "directory.png",
        "socket.png",
        "missing.png",
        "sub/../sub/pixel.PNG",
        "/sub/pixel.PNG",
        "sub//pixel.PNG",
    ] {
        assert!(read_image(&root, key).is_err(), "{key}");
    }
    assert!(read_image(&base.join("root-link"), "sub/pixel.PNG").is_err());

    fs::write(root.join("sub/unsupported.gif"), signature).unwrap();
    for path in [
        root.join("link.png"),
        root.join("alias/pixel.PNG"),
        base.join("root-link/sub/pixel.PNG"),
        root.join("directory.png"),
        root.join("socket.png"),
        root.join("sub/../sub/pixel.PNG"),
        root.join("sub/pixel.PNG/"),
        root.join("sub/pixel.PNG/."),
        root.join("sub/unsupported.gif"),
        "sub/pixel.PNG".into(),
    ] {
        assert!(read_image_file(&path).is_err(), "{path:?}");
    }

    let file = File::options().write(true).open(&path).unwrap();
    let limit = 16 * 1024 * 1024;
    file.set_len(limit).unwrap();
    assert_eq!(
        read_image(&root, "sub/pixel.PNG").unwrap().len() as u64,
        limit
    );
    assert_eq!(read_image_file(&path).unwrap().len() as u64, limit);
    file.set_len(limit + 1).unwrap();
    assert!(read_image(&root, "sub/pixel.PNG").is_err());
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
