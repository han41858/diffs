use super::{Copies, Side};
use crate::copy::{actual, ancestors, changed_error, directory_revision, id, validate, Dir};
use serde::Serialize;
use std::{collections::HashSet, fs, io, path::Path};

#[derive(Serialize, Clone)]
pub struct TrashEntry {
    path: String,
    directory: bool,
}
#[derive(Serialize)]
pub struct TrashPlan {
    pub id: u32,
    items: Vec<TrashEntry>,
}
pub(super) struct Approval {
    source: usize,
    items: Vec<TrashEntry>,
}
#[derive(Serialize)]
pub struct TrashResult {
    path: String,
    status: &'static str,
    message: String,
}

fn check_roots(pair: &[Side; 2]) -> io::Result<()> {
    if pair.iter().any(|side| side.read.is_share()) {
        return Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "공유 폴더가 포함된 비교에서는 복구 가능한 휴지통 이동을 보장할 수 없습니다.",
        ));
    }
    for i in 0..2 {
        let source = &pair[i];
        if Some(id(&Dir::root(&source.root)?.0)?) != source.identity {
            return Err(changed_error());
        }
        for ancestor in source.root.ancestors().filter(|p| p.is_absolute()) {
            if Some(id(&Dir::root(ancestor)?.0)?) == pair[1 - i].identity {
                return Err(io::Error::other(
                    "서로 겹치는 비교 폴더에서는 삭제할 수 없습니다.",
                ));
            }
        }
    }
    Ok(())
}

fn open_folder(side: &Side, key: &str) -> io::Result<Dir> {
    let mut dir = Dir::root(&side.root)?;
    if Some(id(&dir.0)?) != side.identity {
        return Err(changed_error());
    }
    for part in key.split('/') {
        dir = dir.child(part, false)?;
        if actual(&dir.0, part)? != part {
            return Err(changed_error());
        }
    }
    Ok(dir)
}

impl Copies {
    pub fn prepare_trash(
        &mut self,
        from: &Path,
        other: &Path,
        paths: Vec<String>,
    ) -> Result<TrashPlan, String> {
        self.reviews.require_reviewed_patch()?;
        let pair = self.pair.as_ref().ok_or("폴더 비교가 필요합니다.")?;
        let source = pair
            .iter()
            .position(|s| s.root == from)
            .ok_or("원본 폴더가 변경되었습니다.")?;
        if pair[1 - source].root != other || paths.is_empty() {
            return Err("삭제 범위를 다시 확인하세요.".into());
        }
        check_roots(pair).map_err(|e| e.to_string())?;
        let side = &pair[source];
        let mut seen = HashSet::new();
        let mut items = Vec::new();
        for path in paths {
            validate(from, &path).map_err(|e| e.to_string())?;
            if !seen.insert(path.clone()) {
                continue;
            }
            let directory = side.directories.contains_key(&path);
            if !directory && !side.entries.contains_key(&path) {
                return Err("비교한 항목만 삭제할 수 있습니다.".into());
            }
            items.push(TrashEntry { path, directory });
        }
        self.reset_comparison()?;
        self.trash = Some(Approval {
            source,
            items: items.clone(),
        });
        Ok(TrashPlan {
            id: self.serial,
            items,
        })
    }

    pub fn cancel_trash(&mut self, serial: u32) {
        if serial == self.serial {
            self.trash = None;
        }
    }

    pub fn execute_trash(&mut self, serial: u32) -> Result<Vec<TrashResult>, String> {
        #[cfg(feature = "native-trash")]
        let send = crate::copy::recycle::send;
        #[cfg(not(feature = "native-trash"))]
        let send = |_: &Path, _: &str, _: bool, _: &str| Err(io::ErrorKind::Unsupported.into());
        self.trash_with(serial, send)
    }

