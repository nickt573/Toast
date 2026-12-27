use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;

use crate::crud::*;
use crate::AppState;

#[tauri::command]
pub fn create_page(page: NewPage, state: tauri::State<AppState>) -> Result<Page, String> {
    let mut conn = state.db();
    create::create_page(page, &mut conn, &state.app_dir).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_pages(notebook_id: i64, state: tauri::State<AppState>) -> Result<Vec<Page>, String> {
    let mut conn = state.db();
    read::get_pages(notebook_id, &mut conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn update_page(page: Page, state: tauri::State<AppState>) -> Result<Page, String> {
    let conn = state.db();
    update::update_page(page, &conn, &state.app_dir).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn delete_page(id: i64, state: tauri::State<AppState>) -> Result<(), String> {
    let conn = state.db();
    delete::delete_page(id, &conn, &state.app_dir).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn read_audio_b64(path: String, state: tauri::State<AppState>) -> Result<String, String> {
    let full = crate::app_utils::paths::stored_media_file(&state.app_dir, &path).ok_or("not a stored media file")?;
    let bytes = std::fs::read(full).map_err(|e| e.to_string())?;
    Ok(BASE64_STANDARD.encode(&bytes))
}

#[tauri::command]
pub fn export_page_audio(path: String, dest: String, state: tauri::State<AppState>) -> Result<(), String> {
    let full = crate::app_utils::paths::stored_media_file(&state.app_dir, &path).ok_or("not a stored media file")?;
    std::fs::copy(full, dest).map(|_| ()).map_err(|e| e.to_string())
}
