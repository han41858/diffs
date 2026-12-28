use diffs::{
    copy::Copies,
    transfer::{Action, Control},
};
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    sync::mpsc,
    time::Duration,
};

fn pair() -> (tempfile::TempDir, PathBuf, PathBuf) {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let a = root.join("왼쪽 폴더");
    let b = root.join("right");
    fs::create_dir(&a).unwrap();
    fs::create_dir(&b).unwrap();
    (tmp, a, b)
}
fn plan(c: &mut Copies, a: &Path, b: &Path, paths: &[&str]) -> u32 {
    c.compare(a, b).unwrap();
    let p = c
        .prepare(a, b, paths.iter().map(|s| s.to_string()).collect())
        .unwrap();
    for f in &p.files {
        assert_eq!(f.error, None, "{}", f.path);
    }
    p.id
}
fn set(keys: &[&str]) -> HashSet<String> {
    keys.iter().map(|s| s.to_string()).collect()
}

fn move_plan(c: &mut Copies, from: &Path, to: &Path, paths: &[&str]) -> u32 {
    c.compare(from, to).unwrap();
    let plan = c
        .prepare_transfer(
            from,
            to,
            paths.iter().map(|s| s.to_string()).collect(),
            true,
        )
        .unwrap();
    for file in &plan.files {
        assert_eq!(file.error, None, "{}", file.path);
    }
    plan.id
}

#[test]
fn staged_compare_preserves_transfer_approval_rechecks_and_refresh() {
    let (_tmp, left, right) = pair();
    for key in ["copy", "changed"] {
        fs::write(left.join(key), "new").unwrap();
        fs::write(right.join(key), "old").unwrap();
    }
    fs::write(left.join("untouched"), "abc").unwrap();
    fs::write(right.join("untouched"), "abc").unwrap();
    let copies = std::sync::Mutex::new(Copies::default());
    let sessions = copies.lock().unwrap().comparisons();
    let start = sessions
        .begin()
        .unwrap()
        .run(&copies, &left, &right, true)
        .unwrap();
    let mut copies = copies.lock().unwrap();
    let plan = copies
        .prepare(&left, &right, vec!["copy".into(), "changed".into()])
        .unwrap();
    assert!(plan.files.iter().all(|file| file.error.is_none()));
    // Refinement uses a snapshot and does not need the transfer lock, nor
    // does the resulting verdict invalidate a prepared confirmation.
    assert_eq!(
        sessions.resolve(&start.id, "copy").unwrap().row.status,
        "changed"
    );
    fs::write(right.join("changed"), "edited after approval").unwrap();
    let control = Control::default();
    let overwrite = set(&["copy", "changed"]);
    let result = copies
        .execute(plan.id, overwrite.clone(), &control, |_| {})
        .unwrap();
    assert!(result[0].published);
    assert!(!result[1].published && result[1].changed);
    assert_eq!(fs::read(right.join("copy")).unwrap(), b"new");
    assert_eq!(
        fs::read(right.join("changed")).unwrap(),
        b"edited after approval"
    );
    assert!(sessions.resolve(&start.id, "copy").is_err());
    let patch = copies.refresh_transfer(plan.id, &left, &right).unwrap();
    assert!(patch.errors.is_empty());
    let resumed = patch.comparison_id.as_deref().unwrap();
    assert_ne!(resumed, start.id.as_str());
    assert!(sessions.resolve(&start.id, "untouched").is_err());
    assert!(sessions.resolve(resumed, "copy").is_err());
    assert_eq!(
        sessions.resolve(resumed, "untouched").unwrap().row.status,
        "same"
    );
    assert_eq!(
        patch
            .rows
            .iter()
            .map(|r| (r.path.as_str(), r.status))
            .collect::<Vec<_>>(),
        [("changed", "changed"), ("copy", "same")]
    );
    assert!(copies
        .execute(plan.id, overwrite, &control, |_| {})
        .is_err());
}

#[test]
fn copy_and_move_refresh_parent_mtimes_in_requested_order() {
    use std::time::{SystemTime, UNIX_EPOCH};

    fn set_directory_mtime(path: &Path, stamp: SystemTime) {
        #[cfg(unix)]
        let dir = fs::File::open(path).unwrap();
        #[cfg(windows)]
        let dir = {
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::Storage::FileSystem::{
                FILE_FLAG_BACKUP_SEMANTICS, FILE_WRITE_ATTRIBUTES,
            };
            fs::File::options()
                .access_mode(FILE_WRITE_ATTRIBUTES)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
                .open(path)
                .unwrap()
        };
        dir.set_modified(stamp).unwrap();
    }

    let millis = |path: &Path| {
        let stamp = fs::metadata(path).unwrap().modified().unwrap();
        Some(stamp.duration_since(UNIX_EPOCH).unwrap().as_millis() as i64)
    };
    let parents = ["parent/nested", "parent"];
    let key = "parent/nested/item";
    for moving in [false, true] {
        let (_tmp, a, b) = pair();
        for root in [&a, &b] {
            fs::create_dir_all(root.join(parents[0])).unwrap();
        }
        fs::write(a.join(key), b"content").unwrap();
        let mut copies = Copies::default();
        let before = copies.compare(&a, &b).unwrap();
        let plan = copies
            .prepare_transfer(&a, &b, vec![key.into()], moving)
            .unwrap();
        assert_eq!(plan.files[0].error, None);
        let result = copies
            .execute(plan.id, set(&[]), &Control::default(), |_| {})
            .unwrap();
        assert_eq!(
            result[0].status,
            if moving { "moved" } else { "copied" },
            "{result:?}"
        );

        // Transfers need not change every parent's mtime. Set distinct times
        // after execution so stale values and reversed sides are detectable.
        for (root, offset) in [(&a, 0), (&b, 100)] {
            for (path, delta) in [(parents[0], 0), (parents[1], 10)] {
                let stamp = UNIX_EPOCH + Duration::from_secs(1_700_000_000 + offset + delta);
                set_directory_mtime(&root.join(path), stamp);
            }
        }
        let patch = copies.refresh_transfer(plan.id, &b, &a).unwrap();
        assert!(patch.errors.is_empty(), "{:?}", patch.errors);
        for path in parents {
            let previous = before.iter().find(|row| row.path == path).unwrap();
            let row = patch.rows.iter().find(|row| row.path == path).unwrap();
            let (left, right) = (millis(&b.join(path)), millis(&a.join(path)));
            assert_ne!(left, right, "{path}");
            assert_ne!(left, previous.right_dir_modified, "{path}");
            assert_ne!(right, previous.left_dir_modified, "{path}");
            assert_eq!(row.left_dir_modified, left, "{path}");
            assert_eq!(row.right_dir_modified, right, "{path}");
        }
    }
}

