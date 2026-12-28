use diffs::{copy::Copies, transfer::Control};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};

fn roots() -> (tempfile::TempDir, PathBuf, PathBuf) {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let (left, right) = (root.join("left"), root.join("right"));
    fs::create_dir(&left).unwrap();
    fs::create_dir(&right).unwrap();
    (tmp, left, right)
}

fn scan(copies: &Mutex<Copies>, left: &Path, right: &Path) -> String {
    let request = copies.lock().unwrap().begin_comparison().unwrap();
    request.run(copies, left, right, true).unwrap().id
}

#[test]
fn entry_handoff_checks_orientation_membership_type_and_revision() {
    let (_tmp, left, right) = roots();
    fs::create_dir(right.join("docs")).unwrap();
    let document = "docs/a & b.txt";
    fs::write(right.join(document), "document").unwrap();
    fs::write(right.join("script.cmd"), "not launched").unwrap();
    fs::write(right.join("renamed.txt"), b"MZnot a document").unwrap();
    let copies = Mutex::new(Copies::default());
    let baseline = scan(&copies, &right, &left);
    let copies = copies.lock().unwrap();
    let roots = [left.as_path(), right.as_path()];
    let check = |side, key: &str, opening| {
        copies.with_entry_path(&baseline, roots, side, key, opening, |path| {
            Ok(path.to_path_buf())
        })
    };
    // Path equality on Windows can mask mixed separators. Check the exact OS string.
    let expected = right.join("docs").join("a & b.txt");
    for opening in [true, false] {
        let actual = check(1, document, opening).unwrap();
        assert_eq!(actual.as_os_str(), expected.as_os_str());
        #[cfg(windows)]
        assert!(actual.to_string_lossy().ends_with(r"\docs\a & b.txt"));
    }
    assert_eq!(check(1, "docs", false).unwrap(), right.join("docs"));
    assert!(check(0, document, true).is_err());
    assert!(check(2, document, true).is_err());
    assert!(check(1, "docs", true).is_err());
    assert!(check(1, "script.cmd", true).is_err());
    assert!(check(1, "renamed.txt", true).is_err());
    assert!(check(1, "../right/docs/a & b.txt", false).is_err());
    assert!(copies
        .with_entry_path::<()>("stale", roots, 1, document, false, |_| panic!(
            "stale handoff"
        ))
        .is_err());
    assert!(copies
        .with_entry_path::<()>(
            &baseline,
            [left.as_path(), left.as_path()],
            1,
            document,
            false,
            |_| panic!("wrong pair"),
        )
        .is_err());
    fs::write(right.join("new.txt"), "not compared").unwrap();
    assert!(check(1, "new.txt", false).is_err());
    fs::write(right.join(document), "changed since comparison").unwrap();
    assert!(check(1, document, false).is_err());
}

#[test]
fn nested_rename_updates_both_spellings_ancestors_and_comparison_generation() {
    let (_tmp, left, right) = roots();
    fs::create_dir_all(left.join("parent/old/nested")).unwrap();
    fs::create_dir_all(right.join("parent/old")).unwrap();
    fs::write(left.join("parent/old/nested/item"), "source").unwrap();
    fs::write(right.join("parent/old/peer"), "peer").unwrap();
    for root in [&left, &right] {
        fs::write(root.join("untouched"), "same").unwrap();
    }
    let copies = Mutex::new(Copies::default());
    let baseline = scan(&copies, &right, &left);
    let mut copies = copies.lock().unwrap();
    let sessions = copies.comparisons();
    let approval = copies
        .prepare(&left, &right, vec!["untouched".into()])
        .unwrap();
    let renamed = copies
        .rename(&baseline, [&left, &right], 0, "parent/old", "new")
        .unwrap();
    assert_eq!(renamed.path, "parent/new");
    assert!(renamed.patch.errors.is_empty());
    let rows: Vec<_> = renamed
        .patch
        .rows
        .iter()
        .map(|row| (row.path.as_str(), row.status))
        .collect();
    assert!(rows.contains(&("parent", "same")));
    assert!(rows.contains(&("parent/old", "right")));
    assert!(rows.contains(&("parent/new/nested/item", "left")));
    assert!(renamed
        .patch
        .removed
        .contains(&"parent/old/nested/item".into()));
    assert!(!left.join("parent/old").exists());
    assert_eq!(
        fs::read(left.join("parent/new/nested/item")).unwrap(),
        b"source"
    );
    assert_eq!(fs::read(right.join("parent/old/peer")).unwrap(), b"peer");
    assert!(sessions.resolve(&baseline, "untouched").is_err());
    let next = renamed.patch.comparison_id.unwrap();
    assert_eq!(
        sessions.resolve(&next, "untouched").unwrap().row.status,
        "same"
    );
    assert!(copies
        .execute(approval.id, Default::default(), &Control::default(), |_| {})
        .is_err());

    let file = copies
        .rename(
            &baseline,
            [&left, &right],
            1,
            "parent/old/peer",
            "renamed.txt",
        )
        .unwrap();
    assert!(file.patch.errors.is_empty());
    assert_eq!(file.patch.removed, ["parent/old/peer"]);
    assert_eq!(fs::read(right.join(file.path)).unwrap(), b"peer");
}

