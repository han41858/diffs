use diffs::comparison::{CompareRequest, ComparisonPhase::*, ScanSide};
use diffs::copy::Copies;
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tempfile::tempdir;

fn folders(root: &Path) -> [PathBuf; 2] {
    let root = root.canonicalize().unwrap();
    ["left", "right"].map(|side| {
        let path = root.join(side);
        fs::create_dir(&path).unwrap();
        path
    })
}

fn begin(copies: &Mutex<Copies>) -> CompareRequest {
    copies.lock().unwrap().begin_comparison().unwrap()
}

#[test]
fn refresh_inherits_committed_exclusions_and_empty_scope_clears_them() {
    let temp = tempdir().unwrap();
    let [left, right] = folders(temp.path());
    fs::create_dir(left.join("cache")).unwrap();
    fs::write(left.join("cache/original"), b"left only").unwrap();
    let copies = Mutex::new(Copies::default());
    let limited = begin(&copies)
        .run_scoped(
            &copies,
            [&left, &right],
            false,
            vec!["cache".into()],
            |_| {},
        )
        .unwrap();
    assert_eq!(limited.omitted, ["cache"]);
    assert!(limited.rows.is_empty());

    fs::create_dir(right.join("cache")).unwrap();
    fs::write(right.join("cache/new"), b"right only").unwrap();
    let refreshed = begin(&copies)
        .run_refresh(&copies, &left, &right, |_| {})
        .unwrap();
    assert_eq!(refreshed.omitted, ["cache"]);
    assert!(refreshed.rows.is_empty());
    for root in [&left, &right] {
        assert!(copies.lock().unwrap().require_folder_write(root).is_err());
    }

    let full = begin(&copies)
        .run_scoped(&copies, [&left, &right], true, Vec::new(), |_| {})
        .unwrap();
    assert!(full.omitted.is_empty());
    for root in [&left, &right] {
        copies.lock().unwrap().require_folder_write(root).unwrap();
    }
    assert!(full
        .rows
        .iter()
        .any(|row| row.path == "cache/original" && row.status == "left"));
    assert!(full
        .rows
        .iter()
        .any(|row| row.path == "cache/new" && row.status == "right"));
}

#[test]
fn reports_batched_discoveries_and_keeps_legacy_rows() {
    let temp = tempdir().unwrap();
    let [left, right] = folders(temp.path());
    for root in [&left, &right] {
        fs::create_dir_all(root.join("nested/empty")).unwrap();
    }
    for index in 0..129 {
        fs::write(left.join(format!("nested/item-{index}")), b"test").unwrap();
    }
    fs::write(right.join("nested/item-0"), b"same").unwrap();
    for index in 0..127 {
        fs::write(right.join(format!("right-only-{index}")), b"test").unwrap();
    }

    let legacy_copies = Mutex::new(Copies::default());
    let legacy = begin(&legacy_copies)
        .run(&legacy_copies, &left, &right, true)
        .unwrap();
    // The streamed scan models a first comparison with no transfer baseline.
    let copies = Mutex::new(Copies::default());
    let request = begin(&copies);
    let id = request.id();
    let mut phases = Vec::new();
    let mut streamed = Vec::new();
    let result = request
        .run_with_progress(&copies, &left, &right, true, |event| {
            assert_eq!(event.id, id);
            match event.phase {
                Metadata { completed, total } => {
                    assert_eq!(event.rows.len(), completed - streamed.len());
                    assert!(event.rows.len() <= 128);
                    streamed.extend(event.rows);
                    if completed == 128 && completed < total {
                        assert!(copies
                            .lock()
                            .unwrap()
                            .prepare(&left, &right, vec!["nested/item-0".into()])
                            .is_err());
                    }
                }
                _ => assert!(event.rows.is_empty()),
            }
            phases.push(event.phase);
        })
        .unwrap();
    assert_eq!(result.id, id);
    assert_eq!(result.rows.len(), 258);
    assert_eq!(format!("{:?}", streamed), format!("{:?}", result.rows));
    assert_eq!(format!("{:?}", result.rows), format!("{:?}", legacy.rows));
    assert_eq!(
        phases[..2],
        [
            Started,
            Scanning {
                left: 0,
                right: 0,
                entries: Vec::new(),
            },
        ]
    );
    let metadata_start = phases
        .iter()
        .position(|phase| matches!(phase, Metadata { .. }))
        .unwrap();
    let mut previous = [0, 0];
    let mut batches = [Vec::new(), Vec::new()];
    let mut discovered = [BTreeMap::new(), BTreeMap::new()];
    for phase in &phases[2..metadata_start] {
        let Scanning {
            left,
            right,
            entries,
        } = phase
        else {
            panic!("expected a scanning update, got {phase:?}");
        };
        let side = entries[0].side;
        let index = usize::from(side == ScanSide::Right);
        let counts = [*left, *right];
        assert_eq!(counts[1 - index], previous[1 - index]);
        assert_eq!(
            counts[index],
            previous[index] + entries.iter().filter(|entry| !entry.directory).count()
        );
        batches[index].push(entries.len());
        for entry in entries {
            assert_eq!(entry.side, side);
            assert!(discovered[index]
                .insert(entry.path.as_str(), entry.directory)
                .is_none());
        }
        previous = counts;
    }
    assert_eq!(previous, [129, 128]);
    assert_eq!(batches, [vec![1, 128, 2], vec![1, 128, 1]]);
    for entries in &discovered {
        assert!(entries["nested"]);
        assert!(entries["nested/empty"]);
        assert!(!entries["nested/item-0"]);
    }
    for index in 0..129 {
        assert!(!discovered[0][format!("nested/item-{index}").as_str()]);
    }
    for index in 0..127 {
        assert!(!discovered[1][format!("right-only-{index}").as_str()]);
    }
    assert_eq!(
        phases[metadata_start..],
        [0, 128, 256, 258].map(|completed| Metadata {
            completed,
            total: 258,
        })
    );
}