#[test]
fn move_batch_preserves_skipped_and_failed_sources_and_works_in_reverse() {
    let (_tmp, a, b) = pair();
    fs::create_dir_all(a.join("sub/deep")).unwrap();
    for path in ["sub/deep/a", "sub/deep/b", "conflict", "changed"] {
        fs::write(a.join(path), "source").unwrap();
    }
    fs::write(b.join("conflict"), "target").unwrap();
    fs::write(b.join("changed"), "target").unwrap();
    let mut c = Copies::default();
    let id = move_plan(
        &mut c,
        &a,
        &b,
        &["sub/deep/a", "sub/deep/b", "conflict", "changed"],
    );
    let result = c
        .execute(id, set(&["changed"]), &Control::default(), |p| {
            assert_eq!(
                p.index,
                match p.path.as_str() {
                    "sub/deep/a" => 1,
                    "sub/deep/b" => 2,
                    "changed" => 3,
                    path => panic!("unexpected progress for {path}"),
                }
            );
            if p.path == "changed" && p.bytes > p.committed {
                fs::write(b.join("changed"), "changed during transfer").unwrap();
            }
        })
        .unwrap();
    assert_eq!(
        result.iter().map(|item| item.status).collect::<Vec<_>>(),
        ["moved", "moved", "skipped", "failed"]
    );
    assert!(result[3].changed && !result[3].published);
    let patch = c.refresh_transfer(id, &a, &b).unwrap();
    assert_eq!(
        patch
            .rows
            .iter()
            .map(|r| (&*r.path, r.status))
            .collect::<Vec<_>>(),
        [
            ("changed", "changed"),
            ("sub", "same"),
            ("sub/deep", "same"),
            ("sub/deep/a", "right"),
            ("sub/deep/b", "right")
        ]
    );
    for path in ["sub/deep/a", "sub/deep/b"] {
        assert!(!a.join(path).exists());
        assert_eq!(fs::read(b.join(path)).unwrap(), b"source");
    }
    assert_eq!(fs::read(a.join("changed")).unwrap(), b"source");
    assert_eq!(
        fs::read(b.join("changed")).unwrap(),
        b"changed during transfer"
    );
    assert_eq!(fs::read(a.join("conflict")).unwrap(), b"source");
    assert_eq!(fs::read(b.join("conflict")).unwrap(), b"target");

    let id = move_plan(&mut c, &b, &a, &["conflict"]);
    let result = c
        .execute(id, set(&["conflict"]), &Control::default(), |_| {})
        .unwrap();
    assert_eq!(result[0].status, "moved");
    assert_eq!(fs::read(a.join("conflict")).unwrap(), b"target");
    assert!(!b.join("conflict").exists());
}

#[test]
fn move_preserves_source_changed_after_destination_publication() {
    let (_tmp, a, b) = pair();
    fs::write(a.join("x"), "copied bytes").unwrap();
    fs::write(b.join("x"), "previous").unwrap();
    let mut c = Copies::default();
    let id = move_plan(&mut c, &a, &b, &["x"]);
    let result = c
        .execute(id, set(&["x"]), &Control::default(), |p| {
            assert_eq!(p.renamed, 0);
            if p.committed > 0 {
                assert_eq!(fs::read(b.join("x")).unwrap(), b"copied bytes");
                fs::write(a.join("x"), "new source bytes").unwrap();
            }
        })
        .unwrap();
    assert_eq!(result[0].status, "failed");
    assert!(result[0].error.as_deref().unwrap().contains("양쪽"));
    assert!(result[0].published && result[0].changed);
    assert_eq!(
        c.refresh_transfer(id, &a, &b).unwrap().rows[0].status,
        "changed"
    );
    assert_eq!(fs::read(a.join("x")).unwrap(), b"new source bytes");
    assert_eq!(fs::read(b.join("x")).unwrap(), b"copied bytes");
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
#[test]
fn native_move_keeps_identity_and_reports_logical_bytes_without_copying() {
    #[cfg(target_os = "linux")]
    fn read_calls() -> u64 {
        use std::io::Read;
        let mut buf = [0; 512];
        let len = fs::File::open("/proc/thread-self/io")
            .unwrap()
            .read(&mut buf)
            .unwrap();
        std::str::from_utf8(&buf[..len])
            .unwrap()
            .lines()
            .find_map(|line| line.strip_prefix("syscr: "))
            .unwrap()
            .parse()
            .unwrap()
    }

    #[cfg(target_os = "linux")]
    let tmp = match tempfile::tempdir_in("/dev/shm") {
        Ok(dir) => dir,
        Err(error) => {
            eprintln!("tmpfs test directory unavailable: {error}");
            return;
        }
    };
    #[cfg(not(target_os = "linux"))]
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let (a, b) = (root.join("a"), root.join("b"));
    for dir in [&a, &b] {
        fs::create_dir_all(dir.join("nested")).unwrap();
    }
    let key = "nested/item";
    let payload = vec![42; 512 * 1024];
    fs::write(a.join(key), &payload).unwrap();
    let mut copies = Copies::default();
    let id = move_plan(&mut copies, &a, &b, &[key]);
    #[cfg(unix)]
    let identity = {
        use std::os::unix::fs::MetadataExt;
        fs::metadata(a.join(key)).unwrap().ino()
    };
    #[cfg(target_os = "linux")]
    let before = read_calls();
    let mut logical = 0;
    let results = copies
        .execute(id, set(&[]), &Control::default(), |p| {
            assert_eq!(p.path, key);
            assert_eq!(p.index, 1);
            assert_eq!(p.copied, 0);
            assert!(p.write_sample.is_none());
            assert_eq!(p.committed, p.renamed);
            logical = p.renamed;
        })
        .unwrap();
    #[cfg(target_os = "linux")]
    assert_eq!(read_calls(), before + 1); // the counter sample itself reads once
    assert_eq!(results[0].status, "moved", "{results:?}");
    assert_eq!(logical, payload.len() as u64);
    assert!(!a.join(key).exists());
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        assert_eq!(fs::metadata(b.join(key)).unwrap().ino(), identity);
    }
    assert_eq!(fs::read(b.join(key)).unwrap(), payload);
    let patch = copies.refresh_transfer(id, &a, &b).unwrap();
    assert!(patch.errors.is_empty());
    assert!(patch
        .rows
        .iter()
        .any(|row| row.path == key && row.left.is_none() && row.right.is_some()));
}

