use super::{Copies, Patch, Side};
use crate::copy::{actual, changed_error, describe_error, directory_revision, id, validate, Dir};
use serde::Serialize;
use std::{collections::BTreeSet, io, path::Path};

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
    let dir = Dir::root(&side.root)?;
    if Some(&id(&dir.0)?) != side.identity.as_ref() {
        return Err(changed_error());
    }
    Ok(dir)
}

fn check_distinct(pair: &[Side; 2]) -> io::Result<()> {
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
    let mut dir = open_root(side)?;
    for (index, _) in key.match_indices('/') {
        let part = key[..index].rsplit('/').next().unwrap();
        let child = dir.child(part, false)?;
        if actual(&child.0, part)? != part
            || side.directories.get(&key[..index]).and_then(Option::as_ref)
                != Some(&directory_revision(&child)?)
        {
            return Err(changed_error());
        }
        dir = child;
    }
    Ok(dir)
}

impl Copies {
    pub fn rename(
        &mut self,
        baseline: &str,
        roots: [&Path; 2],
        side: usize,
        key: &str,
        new_name: &str,
    ) -> Result<Renamed, String> {
        let stale = "폴더 비교 결과가 변경되었습니다. 새로 고침하세요.";
        let pair = self.pair.as_ref().ok_or(stale)?;
        if self.baseline_id.as_deref() != Some(baseline) || side > 1 {
            return Err(stale.into());
        }
        // UI rows stay in input order even when a scan used the swapped order.
        let first = if pair[0].root == roots[0] && pair[1].root == roots[1] {
            0
        } else if pair[1].root == roots[0] && pair[0].root == roots[1] {
            1
        } else {
            return Err(stale.into());
        };
        let source = &pair[if side == 0 { first } else { 1 - first }];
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

        check_distinct(pair).map_err(describe_error)?;
        if directory {
            // A deep edit need not alter the selected directory's own revision.
            for (entries, is_dir) in [(&source.entries, false), (&source.directories, true)] {
                for (child, expected) in entries.iter().filter(|(child, _)| below(child, key)) {
                    let expected = expected.as_deref().ok_or(stale)?;
                    let dir = parent(source, child).map_err(describe_error)?;
                    let name = child.rsplit('/').next().unwrap();
                    dir.check_rename_source(name, is_dir, expected)
                        .map_err(describe_error)?;
                }
            }
        }
        let dir = parent(source, key).map_err(describe_error)?;
        dir.rename_entry(name, new_name, directory, expected)
            .map_err(describe_error)?;
        let stored = (if directory {
            dir.child(new_name, false).map(|dir| dir.0)
        } else {
            dir.file(new_name)
        })
        .and_then(|file| actual(&file, new_name))
        .unwrap_or_else(|_| new_name.into());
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
        self.comparisons.interrupt_for_transfer()?;
        self.serial = self.serial.wrapping_add(1);
        self.pending = None;
        self.affected.clear();
        self.published.clear();
        let patch = self.refresh_paths(first, keys, true)?;
        Ok(Renamed { path, patch })
    }
}