#[test]
fn deferred_rename_refines_only_current_metadata() {
    let (_tmp, left, right) = roots();
    fs::create_dir(left.join("old")).unwrap();
    fs::create_dir(right.join("new")).unwrap();
    for name in ["different", "edited"] {
        fs::write(left.join("old").join(name), b"abc").unwrap();
        fs::write(right.join("new").join(name), b"def").unwrap();
    }
    let copies = Mutex::new(Copies::default());
    let baseline = scan(&copies, &right, &left);
    let mut copies = copies.lock().unwrap();
    let sessions = copies.comparisons();
    let renamed = copies
        .rename_with_precision(&baseline, [&left, &right], 0, "old", "new", true)
        .unwrap();
    assert!(renamed.patch.errors.is_empty());
    for name in ["new/different", "new/edited"] {
        assert!(renamed
            .patch
            .rows
            .iter()
            .any(|row| row.path == name && row.status == "pending"));
        assert!(sessions.resolve(&baseline, name).is_err());
    }
    let next = renamed.patch.comparison_id.unwrap();
    assert!(sessions.resolve(&next, "old/different").is_err());
    assert_eq!(
        sessions.resolve(&next, "new/different").unwrap().row.status,
        "changed"
    );
    fs::write(right.join("new/edited"), b"changed after patch").unwrap();
    assert_eq!(
        sessions.resolve(&next, "new/edited").unwrap().row.status,
        "error"
    );
}

#[test]
fn rejects_invalid_names_collisions_stale_paths_and_external_changes() {
    let (_tmp, left, right) = roots();
    fs::create_dir(left.join("folder")).unwrap();
    fs::write(left.join("folder/child"), "before").unwrap();
    fs::write(left.join("source"), "keep").unwrap();
    fs::write(left.join("occupied"), "target").unwrap();
    let copies = Mutex::new(Copies::default());
    let baseline = scan(&copies, &left, &right);
    let mut copies = copies.lock().unwrap();
    for name in [
        "",
        " ",
        ".",
        "..",
        "../escape",
        "a/b",
        "a\\b",
        "a\0b",
        "source",
        "occupied",
        "folder",
    ] {
        assert!(
            copies
                .rename(&baseline, [&left, &right], 0, "source", name)
                .is_err(),
            "{name:?}"
        );
    }
    #[cfg(windows)]
    for name in ["CON.txt", "stream:name", "invalid.", "invalid "] {
        assert!(copies
            .rename(&baseline, [&left, &right], 0, "source", name)
            .is_err());
    }
    assert!(copies
        .rename("stale", [&left, &right], 0, "source", "new")
        .is_err());
    assert!(copies
        .rename(&baseline, [&left, &right], 1, "source", "new")
        .is_err());
    assert_eq!(fs::read(left.join("source")).unwrap(), b"keep");
    assert_eq!(fs::read(left.join("occupied")).unwrap(), b"target");
    fs::write(left.join("folder/child"), "externally changed").unwrap();
    assert!(copies
        .rename(&baseline, [&left, &right], 0, "folder", "new")
        .is_err());
    fs::write(left.join("source"), "externally replaced contents").unwrap();
    assert!(copies
        .rename(&baseline, [&left, &right], 0, "source", "new")
        .is_err());
    assert!(!left.join("new").exists());
    assert_eq!(
        fs::read(left.join("folder/child")).unwrap(),
        b"externally changed"
    );
    assert_eq!(
        fs::read(left.join("source")).unwrap(),
        b"externally replaced contents"
    );
}

#[cfg(unix)]
#[test]
fn links_and_special_entries_are_not_renamed_or_replaced() {
    use std::os::unix::{fs::symlink, net::UnixListener};
    let (_tmp, left, right) = roots();
    fs::write(left.join("safe"), "keep").unwrap();
    fs::write(left.join("linked"), "linked").unwrap();
    fs::hard_link(left.join("linked"), left.join("hard")).unwrap();
    symlink("safe", left.join("link")).unwrap();
    symlink("missing", left.join("dangling")).unwrap();
    let _socket = UnixListener::bind(left.join("socket")).unwrap();
    let copies = Mutex::new(Copies::default());
    let baseline = scan(&copies, &left, &right);
    let mut copies = copies.lock().unwrap();
    for (old, new) in [
        ("link", "new"),
        ("hard", "new"),
        ("socket", "new"),
        ("safe", "dangling"),
    ] {
        assert!(copies
            .rename(&baseline, [&left, &right], 0, old, new)
            .is_err());
    }
    assert_eq!(fs::read(left.join("safe")).unwrap(), b"keep");
    assert_eq!(
        fs::read_link(left.join("dangling")).unwrap(),
        Path::new("missing")
    );
    assert!(!left.join("new").exists());
}

#[test]
fn case_only_rename_uses_exact_names_or_keeps_the_original() {
    let (_tmp, left, right) = roots();
    fs::write(left.join("name"), "case test").unwrap();
    let insensitive = left.join("Name").exists();
    let copies = Mutex::new(Copies::default());
    let baseline = scan(&copies, &left, &right);
    let result = copies
        .lock()
        .unwrap()
        .rename(&baseline, [&left, &right], 0, "name", "Name");
    let names: Vec<_> = fs::read_dir(&left)
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect();
    match result {
        Ok(renamed) => {
            assert_eq!(renamed.path, "Name");
            assert_eq!(renamed.patch.removed, ["name"]);
            assert!(renamed.patch.errors.is_empty());
            assert_eq!(names, ["Name"]);
            assert_eq!(fs::read(left.join("Name")).unwrap(), b"case test");
        }
        Err(error) => {
            assert!(insensitive, "{error}");
            assert_eq!(names, ["name"]);
            assert_eq!(fs::read(left.join("name")).unwrap(), b"case test");
        }
    }
}
