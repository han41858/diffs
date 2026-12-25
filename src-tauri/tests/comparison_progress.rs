use diffs::comparison::{CompareRequest, ComparisonPhase::*};
use diffs::copy::Copies;
use std::{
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
fn reports_batched_counts_and_keeps_legacy_rows() {
    let temp = tempdir().unwrap();
    let [left, right] = folders(temp.path());
    for root in [&left, &right] {
        fs::create_dir(root.join("nested")).unwrap();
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
    assert_eq!(result.rows.len(), 257);
    assert_eq!(format!("{:?}", streamed), format!("{:?}", result.rows));
    assert_eq!(format!("{:?}", result.rows), format!("{:?}", legacy.rows));
    assert_eq!(phases[..2], [Started, Scanning { left: 0, right: 0 }]);
    let mut previous = [0, 0];
    let mut updates = [Vec::new(), Vec::new()];
    for phase in &phases[2..5] {
        let Scanning { left, right } = *phase else {
            panic!("expected a scanning update, got {phase:?}");
        };
        let counts = [left, right];
        assert_ne!(counts, previous);
        for side in 0..2 {
            assert!(counts[side] >= previous[side]);
            if counts[side] != previous[side] {
                updates[side].push(counts[side]);
            }
        }
        previous = counts;
    }
    assert_eq!(updates, [vec![128, 129], vec![128]]);
    assert_eq!(
        phases[5..],
        [0, 128, 256, 257].map(|completed| Metadata {
            completed,
            total: 257,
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
            Scanning { left: 0, right: 0 },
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
            left: 128,
            right: 0,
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
        let reached = |phase| match (target, phase) {
            (Scanning { left: expected, .. }, Scanning { left, .. }) => left == expected,
            _ => phase == target,
        };
        let mut last = None;
        let cancelled = request.run_with_progress(&copies, &left, &right, true, |event| {
            last = Some(event.phase);
            if reached(event.phase) {
                sessions.cancel(&event.id).unwrap();
            }
        });
        assert!(last.is_some_and(reached));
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
