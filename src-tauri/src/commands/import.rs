use crate::app_utils;
use crate::crud::*;
use crate::AppState;

#[tauri::command(async)]
pub fn peek_anki_fields(path: String) -> Result<app_utils::import_anki::AnkiPeek, String> {
    crate::guard(|| {
        app_utils::import_anki::peek_anki_fields(&path)
    })
}

#[tauri::command(async)]
pub fn import_anki_deck(
    path: String,
    deck_name: String,
    front_fields: Vec<String>,
    back_fields: Vec<String>,
    support_fields: Vec<String>,
    create_flipped: bool,
    show_similar: bool,
    state: tauri::State<AppState>,
) -> Result<app_utils::import_anki::ImportResult, String> {
    crate::guard(|| {
        let mut conn = state.db();
        let app_dir = state.app_dir.clone();
        app_utils::import_anki::import_anki_deck(
            &path,
            &app_dir,
            &mut conn,
            deck_name,
            front_fields,
            back_fields,
            support_fields,
            create_flipped,
            show_similar,
        )
        .map_err(|e| {
            log::error!("import_anki_deck failed: {e}");
            e.to_string()
        })
    })
}

#[tauri::command]
pub fn cleanup_orphaned_media(state: tauri::State<AppState>) -> Result<usize, String> {
    let conn = state.db();
    let app_dir = state.app_dir.clone();
    delete::cleanup_orphaned_media(&conn, &app_dir).map_err(|e| e.to_string())
}
