//! Native direct selections. Share handles are never passed to the transfer layer.
use crate::copy::text::{self, Snapshot};
use serde::Serialize;
use std::path::Path;

pub(crate) mod binary;
#[cfg(any(windows, test))]
pub(crate) mod folder;
#[cfg(any(windows, test))]
pub(crate) mod path;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
use std::{
    collections::VecDeque,
    fs::File,
    io::{Seek, SeekFrom},
    path::PathBuf,
    sync::{Arc, Mutex},
};

#[derive(Serialize)]
#[serde(untagged)]
pub enum Selection {
    Local(bool),
    Share { pin: String },
    ShareFolder { folder: bool },
}

#[derive(Default)]
pub struct Selections {
    #[cfg(windows)]
    cache: Mutex<Cache>,
}

const RESELECT: &str = "선택한 공유 파일을 확인할 수 없습니다. 파일을 다시 선택하세요.";

#[cfg(windows)]
pub(crate) fn network_error(error: std::io::Error) -> &'static str {
    path::Error::from_io(error).message()
}

#[cfg(windows)]
pub(crate) fn binary_share_error(error: std::io::Error) -> String {
    if error.raw_os_error().is_some() {
        network_error(error).into()
    } else {
        error.to_string()
    }
}

#[cfg(windows)]
#[derive(Default)]
struct Cache {
    next: u64,
    entries: VecDeque<(u64, Arc<Pinned>)>,
}

#[cfg(windows)]
struct Pinned {
    source: PathBuf,
    share: path::SharePath,
    file: Mutex<File>,
}

impl Selections {
    pub fn select(&self, source: &Path) -> Result<Selection, String> {
        #[cfg(windows)]
        {
            let raw = source
                .to_str()
                .ok_or_else(|| path::Error::Invalid.message())?;
            if let Some(share) = path::SharePath::classify_folder(raw, windows::query)
                .map_err(path::Error::message)?
            {
                // A trailing separator is allowed for a directory, never for a file.
                let file = match if raw.ends_with(['\\', '/']) {
                    Err(path::Error::Invalid)
                } else {
                    windows::pin(&share)
                } {
                    Ok(file) => file,
                    Err(file_error) => match windows::pin_folder(&share, false) {
                        Ok(_) => return Ok(Selection::ShareFolder { folder: true }),
                        Err(folder_error) => {
                            return Err(if folder_error == path::Error::Invalid {
                                file_error.message().into()
                            } else {
                                folder_error.message().into()
                            });
                        }
                    },
                };
                let entry = Arc::new(Pinned {
                    source: source.to_owned(),
                    share,
                    file: Mutex::new(file),
                });
                // Bound the lifetime of unused drag/picker results without holding
                // the cache lock during SMB open, read, or close.
                let (id, evicted) = {
                    let mut cache = self.cache.lock().map_err(|_| RESELECT)?;
                    let id = cache.next.checked_add(1).ok_or(RESELECT)?;
                    cache.next = id;
                    cache.entries.push_back((id, entry));
                    let evicted = if cache.entries.len() > 16 {
                        cache.entries.pop_front()
                    } else {
                        None
                    };
                    (id, evicted)
                };
                drop(evicted);
                return Ok(Selection::Share {
                    pin: id.to_string(),
                });
            }
        }
        crate::directory(source).map(Selection::Local)
    }

    #[cfg(windows)]
    fn read_pinned<T>(
        &self,
        source: &Path,
        pin: &str,
        read: impl FnOnce(&File) -> Result<T, String>,
    ) -> Result<T, String> {
        let id = pin.parse::<u64>().map_err(|_| RESELECT)?;
        let entry = self
            .cache
            .lock()
            .map_err(|_| RESELECT)?
            .entries
            .iter()
            .find(|(number, item)| *number == id && item.source.as_os_str() == source.as_os_str())
            .map(|(_, item)| Arc::clone(item))
            .ok_or(RESELECT)?;
        let mut file = entry.file.lock().map_err(|_| RESELECT)?;
        entry
            .share
            .while_current(windows::query, || {
                file.seek(SeekFrom::Start(0))
                    .map_err(|e| path::Error::from_io(e).message())?;
                read(&file)
            })
            .map_err(path::Error::message)?
    }

    pub fn read_text(
        &self,
        source: &Path,
        key: Option<&str>,
        pin: Option<&str>,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<Snapshot, String> {
        if let Some(_pin) = pin {
            #[cfg(windows)]
            if key.is_none() {
                return self.read_pinned(source, _pin, |file| {
                    text::open_read_only(file, cancelled).map_err(|error| {
                        if error.raw_os_error().is_some() {
                            path::Error::from_io(error).message().into()
                        } else {
                            error.to_string()
                        }
                    })
                });
            }
            return Err(RESELECT.into());
        }
        text::open_cancellable(source, key, cancelled).map_err(|e| e.to_string())
    }

    pub fn read_binary(
        &self,
        source: &Path,
        key: Option<&str>,
        pin: Option<&str>,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<Vec<u8>, String> {
        if let Some(_pin) = pin {
            #[cfg(windows)]
            if key.is_none() {
                return self.read_pinned(source, _pin, |file| {
                    binary::read(file, cancelled).map_err(binary_share_error)
                });
            }
            return Err(RESELECT.into());
        }
        text::with_read_target(source, key, |file, _| binary::read(file, cancelled))
            .map_err(|error| error.to_string())
    }

    pub fn read_image(&self, source: &Path, pin: Option<&str>) -> Result<Vec<u8>, String> {
        if let Some(_pin) = pin {
            #[cfg(windows)]
            {
                crate::image::validate_extension(source)?;
                return self.read_pinned(source, _pin, |file| {
                    crate::image::read_open_image(file, |e| {
                        path::Error::from_io(e).message().into()
                    })
                });
            }
            #[cfg(not(windows))]
            return Err(RESELECT.into());
        }
        crate::read_image_file(source)
    }
}