#[cfg(target_os = "linux")]
#[test]
fn different_volumes_account_for_copied_bytes() {
    use std::os::unix::fs::MetadataExt;

    let (_tmp, a, _) = pair();
    let Ok(tmpfs) = tempfile::tempdir_in("/dev/shm") else {
        eprintln!("cross-volume check not exercised: /dev/shm unavailable");
        return;
    };
    let b = tmpfs.path().canonicalize().unwrap();
    if fs::metadata(&a).unwrap().dev() == fs::metadata(&b).unwrap().dev() {
        eprintln!("cross-volume check not exercised: both roots are on one device");
        return;
    }
    let payload = vec![42; 768 * 1024];
    for (key, moving, expected) in [("copy", false, "copied"), ("move", true, "moved")] {
        fs::write(a.join(key), &payload).unwrap();
        let mut copies = Copies::default();
        let id = if moving {
            move_plan(&mut copies, &a, &b, &[key])
        } else {
            plan(&mut copies, &a, &b, &[key])
        };
        let mut copied = 0;
        let mut committed = 0;
        let result = copies
            .execute(id, set(&[]), &Control::default(), |p| {
                assert_eq!(p.path, key);
                assert_eq!(p.renamed, 0);
                assert!(p.copied >= copied);
                copied = p.copied;
                committed = p.committed;
            })
            .unwrap();
        assert_eq!(result[0].status, expected, "{result:?}");
        assert_eq!(copied, payload.len() as u64);
        assert_eq!(committed, copied);
        if moving {
            assert!(!a.join(key).exists());
        } else {
            assert_eq!(fs::read(a.join(key)).unwrap(), payload);
        }
        assert_eq!(fs::read(b.join(key)).unwrap(), payload);
    }
}

#[test]
fn move_rechecks_replaced_source_and_new_conflict_before_writing() {
    for replace_source in [true, false] {
        let (_tmp, a, b) = pair();
        fs::write(a.join("x"), b"source").unwrap();
        let mut copies = Copies::default();
        let id = move_plan(&mut copies, &a, &b, &["x"]);
        let result = copies
            .execute(id, set(&[]), &Control::default(), |p| {
                assert_eq!(p.copied + p.renamed, 0);
                if replace_source {
                    fs::rename(a.join("x"), a.join("saved")).unwrap();
                    fs::write(a.join("x"), b"replacement").unwrap();
                } else {
                    fs::write(b.join("x"), b"conflict").unwrap();
                }
            })
            .unwrap();
        assert_eq!(result[0].status, "failed");
        assert!(result[0].changed && !result[0].published);
        if replace_source {
            assert_eq!(fs::read(a.join("saved")).unwrap(), b"source");
            assert_eq!(fs::read(a.join("x")).unwrap(), b"replacement");
            assert!(!b.join("x").exists());
        } else {
            assert_eq!(fs::read(a.join("x")).unwrap(), b"source");
            assert_eq!(fs::read(b.join("x")).unwrap(), b"conflict");
        }
    }
}

#[cfg(unix)]
#[test]
fn move_reports_real_unix_unlink_denial_where_permissions_are_enforced() {
    use std::os::unix::fs::PermissionsExt;

    let (_tmp, a, b) = pair();
    fs::write(a.join("probe"), "probe").unwrap();
    fs::write(a.join("x"), "source").unwrap();
    let mut c = Copies::default();
    let id = move_plan(&mut c, &a, &b, &["x"]);
    let permissions = fs::metadata(&a).unwrap().permissions();
    fs::set_permissions(&a, fs::Permissions::from_mode(0o555)).unwrap();
    let probe = fs::remove_file(a.join("probe"));
    if probe.is_ok() {
        fs::set_permissions(&a, permissions).unwrap();
        eprintln!("skipped: runner can unlink in a read-only directory");
        return;
    }
    let result = c.execute(id, set(&[]), &Control::default(), |_| {});
    fs::set_permissions(&a, permissions).unwrap();
    assert_eq!(
        probe.unwrap_err().kind(),
        std::io::ErrorKind::PermissionDenied
    );
    let result = result.unwrap();
    assert_eq!(result[0].status, "failed");
    assert!(result[0].error.as_deref().unwrap().contains("양쪽"));
    assert_eq!(fs::read(a.join("x")).unwrap(), b"source");
    assert_eq!(fs::read(b.join("x")).unwrap(), b"source");
}

#[test]
fn batch_both_directions_and_explicit_overwrite() {
    let (_tmp, a, b) = pair();
    fs::create_dir_all(a.join("sub/deep")).unwrap();
    fs::write(a.join("sub/deep/a"), [1, 2, 3]).unwrap();
    fs::write(a.join("sub/deep/b"), []).unwrap();
    fs::write(a.join("x"), "new").unwrap();
    fs::write(b.join("x"), "old").unwrap();
    let mut c = Copies::default();
    let control = Control::default();
    let id = plan(&mut c, &a, &b, &["sub/deep/a", "sub/deep/b", "x"]);
    let mut bytes = 0;
    let r = c
        .execute(id, set(&[]), &control, |p| bytes = p.committed)
        .unwrap();
    assert_eq!(bytes, 3);
    assert_eq!(
        r.iter().map(|v| v.status).collect::<Vec<_>>(),
        ["copied", "copied", "skipped"]
    );
    assert_eq!(fs::read(b.join("x")).unwrap(), b"old");
    assert_eq!(fs::read(b.join("sub/deep/a")).unwrap(), [1, 2, 3]);
    assert_eq!(fs::metadata(b.join("sub/deep/b")).unwrap().len(), 0);
    assert!(c.execute(id, set(&["x"]), &control, |_| {}).is_err());
    c.compare(&a, &b).unwrap();
    let p = c.prepare(&b, &a, vec!["x".into()]).unwrap();
    assert!(p.files[0].exists);
    assert_eq!(
        c.execute(p.id, set(&["x"]), &control, |_| {}).unwrap()[0].status,
        "copied"
    );
    assert_eq!(fs::read(a.join("x")).unwrap(), b"old");
}

