//! Plan directories independently of file overwrite approval. Only planned paths
//! are created, and source cleanup uses a non-recursive remove on a checked entry.
use super::{actual, changed_error, directory_revision, id, metadata::Created, validate, Dir};
use crate::scan::ReadRoot;
use std::io::{self, ErrorKind};

#[derive(PartialEq)]
pub(super) struct Folder {
    pub path: String,
    pub target: String,
    pub source_revision: String,
    pub target_revision: Option<String>,
    pub source_ids: Vec<String>,
    pub target_ids: Vec<String>,
}

fn split(key: &str) -> (&str, &str) {
    key.rsplit_once('/').unwrap_or(("", key))
}

// Open each component without following links. Keep the final parent pinned
// for mkdir/rmdir and compare the complete chain, not just the leaf identity.
fn open(root: &ReadRoot, key: &str) -> io::Result<(Dir, Vec<String>)> {
    let mut dir = root.transfer_dir()?;
    let mut ids = vec![id(&dir.0)?];
    for part in key.split('/').filter(|part| !part.is_empty()) {
        dir = dir.child(part, false)?;
        if actual(&dir.0, part)? != part {
            return Err(changed_error());
        }
        ids.push(id(&dir.0)?);
    }
    Ok((dir, ids))
}

impl Folder {
    pub fn inspect(from: &ReadRoot, to: &ReadRoot, key: &str) -> io::Result<Self> {
        validate(&from.path, key)?;
        validate(&to.path, key)?;
        let (source, source_ids) = open(from, key)?;
        let mut dest = Some(to.transfer_dir()?);
        let mut target_ids = vec![id(&dest.as_ref().unwrap().0)?];
        let mut target = Vec::new();
        for part in key.split('/') {
            if let Some(parent) = dest.take() {
                match parent.child(part, false) {
                    Ok(child) => {
                        target_ids.push(id(&child.0)?);
                        target.push(actual(&child.0, part)?);
                        dest = Some(child);
                        continue;
                    }
                    Err(e) if e.kind() == ErrorKind::NotFound => {}
                    Err(e) => return Err(e),
                }
            }
            target.push(part.to_owned());
        }
        if target_ids
            .iter()
            .any(|entry| Some(entry) == source_ids.last())
            || target_ids.first() == source_ids.first()
        {
            return Err(super::invalid("자기 자신에게 전송할 수 없습니다."));
        }
        Ok(Self {
            path: key.into(),
            target: target.join("/"),
            source_revision: directory_revision(&source)?,
            target_revision: dest.as_ref().map(directory_revision).transpose()?,
            source_ids,
            target_ids,
        })
    }

    fn target_parent<'a>(&'a self, to: &ReadRoot, created: &Created) -> io::Result<(Dir, &'a str)> {
        let (key, name) = split(&self.target);
        let (dir, ids) = open(to, key)?;
        for (index, identity) in ids.iter().enumerate() {
            if let Some(expected) = self.target_ids.get(index) {
                if identity != expected {
                    return Err(changed_error());
                }
            } else {
                let prefix = key.split('/').take(index).collect::<Vec<_>>().join("/");
                if !created.contains(&prefix, identity)? {
                    return Err(changed_error());
                }
            }
        }
        Ok((dir, name))
    }

    fn verify_target(&self, parent: &Dir, name: &str, created: &Created) -> io::Result<Dir> {
        let dir = parent.child(name, false)?;
        let identity = id(&dir.0)?;
        let valid = if self.target_revision.is_some() {
            Some(&identity) == self.target_ids.last()
        } else {
            created.contains(&self.target, &identity)?
        };
        if !valid || actual(&dir.0, name)? != name {
            return Err(changed_error());
        }
        Ok(dir)
    }

    pub fn apply(&self, from: &ReadRoot, to: &ReadRoot, created: &mut Created) -> io::Result<bool> {
        let (source, ids) = open(from, &self.path)?;
        if ids != self.source_ids || directory_revision(&source)? != self.source_revision {
            return Err(changed_error());
        }
        // Create missing ancestors as well (e.g. a nested empty folder selected alone).
        let mut dest = to.transfer_dir()?;
        if Some(&id(&dest.0)?) != self.target_ids.first() {
            return Err(changed_error());
        }
        let mut src = from.transfer_dir()?;
        if Some(&id(&src.0)?) != self.source_ids.first() {
            return Err(changed_error());
        }
        let mut prefix = String::new();
        let mut new_leaf = false;
        for (index, (part, target)) in self.path.split('/').zip(self.target.split('/')).enumerate()
        {
            src = src.child(part, false)?;
            if Some(&id(&src.0)?) != self.source_ids.get(index + 1) {
                return Err(changed_error());
            }
            if index != 0 {
                prefix.push('/');
            }
            prefix.push_str(target);
            let next = match dest.child(target, false) {
                Ok(child) => {
                    let identity = id(&child.0)?;
                    let valid = match self.target_ids.get(index + 1) {
                        Some(expected) => expected == &identity,
                        None => created.contains(&prefix, &identity)?,
                    };
                    if !valid {
                        return Err(changed_error());
                    }
                    child
                }
                Err(e)
                    if e.kind() == ErrorKind::NotFound
                        && self.target_ids.get(index + 1).is_none() =>
                {
                    let snapshot = src.0.metadata()?;
                    let child = dest.child(target, true)?;
                    created.record(prefix.clone(), &child, snapshot)?;
                    new_leaf = prefix == self.target;
                    child
                }
                Err(e) => return Err(e),
            };
            if actual(&next.0, target)? != target {
                return Err(changed_error());
            }
            dest = next;
        }
        let (parent, name) = self.target_parent(to, created)?;
        self.verify_target(&parent, name, created)?;
        if let Some(expected) = &self.target_revision {
            if directory_revision(&parent.child(name, false)?)? != *expected {
                return Err(changed_error());
            }
        }
        Ok(new_leaf)
    }

    pub fn remove_source(
        &self,
        from: &ReadRoot,
        to: &ReadRoot,
        created: &Created,
    ) -> io::Result<()> {
        let (dest, name) = self.target_parent(to, created)?;
        let _pinned_target = self.verify_target(&dest, name, created)?;
        let (parent, name) = split(&self.path);
        let (source, ids) = open(from, parent)?;
        if ids != self.source_ids[..self.source_ids.len() - 1] {
            return Err(changed_error());
        }
        source.remove_dir(name, self.source_ids.last().unwrap())
    }
}
