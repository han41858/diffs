use std::path::PathBuf;

#[tauri::command]
fn directory(path: PathBuf) -> Result<bool, String> {
    diffs::directory(&path)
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

#[tauri::command]
async fn compare(left: PathBuf, right: PathBuf) -> Result<Vec<diffs::Row>, String> {
    tauri::async_runtime::spawn_blocking(move || diffs::compare(&left, &right))
        .await
        .map_err(|e| e.to_string())?
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            directory,
            read_text,
            read_image,
            read_image_file,
            compare
        ])
        .run(tauri::generate_context!())
        .expect("Diffs 실행 실패");
}
