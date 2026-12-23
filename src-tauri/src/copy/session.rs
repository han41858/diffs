use super::{execute, inspect, Outcome, Preview, Request};
mod refresh;
pub use refresh::Patch;
use serde::Serialize;
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
};

#[derive(Serialize)]
pub struct Confirmation {
    pub id: u32,
    pub files: Vec<Choice>,
}
#[derive(Serialize)]
pub struct Choice {
    pub path: String,
    pub target: String,
    pub changed: bool,
    pub exists: bool,
    pub size: u64,
    pub error: Option<String>,
}

struct Side {
    root: PathBuf,
    identity: Option<String>,
    entries: HashMap<String, Option<String>>,
}
struct Pending {
    source: usize,
    moving: bool,
    items: Vec<Preview>,
}

// Keep the compared paths and revisions in Rust. The webview can approve overwrites
// only for members of the most recent, single-use confirmation.
#[derive(Default)]
pub struct Copies {
    pair: Option<[Side; 2]>,
    pending: Option<Pending>,
    serial: u32,
    published: HashMap<String, [String; 2]>,
    affected: std::collections::BTreeSet<String>,
}
impl Copies {
    pub fn compare(&mut self, left: &Path, right: &Path) -> Result<Vec<crate::Row>, String> {
        self.serial = self.serial.wrapping_add(1);
        self.pending = None;
        self.affected.clear();
        self.published.clear();
        let rows = crate::compare(left, right)?;
        let mut pair = [left, right].map(|root| Side {
            root: root.into(),
            // Keep read-only comparison available even on roots unsuitable for writes.
            identity: super::Dir::root(root)
                .and_then(|dir| super::id(&dir.0))
                .ok(),
            entries: HashMap::new(),
        });
        for row in &rows {
            for (side, info) in pair.iter_mut().zip([&row.left, &row.right]) {
                if let Some(info) = info {
                    side.entries.insert(row.path.clone(), info.revision.clone());
                }
            }
        }
        self.pair = Some(pair);
        Ok(rows)
    }

    pub fn prepare(
        &mut self,
        from: &Path,
        to: &Path,
        paths: Vec<String>,
    ) -> Result<Confirmation, String> {
        self.prepare_transfer(from, to, paths, false)
    }

    pub fn prepare_transfer(
        &mut self,
        from: &Path,
        to: &Path,
        paths: Vec<String>,
        moving: bool,
    ) -> Result<Confirmation, String> {
        self.serial = self.serial.wrapping_add(1);
        self.pending = None;
        self.affected.clear();
        self.published.clear();
        let stale = "폴더 비교 결과가 변경되었습니다. 새로 고침하세요.";
        let pair = self.pair.as_ref().ok_or(stale)?;
        let source = if pair[0].root == from && pair[1].root == to {
            0
        } else if pair[1].root == from && pair[0].root == to {
            1
        } else {
            return Err(stale.into());
        };
        let mut items = vec![];
        let mut seen = HashSet::new();
        let mut files = Vec::new();
        for path in paths.into_iter().filter(|k| seen.insert(k.clone())) {
            let mut choice = Choice {
                target: path.clone(),
                path,
                changed: false,
                exists: false,
                size: 0,
                error: None,
            };
            match check_file(&pair[source], &pair[1 - source], &mut choice) {
                Ok(preview) => {
                    choice.exists = preview.target_revision.is_some();
                    choice.size = preview.size;
                    items.push(preview);
                }
                Err(error) => choice.error = Some(error),
            }
            if choice.changed {
                self.affected
                    .extend([choice.path.clone(), choice.target.clone()]);
            }
            files.push(choice);
        }
        self.pending = Some(Pending {
            source,
            moving,
            items,
        });
        Ok(Confirmation {
            id: self.serial,
            files,
        })
    }

    pub fn execute(
        &mut self,
        id: u32,
        overwrite: HashSet<String>,
        control: &crate::transfer::Control,
        send: impl FnMut(crate::transfer::Progress),
    ) -> Result<Vec<Outcome>, String> {
        let stale = "만료된 파일 전송 요청입니다. 다시 확인하세요.";
        if self.serial != id {
            return Err(stale.into());
        }
        let mut transfer = control.start(id, send)?;
        let Pending {
            source,
            moving,
            items,
        } = self.pending.take().ok_or(stale)?;
        let pair = self.pair.as_ref().ok_or(stale)?;
        let requests = items
            .into_iter()
            .map(|preview| Request {
                overwrite: overwrite.contains(&preview.path),
                preview,
            })
            .collect();
        let results = execute(
            &pair[source].root,
            &pair[1 - source].root,
            moving,
            requests,
            &mut transfer,
        );
        for item in &results {
            if let Some(mut revisions) = item.revisions.clone() {
                if item.path == item.target {
                    if source == 1 {
                        revisions.swap(0, 1);
                    }
                    self.published.insert(item.path.clone(), revisions);
                }
            }
            if item.changed || item.published {
                self.affected
                    .extend([item.path.clone(), item.target.clone()]);
            } else if item.creating {
                if let Some((parent, _)) = item.target.rsplit_once('/') {
                    self.affected.insert(parent.to_owned());
                }
            }
        }
        Ok(results)
    }
}

fn check_file(src: &Side, dest: &Side, choice: &mut Choice) -> Result<Preview, String> {
    let unreadable = "비교 당시 파일 정보를 읽지 못했습니다. 잠금과 권한을 확인하세요.";
    let revision = src
        .entries
        .get(&choice.path)
        .ok_or("비교한 파일만 전송할 수 있습니다.")?
        .as_ref()
        .ok_or(unreadable)?;
    let p = inspect(&src.root, &dest.root, &choice.path, None)
        .map_err(|e| {
            choice.changed = super::external_change(&e);
            format!(
                "경로와 파일 상태를 확인하세요. 링크·정션은 허용하지 않습니다. {}",
                super::describe_error(e)
            )
        })?
        .preview;
    choice.target = p.target.clone();
    if src.identity.as_ref() != p.parents.first() || dest.identity.as_ref() != p.parents.get(1) {
        choice.changed = true;
        return Err("비교 이후 폴더가 변경되었습니다.".into());
    }
    if matches!(dest.entries.get(&p.target), Some(None)) {
        return Err(unreadable.into());
    }
    if revision != &p.source_revision
        || dest.entries.get(&p.target).and_then(Option::as_ref) != p.target_revision.as_ref()
        || (p.target_revision.is_none() && dest.entries.contains_key(&choice.path))
    {
        choice.changed = true;
        return Err("비교 이후 파일이 변경되었습니다.".into());
    }
    Ok(p)
}