#[test]
fn refuses_stale_files_before_and_after_confirmation() {
    let (_tmp, a, b) = pair();
    let mut c = Copies::default();
    for key in ["a", "b", "c", "d"] {
        fs::write(a.join(key), "first").unwrap();
    }
    fs::write(b.join("b"), "prior").unwrap();
    c.compare(&a, &b).unwrap();
    fs::write(a.join("a"), "changed").unwrap();
    assert!(c.prepare(&a, &b, vec!["a".into()]).unwrap().files[0]
        .error
        .is_some());
    let id = plan(&mut c, &a, &b, &["a", "b", "c", "d"]);
    fs::write(a.join("a"), "again").unwrap();
    fs::write(b.join("b"), "changed").unwrap();
    fs::write(b.join("c"), "surprise").unwrap();
    let r = c
        .execute(id, set(&["b", "c"]), &Control::default(), |_| {})
        .unwrap();
    assert_eq!(
        r.iter().map(|v| v.status).collect::<Vec<_>>(),
        ["failed", "failed", "failed", "copied"]
    );
    assert!(!b.join("a").exists());
    assert_eq!(fs::read(b.join("b")).unwrap(), b"changed");
    assert_eq!(fs::read(b.join("c")).unwrap(), b"surprise");
}

#[test]
fn actual_case_and_hard_links() {
    let (_tmp, a, b) = pair();
    let mut c = Copies::default();
    fs::write(a.join("file.txt"), "src").unwrap();
    fs::write(b.join("FILE.txt"), "dest").unwrap();
    fs::hard_link(a.join("file.txt"), b.join("same")).unwrap();
    fs::hard_link(a.join("file.txt"), a.join("same")).unwrap();
    c.compare(&a, &b).unwrap();
    let p = c
        .prepare(
            &a,
            &b,
            vec![
                "file.txt".into(),
                "same".into(),
                "../escape".into(),
                "/escape".into(),
            ],
        )
        .unwrap();
    assert_eq!(p.files[0].error, None);
    assert_eq!(p.files[0].exists, b.join("file.txt").exists());
    if p.files[0].exists {
        assert_eq!(p.files[0].target, "FILE.txt");
    }
    for f in &p.files[1..] {
        assert!(f.error.is_some());
    }
    c.compare(&a, &a).unwrap();
    assert!(c.prepare(&a, &a, vec!["file.txt".into()]).unwrap().files[0]
        .error
        .is_some());
}

#[test]
fn refuses_redirected_destination() {
    let (tmp, a, b) = pair();
    let outside = tmp.path().canonicalize().unwrap().join("outside");
    fs::create_dir(&outside).unwrap();
    fs::create_dir(a.join("nested")).unwrap();
    fs::write(a.join("nested/file"), "new").unwrap();
    let mut c = Copies::default();
    let id = plan(&mut c, &a, &b, &["nested/file"]);
    let alias = b.join("nested");
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, &alias).unwrap();
    #[cfg(windows)]
    {
        let clean = |p: &Path| p.to_str().unwrap().trim_start_matches(r"\\?\").to_owned();
        assert!(std::process::Command::new("powershell.exe").args(["-NoProfile","-NonInteractive","-Command","New-Item -ItemType Junction -Path $env:ALIAS -Target $env:OUTSIDE -ErrorAction Stop | Out-Null"]).env("ALIAS",clean(&alias)).env("OUTSIDE",clean(&outside)).status().unwrap().success());
    }
    assert_eq!(
        c.execute(id, set(&[]), &Control::default(), |_| {})
            .unwrap()[0]
            .status,
        "failed"
    );
    let patch = c.refresh_transfer(id, &a, &b).unwrap();
    assert!(patch.errors.iter().any(|(path, _)| path == "nested/file"));
    assert!(!outside.join("file").exists());
}

#[test]
fn interruption_preserves_existing_file_and_cleans_staging() {
    let (_tmp, a, b) = pair();
    let mut c = Copies::default();
    fs::write(a.join("x"), vec![4; 600000]).unwrap();
    fs::write(b.join("x"), "preserve").unwrap();
    let id = plan(&mut c, &a, &b, &["x"]);
    let r = c
        .execute(id, set(&["x"]), &Control::default(), |p| {
            if p.bytes > 0 && p.committed == 0 {
                fs::write(a.join("x"), "changed during copy").unwrap();
            }
        })
        .unwrap();
    assert_eq!(r[0].status, "failed");
    assert_eq!(fs::read(b.join("x")).unwrap(), b"preserve");
    assert_eq!(fs::read_dir(&b).unwrap().count(), 1);
}

#[test]
fn pause_resume_cancel_and_keep_completed_files() {
    let (_tmp, a, b) = pair();
    for name in ["done", "copying", "later"] {
        fs::write(a.join(name), vec![3; 1024]).unwrap();
    }
    fs::write(b.join("copying"), "preserve").unwrap();
    let mut c = Copies::default();
    let id = plan(&mut c, &a, &b, &["done", "copying", "later"]);
    let control = Control::default();
    let (tx, rx) = mpsc::channel();
    std::thread::scope(|scope| {
        let worker = scope.spawn(|| {
            c.execute(id, set(&["copying"]), &control, |p| {
                if p.path == "copying" {
                    control.change(id, Action::Pause).unwrap();
                    tx.send(p.bytes).unwrap();
                }
            })
            .unwrap()
        });
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap(), 1024);
        assert!(rx.recv_timeout(Duration::from_millis(40)).is_err());
        control.change(id, Action::Resume).unwrap();
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap(), 2048);
        control.change(id, Action::Cancel).unwrap();
        let r = worker.join().unwrap();
        assert_eq!(
            r.iter().map(|v| v.status).collect::<Vec<_>>(),
            ["copied", "cancelled", "cancelled"]
        );
    });
    assert_eq!(fs::read(b.join("done")).unwrap(), vec![3; 1024]);
    assert_eq!(fs::read(b.join("copying")).unwrap(), b"preserve");
    assert_eq!(fs::read_dir(&b).unwrap().count(), 2);
}

