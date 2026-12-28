use super::{Copies, Patch, Side};
use crate::copy::{actual, changed_error, describe_error, directory_revision, id, validate, Dir};
use serde::Serialize;
use std::{
    collections::BTreeSet,
    io::{self, Read},
    path::Path,
};

const STALE: &str = "폴더 비교 결과가 변경되었습니다. 새로 고침하세요.";
const UNSAFE_OPEN: &str = "실행 파일이나 지원하지 않는 형식은 기본 프로그램으로 열 수 없습니다.";

#[derive(Serialize)]
pub struct Renamed {
    pub path: String,
    pub patch: Patch,
}

fn below(key: &str, root: &str) -> bool {
    key.strip_prefix(root)
        .is_some_and(|tail| tail.starts_with('/'))
}

fn open_root(side: &Side) -> io::Result<Dir> {
    let dir = side.read.transfer_dir()?;
    if Some(&id(&dir.0)?) != side.identity.as_ref() {
        return Err(changed_error());
    }
    Ok(dir)
}

pub(super) fn check_distinct(pair: &[Side; 2]) -> io::Result<()> {
    let [_left, _right] = [open_root(&pair[0])?, open_root(&pair[1])?];
    for (side, other) in [(&pair[0], &pair[1]), (&pair[1], &pair[0])] {
        for path in side.root.ancestors().filter(|path| path.is_absolute()) {
            if Some(&id(&Dir::root(path)?.0)?) == other.identity.as_ref() {
                return Err(io::Error::other(
                    "비교 폴더가 서로 겹쳐 이름을 변경할 수 없습니다.",
                ));
            }
        }
    }
    Ok(())
}

fn parent(side: &Side, key: &str) -> io::Result<Dir> {
    validate(&side.root, key)?;
    walk_parent(side, key, true)
}

fn walk_parent(side: &Side, key: &str, check_revision: bool) -> io::Result<Dir> {
    let mut dir = open_root(side)?;
    for (index, _) in key.match_indices('/') {
        let part = key[..index].rsplit('/').next().unwrap();
        let child = dir.child(part, false)?;
        if actual(&child.0, part)? != part
            || (check_revision
                && side.directories.get(&key[..index]).and_then(Option::as_ref)
                    != Some(&directory_revision(&child)?))
        {
            return Err(changed_error());
        }
        dir = child;
    }
    Ok(dir)
}

fn executable_header(bytes: &[u8]) -> bool {
    bytes.starts_with(b"MZ")
        || bytes.starts_with(b"#!")
        || bytes.starts_with(b"\x7fELF")
        || bytes.get(..4).is_some_and(|magic| {
            matches!(
                magic,
                [0xfe, 0xed, 0xfa, 0xce | 0xcf]
                    | [0xce | 0xcf, 0xfa, 0xed, 0xfe]
                    | [0xca, 0xfe, 0xba, 0xbe | 0xbf]
                    | [0xbe | 0xbf, 0xba, 0xfe, 0xca]
            )
        })
}

impl Copies {
    fn entry_pair(&self, baseline: &str, roots: [&Path; 2]) -> Result<(&[Side; 2], usize), String> {
        let pair = self.pair.as_deref().ok_or(STALE)?;
        if self.baseline_id.as_deref() != Some(baseline) {
            return Err(STALE.into());
        }
        // UI rows stay in input order even when a scan used the swapped order.
        if pair[0].root == roots[0] && pair[1].root == roots[1] {
            Ok((pair, 0))
        } else if pair[1].root == roots[0] && pair[0].root == roots[1] {
            Ok((pair, 1))
        } else {
            Err(STALE.into())
        }
    }

    /// Hand off a currently verified entry while the filesystem guards are live.
    pub fn with_entry_path<T>(
        &self,
        baseline: &str,
        roots: [&Path; 2],
        side: usize,
        key: &str,
        opening: bool,
        action: impl FnOnce(&Path) -> Result<T, String>,
    ) -> Result<T, String> {
        let (pair, first) = self.entry_pair(baseline, roots)?;
        Self::verified_entry_path(pair, first, side, key, opening, action)
    }

