use diffs::{
    comparison::{ComparisonPhase, ComparisonResult},
    copy::Copies,
    transfer::Control,
};
use std::{collections::HashSet, fs, path::Path, sync::Mutex, time::Instant};

const KEPT: usize = 768;
const OMITTED: usize = 256;
const FILE_BYTES: usize = 4096;
const COPY_PATH: &str = "group/transfer.bin";

#[cfg(target_os = "linux")]
fn read_sample() -> Option<(u64, u64)> {
    use std::io::Read;

    let mut buffer = [0; 4096];
    let len = fs::File::open("/proc/thread-self/io")
        .ok()?
        .read(&mut buffer)
        .ok()?;
    let chars = std::str::from_utf8(&buffer[..len])
        .ok()?
        .lines()
        .find_map(|line| line.strip_prefix("rchar: "))?
        .parse()
        .ok()?;
    Some((chars, len as u64))
}

#[cfg(not(target_os = "linux"))]
fn read_sample() -> Option<(u64, u64)> {
    None
}

fn measured_reads<T>(label: &str, expected: u64, run: impl FnOnce() -> T) -> T {
    let before = read_sample();
    let result = run();
    // This is userspace read volume on the calling thread, not disk or SMB I/O.
    if let (Some((before, overhead)), Some((after, _))) = (before, read_sample()) {
        let bytes = after - before - overhead;
        eprintln!("{label}: thread read bytes={bytes}");
        assert_eq!(bytes, expected, "{label}");
    } else {
        eprintln!("{label}: thread read bytes unavailable");
    }
    result
}

fn scoped_scan(
    copies: &Mutex<Copies>,
    roots: [&Path; 2],
    refresh: bool,
    limited: bool,
) -> ComparisonResult {
    let request = copies.lock().unwrap().begin_comparison().unwrap();
    let excluded = if limited {
        vec!["cache".into()]
    } else {
        Vec::new()
    };
    let mut first = None;
    let mut counts = [0, 0];
    let started = Instant::now();
    let result = measured_reads("metadata scan coordinator", 0, || {
        request
            .run_scoped(copies, roots, refresh, excluded, |event| {
                if let ComparisonPhase::Scanning {
                    left,
                    right,
                    entries,
                } = event.phase
                {
                    counts = [left, right];
                    if !entries.is_empty() {
                        first.get_or_insert_with(|| started.elapsed());
                    }
                    if limited {
                        assert!(entries.iter().all(|entry| !entry.path.starts_with("cache")));
                    }
                }
            })
            .unwrap()
    });
    let total = started.elapsed();
    let first = first.expect("the scan must publish discoveries");
    assert!(first <= total);
    let pairs = if limited { KEPT } else { KEPT + OMITTED };
    assert_eq!(counts, [pairs + 1, pairs]);
    assert_eq!(result.rows.len(), pairs + if limited { 2 } else { 3 });
    assert_eq!(
        result
            .rows
            .iter()
            .filter(|row| row.status == "pending")
            .count(),
        pairs
    );
    eprintln!("limited={limited}: first discovery={first:?}, total={total:?}, files={counts:?}");
    result
}

#[test]
fn large_folder_scope_and_copy_patch() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let [left, right] = [root.join("left"), root.join("right")];
    let roots = [left.as_path(), right.as_path()];
    for side in roots {
        for (folder, count) in [("group", KEPT), ("cache", OMITTED)] {
            fs::create_dir_all(side.join(folder)).unwrap();
            for i in 0..count {
                fs::write(
                    side.join(format!("{folder}/item-{i:04}.txt")),
                    [42; FILE_BYTES],
                )
                .unwrap();
            }
        }
    }
    let payload = vec![23; 512 * 1024];
    fs::write(left.join(COPY_PATH), &payload).unwrap();

    // Same revision and fixture, without progressive publication or deferred reads.
    let eager = Mutex::new(Copies::default());
    let request = eager.lock().unwrap().begin_comparison().unwrap();
    let started = Instant::now();
    let baseline = measured_reads(
        "eager baseline",
        (2 * (KEPT + OMITTED) * FILE_BYTES) as u64,
        || request.run(&eager, &left, &right, false).unwrap(),
    );
    eprintln!("eager baseline: result ready={:?}", started.elapsed());
    assert_eq!(
        baseline
            .rows
            .iter()
            .filter(|row| row.status == "same")
            .count(),
        KEPT + OMITTED + 2
    );

    let copies = Mutex::new(Copies::default());
    let limited = scoped_scan(&copies, roots, false, true);
    assert_eq!(limited.omitted, ["cache"]);
    let sessions = copies.lock().unwrap().comparisons();
    assert!(sessions
        .resolve(&limited.id, "cache/item-0000.txt")
        .is_err());
    assert!(copies.lock().unwrap().require_folder_write(&left).is_err());

    let full = scoped_scan(&copies, roots, true, false);
    assert!(full.omitted.is_empty());
    assert!(full
        .rows
        .iter()
        .map(|row| &row.path)
        .eq(baseline.rows.iter().map(|row| &row.path)));
    let restored = measured_reads("one restored pair", (2 * FILE_BYTES) as u64, || {
        sessions.resolve(&full.id, "cache/item-0000.txt").unwrap()
    });
    assert_eq!(restored.row.status, "same");

    let mut copies = copies.lock().unwrap();
    let plan = copies
        .prepare(&left, &right, vec![COPY_PATH.into()])
        .unwrap();
    let mut copied = 0;
    let result = copies
        .execute(plan.id, HashSet::new(), &Control::default(), |progress| {
            assert_eq!(progress.renamed, 0);
            assert!(progress.copied >= copied);
            copied = progress.copied;
        })
        .unwrap();
    assert_eq!(result[0].status, "copied", "{result:?}");
    assert_eq!(copied, payload.len() as u64);
    let patch = measured_reads("copy patch", 0, || {
        copies
            .refresh_transfer_with_precision(plan.id, &left, &right, true)
            .unwrap()
    });
    assert!(patch.errors.is_empty() && patch.removed.is_empty());
    assert!(!patch.recovery_required);
    assert!(patch
        .rows
        .iter()
        .map(|row| row.path.as_str())
        .eq(["group", COPY_PATH]));
    assert_eq!(patch.rows[1].status, "same");
    assert!(sessions.resolve(&full.id, "group/item-0000.txt").is_err());
    assert!(patch.comparison_id.is_some());
    assert_eq!(fs::read(left.join(COPY_PATH)).unwrap(), payload);
    assert_eq!(fs::read(right.join(COPY_PATH)).unwrap(), payload);
}