#[test]
fn root_replacement_and_destination_change_during_transfer_are_rejected() {
    let (tmp, a, b) = pair();
    let mut c = Copies::default();
    fs::write(a.join("x"), "new").unwrap();
    c.compare(&a, &b).unwrap();
    fs::rename(&b, tmp.path().canonicalize().unwrap().join("moved")).unwrap();
    fs::create_dir(&b).unwrap();
    assert!(c.prepare(&a, &b, vec!["x".into()]).unwrap().files[0]
        .error
        .is_some());
    fs::write(b.join("x"), "old").unwrap();
    let id = plan(&mut c, &a, &b, &["x"]);
    let r = c
        .execute(id, set(&["x"]), &Control::default(), |p| {
            if p.bytes > 0 && p.committed == 0 {
                fs::write(b.join("x"), "external change").unwrap();
            }
        })
        .unwrap();
    assert_eq!(r[0].status, "failed");
    assert_eq!(fs::read(b.join("x")).unwrap(), b"external change");
    assert_eq!(fs::read_dir(&b).unwrap().count(), 1);
}

#[cfg(unix)]
#[test]
fn unix_copy_uses_source_permissions_without_special_bits() {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    let (_tmp, a, b) = pair();
    let mode = |path: PathBuf| fs::metadata(path).unwrap().mode() & 0o7777;
    fs::create_dir(a.join("sub")).unwrap();
    for (path, bits) in [
        (a.join("sub/new"), 0o4750),
        (a.join("run"), 0o600),
        (b.join("run"), 0o4755),
        (a.join("private"), 0o600),
    ] {
        fs::write(&path, "content").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(bits)).unwrap();
    }
    let mut copies = Copies::default();
    let id = plan(&mut copies, &a, &b, &["sub/new", "run", "private"]);
    let result = copies
        .execute(id, set(&["run"]), &Control::default(), |_| {})
        .unwrap();
    assert!(result.iter().all(|r| r.status == "copied"), "{result:?}");
    assert_eq!(mode(b.join("run")), 0o600);
    assert_eq!(mode(b.join("sub/new")), 0o750);
    assert_eq!(mode(b.join("sub")), mode(a.join("sub")));
    assert!(result[0].notes.iter().any(|n| n.contains("특수 권한")));
    assert_eq!(mode(b.join("private")) & 0o077, 0);
}

#[cfg(windows)]
#[test]
fn windows_locked_file_is_not_reported_as_changed() {
    use std::os::windows::fs::OpenOptionsExt;
    let (_tmp, a, b) = pair();
    fs::write(a.join("locked"), "source").unwrap();
    let mut copies = Copies::default();
    copies.compare(&a, &b).unwrap();
    let _lock = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(a.join("locked"))
        .unwrap();
    let plan = copies.prepare(&a, &b, vec!["locked".into()]).unwrap();
    assert!(plan.files[0].error.as_deref().unwrap().contains("잠금"));
    assert!(!b.join("locked").exists());
}

#[test]
fn refresh_tracks_only_published_files_and_ancestors_in_input_order() {
    let (_tmp, a, b) = pair();
    fs::create_dir_all(b.join("sub/deep")).unwrap();
    fs::write(b.join("sub/deep/test"), "new").unwrap();
    for root in [&a, &b] {
        fs::write(root.join("skip"), "untouched").unwrap();
    }
    let mut c = Copies::default();
    let id = plan(&mut c, &b, &a, &["sub/deep/test", "skip"]);
    fs::write(a.join("skip"), "changed elsewhere").unwrap();
    let outcomes = c
        .execute(id, set(&[]), &Control::default(), |_| {})
        .unwrap();
    assert!(outcomes[0].published && !outcomes[1].published);
    let patch = c.refresh_transfer(id, &a, &b).unwrap();
    assert!(patch.errors.is_empty(), "{:?}", patch.errors);
    assert_eq!(
        patch
            .rows
            .iter()
            .map(|r| (&*r.path, r.status))
            .collect::<Vec<_>>(),
        [
            ("sub", "same"),
            ("sub/deep", "same"),
            ("sub/deep/test", "same")
        ]
    );
    let next = c
        .prepare(&a, &b, vec!["sub/deep/test".into(), "skip".into()])
        .unwrap();
    assert!(next.files[0].exists && next.files[0].error.is_none());
    assert!(next.files[1].changed);
}

#[test]
fn changed_and_deleted_files_refresh_without_replaying_overwrites() {
    let (_tmp, a, b) = pair();
    for name in ["gone", "changed", "other"] {
        fs::write(a.join(name), "original").unwrap();
    }
    fs::write(b.join("changed"), "old").unwrap();
    let mut c = Copies::default();
    c.compare(&a, &b).unwrap();
    fs::remove_file(a.join("gone")).unwrap();
    fs::write(b.join("changed"), "external edit").unwrap();
    let plan = c
        .prepare(
            &a,
            &b,
            vec!["gone".into(), "changed".into(), "other".into()],
        )
        .unwrap();
    assert!(plan.files[0].changed && plan.files[1].changed && !plan.files[2].changed);
    let patch = c.refresh_transfer(plan.id, &a, &b).unwrap();
    assert_eq!(patch.removed, ["gone"]);
    assert_eq!(patch.rows.len(), 1);
    assert_eq!(patch.rows[0].status, "changed");
    fs::remove_file(a.join("other")).unwrap();
    let control = Control::default();
    let outcomes = c
        .execute(plan.id, set(&["changed"]), &control, |_| {})
        .unwrap();
    assert_eq!(outcomes.len(), 1);
    assert!(outcomes[0].changed && !outcomes[0].published);
    assert_eq!(
        c.refresh_transfer(plan.id, &a, &b).unwrap().removed,
        ["other"]
    );
    assert!(c
        .execute(plan.id, set(&["changed"]), &control, |_| {})
        .is_err());
    let next = c.prepare(&a, &b, vec!["changed".into()]).unwrap();
    assert!(next.files[0].exists);
    assert_eq!(
        c.execute(next.id, set(&[]), &control, |_| {}).unwrap()[0].status,
        "skipped"
    );
    assert_eq!(fs::read(b.join("changed")).unwrap(), b"external edit");
    c.compare(&a, &b).unwrap();
    assert!(c.refresh_transfer(next.id, &a, &b).is_err());
}