    pub(super) fn verified_entry_path<T>(
        pair: &[Side; 2],
        first: usize,
        side: usize,
        key: &str,
        opening: bool,
        action: impl FnOnce(&Path) -> Result<T, String>,
    ) -> Result<T, String> {
        super::require_local(pair)?;
        if side > 1 {
            return Err(STALE.into());
        }
        let source = &pair[first ^ side];
        let parent = parent(source, key).map_err(describe_error)?;
        let directory = source.directories.contains_key(key);
        let expected = (if directory {
            &source.directories
        } else {
            &source.entries
        })
        .get(key)
        .and_then(Option::as_deref)
        .ok_or("비교에서 확인한 파일이나 폴더만 사용할 수 있습니다.")?;
        let name = key.rsplit('/').next().unwrap();
        let mut entry = parent
            .check_rename_source(name, directory, expected)
            .map_err(describe_error)?;
        // Comparison keys always use '/', but the shell and clipboard need native paths.
        let mut absolute = source.root.clone();
        absolute.extend(key.split('/'));
        if opening {
            let extension = absolute
                .extension()
                .and_then(|value| value.to_str())
                .unwrap_or_default()
                .to_ascii_lowercase();
            if directory
                || !matches!(
                    extension.as_str(),
                    "txt" | "md" | "csv" | "json" | "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp"
                )
            {
                return Err(UNSAFE_OPEN.into());
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if entry
                    .metadata()
                    .map_err(describe_error)?
                    .permissions()
                    .mode()
                    & 0o111
                    != 0
                {
                    return Err(UNSAFE_OPEN.into());
                }
            }
            let mut prefix = Vec::with_capacity(4);
            (&mut entry)
                .take(4)
                .read_to_end(&mut prefix)
                .map_err(describe_error)?;
            if executable_header(&prefix) {
                return Err(UNSAFE_OPEN.into());
            }
        }
        action(&absolute)
    }

    pub fn rename(
        &mut self,
        baseline: &str,
        roots: [&Path; 2],
        side: usize,
        key: &str,
        new_name: &str,
    ) -> Result<Renamed, String> {
        self.rename_with_precision(baseline, roots, side, key, new_name, false)
    }

    pub fn rename_with_precision(
        &mut self,
        baseline: &str,
        roots: [&Path; 2],
        side: usize,
        key: &str,
        new_name: &str,
        defer_precision: bool,
    ) -> Result<Renamed, String> {
        self.rename_with(
            baseline,
            roots,
            side,
            key,
            (new_name, defer_precision),
            Dir::rename_entry,
        )
    }

