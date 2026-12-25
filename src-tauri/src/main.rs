use diffs::comparison::{CompareSessions, ComparisonResult, PrecisionResult};
use std::path::PathBuf;

#[tauri::command]
fn directory(path: PathBuf) -> Result<bool, String> {
    diffs::directory(&path)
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

#[tauri::command]
async fn read_text(path: PathBuf) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || diffs::read_text(&path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn read_image(root: PathBuf, key: String) -> Result<tauri::ipc::Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || diffs::read_image(&root, &key))
        .await
        .map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
async fn read_image_file(path: PathBuf) -> Result<tauri::ipc::Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || diffs::read_image_file(&path))
        .await
        .map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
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
    sessions: &CompareSessions,
    left: PathBuf,
    right: PathBuf,
    metadata_only: bool,
) -> Result<ComparisonResult, String> {
    let request = sessions.begin()?;
    tauri::async_runtime::spawn_blocking(move || request.run(&copies, &left, &right, metadata_only))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn compare(
    state: tauri::State<'_, Copies>,
    sessions: tauri::State<'_, CompareSessions>,
    left: PathBuf,
    right: PathBuf,
) -> Result<Vec<diffs::Row>, String> {
    run_comparison(state.inner().clone(), sessions.inner(), left, right, false)
        .await
        .map(|result| result.rows)
}

#[tauri::command]
async fn start_comparison(
    state: tauri::State<'_, Copies>,
    sessions: tauri::State<'_, CompareSessions>,
    left: PathBuf,
    right: PathBuf,
) -> Result<ComparisonResult, String> {
    run_comparison(state.inner().clone(), sessions.inner(), left, right, true).await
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
) -> Result<diffs::copy::Patch, String> {
    with_copies(state, move |s| s.refresh_transfer(id, &left, &right)).await
}
#[tauri::command]
fn transfer_control(
    control: tauri::State<'_, std::sync::Arc<diffs::transfer::Control>>,
    id: u32,
    action: diffs::transfer::Action,
) -> Result<(), String> {
    control.change(id, action)
}

#[tauri::command]
fn double_click_interval_ms() -> u32 {
    diffs::double_click_interval_ms()
}

fn main() {
    let copies = diffs::copy::Copies::default();
    let sessions = copies.comparisons();
    tauri::Builder::default()
        .manage(Copies::new(std::sync::Mutex::new(copies)))
        .manage(sessions)
        .manage(std::sync::Arc::new(diffs::transfer::Control::default()))
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            directory,
            folder_parent,
            double_click_interval_ms,
            available_space,
            read_text,
            read_image,
            read_image_file,
            compare,
            start_comparison,
            replace_comparison,
            resolve_comparison,
            cancel_comparison,
            prepare_copy,
            transfer_control,
            refresh_transfer,
            execute_copy
        ])
        .run(tauri::generate_context!())
        .expect("Diffs 실행 실패");
}
