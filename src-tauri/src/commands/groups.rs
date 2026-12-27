use crate::crud::*;
use crate::AppState;

#[tauri::command]
pub fn get_groups(state: tauri::State<AppState>) -> Result<Vec<Group>, String> {
    let mut conn = state.db();
    read::get_groups(&mut conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_unassigned_groups(state: tauri::State<AppState>) -> Result<Vec<Group>, String> {
    let conn = state.db();
    read::get_unassigned_groups(&conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn create_deck(name: String, state: tauri::State<AppState>) -> Result<Group, String> {
    let mut conn = state.db();
    create::create_deck(name, &mut conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn merge_decks(
    deck_a_id: i64,
    deck_b_id: i64,
    new_name: String,
    append: bool,
    state: tauri::State<AppState>,
) -> Result<Group, String> {
    let mut conn = state.db();
    create::merge_decks(deck_a_id, deck_b_id, new_name, append, &mut conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn duplicate_deck(
    deck_id: i64,
    new_name: String,
    reset: bool,
    state: tauri::State<AppState>,
) -> Result<Group, String> {
    let mut conn = state.db();
    create::duplicate_deck(deck_id, new_name, reset, &mut conn, &state.app_dir)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_decks(state: tauri::State<AppState>) -> Result<Vec<Group>, String> {
    let mut conn = state.db();
    read::get_decks(&mut conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_deck_card_counts(state: tauri::State<AppState>) -> Result<Vec<(i64, i64)>, String> {
    let conn = state.db();
    read::get_deck_card_counts(&conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_deck_srs_summaries(
    state: tauri::State<AppState>,
) -> Result<Vec<(i64, i64, i64)>, String> {
    let conn = state.db();
    read::get_deck_srs_summaries(&conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn update_deck(deck: Group, state: tauri::State<AppState>) -> Result<(), String> {
    let conn = state.db();
    update::update_deck(deck, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn delete_deck(id: i64, state: tauri::State<AppState>) -> Result<(), String> {
    let conn = state.db();
    delete::delete_deck(id, &conn, &state.app_dir).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn create_notebook(name: String, state: tauri::State<AppState>) -> Result<Group, String> {
    let mut conn = state.db();
    create::create_notebook(name, &mut conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn merge_notebooks(
    notebook_a_id: i64,
    notebook_b_id: i64,
    new_name: String,
    state: tauri::State<AppState>,
) -> Result<Group, String> {
    let mut conn = state.db();
    create::merge_notebooks(notebook_a_id, notebook_b_id, new_name, &mut conn)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn duplicate_notebook(
    notebook_id: i64,
    new_name: String,
    state: tauri::State<AppState>,
) -> Result<Group, String> {
    let mut conn = state.db();
    create::duplicate_notebook(notebook_id, new_name, &mut conn, &state.app_dir)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_notebooks(state: tauri::State<AppState>) -> Result<Vec<Group>, String> {
    let mut conn = state.db();
    read::get_notebooks(&mut conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_notebook_page_counts(state: tauri::State<AppState>) -> Result<Vec<(i64, i64)>, String> {
    let conn = state.db();
    read::get_notebook_page_counts(&conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn update_notebook(notebook: Group, state: tauri::State<AppState>) -> Result<(), String> {
    let conn = state.db();
    update::update_notebook(notebook, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn delete_notebook(id: i64, state: tauri::State<AppState>) -> Result<(), String> {
    let conn = state.db();
    delete::delete_notebook(id, &conn, &state.app_dir).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_card_layout(group_id: i64, state: tauri::State<AppState>) -> Result<Option<String>, String> {
    let conn = state.db();
    read::get_card_layout(group_id, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn set_card_layout(
    group_id: i64,
    layout: Option<String>,
    state: tauri::State<AppState>,
) -> Result<(), String> {
    let conn = state.db();
    update::set_card_layout(group_id, layout, &conn).map_err(|e| e.to_string())
}
