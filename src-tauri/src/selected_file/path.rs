//! Windows share policy, independent of the OS wrappers.
use std::io;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Error {
    Drive,
    Invalid,
    Permission,
    Connection,
    Changed,
}

impl Error {
    pub(super) fn message(self) -> &'static str {
        match self {
            Self::Drive => "직접 연결된 로컬 드라이브 또는 SMB 매핑을 확인할 수 없습니다.",
            Self::Invalid => "공유 경로 또는 일반 파일 대상을 안전하게 확인할 수 없습니다.",
            Self::Permission => "네트워크 공유 파일에 대한 읽기 권한이 없습니다.",
            Self::Connection => "네트워크 공유에 연결할 수 없습니다. 연결 상태를 확인하세요.",
            Self::Changed => "공유 드라이브 매핑이 변경되었습니다. 파일을 다시 선택하세요.",
        }
    }

    pub(super) fn from_io(error: io::Error) -> Self {
        match error.raw_os_error() {
            Some(5 | 65 | 86 | 1244 | 1312 | 1326 | 1327 | 1330 | 1909) => Self::Permission,
            Some(
                51 | 53 | 54 | 55 | 58 | 59 | 64 | 67 | 121 | 1201 | 1222 | 1231 | 1232 | 1236
                | 2250,
            ) => Self::Connection,
            _ if error.kind() == io::ErrorKind::PermissionDenied => Self::Permission,
            _ => Self::Invalid,
        }
    }
}