#[cfg(unix)]
#[test]
fn refresh_keeps_independent_results_when_a_parent_becomes_a_link() {
    let (tmp, a, b) = pair();
    fs::create_dir(a.join("dir")).unwrap();
    for key in ["dir/file", "ok"] {
        fs::write(a.join(key), "contents").unwrap();
    }
    let mut c = Copies::default();
    let id = plan(&mut c, &a, &b, &["dir/file", "ok"]);
    c.execute(id, set(&[]), &Control::default(), |_| {})
        .unwrap();
    fs::rename(b.join("dir"), tmp.path().join("outside")).unwrap();
    std::os::unix::fs::symlink(tmp.path().join("outside"), b.join("dir")).unwrap();
    let patch = c.refresh_transfer(id, &a, &b).unwrap();
    assert!(patch.errors.iter().any(|(path, _)| path == "dir/file"));
    assert_eq!(patch.rows.len(), 1);
    assert_eq!(patch.rows[0].path, "ok");
}

#[test]
fn transfer_preserves_times_through_refresh_and_finalizes_only_new_directories() {
    use std::time::{SystemTime, UNIX_EPOCH};
    let near = |a: SystemTime, b: SystemTime| {
        assert!(
            a.max(b).duration_since(a.min(b)).unwrap() <= Duration::from_secs(2),
            "{a:?} vs {b:?}"
        )
    };
    for moving in [false, true] {
        let (_tmp, a, b) = pair();
        fs::create_dir_all(a.join("existing/sub/deep")).unwrap();
        fs::create_dir(b.join("existing")).unwrap();
        let paths = ["existing/sub/deep/x", "existing/sub/y", "existing/z"];
        fs::write(b.join(paths[2]), "old").unwrap();
        let accessed = UNIX_EPOCH + Duration::from_secs(1_660_000_000);
        let modified = accessed + Duration::from_secs(3600);
        for key in paths {
            fs::write(a.join(key), "new content").unwrap();
            let times = fs::FileTimes::new()
                .set_accessed(accessed)
                .set_modified(modified);
            #[cfg(any(windows, target_os = "macos"))]
            let times = {
                #[cfg(target_os = "macos")]
                use std::os::macos::fs::FileTimesExt;
                #[cfg(windows)]
                use std::os::windows::fs::FileTimesExt;
                times.set_created(accessed - Duration::from_secs(3600))
            };
            fs::File::options()
                .write(true)
                .open(a.join(key))
                .unwrap()
                .set_times(times)
                .unwrap();
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for key in ["existing", "existing/sub", "existing/sub/deep"] {
                let f = fs::File::open(a.join(key)).unwrap();
                f.set_permissions(fs::Permissions::from_mode(0o750))
                    .unwrap();
                f.set_modified(modified).unwrap();
            }
            fs::set_permissions(b.join("existing"), fs::Permissions::from_mode(0o700)).unwrap();
        }
        #[cfg(windows)]
        let existing_created = {
            use std::os::windows::fs::{FileTimesExt, OpenOptionsExt};
            use windows_sys::Win32::Storage::FileSystem::{
                FILE_FLAG_BACKUP_SEMANTICS, FILE_WRITE_ATTRIBUTES,
            };
            for key in ["existing", "existing/sub", "existing/sub/deep"] {
                fs::OpenOptions::new()
                    .access_mode(FILE_WRITE_ATTRIBUTES)
                    .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
                    .open(a.join(key))
                    .unwrap()
                    .set_times(
                        fs::FileTimes::new()
                            .set_created(accessed)
                            .set_modified(modified),
                    )
                    .unwrap();
            }
            fs::metadata(b.join("existing")).unwrap().created().unwrap()
        };
        let mut c = Copies::default();
        let id = if moving {
            move_plan(&mut c, &a, &b, &paths)
        } else {
            plan(&mut c, &a, &b, &paths)
        };
        let before = paths.map(|key| fs::metadata(a.join(key)).unwrap());
        let results = c
            .execute(id, set(&[paths[2]]), &Control::default(), |_| {})
            .unwrap();
        assert!(
            results
                .iter()
                .all(|r| r.status == if moving { "moved" } else { "copied" }),
            "{results:?}"
        );
        assert!(c.refresh_transfer(id, &a, &b).unwrap().errors.is_empty());
        let policies: Vec<_> = results.iter().filter_map(|r| r.policy).collect();
        assert_eq!(policies.len(), 1);
        assert!(policies[0].contains("ACL"));
        #[cfg(target_os = "linux")]
        assert!(policies[0].contains("생성 일시를 설정할 수 없습니다"));
        for (key, original) in paths.into_iter().zip(before) {
            let target = fs::metadata(b.join(key)).unwrap();
            near(target.accessed().unwrap(), original.accessed().unwrap());
            near(target.modified().unwrap(), modified);
            #[cfg(any(windows, target_os = "macos"))]
            near(target.created().unwrap(), original.created().unwrap());
            assert_eq!(a.join(key).exists(), !moving);
        }
        #[cfg(windows)]
        {
            for key in ["existing/sub", "existing/sub/deep"] {
                let dir = fs::metadata(b.join(key)).unwrap();
                near(dir.created().unwrap(), accessed);
                near(dir.modified().unwrap(), modified);
            }
            assert_eq!(
                fs::metadata(b.join("existing")).unwrap().created().unwrap(),
                existing_created
            );
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for key in ["existing/sub", "existing/sub/deep"] {
                let dir = fs::metadata(b.join(key)).unwrap();
                near(dir.modified().unwrap(), modified);
                assert_eq!(dir.permissions().mode() & 0o777, 0o750);
            }
            assert_eq!(
                fs::metadata(b.join("existing"))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o700
            );
        }
    }
}