#[test]
fn empty_roots_report_both_stages() {
    let temp = tempdir().unwrap();
    let [left, right] = folders(temp.path());
    let copies = Mutex::new(Copies::default());
    let mut phases = Vec::new();
    let result = begin(&copies)
        .run_with_progress(&copies, &left, &right, true, |event| {
            phases.push(event.phase);
        })
        .unwrap();
    assert!(result.rows.is_empty());
    assert_eq!(
        phases,
        [
            Started,
            Scanning {
                left: 0,
                right: 0,
                entries: Vec::new(),
            },
            Metadata {
                completed: 0,
                total: 0,
            },
        ]
    );
}

#[test]
fn cancellation_stops_initial_work_without_publishing_and_allows_restart() {
    let temp = tempdir().unwrap();
    let [left, right] = folders(temp.path());
    for index in 0..129 {
        fs::write(left.join(format!("item-{index}")), b"test").unwrap();
    }
    fs::write(right.join("item-0"), b"test").unwrap();

    for target in [
        Started,
        Scanning {
            left: 0,
            right: 0,
            entries: Vec::new(),
        },
        Metadata {
            completed: 128,
            total: 129,
        },
        Metadata {
            completed: 129,
            total: 129,
        },
    ] {
        let copies = Mutex::new(Copies::default());
        let sessions = copies.lock().unwrap().comparisons();
        let request = begin(&copies);
        let old_id = request.id();
        let reached = |phase: &_| match (&target, phase) {
            (Scanning { .. }, Scanning { entries, .. }) => !entries.is_empty(),
            _ => phase == &target,
        };
        let mut last = None;
        let cancelled = request.run_with_progress(&copies, &left, &right, true, |event| {
            if reached(&event.phase) {
                sessions.cancel(&event.id).unwrap();
            }
            last = Some(event.phase);
        });
        assert!(last.as_ref().is_some_and(reached));
        assert!(cancelled.is_err());
        assert!(sessions.resolve(&old_id, "item-0").is_err());
        assert!(copies
            .lock()
            .unwrap()
            .prepare(&left, &right, vec!["item-0".into()])
            .is_err());

        let next = begin(&copies)
            .run_with_progress(&copies, &left, &right, true, |event| {
                if event.phase == Started {
                    assert!(sessions.cancel(&old_id).is_err());
                }
            })
            .unwrap();
        assert_ne!(next.id, old_id);
        assert_eq!(next.rows.len(), 129);
        assert_eq!(
            sessions.resolve(&next.id, "item-0").unwrap().row.status,
            "same"
        );
        assert!(copies
            .lock()
            .unwrap()
            .prepare(&left, &right, vec!["item-0".into()])
            .is_ok());
    }
}
