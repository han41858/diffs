//! Apply metadata only to our staging file or a directory created in this batch.
use super::{changed_error, id, Dir, Outcome};
use crate::scan::ReadRoot;
use std::{
    collections::BTreeMap,
    fs::{File, FileTimes, Metadata},
    io,
};

#[cfg(target_os = "macos")]
use std::os::macos::fs::FileTimesExt;
#[cfg(windows)]
use std::os::windows::fs::FileTimesExt;

#[cfg(windows)]
pub(super) const POLICY: &str = "Windows 읽기 전용·숨김·시스템·보관 속성을 적용합니다. ACL과 개별 읽기·쓰기·실행 권한은 복사하지 않습니다.";
#[cfg(target_os = "macos")]
pub(super) const POLICY: &str =
    "일반 읽기·쓰기·실행 권한을 적용합니다. 소유자와 ACL은 복사하지 않습니다.";
#[cfg(all(unix, not(target_os = "macos")))]
pub(super) const POLICY: &str = "일반 읽기·쓰기·실행 권한을 적용합니다. 소유자와 ACL은 복사하지 않습니다. 이 운영체제에서는 생성 일시를 설정할 수 없습니다.";

fn supported(result: io::Result<()>, label: &str, notes: &mut Vec<String>) -> io::Result<()> {
    match result {
        Err(e) if e.kind() == io::ErrorKind::Unsupported => {
            notes.push(format!(
                "{label} 미보존 · 파일시스템에서 지원하지 않습니다."
            ));
            Ok(())
        }
        Err(e) => Err(io::Error::other(format!("{label} 적용 실패 · {e}"))),
        Ok(()) => Ok(()),
    }
}

pub(super) fn apply(source: &Metadata, dest: &File, notes: &mut Vec<String>) -> io::Result<()> {
    #[cfg(test)]
    if FAIL.with(|v| v.get() == Some(source.is_dir())) {
        return Err(io::Error::other("테스트 메타데이터 적용 실패"));
    }
    #[cfg(any(windows, target_os = "macos"))]
    match source.created() {
        Ok(t) => supported(
            dest.set_times(FileTimes::new().set_created(t)),
            "생성 일시",
            notes,
        )?,
        Err(e) if e.kind() == io::ErrorKind::Unsupported => {
            notes.push("원본 생성 일시 조회 미지원".into())
        }
        Err(e) => return Err(e),
    }
    for (label, time) in [
        (
            "접근 일시",
            source.accessed().map(|t| FileTimes::new().set_accessed(t)),
        ),
        (
            "수정 일시",
            source.modified().map(|t| FileTimes::new().set_modified(t)),
        ),
    ] {
        supported(time.and_then(|times| dest.set_times(times)), label, notes)?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let bits = source.permissions().mode();
        supported(
            dest.set_permissions(std::fs::Permissions::from_mode(bits & 0o777)),
            "일반 권한",
            notes,
        )?;
        if bits & 0o7000 != 0 {
            notes.push("보안상 특수 권한(setuid·setgid·sticky) 제외".into());
        }
    }
    #[cfg(windows)]
    {
        supported(
            super::platform::attributes(source, dest),
            "Windows 파일 속성",
            notes,
        )?;
    }
    Ok(())
}

#[cfg(test)]
thread_local! {
    static FAIL: std::cell::Cell<Option<bool>> = const { std::cell::Cell::new(None) };
}

#[derive(Default)]
pub(super) struct Created(BTreeMap<String, (File, Metadata)>);
impl Created {
    pub fn contains_parent(&self, path: &str) -> bool {
        path.match_indices('/')
            .any(|(i, _)| self.0.contains_key(&path[..i]))
    }
    pub fn record(&mut self, key: String, dir: &Dir, source: Metadata) -> io::Result<()> {
        self.0.insert(key, (dir.0.try_clone()?, source));
        Ok(())
    }
    pub fn contains(&self, path: &str, identity: &str) -> io::Result<bool> {
        match self.0.get(path) {
            Some((handle, _)) => Ok(id(handle)? == identity),
            None => Ok(false),
        }
    }
    pub fn paths(&self) -> impl Iterator<Item = &String> {
        self.0.keys()
    }
    pub fn finish(&self, root: &ReadRoot, results: &mut [Outcome]) {
        if self.0.is_empty() {
            return;
        }
        let mut children = BTreeMap::<String, Vec<usize>>::new();
        for (index, item) in results.iter().enumerate() {
            if self.0.contains_key(&item.target) {
                children.entry(item.target.clone()).or_default().push(index);
            }
            for (i, _) in item.target.match_indices('/') {
                let parent = &item.target[..i];
                if self.0.contains_key(parent) {
                    children.entry(parent.to_owned()).or_default().push(index);
                }
            }
        }
        // Reverse lexicographic order places every descendant before its parent.
        for (path, (handle, source)) in self.0.iter().rev() {
            let mut notes = vec![];
            let result = (|| {
                let mut current = root.transfer_dir()?;
                for part in path.split('/') {
                    current = current.child(part, false)?;
                }
                if id(&current.0)? != id(handle)? {
                    return Err(changed_error());
                }
                apply(source, handle, &mut notes)
            })();
            for index in children.remove(path).unwrap_or_default() {
                let item = &mut results[index];
                item.notes
                    .extend(notes.iter().map(|note| format!("{path} · {note}")));
                if let Err(e) = &result {
                    let message = format!("새 폴더 {path} 메타데이터 적용 실패 · {e}");
                    item.notes.push(message.clone());
                    if item.published {
                        item.status = "failed";
                        item.error = Some(format!(
                            "{message}. 대상은 저장했으며 원본은 제거하지 않았습니다."
                        ));
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{copy::Copies, transfer::Control};
    use std::fs;

    #[test]
    fn unsupported_is_reported_but_permission_denial_is_fatal() {
        let mut notes = vec![];
        supported(
            Err(io::ErrorKind::Unsupported.into()),
            "생성 일시",
            &mut notes,
        )
        .unwrap();
        assert!(notes[0].contains("생성 일시 미보존"));
        assert!(supported(
            Err(io::ErrorKind::PermissionDenied.into()),
            "권한",
            &mut notes
        )
        .is_err());
    }

    #[test]
    fn metadata_failure_keeps_move_source_and_existing_target() {
        for directory in [false, true] {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path().canonicalize().unwrap();
            let (a, b) = (root.join("a"), root.join("b"));
            let key = if directory { "sub/x" } else { "x" };
            fs::create_dir_all(a.join("sub")).unwrap();
            fs::create_dir(&b).unwrap();
            fs::write(a.join(key), "new").unwrap();
            if !directory {
                fs::write(b.join(key), "old").unwrap();
            }
            let mut c = Copies::default();
            c.compare(&a, &b).unwrap();
            let plan = c.prepare_transfer(&a, &b, vec![key.into()], true).unwrap();
            FAIL.set(Some(directory));
            let overwrite = if directory {
                Default::default()
            } else {
                [key.to_owned()].into()
            };
            let results = c
                .execute(plan.id, overwrite, &Control::default(), |_| {})
                .unwrap();
            FAIL.set(None);
            assert_eq!(results[0].status, "failed");
            assert!(results[0].error.as_ref().unwrap().contains("메타데이터"));
            assert_eq!(results[0].published, directory);
            assert_eq!(fs::read(a.join(key)).unwrap(), b"new");
            assert_eq!(
                fs::read(b.join(key)).unwrap(),
                if directory { b"new" } else { b"old" }
            );
            assert_eq!(fs::read_dir(b).unwrap().count(), 1);
        }
    }
}
