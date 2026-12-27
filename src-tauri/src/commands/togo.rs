use crate::app_utils::togo::{self, CloseBehavior, Progress, SlotInfo, ToGoConfig};
use crate::AppState;
use tauri::Emitter;

/// Canonical lowercase-hyphenated UUIDv4, matching what the Worker accepts
fn valid_id(id: &str) -> Result<String, String> {
    uuid::Uuid::parse_str(id.trim())
        .ok()
        .filter(|u| u.get_version_num() == 4)
        .map(|u| u.to_string())
        .ok_or_else(|| "That doesn't look like a Toast to Go ID.".to_string())
}

#[tauri::command]
pub fn get_togo_config(state: tauri::State<AppState>) -> Result<ToGoConfig, String> {
    togo::load_config(&state.app_dir)
}

#[tauri::command]
pub fn set_close_behavior(
    behavior: CloseBehavior,
    state: tauri::State<AppState>,
) -> Result<ToGoConfig, String> {
    let mut cfg = togo::load_config(&state.app_dir)?;
    cfg.close_behavior = behavior;
    togo::save_config(&state.app_dir, &cfg)?;
    Ok(cfg)
}

#[tauri::command]
pub fn label_recent_pull(
    id: String,
    label: Option<String>,
    state: tauri::State<AppState>,
) -> Result<ToGoConfig, String> {
    let mut cfg = togo::load_config(&state.app_dir)?;
    if let Some(entry) = cfg.recent_pulls.iter_mut().find(|r| r.id == id) {
        entry.label = label.filter(|l| !l.trim().is_empty());
    }
    togo::save_config(&state.app_dir, &cfg)?;
    Ok(cfg)
}

#[tauri::command]
pub fn forget_recent_pull(id: String, state: tauri::State<AppState>) -> Result<ToGoConfig, String> {
    let mut cfg = togo::load_config(&state.app_dir)?;
    cfg.recent_pulls.retain(|r| r.id != id);
    togo::save_config(&state.app_dir, &cfg)?;
    Ok(cfg)
}

#[tauri::command]
pub async fn slot_exists(id: String) -> Result<Option<SlotInfo>, String> {
    let id = valid_id(&id)?;
    togo::slot_info(&id).await
}

/// Overwrites this machine's slot, returning the push time, and force skips the cooldown
/// since push-on-close must never be silently dropped
#[tauri::command]
pub async fn push_package(
    force: Option<bool>,
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<String, String> {
    let app_dir = state.app_dir.clone();
    let cfg = togo::load_config(&app_dir)?;

    let cooldown = togo::push_cooldown();
    if cooldown > 0 && force != Some(true) {
        return Err(format!("You just pushed. Try again in {cooldown}s."));
    }

    // Noted before it starts, since closing the app midway leaves nothing running to note it after
    if force == Some(true) {
        let mut cfg = cfg.clone();
        cfg.close_push_failed = Some(chrono::Local::now().to_rfc3339());
        togo::save_config(&app_dir, &cfg)?;
    }

    let emit = |p: Progress| {
        let _ = app.emit("togo-progress", p);
    };
    togo::push(&app_dir, &state.conn, &cfg.instance_id, &emit).await?;

    togo::mark_pushed();
    let now = chrono::Local::now().to_rfc3339();
    let mut cfg = togo::load_config(&app_dir)?;
    cfg.last_push = Some(now.clone());
    cfg.close_push_failed = None;
    togo::save_config(&app_dir, &cfg)?;
    Ok(now)
}

/// Replaces all local data with the slot at that id, destructively
#[tauri::command]
pub async fn pull_package(
    id: String,
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let id = valid_id(&id)?;
    let app_dir = state.app_dir.clone();

    let emit = |p: Progress| {
        let _ = app.emit("togo-progress", p);
    };
    togo::pull(&app_dir, &state.conn, &id, &emit).await?;

    // The pull already succeeded, failing to record it must not fail it
    if let Err(e) = togo::load_config(&app_dir).and_then(|mut cfg| {
        togo::record_pull(&mut cfg, &id);
        cfg.close_push_failed = None;
        togo::save_config(&app_dir, &cfg)
    }) {
        log::error!("pull succeeded but couldn't be recorded: {e}");
    }
    Ok(())
}

/// Puts back the data the last pull replaced
#[tauri::command]
pub fn restore_before_pull(state: tauri::State<AppState>) -> Result<(), String> {
    let mut conn = state.db();
    togo::restore_backup(&state.app_dir, &mut conn)
}

/// The push that failed on close was answered for, so the next launch doesn't ask again
#[tauri::command]
pub fn forget_failed_push(state: tauri::State<AppState>) -> Result<(), String> {
    let mut cfg = togo::load_config(&state.app_dir)?;
    cfg.close_push_failed = None;
    togo::save_config(&state.app_dir, &cfg)
}
