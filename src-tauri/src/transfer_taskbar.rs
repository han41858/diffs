use serde::Deserialize;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "lowercase", deny_unknown_fields)]
pub enum Display {
    None,
    Indeterminate,
    Normal { percent: u8 },
    Paused { percent: Option<u8> },
    Error { percent: Option<u8> },
}

impl Display {
    fn percent(self) -> Option<u8> {
        match self {
            Self::None | Self::Indeterminate => None,
            Self::Normal { percent } => Some(percent),
            Self::Paused { percent } | Self::Error { percent } => percent,
        }
    }

    #[cfg(windows)]
    fn native(self) -> tauri::window::ProgressBarState {
        use tauri::window::{ProgressBarState, ProgressBarStatus};
        let status = match self {
            Self::None => ProgressBarStatus::None,
            Self::Indeterminate => ProgressBarStatus::Indeterminate,
            Self::Normal { .. } => ProgressBarStatus::Normal,
            Self::Paused { .. } => ProgressBarStatus::Paused,
            Self::Error { .. } => ProgressBarStatus::Error,
        };
        ProgressBarState {
            status: Some(status),
            progress: self.percent().map(u64::from),
        }
    }
}

#[derive(Default)]
pub struct Taskbar {
    #[cfg(windows)]
    updates: std::sync::Mutex<Updates>,
}

#[cfg(any(windows, test))]
#[derive(Default)]
struct Updates {
    revision: u64,
    shown: Option<Display>,
}

#[cfg(any(windows, test))]
impl Updates {
    fn apply<E>(
        &mut self,
        revision: u64,
        display: Display,
        show: impl FnOnce(Display) -> Result<(), E>,
    ) {
        if revision <= self.revision {
            return;
        }
        self.revision = revision;
        if self.shown != Some(display) {
            self.shown = show(display).ok().map(|()| display);
        }
    }
}

#[tauri::command]
pub fn show_transfer_taskbar(window: tauri::WebviewWindow, revision: u64, display: Display) {
    if window.label() != "main" || revision == 0 || display.percent().unwrap_or(0) > 100 {
        return;
    }
    #[cfg(windows)]
    {
        use tauri::Manager;
        let target = window.clone();
        let _ = window.run_on_main_thread(move || {
            let taskbar = target.state::<Taskbar>();
            if let Ok(mut updates) = taskbar.updates.lock() {
                // Check ordering where the OS action is dispatched, not when IPC arrives.
                updates.apply(revision, display, |value| {
                    target.set_progress_bar(value.native())
                });
            };
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ignores_stale_and_duplicate_updates_even_after_a_shell_error() {
        use Display::*;
        let mut updates = Updates::default();
        let mut calls = Vec::new();
        let normal = Normal { percent: 42 };
        let paused = Paused { percent: Some(42) };
        let error = Error { percent: Some(42) };
        for (revision, display) in [
            (1, Indeterminate),
            (2, normal),
            (4, normal),
            (3, paused),
            (5, paused),
            (6, error),
            (5, normal),
            (8, Indeterminate),
            (7, error),
            (9, None),
            (10, None),
        ] {
            updates.apply(revision, display, |value| {
                calls.push(value);
                if value == error {
                    Err("shell unavailable")
                } else {
                    Ok(())
                }
            });
        }
        assert_eq!(
            calls,
            [Indeterminate, normal, paused, error, Indeterminate, None]
        );
        assert_eq!(updates.shown, Some(None));
    }

    #[cfg(windows)]
    #[test]
    fn maps_to_tauri_status_without_inventing_a_percentage() {
        use tauri::window::ProgressBarStatus as Native;
        for (display, status, percent) in [
            (Display::None, Native::None, None),
            (Display::Indeterminate, Native::Indeterminate, None),
            (Display::Normal { percent: 99 }, Native::Normal, Some(99)),
            (
                Display::Paused { percent: Some(40) },
                Native::Paused,
                Some(40),
            ),
            (Display::Paused { percent: None }, Native::Paused, None),
            (
                Display::Error { percent: Some(40) },
                Native::Error,
                Some(40),
            ),
        ] {
            let native = display.native();
            assert!(
                matches!(native.status, Some(actual) if std::mem::discriminant(&actual) == std::mem::discriminant(&status))
            );
            assert_eq!(native.progress, percent);
        }
    }
}