    fn trash_with(
        &mut self,
        serial: u32,
        mut send: impl FnMut(&Path, &str, bool, &str) -> io::Result<()>,
    ) -> Result<Vec<TrashResult>, String> {
        let stale = "만료된 삭제 요청입니다. 다시 확인하세요.";
        if serial != self.serial {
            return Err(stale.into());
        }
        let Approval { source, mut items } = self.trash.take().ok_or(stale)?;
        let pair = self.pair.as_ref().ok_or(stale)?;
        check_roots(pair).map_err(|e| e.to_string())?;
        let side = &pair[source];
        self.comparisons.interrupt_for_transfer()?;
        // Validate every ancestor before any child move changes its timestamps.
        let mut folders = std::collections::HashMap::new();
        for entry in &items {
            for key in ancestors(&entry.path).chain(entry.directory.then_some(entry.path.as_str()))
            {
                folders.entry(key.to_owned()).or_insert_with(|| {
                    let dir = open_folder(side, key).ok()?;
                    if side.directories.get(key)?.as_ref()? != &directory_revision(&dir).ok()? {
                        return None;
                    }
                    id(&dir.0).ok()
                });
            }
        }
        items.sort_by_key(|e| std::cmp::Reverse(e.path.matches('/').count()));
        let mut retained = HashSet::<String>::new();
        let mut results = Vec::new();
        for item in items {
            let path = item.path;
            self.affected.insert(path.clone());
            let result = (|| -> io::Result<bool> {
                if item.directory && retained.contains(&path) {
                    return Ok(false);
                }
                if Some(id(&Dir::root(&side.root)?.0)?) != side.identity {
                    return Err(changed_error());
                }
                let mut expected = None;
                for key in ancestors(&path).chain(item.directory.then_some(path.as_str())) {
                    let dir = open_folder(side, key)?;
                    if folders.get(key).and_then(Option::as_ref) != Some(&id(&dir.0)?) {
                        return Err(changed_error());
                    }
                    if key == path {
                        if fs::read_dir(side.root.join(key))?
                            .next()
                            .transpose()?
                            .is_some()
                        {
                            return Ok(false);
                        }
                        expected = Some(directory_revision(&dir)?);
                    }
                }
                let rev = if item.directory {
                    expected.as_ref()
                } else {
                    side.entries.get(&path).and_then(Option::as_ref)
                }
                .ok_or_else(changed_error)?;
                send(&side.root, &path, item.directory, rev)?;
                Ok(true)
            })();
            if !matches!(result, Ok(true)) {
                retained.extend(ancestors(&path).map(str::to_owned));
            }
            let (status, message) = match result {
                Ok(true) => ("trashed", String::new()),
                Ok(false) => ("skipped", "남은 항목이 있어 폴더를 유지했습니다.".into()),
                Err(e) => ("failed", e.to_string()),
            };
            results.push(TrashResult {
                path,
                status,
                message,
            });
        }
        Ok(results)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::copy::recycle::checked_send;
    use tempfile::tempdir;

    #[test]
    fn filtered_trash_keeps_unapproved_and_failed_children() {
        let tmp = tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let a = root.join("left");
        let b = root.join("right");
        fs::create_dir_all(a.join("folder/empty")).unwrap();
        fs::create_dir(&b).unwrap();
        for file in ["ok", "excluded", "denied", "unsupported", "changed"] {
            fs::write(a.join("folder").join(file), "before").unwrap();
        }
        let mut c = Copies::default();
        c.compare(&a, &b).unwrap();
        let paths = [
            "folder",
            "folder/empty",
            "folder/ok",
            "folder/ok",
            "folder/denied",
            "folder/unsupported",
            "folder/changed",
        ];
        let plan = c
            .prepare_trash(&a, &b, paths.map(String::from).into())
            .unwrap();
        assert_eq!(plan.items.len(), 6);
        fs::write(a.join("folder/changed"), "updated externally").unwrap();
        let results = c
            .trash_with(plan.id, |dir, key, folder, rev| {
                checked_send(dir, key, folder, rev, |_| match key {
                    "folder/denied" => Err(io::ErrorKind::PermissionDenied.into()),
                    "folder/unsupported" => Err(io::ErrorKind::Unsupported.into()),
                    "folder/ok" | "folder/empty" => fs::rename(
                        dir.join(key),
                        root.join(key.strip_prefix("folder/").unwrap()),
                    ),
                    _ => panic!("unexpected move {key}"),
                })
            })
            .unwrap();
        for r in results {
            assert_eq!(
                r.status,
                match r.path.as_str() {
                    "folder" => "skipped",
                    "folder/ok" | "folder/empty" => "trashed",
                    _ => "failed",
                }
            );
        }
        for file in ["excluded", "denied", "unsupported", "changed"] {
            assert!(a.join("folder").join(file).exists());
        }
        assert!(c.trash_with(plan.id, |_, _, _, _| unreachable!()).is_err());
        let patch = c.refresh_transfer(plan.id, &a, &b).unwrap();
        assert!(patch.removed.contains(&"folder/ok".into()));
        assert!(patch.errors.is_empty());
    }

    #[test]
    fn an_unverified_share_trash_never_reaches_the_backend() {
        let tmp = tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let (a, b) = (root.join("a"), root.join("b"));
        fs::create_dir(&a).unwrap();
        fs::create_dir(&b).unwrap();
        fs::write(a.join("item"), b"keep").unwrap();
        let mut copies = Copies::default();
        copies.compare(&a, &b).unwrap();
        let share = |copies: &mut Copies, value| {
            std::sync::Arc::make_mut(copies.pair.as_mut().unwrap())[0]
                .read
                .simulated_share = value;
        };
        let prepare = |copies: &mut Copies| copies.prepare_trash(&a, &b, vec!["item".into()]);
        share(&mut copies, Some(Default::default()));
        assert!(prepare(&mut copies).err().unwrap().contains("휴지통"));
        share(&mut copies, None);
        let plan = prepare(&mut copies).unwrap();
        share(&mut copies, Some(Default::default()));
        let result = copies.trash_with(plan.id, |_, _, _, _| panic!("unexpected deletion"));
        assert!(result.err().unwrap().contains("휴지통"));
        assert_eq!(fs::read(a.join("item")).unwrap(), b"keep");
    }

    #[test]
    fn trash_requires_live_confirmation_and_compared_paths() {
        let tmp = tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let a = root.join("a");
        let b = root.join("b");
        fs::create_dir_all(a.join("nested/empty")).unwrap();
        fs::create_dir(&b).unwrap();
        let mut c = Copies::default();
        c.compare(&a, &b).unwrap();
        for key in ["../b", "missing", "nested/../../b"] {
            assert!(c.prepare_trash(&a, &b, vec![key.into()]).is_err());
        }
        let plan = c.prepare_trash(&a, &b, vec!["nested".into()]).unwrap();
        c.cancel_trash(plan.id);
        assert!(c.trash_with(plan.id, |_, _, _, _| unreachable!()).is_err());
        let plan = c
            .prepare_trash(&a, &b, vec!["nested".into(), "nested/empty".into()])
            .unwrap();
        let results = c
            .trash_with(plan.id, |dir, key, folder, rev| {
                checked_send(dir, key, folder, rev, |_| {
                    fs::rename(
                        dir.join(key),
                        root.join(Path::new(key).file_name().unwrap()),
                    )
                })
            })
            .unwrap();
        assert_eq!(results.len(), 2);
        assert!(results.iter().all(|r| r.status == "trashed"));
        assert!(!a.join("nested").exists());
    }
}
