use super::{comparison_pair, record_row, record_rows, review::checked_roots, Copies, Side};
use crate::comparison::{Comparison, ComparisonResult};
use crate::copy::{actual, directory_revision, id, revision, validate, Dir};
use crate::{directory_modified, file_info, row_status, same_bytes, Info, Row};
use serde::Serialize;
use std::{
    fs::File,
    io::{self, ErrorKind},
    path::Path,
    sync::{Arc, Mutex},
};

#[derive(Default, Serialize)]
pub struct Patch {
    pub rows: Vec<Row>,
    pub removed: Vec<String>,
    pub errors: Vec<(String, String)>,
    #[serde(rename = "comparisonId", skip_serializing_if = "Option::is_none")]
    pub comparison_id: Option<String>,
    #[serde(rename = "recoveryRequired")]
    pub recovery_required: bool,
}

enum Entry {
    Missing,
    Folder(Dir),
    File(File),
}

impl Side {
    // Use the same pinned directories and no-follow opens as the transfer.
    fn entry(&self, key: &str, rename: bool) -> io::Result<Entry> {
        validate(&self.root, key)?;
        let mut dir = self.read.transfer_dir()?;
        if Some(&id(&dir.0)?) != self.identity.as_ref() {
            return Err(io::Error::other("비교한 폴더가 변경되었습니다."));
        }
        let mut parts = key.split('/').peekable();
        while let Some(name) = parts.next() {
            match dir.child(name, false) {
                Ok(child) => {
                    if actual(&child.0, name)? != name || (rename && !dir.has_name(name)?) {
                        return Ok(Entry::Missing);
                    }
                    dir = child;
                }
                Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Entry::Missing),
                Err(e) if parts.peek().is_some() => {
                    if rename && dir.file(name).is_ok_and(|file| revision(&file).is_ok()) {
                        return Ok(Entry::Missing);
                    }
                    return Err(e);
                }
                Err(_) => {
                    let file = dir.file(name)?;
                    if actual(&file, name)? != name || (rename && !dir.has_name(name)?) {
                        return Ok(Entry::Missing);
                    }
                    return Ok(Entry::File(file));
                }
            }
        }
        Ok(Entry::Folder(dir))
    }
}

impl Entry {
    fn info(&self) -> Result<Option<Info>, String> {
        let Self::File(file) = self else {
            return Ok(None);
        };
        let metadata = file.metadata().map_err(|e| e.to_string())?;
        let rev = revision(file).map_err(|e| e.to_string())?;
        file_info(&metadata, Some(rev)).map(Some)
    }
}

fn read_row(
    pair: [&Side; 2],
    key: &str,
    published: Option<[String; 2]>,
    rename: bool,
    defer_precision: bool,
) -> Result<Option<Row>, String> {
    let [left, right] = pair.map(|side| side.entry(key, rename).map_err(|e| e.to_string()));
    let (left, right) = (left?, right?);
    if matches!((&left, &right), (Entry::Missing, Entry::Missing)) {
        return Ok(None);
    }
    let [left_dir_modified, right_dir_modified] = [&left, &right].map(|entry| {
        let Entry::Folder(dir) = entry else {
            return None;
        };
        directory_modified(&dir.0.metadata().ok()?)
    });
    let mut row = Row {
        path: key.into(),
        left_dir: matches!(left, Entry::Folder(_)),
        right_dir: matches!(right, Entry::Folder(_)),
        left_dir_modified,
        right_dir_modified,
        directory_revisions: [&left, &right].map(|entry| match entry {
            Entry::Folder(dir) => directory_revision(dir).ok(),
            _ => None,
        }),
        left: left.info()?,
        right: right.info()?,
        metadata_incomplete: [false; 2],
        status: "error",
        error: None,
    };
    // Re-reading a freshly published copy would change its preserved access time.
    let known_equal = published.is_some_and(|[a, b]| {
        row.left.as_ref().and_then(|m| m.revision.as_ref()) == Some(&a)
            && row.right.as_ref().and_then(|m| m.revision.as_ref()) == Some(&b)
    });
    let status = if defer_precision && !known_equal {
        crate::metadata_status(&row)
    } else {
        row_status(&row, |size| match (&left, &right) {
            (Entry::File(a), Entry::File(b)) => {
                if known_equal {
                    Ok(true)
                } else {
                    same_bytes(a, b, size)
                }
            }
            _ => unreachable!(),
        })
    };
    match status {
        Ok(status) => row.status = status,
        Err(error) if rename => row.error = Some(error),
        Err(error) => return Err(error),
    }
    Ok(Some(row))
}

