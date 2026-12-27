use std::sync::atomic::{AtomicBool, Ordering};

#[cfg(target_os = "macos")]
mod macos;
#[cfg(windows)]
mod windows;

static BUSY: AtomicBool = AtomicBool::new(false);

struct Permit;
impl Drop for Permit {
    fn drop(&mut self) {
        BUSY.store(false, Ordering::Release);
    }
}

fn valid(extension: &str) -> bool {
    (1..=32).contains(&extension.len())
        && extension
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'+' | b'-'))
}

pub async fn load(window: tauri::WebviewWindow, mut extension: String) -> Vec<u8> {
    if !valid(&extension)
        || BUSY
            .compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
            .is_err()
    {
        return Vec::new();
    }
    let permit = Permit;
    extension.make_ascii_lowercase();
    tauri::async_runtime::spawn_blocking(move || lookup(window, extension, permit))
        .await
        .unwrap_or_default()
}

#[cfg(windows)]
fn lookup(_: tauri::WebviewWindow, extension: String, _permit: Permit) -> Vec<u8> {
    windows::lookup(&extension).unwrap_or_default()
}

#[cfg(target_os = "macos")]
fn lookup(window: tauri::WebviewWindow, extension: String, permit: Permit) -> Vec<u8> {
    let (send, receive) = std::sync::mpsc::channel();
    if window
        .run_on_main_thread(move || {
            let icon = macos::lookup(&extension).unwrap_or_default();
            drop(permit);
            let _ = send.send(icon);
        })
        .is_err()
    {
        return Vec::new();
    }
    receive.recv().unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::valid;

    #[test]
    fn accepts_only_bounded_extension_tokens() {
        for extension in ["PNG", "c++", "abc_1-x"] {
            assert!(valid(extension));
        }
        for extension in ["", ".txt", "../txt", "a\\b", "C:txt", "a\0b", "txt\n"] {
            assert!(!valid(extension));
        }
        assert!(!valid(&"a".repeat(33)));
    }
}