    fn rename_with(
        &mut self,
        baseline: &str,
        roots: [&Path; 2],
        side: usize,
        key: &str,
        (new_name, defer_precision): (&str, bool),
        apply: impl FnOnce(&Dir, &str, &str, bool, &str) -> io::Result<()>,
    ) -> Result<Renamed, String> {
        self.reviews.require_reviewed_patch()?;
        let next = self
            .serial
            .checked_add(1)
            .ok_or("파일 작업 번호가 소진되었습니다.")?;
        let (pair, first) = self.entry_pair(baseline, roots)?;
        if side > 1 {
            return Err(STALE.into());
        }
        let source = &pair[first ^ side];
        let shared = pair.iter().any(|side| side.read.is_share());
        validate(&source.root, key).map_err(describe_error)?;
        let (prefix, name) = key.rsplit_once('/').unwrap_or(("", key));
        if new_name.trim().is_empty() || new_name.contains(['/', '\\', '\0']) || new_name == name {
            return Err("같은 폴더 안에서 사용할 다른 이름을 입력하세요.".into());
        }
        validate(&source.root, new_name).map_err(describe_error)?;
        let directory = source.directories.contains_key(key);
        let expected = (if directory {
            &source.directories
        } else {
            &source.entries
        })
        .get(key)
        .and_then(Option::as_deref)
        .ok_or("비교에서 확인한 파일이나 폴더만 이름을 변경할 수 있습니다.")?;

        if !shared {
            check_distinct(pair).map_err(describe_error)?;
        }
        if directory {
            // A deep edit need not alter the selected directory's own revision.
            for (entries, is_dir) in [(&source.entries, false), (&source.directories, true)] {
                for (child, expected) in entries.iter().filter(|(child, _)| below(child, key)) {
                    let expected = expected.as_deref().ok_or(STALE)?;
                    let dir = parent(source, child).map_err(describe_error)?;
                    let name = child.rsplit('/').next().unwrap();
                    dir.check_rename_source(name, is_dir, expected)
                        .map_err(describe_error)?;
                }
            }
        }
        // Recheck the mapping and pin both roots after a potentially long subtree check.
        let _pins = super::pin_transfer(pair)?;
        let dir = parent(source, key).map_err(describe_error)?;
        let identities = if shared {
            let file = dir
                .check_rename_source(name, directory, expected)
                .map_err(describe_error)?;
            Some((
                id(&dir.0).map_err(describe_error)?,
                id(&file).map_err(describe_error)?,
            ))
        } else {
            None
        };
        if let Err(error) = apply(&dir, name, new_name, directory, expected) {
            let reason = match (shared, error.kind()) {
                (true, io::ErrorKind::AlreadyExists) => {
                    return Err("이미 사용 중인 이름입니다.".into())
                }
                (true, io::ErrorKind::PermissionDenied) => {
                    return Err("공유 폴더에서 이름을 변경할 권한이 없습니다.".into());
                }
                _ => describe_error(error),
            };
            return Err(if shared {
                self.unconfirmed_rename(reason)
            } else {
                reason
            });
        }
        let stored = if shared {
            // No fallback spelling on a share: the published patch must confirm this name.
            new_name.into()
        } else {
            (if directory {
                dir.child(new_name, false).map(|dir| dir.0)
            } else {
                dir.file(new_name)
            })
            .and_then(|file| actual(&file, new_name))
            .unwrap_or_else(|_| new_name.into())
        };
        if stored == name {
            return Err("이 파일시스템에서는 요청한 이름으로 변경할 수 없습니다.".into());
        }
        let path = if prefix.is_empty() {
            stored
        } else {
            format!("{prefix}/{stored}")
        };
        let mut keys = BTreeSet::from([key.to_owned(), path.clone()]);
        for side in pair {
            for child in side.entries.keys().chain(side.directories.keys()) {
                if below(child, key) {
                    keys.insert(child.clone());
                    keys.insert(format!("{path}{}", &child[key.len()..]));
                } else if below(child, &path) {
                    keys.insert(child.clone());
                }
            }
        }
        // Invalidate old confirmations and retire only the precision generation,
        // retaining the compared pair for subsequent file operations.
        let patch = (|| {
            self.reviews.before_legacy_prepare()?;
            self.discard_activation();
            self.comparisons.interrupt_for_transfer()?;
            self.serial = next;
            self.pending = None;
            self.trash = None;
            self.affected.clear();
            self.published.clear();
            self.refresh_paths_checked(first, keys, true, defer_precision, |pair, patch| {
                let Some((parent_id, source_id)) = &identities else {
                    return Ok(());
                };
                if !patch.errors.is_empty() || patch.rows.iter().any(|row| row.error.is_some()) {
                    return Err("변경된 공유 목록을 읽을 수 없습니다.".into());
                }
                let _pins = super::pin_transfer(pair)?;
                let row = patch
                    .rows
                    .iter()
                    .find(|row| row.path == path)
                    .ok_or(STALE)?;
                let expected = if directory {
                    row.directory_revisions[side].as_deref()
                } else {
                    [&row.left, &row.right][side]
                        .as_ref()
                        .and_then(|info| info.revision.as_deref())
                }
                .ok_or(STALE)?;
                let current =
                    walk_parent(&pair[first ^ side], &path, false).map_err(describe_error)?;
                let file = current
                    .check_rename_source(new_name, directory, expected)
                    .map_err(describe_error)?;
                if id(&current.0).map_err(describe_error)? != *parent_id
                    || id(&file).map_err(describe_error)? != *source_id
                {
                    return Err(STALE.into());
                }
                Ok(())
            })
        })();
        match patch {
            Ok(patch) => Ok(Renamed { path, patch }),
            Err(reason) if shared => Err(self.unconfirmed_rename(reason)),
            Err(reason) => {
                self.reviews.taint();
                Err(reason)
            }
        }
    }

