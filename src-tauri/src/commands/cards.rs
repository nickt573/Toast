use crate::crud::*;
use crate::AppState;

#[tauri::command]
pub fn create_card(card: NewCard, state: tauri::State<AppState>) -> Result<Card, String> {
    let mut conn = state.db();
    create::create_card(card, &mut conn, &state.app_dir).map_err(|e| {
        log::error!("create_card failed: {e}");
        e.to_string()
    })
}

/// The phone's file picker hands the webview bytes rather than a path the backend can copy,
/// so the card and page editors send the raw bytes here. The extension is read from the bytes
/// since a picked content URI carries no reliable name, then the file lands in its media folder
/// as a stored relative path the normal save keeps as is.
/// The bytes arrive as the raw request body and the kind as a header, since a JSON number array is several times larger
#[tauri::command]
pub fn save_media_bytes(request: tauri::ipc::Request<'_>, state: tauri::State<AppState>) -> Result<String, String> {
    let tauri::ipc::InvokeBody::Raw(data) = request.body() else {
        return Err("media must be sent as raw bytes".into());
    };
    let kind = request.headers().get("kind").and_then(|v| v.to_str().ok()).unwrap_or("");
    store_media(data, kind, &state.app_dir)
}

// Writes media bytes into the folder for their kind and returns the stored relative path
fn store_media(data: &[u8], kind: &str, app_dir: &std::path::Path) -> Result<String, String> {
    let (subdir, ext) = match kind {
        "image" => ("cards/images", sniff_image_ext(data).ok_or("Toast can't read that picture's format.")?),
        "audio" => ("cards/audio", sniff_audio_ext(data)),
        "page-image" => ("pages/images", sniff_image_ext(data).ok_or("Toast can't read that picture's format.")?),
        "page-audio" => ("pages/audio", sniff_audio_ext(data)),
        #[cfg(mobile)]
        "page-video" => ("pages/images", sniff_video_ext(data)),
        other => return Err(format!("unknown media kind: {other}")),
    };
    let dir = app_dir.join(subdir);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let filename = format!("{}.{ext}", uuid::Uuid::new_v4());
    std::fs::write(dir.join(&filename), data).map_err(|e| e.to_string())?;
    Ok(format!("{subdir}/{filename}"))
}

fn sniff_image_ext(b: &[u8]) -> Option<&'static str> {
    if b.starts_with(&[0x89, b'P', b'N', b'G']) {
        Some("png")
    } else if b.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("jpg")
    } else if b.starts_with(b"GIF8") {
        Some("gif")
    } else if b.len() >= 12 && &b[0..4] == b"RIFF" && &b[8..12] == b"WEBP" {
        Some("webp")
    } else {
        None
    }
}

#[cfg(mobile)]
fn sniff_video_ext(b: &[u8]) -> &'static str {
    if b.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        "webm"
    } else if b.len() >= 12 && &b[4..8] == b"ftyp" && &b[8..12] == b"qt  " {
        "mov"
    } else {
        "mp4"
    }
}

fn sniff_audio_ext(b: &[u8]) -> &'static str {
    if b.len() >= 12 && &b[0..4] == b"RIFF" && &b[8..12] == b"WAVE" {
        "wav"
    } else if b.starts_with(b"OggS") {
        "ogg"
    } else if b.starts_with(b"ID3") || (b.len() >= 2 && b[0] == 0xFF && (b[1] & 0xE0) == 0xE0) {
        "mp3"
    } else if b.len() >= 8 && &b[4..8] == b"ftyp" {
        "m4a"
    } else {
        "mp3"
    }
}

#[tauri::command]
pub fn get_cards(deck_id: i64, state: tauri::State<AppState>) -> Result<Vec<Card>, String> {
    let mut conn = state.db();
    read::get_cards(deck_id, &mut conn).map_err(|e| e.to_string())
}

