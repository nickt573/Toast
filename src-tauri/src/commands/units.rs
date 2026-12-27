use crate::crud::*;
use crate::AppState;

#[tauri::command]
pub fn get_units(plan_id: i64, state: tauri::State<AppState>) -> Result<Vec<Unit>, String> {
    let conn = state.db();
    read::get_units(plan_id, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn create_unit(plan_id: i64, names: Vec<UnitWords>, state: tauri::State<AppState>) -> Result<i64, String> {
    let conn = state.db();
    update::create_unit(plan_id, names, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn add_variant(group_id: i64, words: UnitWords, state: tauri::State<AppState>) -> Result<i64, String> {
    let conn = state.db();
    update::add_variant(group_id, words, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn rename_variant(id: i64, words: UnitWords, state: tauri::State<AppState>) -> Result<(), String> {
    let conn = state.db();
    update::rename_variant(id, words, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn set_main_variant(id: i64, state: tauri::State<AppState>) -> Result<(), String> {
    let conn = state.db();
    update::set_main_variant(id, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn merge_units(from_group: i64, into_group: i64, state: tauri::State<AppState>) -> Result<(), String> {
    let conn = state.db();
    update::merge_units(from_group, into_group, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn delete_variant(id: i64, state: tauri::State<AppState>) -> Result<(), String> {
    let conn = state.db();
    delete::delete_variant(id, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn delete_unit(group_id: i64, state: tauri::State<AppState>) -> Result<(), String> {
    let conn = state.db();
    delete::delete_unit(group_id, &conn).map_err(|e| e.to_string())
}
