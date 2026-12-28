#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

use diffs::comparison::{CompareSessions, ComparisonProgress, ComparisonResult, PrecisionResult};
use diffs::copy::text::{self, Snapshot};
use diffs::selected_file::{Selection, Selections};
use std::{
    path::PathBuf,
    sync::atomic::{AtomicBool, Ordering},
};
use tauri::{Emitter, Manager};

mod choose;
mod entry_shell;
#[cfg(any(windows, target_os = "macos"))]
mod file_type_icons;
mod transfer_taskbar;

#[tauri::command]
async fn choose_source(window: tauri::WebviewWindow) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || choose::source(window))
        .await
        .map_err(|e| e.to_string())?
}

type SelectedFiles = std::sync::Arc<Selections>;

#[tauri::command]
async fn directory(
    path: PathBuf,
    selections: tauri::State<'_, SelectedFiles>,
    session: Option<bool>,
) -> Result<Selection, String> {
    let selections = selections.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        if session == Some(true) {
            diffs::copy::Copies::validate_session_folder(&path)?;
            return Ok(Selection::Local(true));
        }
        selections.select(&path)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn folder_parent(path: PathBuf) -> Result<Option<PathBuf>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        diffs::folder_parent(&path).map(|parent| parent.map(std::path::Path::to_path_buf))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn available_space(path: PathBuf) -> Result<u64, String> {
    tauri::async_runtime::spawn_blocking(move || {
        diffs::available_space(&path).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

// Each text or Hex request has its own ID, including a fallback for the same pair.
static CANCELLED_READS: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());

fn read_cancelled(request_id: &str) -> bool {
    CANCELLED_READS
        .lock()
        .map_or(true, |ids| ids.iter().any(|id| id == request_id))
}

#[tauri::command]
fn cancel_text_read(request_id: String) {
    if let Ok(mut ids) = CANCELLED_READS.lock() {
        if ids.len() >= 32 {
            ids.remove(0);
        }
        ids.push(request_id);
    }
}

#[tauri::command]
async fn sync_trash_available(
    roots: [PathBuf; 2],
    target: usize,
    paths: Vec<(String, bool)>,
) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(feature = "native-trash")]
        return diffs::copy::recycle::preview_available([&roots[0], &roots[1]], target, &paths);
        #[cfg(not(feature = "native-trash"))]
        {
            let _ = (roots, target, paths);
            false
        }
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn read_text(
    request_id: String,
    root: PathBuf,
    key: Option<String>,
    pin: Option<String>,
    selections: tauri::State<'_, SelectedFiles>,
    _state: tauri::State<'_, Copies>,
) -> Result<Snapshot, String> {
    let cancelled = move || read_cancelled(&request_id);
    let selections = selections.inner().clone();
    #[cfg(windows)]
    let copies = _state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(windows)]
        if let Some(key) = key.as_deref() {
            let detail = copies
                .lock()
                .map_err(|_| "폴더 비교 상태를 읽을 수 없습니다.")?
                .share_detail(&root, key)?;
            if let Some(detail) = detail {
                return detail.text(&cancelled);
            }
        }
        selections.read_text(&root, key.as_deref(), pin.as_deref(), &cancelled)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn read_binary(
    request_id: String,
    root: PathBuf,
    key: Option<String>,
    pin: Option<String>,
    selections: tauri::State<'_, SelectedFiles>,
    _state: tauri::State<'_, Copies>,
) -> Result<tauri::ipc::Response, String> {
    let selections = selections.inner().clone();
    #[cfg(windows)]
    let copies = _state.inner().clone();
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        let cancelled = || read_cancelled(&request_id);
        if cancelled() {
            return Err("Hex 읽기를 취소했습니다.".into());
        }
        #[cfg(windows)]
        if let (Some(key), None) = (key.as_deref(), pin.as_ref()) {
            let detail = copies
                .lock()
                .map_err(|_| "폴더 비교 상태를 읽을 수 없습니다.")?
                .share_detail(&root, key)?;
            if let Some(detail) = detail {
                return detail.binary(&cancelled);
            }
        }
        selections.read_binary(&root, key.as_deref(), pin.as_deref(), &cancelled)
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
async fn save_text(
    state: tauri::State<'_, Copies>,
    root: PathBuf,
    key: Option<String>,
    expected: Snapshot,
    value: String,
) -> Result<Snapshot, String> {
    with_copies(state, move |copies| {
        if key.is_some() {
            copies.require_folder_write(&root)?;
        }
        text::save(&root, key.as_deref(), &expected, &value).map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
async fn read_image(
    root: PathBuf,
    key: String,
    _state: tauri::State<'_, Copies>,
) -> Result<tauri::ipc::Response, String> {
    #[cfg(windows)]
    let copies = _state.inner().clone();
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        #[cfg(windows)]
        {
            let detail = copies
                .lock()
                .map_err(|_| "폴더 비교 상태를 읽을 수 없습니다.")?
                .share_detail(&root, &key)?;
            if let Some(detail) = detail {
                return detail.image();
            }
        }
        diffs::read_image(&root, &key)
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
async fn read_image_file(
    path: PathBuf,
    pin: Option<String>,
    selections: tauri::State<'_, SelectedFiles>,
) -> Result<tauri::ipc::Response, String> {
    let selections = selections.inner().clone();
    let bytes =
        tauri::async_runtime::spawn_blocking(move || selections.read_image(&path, pin.as_deref()))
            .await
            .map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
async fn file_type_icon(window: tauri::WebviewWindow, extension: String) -> tauri::ipc::Response {
    #[cfg(any(windows, target_os = "macos"))]
    let bytes = file_type_icons::load(window, extension).await;
    #[cfg(not(any(windows, target_os = "macos")))]
    let bytes = {
        let _ = (window, extension);
        Vec::<u8>::new()
    };
    tauri::ipc::Response::new(bytes)
}

type Copies = std::sync::Arc<std::sync::Mutex<diffs::copy::Copies>>;
async fn with_copies<T: Send + 'static>(
    state: tauri::State<'_, Copies>,
    action: impl FnOnce(&mut diffs::copy::Copies) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let copies = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut state = copies.lock().map_err(|_| "복사 상태를 읽을 수 없습니다.")?;
        action(&mut state)
    })
    .await
    .map_err(|e| e.to_string())?
}

async fn run_comparison(
    copies: Copies,
    left: PathBuf,
    right: PathBuf,
    metadata_only: bool,
    refresh: bool,
    progress: Option<tauri::ipc::Channel<ComparisonProgress>>,
    scan_exclusions: Option<Vec<String>>,
) -> Result<ComparisonResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let request = copies
            .lock()
            .map_err(|_| "복사 상태를 읽을 수 없습니다.")?
            .begin_comparison()?;
        if let Some(exclusions) = scan_exclusions {
            return request.run_scoped(&copies, [&left, &right], refresh, exclusions, |event| {
                if let Some(channel) = &progress {
                    let _ = channel.send(event);
                }
            });
        }
        if refresh {
            return request.run_refresh(&copies, &left, &right, |event| {
                if let Some(channel) = &progress {
                    let _ = channel.send(event);
                }
            });
        }
        match progress {
            Some(channel) => {
                request.run_with_progress(&copies, &left, &right, metadata_only, |event| {
                    let _ = channel.send(event);
                })
            }
            None => request.run(&copies, &left, &right, metadata_only),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn compare(
    state: tauri::State<'_, Copies>,
    left: PathBuf,
    right: PathBuf,
) -> Result<Vec<diffs::Row>, String> {
    run_comparison(state.inner().clone(), left, right, false, false, None, None)
        .await
        .map(|result| result.rows)
}

#[tauri::command]
async fn start_comparison(
    state: tauri::State<'_, Copies>,
    webview: tauri::Webview,
    left: PathBuf,
    right: PathBuf,
    progress: Option<String>,
    refresh: Option<bool>,
    scan_exclusions: Option<Vec<String>>,
    session: Option<bool>,
) -> Result<ComparisonResult, String> {
    if session == Some(true) {
        let copies = state.inner().clone();
        return tauri::async_runtime::spawn_blocking(move || {
            diffs::copy::Copies::resume_comparison(
                &copies,
                &left,
                &right,
                scan_exclusions.unwrap_or_default(),
            )
        })
        .await
        .map_err(|e| e.to_string())?;
    }
    // Tauri's Channel argument is required; decode its wire ID only when supplied.
    let progress = match progress {
        Some(progress) => Some(
            progress
                .parse::<tauri::ipc::JavaScriptChannelId>()
                .map_err(|_| "폴더 비교 진행 채널이 올바르지 않습니다.")?
                .channel_on(webview),
        ),
        None => None,
    };
    run_comparison(
        state.inner().clone(),
        left,
        right,
        true,
        refresh.unwrap_or(false),
        progress,
        scan_exclusions,
    )
    .await
}

#[tauri::command]
async fn replace_comparison(
    state: tauri::State<'_, Copies>,
    left: PathBuf,
    right: PathBuf,
    replace_left: bool,
) -> Result<ComparisonResult, String> {
    let copies = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        diffs::copy::Copies::replace_comparison(&copies, &left, &right, replace_left)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn resolve_comparison(
    sessions: tauri::State<'_, CompareSessions>,
    id: String,
    path: String,
) -> Result<PrecisionResult, String> {
    let sessions = sessions.inner().clone();
    tauri::async_runtime::spawn_blocking(move || sessions.resolve(&id, &path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
fn cancel_comparison(
    sessions: tauri::State<'_, CompareSessions>,
    id: String,
) -> Result<(), String> {
    sessions.cancel(&id)
}

#[tauri::command]
async fn rename_entry(
    state: tauri::State<'_, Copies>,
    baseline: String,
    roots: [PathBuf; 2],
    side: usize,
    path: String,
    new_name: String,
    defer_precision: Option<bool>,
) -> Result<diffs::copy::Renamed, String> {
    let copies = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        // Hold the same gate as transfers and saves, without queuing a rename.
        let mut copies = copies
            .try_lock()
            .map_err(|_| "다른 파일 작업이 진행 중입니다.")?;
        copies.rename_with_precision(
            &baseline,
            [&roots[0], &roots[1]],
            side,
            &path,
            &new_name,
            defer_precision.unwrap_or(false),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "lowercase")]
enum EntryAction {
    Open,
    Reveal,
    Path,
}

#[tauri::command]
async fn entry_action(
    state: tauri::State<'_, Copies>,
    baseline: String,
    roots: [PathBuf; 2],
    side: usize,
    path: String,
    action: EntryAction,
    reviews: tauri::State<'_, diffs::copy::TransferReviews>,
) -> Result<String, String> {
    let copies = state.inner().clone();
    let reviews = reviews.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let run = |absolute: &std::path::Path| match action {
            EntryAction::Path => absolute
                .to_str()
                .map(str::to_owned)
                .ok_or_else(|| "경로를 텍스트로 표시할 수 없습니다.".into()),
            EntryAction::Open | EntryAction::Reveal => {
                entry_shell::show(absolute, matches!(action, EntryAction::Reveal))
                    .map_err(|error| error.to_string())?;
                Ok(String::new())
            }
        };
        if !matches!(action, EntryAction::Open) {
            return reviews.with_local_entry_path(
                &baseline,
                [&roots[0], &roots[1]],
                side,
                &path,
                run,
            );
        }
        let copies = copies
            .try_lock()
            .map_err(|_| "다른 파일 작업이 진행 중입니다.")?;
        copies.with_entry_path(&baseline, [&roots[0], &roots[1]], side, &path, true, run)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn prepare_transfer_review(
    reviews: tauri::State<'_, diffs::copy::TransferReviews>,
    baseline: String,
    from: PathBuf,
    to: PathBuf,
    paths: Vec<String>,
    moving: Option<bool>,
    sync: Option<bool>,
    mirror_trash: Option<bool>,
) -> Result<diffs::copy::TransferReview, String> {
    let reviews = reviews.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        if sync.unwrap_or(false) {
            reviews.prepare_sync(
                &baseline,
                [&from, &to],
                paths,
                mirror_trash.unwrap_or(false),
            )
        } else {
            reviews.prepare(&baseline, [&from, &to], paths, moving.unwrap_or(false))
        }
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
fn approve_transfer_review(
    reviews: tauri::State<'_, diffs::copy::TransferReviews>,
    id: String,
    overwrite: std::collections::HashSet<String>,
) -> Result<(), String> {
    reviews.approve(&id, overwrite)
}

#[tauri::command]
fn cancel_transfer_review(
    reviews: tauri::State<'_, diffs::copy::TransferReviews>,
    id: String,
) -> Result<(), String> {
    reviews.cancel(&id)
}

#[tauri::command]
async fn activate_transfer_review(
    state: tauri::State<'_, Copies>,
    id: String,
) -> Result<diffs::copy::ActivatedTransfer, String> {
    let copies = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        copies
            .try_lock()
            .map_err(|_| "다른 파일 작업이 진행 중입니다.")?
            .activate_transfer_review(&id)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn prepare_copy(
    state: tauri::State<'_, Copies>,
    from: PathBuf,
    to: PathBuf,
    paths: Vec<String>,
    moving: Option<bool>,
) -> Result<diffs::copy::Confirmation, String> {
    with_copies(state, move |s| {
        s.prepare_transfer(&from, &to, paths, moving.unwrap_or(false))
    })
    .await
}
#[tauri::command]
async fn prepare_trash(
    state: tauri::State<'_, Copies>,
    from: PathBuf,
    other: PathBuf,
    paths: Vec<String>,
) -> Result<diffs::copy::TrashPlan, String> {
    with_copies(state, move |s| s.prepare_trash(&from, &other, paths)).await
}

#[tauri::command]
async fn cancel_trash(state: tauri::State<'_, Copies>, id: u32) -> Result<(), String> {
    with_copies(state, move |s| {
        s.cancel_trash(id);
        Ok(())
    })
    .await
}

#[tauri::command]
async fn execute_trash(
    state: tauri::State<'_, Copies>,
    id: u32,
) -> Result<Vec<diffs::copy::TrashResult>, String> {
    with_copies(state, move |s| s.execute_trash(id)).await
}

#[tauri::command]
async fn execute_copy(
    state: tauri::State<'_, Copies>,
    id: u32,
    overwrite: std::collections::HashSet<String>,
    control: tauri::State<'_, std::sync::Arc<diffs::transfer::Control>>,
    progress: tauri::ipc::Channel<diffs::transfer::Progress>,
) -> Result<Vec<diffs::copy::Outcome>, String> {
    let control = control.inner().clone();
    with_copies(state, move |s| {
        s.execute(id, overwrite, &control, |event| {
            let _ = progress.send(event);
        })
    })
    .await
}
#[tauri::command]
async fn refresh_transfer(
    state: tauri::State<'_, Copies>,
    id: u32,
    left: PathBuf,
    right: PathBuf,
    defer_precision: Option<bool>,
) -> Result<diffs::copy::Patch, String> {
    with_copies(state, move |s| {
        s.refresh_transfer_with_precision(id, &left, &right, defer_precision.unwrap_or(false))
    })
    .await
}

#[tauri::command]
async fn recover_transfer_comparison(
    state: tauri::State<'_, Copies>,
    baseline: String,
    left: PathBuf,
    right: PathBuf,
) -> Result<ComparisonResult, String> {
    let copies = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        diffs::copy::Copies::recover_transfer_comparison(&copies, &baseline, &left, &right)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn transfer_control(
    control: tauri::State<'_, std::sync::Arc<diffs::transfer::Control>>,
    id: u32,
    action: diffs::transfer::Action,
) -> Result<u32, String> {
    control.change_with_epoch(id, action)
}

#[tauri::command]
fn double_click_interval_ms() -> u32 {
    diffs::double_click_interval_ms()
}

struct ExitApproved(AtomicBool);

#[tauri::command]
fn approve_exit(app: tauri::AppHandle, approved: tauri::State<'_, ExitApproved>) {
    approved.inner().0.store(true, Ordering::Release);
    app.exit(0);
}

fn main() {
    let copies = diffs::copy::Copies::default();
    let sessions = copies.comparisons();
    let reviews = copies.transfer_reviews();
    tauri::Builder::default()
        .manage(Copies::new(std::sync::Mutex::new(copies)))
        .manage(reviews)
        .manage(sessions)
        .manage(SelectedFiles::default())
        .manage(ExitApproved(AtomicBool::new(false)))
        .manage(transfer_taskbar::Taskbar::default())
        .manage(std::sync::Arc::new(diffs::transfer::Control::default()))
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if !window
                    .state::<ExitApproved>()
                    .inner()
                    .0
                    .load(Ordering::Acquire)
                {
                    api.prevent_close();
                    let _ = window.emit("diffs-exit-requested", ());
                }
            }
        })
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            choose_source,
            directory,
            folder_parent,
            double_click_interval_ms,
            available_space,
            sync_trash_available,
            read_text,
            read_binary,
            cancel_text_read,
            save_text,
            approve_exit,
            read_image,
            read_image_file,
            file_type_icon,
            compare,
            start_comparison,
            replace_comparison,
            resolve_comparison,
            cancel_comparison,
            rename_entry,
            entry_action,
            prepare_transfer_review,
            approve_transfer_review,
            cancel_transfer_review,
            activate_transfer_review,
            prepare_copy,
            prepare_trash,
            execute_trash,
            cancel_trash,
            transfer_control,
            transfer_taskbar::show_transfer_taskbar,
            refresh_transfer,
            recover_transfer_comparison,
            execute_copy
        ])
        .build(tauri::generate_context!())
        .expect("Diffs 실행 실패")
        .run(|app, event| {
            if let tauri::RunEvent::ExitRequested { api, .. } = event {
                if !app
                    .state::<ExitApproved>()
                    .inner()
                    .0
                    .load(Ordering::Acquire)
                {
                    api.prevent_exit();
                    let _ = app.emit("diffs-exit-requested", ());
                }
            }
        });
}
