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
fn unix_copy_keeps_target_permissions_and_respects_creation_mask() {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
    let (_tmp, a, b) = pair();
    let mode = |path: PathBuf| fs::metadata(path).unwrap().mode() & 0o7777;
    // Use controls on the same volume rather than mutating the process-wide umask.
    fs::create_dir(b.join("control")).unwrap();
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o755)
        .open(b.join("control/file"))
        .unwrap();
    fs::create_dir(a.join("sub")).unwrap();
    for (path, bits) in [
        (a.join("sub/new"), 0o755),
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
    assert_eq!(mode(b.join("run")), 0o755);
    assert_eq!(mode(b.join("sub/new")), mode(b.join("control/file")));
    assert_eq!(mode(b.join("sub")), mode(b.join("control")));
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