impl Copies {
    pub fn recover_transfer_comparison(
        copies: &Mutex<Self>,
        baseline: &str,
        left: &Path,
        right: &Path,
    ) -> Result<ComparisonResult, String> {
        let stale = "갱신할 비교 폴더가 변경되었습니다.";
        let busy = "다른 파일 작업이 진행 중입니다.";
        let (request, serial, previous) = {
            // A lost execution response does not mean that its worker has stopped.
            let mut copies = copies.try_lock().map_err(|_| busy)?;
            let pair = copies.pair.as_ref().ok_or(stale)?;
            if copies.baseline_id.as_deref() != Some(baseline) {
                return Err(stale.into());
            }
            let first = if pair[0].root == left && pair[1].root == right {
                0
            } else if pair[1].root == left && pair[0].root == right {
                1
            } else {
                return Err(stale.into());
            };
            let previous = [pair[first].clone(), pair[1 - first].clone()];
            // Retain the old baseline and roots for retry, but never its approval
            // tickets, transfer serial or precision results.
            copies.reviews.taint();
            let serial = copies.next_serial()?;
            copies.pending = None;
            copies.trash = None;
            copies.discard_activation();
            (copies.comparisons.begin()?, serial, previous)
        };
        let [left, right] = previous.each_ref().map(|side| side.read.clone().recheck());
        let roots = [left?, right?];
        let _pins = checked_roots(&previous)?;
        let mut pair = comparison_pair(&roots);
        if (0..2).any(|side| pair[side].identity != previous[side].identity) {
            return Err(stale.into());
        }
        let checkpoint = || request.checkpoint();
        let comparison = Comparison::scan_prepared(roots, &checkpoint, None)?;
        record_rows(&mut pair, &comparison.rows);
        let rows = comparison.rows.clone();
        let _current = checked_roots(&pair)?;
        let mut copies = copies.try_lock().map_err(|_| busy)?;
        if copies.serial != serial || copies.baseline_id.as_deref() != Some(baseline) {
            return Err(stale.into());
        }
        let id = request.id();
        request.if_current(|active| {
            copies.reset_comparison()?;
            copies.pair = Some(Arc::new(pair));
            copies.baseline_id = Some(id.clone());
            copies.publish_snapshot();
            *active = Some(Arc::new(comparison));
            Ok::<(), String>(())
        })??;
        Ok(ComparisonResult {
            id,
            rows,
            omitted: Vec::new(),
        })
    }

    pub fn refresh_transfer(
        &mut self,
        serial: u32,
        left: &Path,
        right: &Path,
    ) -> Result<Patch, String> {
        self.refresh_transfer_with_precision(serial, left, right, false)
    }

    pub fn refresh_transfer_with_precision(
        &mut self,
        serial: u32,
        left: &Path,
        right: &Path,
        defer_precision: bool,
    ) -> Result<Patch, String> {
        let stale = "만료된 전송 갱신 요청입니다.";
        let pair = self.pair.as_ref().ok_or(stale)?;
        if serial != self.serial {
            return Err(stale.into());
        }
        let first = if pair[0].root == left && pair[1].root == right {
            0
        } else if pair[1].root == left && pair[0].root == right {
            1
        } else {
            return Err(stale.into());
        };
        let keys = std::mem::take(&mut self.affected);
        let result = self.refresh_paths_checked(first, keys, false, defer_precision, |_, _| Ok(()));
        // Even a cancel before the first write needs a valid pair and a completed patch.
        let reliable = result.is_ok()
            && self
                .pair
                .as_deref()
                .is_some_and(|pair| super::review::checked_roots(pair).is_ok());
        let recovery_required = !self.reviews.finish(serial, reliable);
        if recovery_required {
            self.comparisons.invalidate()?;
        }
        result.map(|mut patch| {
            patch.recovery_required = recovery_required;
            if recovery_required {
                patch.comparison_id = None;
            }
            patch
        })
    }

    pub(super) fn refresh_paths_checked(
        &mut self,
        first: usize,
        mut keys: std::collections::BTreeSet<String>,
        rename: bool,
        defer_precision: bool,
        verify: impl FnOnce(&[Side; 2], &Patch) -> Result<(), String>,
    ) -> Result<Patch, String> {
        let pair = self.pair.as_deref().ok_or("폴더 비교 결과가 없습니다.")?;
        for path in keys.clone() {
            keys.extend(path.match_indices('/').map(|(i, _)| path[..i].to_owned()));
        }
        let mut patch = Patch::default();
        for key in keys.iter().cloned() {
            let mut published = self.published.remove(&key);
            if first == 1 {
                if let Some(r) = published.as_mut() {
                    r.swap(0, 1);
                }
            }
            let row = match read_row(
                [&pair[first], &pair[1 - first]],
                &key,
                published,
                rename,
                defer_precision,
            ) {
                Ok(row) => row,
                Err(e) => {
                    patch.errors.push((key, e));
                    continue;
                }
            };
            if let Some(row) = row {
                patch.rows.push(row);
            } else {
                patch.removed.push(key);
            }
        }
        verify(pair, &patch)?;
        patch.comparison_id =
            self.comparisons
                .finish_patch(keys.iter().cloned(), &pair[first].root, &patch.rows)?;
        if !patch.rows.is_empty() || !patch.removed.is_empty() {
            let pair = std::sync::Arc::make_mut(self.pair.as_mut().unwrap());
            for row in &patch.rows {
                record_row(pair, first, &row.path, Some(row));
            }
            for path in &patch.removed {
                record_row(pair, first, path, None);
            }
        }
        let reliable = patch.errors.is_empty()
            && patch.rows.iter().all(|row| {
                row.error.is_none()
                    && [row.left_dir, row.right_dir]
                        .into_iter()
                        .zip(&row.directory_revisions)
                        .all(|(directory, revision)| !directory || revision.is_some())
                    && [&row.left, &row.right]
                        .into_iter()
                        .flatten()
                        .all(|info| info.revision.is_some())
            });
        self.reviews
            .invalidate_paths(keys.iter().map(String::as_str), reliable);
        self.publish_snapshot();
        Ok(patch)
    }
}
