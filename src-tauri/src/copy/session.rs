use super::{execute, prepare, Outcome, Preview, Request};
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
}
impl Copies {
    pub fn compare(&mut self, left: &Path, right: &Path) -> Result<Vec<crate::Row>, String> {
        self.pending = None;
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
        self.pending = None;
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
        let files = paths
            .into_iter()
            .filter(|k| seen.insert(k.clone()))
            .map(|path| {
                let result = prepare(from, to, &path).and_then(|p| {
                    let dest = &pair[1 - source].entries;
                    if pair[source].identity.as_ref() != p.parents.first()
                        || pair[1 - source].identity.as_ref() != p.parents.get(1)
                    {
                        return Err("비교 이후 폴더가 변경되었습니다. 새로 고침하세요.".into());
                    }
                    if matches!(pair[source].entries.get(&path),Some(None)) || matches!(dest.get(&p.target),Some(None)) {
                        return Err("비교 당시 파일 정보를 읽지 못했습니다. 잠금과 권한을 확인한 뒤 새로 고침하세요.".into());
                    }
                    if pair[source].entries.get(&path).and_then(Option::as_ref)
                        != Some(&p.source_revision)
                        || dest.get(&p.target).and_then(Option::as_ref)
                            != p.target_revision.as_ref()
                        || (p.target_revision.is_none() && dest.contains_key(&path))
                    {
                        return Err("비교 이후 파일이 변경되었습니다. 새로 고침하세요.".into());
                    }
                    Ok(p)
                });
                match result {
                    Ok(p) => {
                        let choice = Choice {
                            path,
                            target: p.target.clone(),
                            exists: p.target_revision.is_some(),
                            size: p.size,
                            error: None,
                        };
                        items.push(p);
                        choice
                    }
                    Err(error) => Choice {
                        target: path.clone(),
                        path,
                        exists: false,
                        size: 0,
                        error: Some(error),
                    },
                }
            })
            .collect();
        self.serial = self.serial.wrapping_add(1);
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
        Ok(execute(
            &pair[source].root,
            &pair[1 - source].root,
            moving,
            requests,
            &mut transfer,
        ))
    }
}