// Returns the updated card, media paths are regenerated server-side
#[tauri::command]
pub fn update_card(card: Card, state: tauri::State<AppState>) -> Result<Card, String> {
    let conn = state.db();
    let id = card.id;
    update::update_card(card, &conn, &state.app_dir).map_err(|e| e.to_string())?;
    read::get_card(id, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn add_card_media(card_id: i64, media: crate::app_utils::card_media::CardMedia, state: tauri::State<AppState>) -> Result<Card, String> {
    let conn = state.db();
    update::add_card_media(card_id, media, &conn, &state.app_dir).map_err(|e| e.to_string())?;
    read::get_card(card_id, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn delete_card(id: i64, state: tauri::State<AppState>) -> Result<(), String> {
    let conn = state.db();
    delete::delete_card(id, &conn, &state.app_dir).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn set_all_show_similar(
    group_id: i64,
    show_similar: bool,
    state: tauri::State<AppState>,
) -> Result<(), String> {
    let conn = state.db();
    update::set_all_show_similar(group_id, show_similar, &conn).map_err(|e| e.to_string())
}

// Both return the updated card, since the new sequence is derived server-side and
// prioritize_card's fill_group may also have made the card due
#[tauri::command]
pub fn mark_for_review(card_id: i64, state: tauri::State<AppState>) -> Result<Card, String> {
    let conn = state.db();
    scheduling::mark_for_review(card_id, &conn).map_err(|e| e.to_string())?;
    read::get_card(card_id, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn prioritize_card(card_id: i64, state: tauri::State<AppState>) -> Result<Card, String> {
    let conn = state.db();
    scheduling::prioritize_card(card_id, &conn).map_err(|e| e.to_string())?;
    read::get_card(card_id, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn set_card_paused(
    card_id: i64,
    paused: bool,
    state: tauri::State<AppState>,
) -> Result<(), String> {
    let conn = state.db();
    update::set_card_paused(card_id, paused, &conn).map_err(|e| e.to_string())
}

/// Swapping a card out mid-session frees its slot so the queue refills from the same track,
/// and returns what changed so it can be taken back
#[tauri::command]
pub fn swap_card(card_id: i64, state: tauri::State<AppState>) -> Result<SwapUndo, String> {
    let mut conn = state.db();
    update::swap_card(card_id, &mut conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn undo_swap(undo: SwapUndo, state: tauri::State<AppState>) -> Result<(), String> {
    let mut conn = state.db();
    update::undo_swap(&undo, &mut conn).map_err(|e| {
        log::error!("undo_swap(id={}) failed: {e}", undo.card_id);
        e.to_string()
    })
}

/// Fetch one card for a group session, due cards first and then cram cards once no due
/// cards remain
#[tauri::command]
pub fn get_next_due_card(
    group_id: i64,
    exclude_id: Option<i64>,
    state: tauri::State<AppState>,
) -> Result<Option<Card>, String> {
    let conn = state.db();
    // A skipped deck keeps its queue but can't be studied today
    if scheduling::is_skipped(group_id, &conn) {
        return Ok(None);
    }
    read::next_session_card(&conn, group_id, exclude_id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn count_due_items(
    group_id: i64,
    state: tauri::State<AppState>,
) -> Result<(i64, i64, i64), String> {
    let conn = state.db();
    scheduling::count_due_items(&group_id, &conn).map_err(|e| e.to_string())
}

/// Grade a cram card, which never touches tier, ease or sequence
#[tauri::command]
pub fn grade_cram(card_id: i64, keep: bool, state: tauri::State<AppState>) -> Result<RatingUndo, String> {
    let conn = state.db();
    scheduling::grade_cram(card_id, keep, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn grade_item(item_id: i64, grade: u8, state: tauri::State<AppState>) -> Result<RatingUndo, String> {
    let mut conn = state.db();
    scheduling::grade_item(item_id, grade, &mut conn).map_err(|e| {
        log::error!("grade_item(id={item_id}) failed: {e}");
        e.to_string()
    })
}

#[tauri::command]
pub fn undo_rating(undo: RatingUndo, state: tauri::State<AppState>) -> Result<(), String> {
    let mut conn = state.db();
    scheduling::undo_rating(&undo, &mut conn).map_err(|e| {
        log::error!("undo_rating(id={}) failed: {e}", undo.card_id);
        e.to_string()
    })
}

#[tauri::command]
pub fn get_card_grade_log(
    card_id: i64,
    state: tauri::State<AppState>,
) -> Result<Vec<CardGradeLog>, String> {
    let conn = state.db();
    read::get_card_grade_log(card_id, &conn).map_err(|e| e.to_string())
}

/// Whether a card's recent graduated reviews are an unbroken run of failures, which turns the
/// session's Swap control into Swap Leech
#[tauri::command]
pub fn is_card_leech(card_id: i64, state: tauri::State<AppState>) -> Result<bool, String> {
    let conn = state.db();
    read::is_card_leech(card_id, &conn).map_err(|e| e.to_string())
}

/// Returns the whole deck fresh from the DB, since refills can change cards beyond the picked ones
#[tauri::command]
pub fn bulk_card_action(ids: Vec<i64>, action: String, state: tauri::State<AppState>) -> Result<Vec<Card>, String> {
    let conn = state.db();
    let Some(&first) = ids.first() else { return Ok(Vec::new()) };
    // Read before the action, since a delete removes the card the deck is found through
    let deck_id: i64 = conn
        .query_row("SELECT group_id FROM card WHERE id = ?1", [first], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    let mut files = Vec::new();
    let mut run = || -> rusqlite::Result<()> {
        match action.as_str() {
            "delete" => delete::delete_cards(&ids, &conn).map(|f| files = f),
            "due" => scheduling::mark_many_for_review(&ids, &conn),
            "priority" => scheduling::prioritize_many(&ids, &conn),
            "pause" | "unpause" => scheduling::set_many_paused(&ids, action == "pause", &conn),
            "similar_on" | "similar_off" => {
                let mut stamp = conn.prepare_cached("UPDATE card SET show_similar = ?1 WHERE id = ?2")?;
                ids.iter()
                    .try_for_each(|&id| stamp.execute(rusqlite::params![action == "similar_on", id]).map(|_| ()))
            }
            "reset" => {
                let mut tier = conn.prepare_cached("SELECT tier FROM card WHERE id = ?1")?;
                let all_review = ids.iter().try_fold(true, |ok, &id| {
                    tier.query_row([id], |r| r.get::<_, i64>(0)).map(|tier| ok && tier > 0)
                })?;
                if !all_review {
                    return Err(rusqlite::Error::InvalidParameterName("only review cards can be reset".into()));
                }
                scheduling::reset_many(&ids, &conn)
            }
            _ => Err(rusqlite::Error::InvalidParameterName(format!("unknown action {action}"))),
        }
    };
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    run().map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    for path in files {
        crate::app_utils::card_media::delete_card_media_file(&state.app_dir, &path);
    }
    read::get_cards(deck_id, &conn).map_err(|e| e.to_string())
}

/// Soft-reset one card to a fresh tier 1, clearing its grade history and returning the DB-fresh
/// card so the editor and table update in step
#[tauri::command]
pub fn reset_card(card_id: i64, state: tauri::State<AppState>) -> Result<Card, String> {
    let conn = state.db();
    scheduling::reset_card(card_id, &conn).map_err(|e| e.to_string())
}

/// The ids of every leech card in a deck, feeding the deck's leech filter
#[tauri::command]
pub fn get_deck_leech_ids(deck_id: i64, state: tauri::State<AppState>) -> Result<Vec<i64>, String> {
    let conn = state.db();
    read::get_deck_leech_ids(deck_id, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_card_last_seen_dates(
    deck_id: i64,
    state: tauri::State<AppState>,
) -> Result<Vec<(i64, String)>, String> {
    let conn = state.db();
    read::get_card_last_seen_dates(deck_id, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_card_review_stats(
    deck_id: i64,
    state: tauri::State<AppState>,
) -> Result<Vec<(i64, f64, i64)>, String> {
    let conn = state.db();
    read::get_card_review_stats(deck_id, &conn).map_err(|e| e.to_string())
}

#[cfg(mobile)]
#[tauri::command]
pub fn save_media_b64(data: String, kind: String, state: tauri::State<AppState>) -> Result<String, String> {
    use base64::Engine as _;
    let bytes = base64::engine::general_purpose::STANDARD.decode(data).map_err(|e| e.to_string())?;
    store_media(&bytes, &kind, &state.app_dir)
}