#[cfg(windows)]
#[test]
fn windows_overwrite_copies_readonly_attribute() {
    let (_tmp, a, b) = pair();
    fs::write(a.join("x"), "new").unwrap();
    fs::write(b.join("x"), "old").unwrap();
    let original = fs::metadata(a.join("x")).unwrap().permissions();
    let mut attr = original.clone();
    attr.set_readonly(true);
    fs::set_permissions(a.join("x"), attr).unwrap();
    let mut c = Copies::default();
    let id = plan(&mut c, &a, &b, &["x"]);
    let result = c
        .execute(id, set(&["x"]), &Control::default(), |_| {})
        .unwrap();
    assert_eq!(result[0].status, "copied", "{result:?}");
    assert!(fs::metadata(b.join("x")).unwrap().permissions().readonly());
    assert!(result[0].policy.unwrap().contains("ACL"));
    for root in [a, b] {
        fs::set_permissions(root.join("x"), original.clone()).unwrap();
    }
}

#[test]
fn changed_published_target_blocks_move_and_invalidates_refresh_shortcut() {
    let (_tmp, a, b) = pair();
    fs::create_dir(a.join("sub")).unwrap();
    fs::write(a.join("sub/x"), "new").unwrap();
    let mut c = Copies::default();
    let id = move_plan(&mut c, &a, &b, &["sub/x"]);
    let results = c
        .execute(id, set(&[]), &Control::default(), |p| {
            if p.committed > 0 {
                fs::write(b.join("sub/x"), "bad").unwrap();
                fs::File::options()
                    .write(true)
                    .open(b.join("sub/x"))
                    .unwrap()
                    .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(1_600_000_000))
                    .unwrap();
            }
        })
        .unwrap();
    assert_eq!(results[0].status, "failed");
    assert!(results[0].changed);
    assert_eq!(fs::read(a.join("sub/x")).unwrap(), b"new");
    assert_eq!(
        c.refresh_transfer(id, &a, &b)
            .unwrap()
            .rows
            .last()
            .unwrap()
            .status,
        "changed"
    );
}

#[test]
fn cancel_move_before_new_folder_finalization_keeps_both_files() {
    let (_tmp, a, b) = pair();
    fs::create_dir(a.join("sub")).unwrap();
    fs::write(a.join("sub/x"), "content").unwrap();
    fs::write(a.join("later"), "later").unwrap();
    let mut c = Copies::default();
    let id = move_plan(&mut c, &a, &b, &["sub/x", "later"]);
    let control = Control::default();
    let results = c
        .execute(id, set(&[]), &control, |p| {
            if p.path == "later" && p.bytes == p.committed {
                control.change(id, Action::Cancel).unwrap();
            }
        })
        .unwrap();
    assert_eq!(results[0].status, "cancelled");
    assert!(results[0].published);
    for root in [&a, &b] {
        assert_eq!(fs::read(root.join("sub/x")).unwrap(), b"content");
    }
    assert!(a.join("later").exists() && !b.join("later").exists());
}

#[test]
fn scoped_folder_move_updates_every_path_and_retains_unapproved_content() {
    let (_tmp, a, b) = pair();
    fs::create_dir_all(a.join("tree/deep/empty")).unwrap();
    fs::create_dir(b.join("tree")).unwrap();
    for path in ["tree/deep/file", "tree/excluded", "tree/conflict"] {
        fs::write(a.join(path), "source").unwrap();
    }
    fs::write(b.join("tree/conflict"), "target").unwrap();
    let modified = fs::metadata(a.join("tree/deep/empty"))
        .unwrap()
        .modified()
        .unwrap();
    let mut copies = Copies::default();
    copies.compare(&a, &b).unwrap();
    let plan = copies
        .prepare_transfer(
            &a,
            &b,
            [
                "tree/deep/file",
                "tree",
                "tree/deep/empty",
                "tree/deep",
                "tree/deep/file",
                "tree/conflict",
            ]
            .map(String::from)
            .to_vec(),
            true,
        )
        .unwrap();
    assert_eq!(plan.files.len(), 5);
    assert_eq!(plan.files.iter().filter(|item| item.directory).count(), 3);
    assert!(plan.files.iter().all(|item| item.error.is_none()));
    let result = copies
        .execute(plan.id, set(&[]), &Control::default(), |_| {})
        .unwrap();
    assert_eq!(
        result.iter().filter(|item| item.status == "moved").count(),
        3
    );
    assert_eq!(fs::read(a.join("tree/excluded")).unwrap(), b"source");
    assert!(!b.join("tree/excluded").exists());
    assert_eq!(fs::read(a.join("tree/conflict")).unwrap(), b"source");
    assert_eq!(fs::read(b.join("tree/conflict")).unwrap(), b"target");
    assert!(!a.join("tree/deep").exists());
    assert_eq!(fs::read(b.join("tree/deep/file")).unwrap(), b"source");
    assert_eq!(
        fs::metadata(b.join("tree/deep/empty"))
            .unwrap()
            .modified()
            .unwrap(),
        modified
    );
    let patch = copies.refresh_transfer(plan.id, &a, &b).unwrap();
    assert!(patch.errors.is_empty());
    assert_eq!(
        patch
            .rows
            .iter()
            .map(|row| row.path.as_str())
            .collect::<Vec<_>>(),
        ["tree", "tree/deep", "tree/deep/empty", "tree/deep/file"]
    );
    // Reuse the patched baseline in the opposite direction. Only the nested
    // empty folder is selected; its missing parent is implicitly created.
    let reverse = copies
        .prepare(&b, &a, vec!["tree/deep/empty".into()])
        .unwrap();
    assert_eq!(reverse.files[0].error, None);
    assert_eq!(reverse.files[0].parents, ["tree/deep"]);
    assert_eq!(
        copies
            .execute(reverse.id, set(&[]), &Control::default(), |_| {})
            .unwrap()[0]
            .status,
        "copied"
    );
    assert!(a.join("tree/deep/empty").is_dir());
    assert!(!a.join("tree/deep/file").exists());
}

