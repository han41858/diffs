#[cfg(windows)]
pub fn source(window: tauri::WebviewWindow) -> Result<Option<String>, String> {
    let owner = window.hwnd().map_err(|e| e.to_string())?.0 as isize;
    diffs::source_picker::choose(owner).map_err(|e| e.to_string())
}

#[cfg(target_os = "macos")]
pub fn source(window: tauri::WebviewWindow) -> Result<Option<String>, String> {
    // runModal runs AppKit's nested event loop. Keep the async runtime free
    // and make the invoking window key before presenting the app-modal panel.
    let (send, receive) = std::sync::mpsc::channel();
    let parent = window.clone();
    window
        .run_on_main_thread(move || {
            let result = parent
                .set_focus()
                .map_err(|e| e.to_string())
                .and_then(|_| panel());
            let _ = send.send(result);
        })
        .map_err(|e| e.to_string())?;
    receive.recv().map_err(|e| e.to_string())?
}

#[cfg(target_os = "macos")]
fn panel() -> Result<Option<String>, String> {
    use objc2_app_kit::{NSModalResponseCancel, NSModalResponseOK, NSOpenPanel};
    #[allow(deprecated)]
    let main = objc2_foundation::MainThreadMarker::new().ok_or("메인 스레드가 필요합니다.")?;
    let panel = NSOpenPanel::openPanel(main);
    panel.setCanChooseFiles(true);
    panel.setCanChooseDirectories(true);
    panel.setAllowsMultipleSelection(false);
    match panel.runModal() {
        result if result == NSModalResponseCancel => Ok(None),
        result if result == NSModalResponseOK => panel
            .URL()
            .filter(|url| url.isFileURL())
            .and_then(|url| url.path())
            .map(|path| Some(path.to_string()))
            .ok_or_else(|| "파일 시스템 경로를 확인할 수 없습니다.".into()),
        _ => Err("선택 창을 열 수 없습니다.".into()),
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn source(_: tauri::WebviewWindow) -> Result<Option<String>, String> {
    Err("이 환경에서는 개별 선택 버튼을 사용하세요.".into())
}
