use crate::crud::categories::{self, CategoryUsage, PlanCategory};
use crate::AppState;
use std::collections::HashMap;

#[tauri::command]
pub fn get_plan_categories(plan_id: i64, state: tauri::State<AppState>) -> Result<Vec<PlanCategory>, String> {
    let conn = state.db();
    categories::get_plan_categories(plan_id, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn create_category(plan_id: i64, name: String, color: String, state: tauri::State<AppState>) -> Result<i64, String> {
    let conn = state.db();
    categories::create_category(plan_id, &name, &color, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn rename_categories(plan_id: i64, renames: Vec<(i64, String)>, state: tauri::State<AppState>) -> Result<(), String> {
    let conn = state.db();
    categories::rename_categories(plan_id, &renames, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn set_category_color(plan_id: i64, bit: i64, color: Option<String>, state: tauri::State<AppState>) -> Result<(), String> {
    let conn = state.db();
    categories::set_category_color(plan_id, bit, color.as_deref(), &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_category_usage(plan_id: i64, bit: i64, state: tauri::State<AppState>) -> Result<CategoryUsage, String> {
    let conn = state.db();
    categories::get_category_usage(plan_id, bit, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn delete_category(plan_id: i64, bit: i64, state: tauri::State<AppState>) -> Result<(), String> {
    let conn = state.db();
    categories::delete_category(plan_id, bit, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_deck_categories(plan_id: i64, state: tauri::State<AppState>) -> Result<HashMap<String, i64>, String> {
    let conn = state.db();
    categories::get_deck_categories(plan_id, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn set_deck_category(plan_id: i64, deck_key: String, category: i64, state: tauri::State<AppState>) -> Result<(), String> {
    let conn = state.db();
    categories::set_deck_category(plan_id, &deck_key, category, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn import_deck_categories(plan_id: i64, masks: HashMap<String, i64>, state: tauri::State<AppState>) -> Result<(), String> {
    let conn = state.db();
    categories::import_deck_categories(plan_id, &masks, &conn).map_err(|e| e.to_string())
}