#[test]
fn cancelled_folder_move_and_replaced_source_preserve_originals() {
    let (_tmp, a, b) = pair();
    fs::create_dir_all(a.join("dir/empty")).unwrap();
    fs::write(a.join("dir/file"), "original").unwrap();
    let mut copies = Copies::default();
    let id = move_plan(&mut copies, &a, &b, &["dir", "dir/empty", "dir/file"]);
    let control = Control::default();
    let output = copies
        .execute(id, set(&[]), &control, |p| {
            if p.path == "dir/file" {
                control.change(id, Action::Cancel).unwrap();
            }
        })
        .unwrap();
    assert!(output.iter().all(|item| item.status == "cancelled"));
    assert!(a.join("dir/empty").is_dir() && b.join("dir/empty").is_dir());
    assert_eq!(fs::read(a.join("dir/file")).unwrap(), b"original");
    assert!(!b.join("dir/file").exists());

    let id = move_plan(&mut copies, &a, &b, &["dir", "dir/empty", "dir/file"]);
    fs::rename(a.join("dir"), a.join("saved")).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(a.join("saved"), a.join("dir")).unwrap();
    #[cfg(windows)]
    fs::create_dir(a.join("dir")).unwrap();
    let output = copies
        .execute(id, set(&[]), &Control::default(), |_| {})
        .unwrap();
    assert!(output.iter().all(|item| item.status == "failed"));
    assert_eq!(fs::read(a.join("saved/file")).unwrap(), b"original");
    assert!(!b.join("dir/file").exists());
}

#[cfg(windows)]
fn exercise_smb_transfers(share: &Path) {
    // Only use disposable subdirectories. The supplied share may contain real files.
    let local = tempfile::tempdir().unwrap();
    let remote = tempfile::Builder::new()
        .prefix("diffs-smb-")
        .tempdir_in(share)
        .unwrap();
    let a = local.path().canonicalize().unwrap();
    let b = remote.path().join("first");
    let c = remote.path().join("second");
    fs::create_dir(&b).unwrap();
    fs::create_dir(&c).unwrap();
    let mut copies = Copies::default();
    let key = "nested/item.txt";
    let keys = ["nested", key];
    fs::create_dir(a.join("nested")).unwrap();
    fs::write(a.join(key), b"payload").unwrap();
    for (from, to) in [(&a, &b), (&b, &c), (&c, &a)] {
        let id = plan(&mut copies, from, to, &keys);
        let result = copies
            .execute(id, HashSet::new(), &Control::default(), |_| {})
            .unwrap();
        assert_eq!(result.len(), 2);
        assert!(
            result.iter().all(|item| item.status == "copied"),
            "{result:?}"
        );
        assert_eq!(fs::read(from.join(key)).unwrap(), b"payload");
        assert_eq!(fs::read(to.join(key)).unwrap(), b"payload");

        // Exercise approved replacement and source deletion on the same route.
        fs::write(to.join(key), b"old").unwrap();
        let id = move_plan(&mut copies, from, to, &keys);
        let result = copies
            .execute(id, set(&[key]), &Control::default(), |_| {})
            .unwrap();
        assert_eq!(result.len(), 2);
        assert!(
            result.iter().all(|item| item.status == "moved"),
            "{result:?}"
        );
        assert!(!from.join("nested").try_exists().unwrap());
        assert_eq!(fs::read(to.join(key)).unwrap(), b"payload");
        assert_eq!(fs::read_dir(to.join("nested")).unwrap().count(), 1);
        let patch = copies.refresh_transfer(id, from, to).unwrap();
        assert!(patch.errors.is_empty(), "{:?}", patch.errors);
        assert!(patch
            .rows
            .iter()
            .any(|r| r.path == key && r.left.is_none() && r.right.is_some()));
    }
    drop(copies);
    remote.close().unwrap();
}

#[cfg(windows)]
#[test]
#[ignore = "requires an explicitly selected writable UNC test share"]
fn windows_smb_round_trip() {
    use std::path::{Component, Prefix};
    let path = PathBuf::from(
        std::env::var_os("DIFFS_TEST_SMB").expect("set DIFFS_TEST_SMB to a UNC test directory"),
    );
    assert!(
        matches!(path.components().next(),Some(Component::Prefix(p)) if matches!(p.kind(),Prefix::UNC(..) | Prefix::VerbatimUNC(..)))
    );
    exercise_smb_transfers(&path);
}

#[cfg(windows)]
#[test]
fn windows_runner_loopback_if_available() {
    if std::env::var_os("GITHUB_ACTIONS").is_none() {
        return;
    }
    // Do not create a share, change credentials, or enable SMB on the runner.
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().canonicalize().unwrap();
    let mut parts = path.components();
    use std::path::{Component, Prefix};
    let Some(Component::Prefix(prefix)) = parts.next() else {
        return;
    };
    let (Prefix::Disk(drive) | Prefix::VerbatimDisk(drive)) = prefix.kind() else {
        return;
    };
    assert_eq!(parts.next(), Some(Component::RootDir));
    let unc = PathBuf::from(format!(r"\\127.0.0.1\{}$\", char::from(drive))).join(parts.as_path());
    let result = if unc.is_dir() {
        exercise_smb_transfers(&unc);
        "루프백 SMB 복사·이동 3개 방향 통과"
    } else {
        "루프백 SMB 접근 불가로 미실행"
    };
    // The Rust harness captures stdout on success. Report actual coverage separately.
    if let Some(summary) = std::env::var_os("GITHUB_STEP_SUMMARY") {
        use std::io::Write;
        let mut file = fs::OpenOptions::new()
            .append(true)
            .create(true)
            .open(summary)
            .unwrap();
        writeln!(file, "Windows 공유 전송 검사 — {result}").unwrap();
    }
}