pub(crate) fn valid_name(name: &str) -> bool {
    if name.is_empty()
        || name.ends_with('.')
        || name.ends_with(' ')
        || name.chars().any(|c| {
            c <= '\u{1f}' || matches!(c, '\\' | '/' | ':' | '<' | '>' | '"' | '|' | '?' | '*')
        })
    {
        return false;
    }
    let stem = name
        .split_once('.')
        .map_or(name, |(stem, _)| stem)
        .trim_end_matches(' ')
        .to_ascii_uppercase();
    if matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) {
        return false;
    }
    !stem
        .strip_prefix("COM")
        .or_else(|| stem.strip_prefix("LPT"))
        .is_some_and(|port| {
            matches!(
                port,
                "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
}

pub(crate) fn is_local_volume(target: &str) -> bool {
    target
        .strip_prefix(r"\Device\HarddiskVolume")
        .is_some_and(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()))
}

#[derive(Clone, Debug)]
pub(super) struct SharePath {
    authority: String,
    names: Vec<String>,
    mapping: Option<(u8, String)>,
}

impl SharePath {
    #[cfg(test)]
    pub(super) fn classify(
        raw: &str,
        query: impl Fn(u8) -> Result<String, Error>,
    ) -> Result<Option<Self>, Error> {
        Self::classify_path(raw, false, query)
    }

    pub(super) fn classify_folder(
        raw: &str,
        query: impl Fn(u8) -> Result<String, Error>,
    ) -> Result<Option<Self>, Error> {
        Self::classify_path(raw, true, query)
    }

    fn classify_path(
        raw: &str,
        folder: bool,
        query: impl Fn(u8) -> Result<String, Error>,
    ) -> Result<Option<Self>, Error> {
        let (body, extended) = raw
            .strip_prefix(r"\\?\")
            .map_or((raw, false), |p| (p, true));
        let separator = |c| c == '\\' || (!extended && c == '/');
        if let [drive, b':', slash, ..] = *body.as_bytes() {
            if !drive.is_ascii_alphabetic() || !separator(char::from(slash)) {
                return Err(Error::Drive);
            }
            let drive = drive.to_ascii_uppercase();
            let target = query(drive)?;
            if is_local_volume(&target) {
                return Ok(None);
            }
            // Only the active SMB DOS target is accepted, not a cached WNet path,
            // SUBST expansion, WebDAV provider, or an arbitrary NT device path.
            let mut mapped = target
                .strip_prefix(r"\Device\Mup\;LanmanRedirector\")
                .or_else(|| target.strip_prefix(r"\Device\LanmanRedirector\"))
                .ok_or(Error::Drive)?;
            if mapped.starts_with(';') {
                let (binding, suffix) = mapped.split_once('\\').ok_or(Error::Drive)?;
                let [b';', letter, b':', session @ ..] = binding.as_bytes() else {
                    return Err(Error::Drive);
                };
                if letter.to_ascii_uppercase() != drive
                    || session.len() != 16
                    || !session.iter().all(u8::is_ascii_hexdigit)
                {
                    return Err(Error::Drive);
                }
                mapped = suffix;
            }
            let mut share =
                Self::from_parts(mapped.strip_suffix('\\').unwrap_or(mapped).split('\\'))?;
            let tail = &body[3..];
            if folder {
                share.append(tail.split_terminator(separator))?;
            } else {
                share.append(tail.split(separator))?;
            }
            share.mapping = Some((drive, target));
            return Ok(Some(share));
        }

        let unc = if extended {
            let marker = body.get(..4).ok_or(Error::Invalid)?;
            if !marker.eq_ignore_ascii_case("UNC\\") {
                return Err(Error::Invalid);
            }
            &body[4..]
        } else {
            let mut chars = body.chars();
            if !chars.next().is_some_and(separator) || !chars.next().is_some_and(separator) {
                return Err(Error::Invalid);
            }
            chars.as_str()
        };
        let share = if folder {
            Self::from_parts(unc.split_terminator(separator))?
        } else {
            let share = Self::from_parts(unc.split(separator))?;
            if share.names.is_empty() {
                return Err(Error::Invalid);
            }
            share
        };
        Ok(Some(share))
    }

    fn from_parts<'a>(mut parts: impl Iterator<Item = &'a str>) -> Result<Self, Error> {
        let server = parts
            .next()
            .filter(|s| valid_name(s))
            .ok_or(Error::Invalid)?;
        if !server
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
        {
            return Err(Error::Invalid);
        }
        let share = parts
            .next()
            .filter(|s| valid_name(s))
            .ok_or(Error::Invalid)?;
        if share.eq_ignore_ascii_case("IPC$") {
            return Err(Error::Invalid);
        }
        let mut path = Self {
            authority: format!(r"{server}\{share}"),
            names: Vec::new(),
            mapping: None,
        };
        path.append(parts)?;
        Ok(path)
    }

    fn append<'a>(&mut self, parts: impl Iterator<Item = &'a str>) -> Result<(), Error> {
        for name in parts {
            if !valid_name(name) {
                return Err(Error::Invalid);
            }
            self.names.push(name.into());
        }
        Ok(())
    }

    fn verify(&self, query: &impl Fn(u8) -> Result<String, Error>) -> Result<(), Error> {
        if let Some((drive, target)) = &self.mapping {
            if query(*drive).as_ref() != Ok(target) {
                return Err(Error::Changed);
            }
        }
        Ok(())
    }

    pub(super) fn while_current<T>(
        &self,
        query: impl Fn(u8) -> Result<String, Error>,
        action: impl FnOnce() -> T,
    ) -> Result<T, Error> {
        self.verify(&query)?;
        let result = action();
        self.verify(&query)?;
        Ok(result)
    }

    pub(super) fn pin<H>(
        &self,
        query: impl Fn(u8) -> Result<String, Error>,
        mut open: impl FnMut(Option<&H>, &str, bool, &str) -> Result<H, Error>,
    ) -> Result<H, Error> {
        self.pin_chain(
            false,
            query,
            |parent, name, directory, physical, _| open(parent, name, directory, physical),
        )?
        .pop()
        .ok_or(Error::Invalid)
    }

    pub(super) fn pin_chain<H>(
        &self,
        directory: bool,
        query: impl Fn(u8) -> Result<String, Error>,
        mut open: impl FnMut(Option<&H>, &str, bool, &str, bool) -> Result<H, Error>,
    ) -> Result<Vec<H>, Error> {
        if !directory && self.names.is_empty() {
            return Err(Error::Invalid);
        }
        self.while_current(query, || {
            // Only the server/share is passed to the named open. All remaining
            // components are looked up by handle, including any mapped subfolder.
            let mut physical = self.authority.clone();
            let root = format!("\\Device\\Mup\\{physical}\\");
            let mut parents = vec![open(None, &root, true, &physical, self.names.is_empty())?];
            for (index, name) in self.names.iter().enumerate() {
                physical.push('\\');
                physical.push_str(name);
                let leaf = index + 1 == self.names.len();
                let child = open(parents.last(), name, directory || !leaf, &physical, leaf)?;
                parents.push(child);
            }
            Ok(parents)
        })?
    }

    #[cfg(windows)]
    pub(super) fn physical(&self) -> String {
        std::iter::once(self.authority.as_str())
            .chain(self.names.iter().map(String::as_str))
            .collect::<Vec<_>>()
            .join("\\")
    }
}

pub(super) fn verify_physical(
    reported: &str,
    expected: &str,
    directory: bool,
) -> Result<(), Error> {
    let name = reported
        .strip_prefix(r"\\")
        .or_else(|| reported.strip_prefix('\\'))
        .ok_or(Error::Invalid)?;
    let name = if directory {
        name.strip_suffix('\\').unwrap_or(name)
    } else {
        name
    };
    if !name.eq_ignore_ascii_case(expected) {
        return Err(Error::Invalid);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    const MAPPING: &str = r"\Device\Mup\;LanmanRedirector\;Z:0000000000000042\server\share\folder";

    #[test]
    fn selects_unc_and_mapped_files_by_parent_handle() {
        for input in [
            r"Z:\a.txt",
            r"\\?\Z:\a.txt",
            r"\\server\share\folder\a.txt",
            r"\\?\UNC\server\share\folder\a.txt",
        ] {
            let query = |drive| {
                assert_eq!(drive, b'Z');
                Ok(MAPPING.into())
            };
            let path = SharePath::classify(input, query).unwrap().unwrap();
            let mut step = 0;
            let leaf = path
                .pin(query, |parent, name, directory, physical| {
                    let cases = [
                        (
                            None,
                            "\\Device\\Mup\\server\\share\\",
                            true,
                            r"server\share",
                        ),
                        (Some(&0), "folder", true, r"server\share\folder"),
                        (Some(&1), "a.txt", false, r"server\share\folder\a.txt"),
                    ];
                    assert_eq!((parent, name, directory, physical), cases[step]);
                    verify_physical(&format!(r"\\{physical}"), physical, directory)?;
                    step += 1;
                    Ok(step - 1)
                })
                .unwrap();
            assert_eq!(leaf, 2);
        }
        assert!(
            SharePath::classify(r"C:\a.txt", |_| Ok(r"\Device\HarddiskVolume2".into()))
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn accepts_share_roots_and_mapped_subfolders_for_directory_reads() {
        for (input, expected) in [
            (r"\\server\share", r"server\share"),
            (r"\\?\UNC\server\share\", r"server\share"),
            (r"Z:\", r"server\share\folder"),
            (r"Z:\nested\", r"server\share\folder\nested"),
        ] {
            let query = |_| Ok(MAPPING.into());
            let share = SharePath::classify_folder(input, query).unwrap().unwrap();
            let handles = share
                .pin_chain(true, query, |parent, _, directory, physical, leaf| {
                    assert!(directory);
                    assert_eq!(parent.is_none(), physical == r"server\share");
                    assert_eq!(leaf, physical == expected);
                    Ok(physical.to_string())
                })
                .unwrap();
            assert_eq!(handles.last().unwrap(), expected);
        }
        for input in [r"\\server\share\\", r"Z:\\", r"Z:\..\"] {
            assert!(SharePath::classify_folder(input, |_| Ok(MAPPING.into())).is_err());
        }
    }

    #[test]
    fn rejects_invalid_targets_before_open() {
        for input in [
            r"\\.\C:\a.txt",
            r"\\?\GLOBALROOT\Device\a.txt",
            r"\\server@SSL\share\a.txt",
            r"\\server\share",
            r"\\server\share\",
            r"\\server\IPC$\a.txt",
            r"\\server\share\a.txt:stream",
            r"\\server\share\..\a.txt",
            r"Z:\.\a.txt",
            r"Z:\folder.\a.txt",
            r"Z:\\a.txt",
            r"Z:\NUL.txt",
            r"Z:a.txt",
        ] {
            assert!(
                SharePath::classify(input, |_| Ok(MAPPING.into())).is_err(),
                "{input}"
            );
        }
        for target in [
            r"\??\C:\folder",
            r"\Device\Mup\;WebDavRedirector\server\share",
            r"\Device\LanmanRedirector\;Y:0000000000000042\server\share",
            r"\Device\LanmanRedirector\;Z:0000000000000042\server\share\..",
        ] {
            assert!(SharePath::classify(r"Z:\a.txt", |_| Ok(target.into())).is_err());
        }
        assert_eq!(
            verify_physical(r"\\other\share\folder", r"server\share\folder", true),
            Err(Error::Invalid)
        );
    }

    #[test]
    fn rejects_remapping_and_propagates_network_failures() {
        let path = SharePath::classify(r"Z:\a.txt", |_| Ok(MAPPING.into()))
            .unwrap()
            .unwrap();
        let changed = Cell::new(false);
        let query = |_| {
            Ok(if changed.get() {
                r"\Device\HarddiskVolume2"
            } else {
                MAPPING
            }
            .into())
        };
        let opened = path.pin(query, |_: Option<&()>, _, directory, _| {
            if !directory {
                changed.set(true);
            }
            Ok(())
        });
        assert_eq!(opened, Err(Error::Changed));
        assert_eq!(
            path.while_current(query, || panic!("stale selection was read")),
            Err::<(), _>(Error::Changed)
        );
        changed.set(false);
        assert_eq!(
            path.while_current(query, || changed.set(true)),
            Err(Error::Changed)
        );
        for (code, expected) in [
            (53, Error::Connection),
            (5, Error::Permission),
            (2, Error::Invalid),
        ] {
            let error = Error::from_io(io::Error::from_raw_os_error(code));
            let result = path.pin(|_| Ok(MAPPING.into()), |_: Option<&()>, _, _, _| Err(error));
            assert_eq!(result, Err(expected));
            assert!(!expected.message().is_empty());
        }
    }
}