    fn unconfirmed_rename(&mut self, reason: String) -> String {
        // Retain the pinned roots for refresh, but require a new comparison before another rename.
        if self.reset_comparison().is_err() {
            self.reviews.taint();
        }
        let _ = self.comparisons.invalidate();
        format!("공유 이름 변경 결과를 확인할 수 없습니다. 다시 시도하기 전에 새로 고침하세요. · {reason}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        fs,
        sync::{Arc, Mutex},
    };

    #[test]
    fn share_rename_verifies_the_result_and_never_repeats_an_uncertain_call() {
        for scenario in [
            "file",
            "folder",
            "collision",
            "denied",
            "remapped",
            "lost",
            "lost_after",
        ] {
            let tmp = tempfile::tempdir().unwrap();
            let root = tmp.path().canonicalize().unwrap();
            let (a, b) = (root.join("a"), root.join("b"));
            fs::create_dir_all(a.join("parent/old-dir")).unwrap();
            fs::create_dir(&b).unwrap();
            fs::write(a.join("parent/old-dir/child"), b"child").unwrap();
            fs::write(a.join("parent/old"), b"source").unwrap();
            if scenario == "collision" {
                fs::write(a.join("parent/new"), b"keep").unwrap();
            }
            let mut copies = Copies::default();
            copies.compare(&a, &b).unwrap();
            copies.baseline_id = Some("baseline".into());
            let state = Arc::new(Mutex::new(None));
            Arc::make_mut(copies.pair.as_mut().unwrap())[0]
                .read
                .simulated_share = Some(state.clone());
            let roots = [b.as_path(), a.as_path()];
            let key = if scenario == "folder" {
                "parent/old-dir"
            } else {
                "parent/old"
            };
            if scenario == "remapped" {
                *state.lock().unwrap() = Some(io::ErrorKind::InvalidData);
            }
            let mut calls = 0;
            let result = copies.rename_with(
                "baseline",
                roots,
                1,
                key,
                ("new", false),
                |dir, old, new, folder, rev| {
                    calls += 1;
                    match scenario {
                        "denied" => return Err(io::ErrorKind::PermissionDenied.into()),
                        "lost" => return Err(io::ErrorKind::ConnectionReset.into()),
                        _ => dir.rename_entry(old, new, folder, rev)?,
                    }
                    if scenario == "lost_after" {
                        *state.lock().unwrap() = Some(io::ErrorKind::ConnectionReset);
                    }
                    Ok(())
                },
            );
            assert_eq!(calls, usize::from(scenario != "remapped"));
            match scenario {
                "file" | "folder" => {
                    let renamed = result.unwrap();
                    assert_eq!(renamed.path, "parent/new");
                    assert!(renamed.patch.removed.iter().any(|path| path == key));
                    assert!(renamed
                        .patch
                        .rows
                        .iter()
                        .any(|row| row.path == "parent" && row.right_dir_modified.is_some()));
                    if scenario == "folder" {
                        assert!(renamed
                            .patch
                            .rows
                            .iter()
                            .any(|row| row.path == "parent/new/child"));
                    }
                }
                "lost" | "lost_after" => {
                    assert!(result.err().unwrap().contains("결과를 확인할 수 없습니다"));
                    *state.lock().unwrap() = None;
                    assert!(copies
                        .rename_with(
                            "baseline",
                            roots,
                            1,
                            key,
                            ("new", false),
                            |_, _, _, _, _| { panic!("unexpected retry without a new comparison") }
                        )
                        .is_err());
                    assert_eq!(a.join("parent/new").exists(), scenario == "lost_after");
                }
                _ => {
                    assert!(result.is_err());
                    assert_eq!(fs::read(a.join(key)).unwrap(), b"source");
                    if scenario == "collision" {
                        assert_eq!(fs::read(a.join("parent/new")).unwrap(), b"keep");
                    }
                }
            }
        }
    }
}
