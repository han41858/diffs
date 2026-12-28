//! A separate lock lets the UI wake a paused worker even while it owns the copy session.
use serde::{Deserialize, Serialize};
use std::{
    io::{self, Read, Write},
    sync::{Condvar, Mutex},
    time::{Duration, Instant},
};

#[derive(Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    Pause,
    Resume,
    Cancel,
}

#[derive(Default)]
pub struct Control {
    state: Mutex<Option<(u32, Action, u32)>>,
    wake: Condvar,
}

impl Control {
    pub fn change(&self, id: u32, action: Action) -> Result<(), String> {
        self.change_with_epoch(id, action).map(|_| ())
    }

    pub fn change_with_epoch(&self, id: u32, action: Action) -> Result<u32, String> {
        let mut state = self.state.lock().unwrap();
        match state.as_mut() {
            Some((current, mode, epoch)) if *current == id && *mode != Action::Cancel => {
                *mode = action;
                *epoch = epoch.wrapping_add(1);
                self.wake.notify_all();
                Ok(*epoch)
            }
            _ => Err("진행 중인 전송이 없습니다.".into()),
        }
    }

    pub fn start(
        &self,
        id: u32,
        send: impl FnMut(Progress),
    ) -> Result<Transfer<'_, impl FnMut(Progress)>, String> {
        let mut state = self.state.lock().unwrap();
        if state.is_some() {
            return Err("전송이 이미 진행 중입니다.".into());
        }
        *state = Some((id, Action::Resume, 0));
        Ok(Transfer {
            control: self,
            committed: 0,
            copied: 0,
            renamed: 0,
            index: 0,
            started: Instant::now(),
            last_partial: None,
            failed: false,
            send,
        })
    }
}

#[derive(Serialize)]
pub struct Progress {
    pub index: usize,
    pub path: String,
    pub bytes: u64,
    pub committed: u64,
    /// Bytes accepted by staging-file writes, even for a later failed item.
    pub copied: u64,
    /// Logical bytes moved by a verified native rename, without staging I/O.
    pub renamed: u64,
    /// Present only while a file still has data to write.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub write_sample: Option<WriteSample>,
    /// A visited item failed or was interrupted; the plan is no longer an ETA baseline.
    pub failed: bool,
}

#[derive(Serialize)]
pub struct WriteSample {
    pub elapsed_ms: u64,
    pub epoch: u32,
}

pub struct Transfer<'a, F> {
    control: &'a Control,
    committed: u64,
    copied: u64,
    renamed: u64,
    index: usize,
    started: Instant,
    last_partial: Option<u64>,
    failed: bool,
    send: F,
}
impl<F> Drop for Transfer<'_, F> {
    fn drop(&mut self) {
        *self.control.state.lock().unwrap() = None;
    }
}

impl<F: FnMut(Progress)> Transfer<'_, F> {
    pub(crate) fn checkpoint(&self) -> io::Result<()> {
        self.checkpoint_epoch().map(|_| ())
    }
    fn checkpoint_epoch(&self) -> io::Result<u32> {
        let state = self.control.state.lock().unwrap();
        let state = self
            .control
            .wake
            .wait_while(state, |s| matches!(s, Some((_, Action::Pause, _))))
            .unwrap();
        match *state {
            Some((_, Action::Cancel, _)) => {
                Err(io::Error::new(io::ErrorKind::Interrupted, "전송 취소"))
            }
            Some((_, _, epoch)) => Ok(epoch),
            None => unreachable!("transfer owns the control state"),
        }
    }
    pub(crate) fn begin(&mut self, path: &str) {
        self.index += 1;
        self.report(path, 0, None);
    }
    fn report(&mut self, path: &str, bytes: u64, write_sample: Option<WriteSample>) {
        self.last_partial = write_sample.as_ref().map(|_| bytes);
        (self.send)(Progress {
            index: self.index,
            path: path.into(),
            bytes: self.committed + bytes,
            committed: self.committed,
            copied: self.copied,
            renamed: self.renamed,
            write_sample,
            failed: self.failed,
        })
    }
    pub(crate) fn fail(&mut self, path: &str) {
        self.failed = true;
        if let Some(bytes) = self.last_partial.take() {
            // Stop sampling without advancing the last reported logical position.
            self.report(path, bytes, None);
        }
    }
    pub(crate) fn commit_rename(&mut self, path: &str, bytes: u64) {
        self.renamed += bytes;
        self.commit(path, bytes);
    }
    pub(crate) fn commit(&mut self, path: &str, bytes: u64) {
        self.committed += bytes;
        self.report(path, 0, None)
    }
    pub(crate) fn write(
        &mut self,
        path: &str,
        mut source: impl Read,
        mut dest: impl Write,
        size: u64,
    ) -> io::Result<()> {
        let mut buf = vec![0; 256 * 1024];
        let mut written = 0;
        let mut last = Instant::now();
        while written < size {
            let epoch = self.checkpoint_epoch()?;
            let n = (size - written).min(buf.len() as u64) as usize;
            source.read_exact(&mut buf[..n])?;
            let mut pending = &buf[..n];
            while !pending.is_empty() {
                match dest.write(pending) {
                    Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
                    Ok(count) => {
                        self.copied += count as u64;
                        pending = &pending[count..];
                    }
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                    Err(error) => return Err(error),
                }
            }
            written += n as u64;
            if last.elapsed() >= Duration::from_millis(80) || written == size {
                let sample = (written < size).then(|| WriteSample {
                    elapsed_ms: self.started.elapsed().as_millis() as u64,
                    epoch,
                });
                self.report(path, written, sample);
                last = Instant::now();
            }
        }
        self.checkpoint()
    }
}
