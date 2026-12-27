use crate::crud::*;
use crate::AppState;

#[tauri::command]
pub fn add_group_to_plan(
    group_id: i64,
    plan_id: i64,
    scheduler: NewScheduler,
    category: i64,
    state: tauri::State<AppState>,
) -> Result<Scheduler, String> {
    let mut conn = state.db();
    categories::set_deck_category(plan_id, &categories::deck_key(group_id), category, &conn).map_err(|e| e.to_string())?;
    create::add_group_to_plan(group_id, plan_id, scheduler, &mut conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn remove_group_from_plan(
    group_id: i64,
    state: tauri::State<AppState>,
) -> Result<(), String> {
    let mut conn = state.db();
    delete::remove_group_from_plan(group_id, &mut conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_plan_srs_groups(
    plan_id: i64,
    state: tauri::State<AppState>,
) -> Result<Vec<(Group, Scheduler)>, String> {
    let conn = state.db();
    read::get_plan_srs_groups(plan_id, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_scheduler(group_id: i64, state: tauri::State<AppState>) -> Result<Scheduler, String> {
    let conn = state.db();
    read::get_scheduler(group_id, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn update_scheduler(scheduler: Scheduler, plan_id: i64, category: i64, state: tauri::State<AppState>) -> Result<(), String> {
    let conn = state.db();
    categories::set_deck_category(plan_id, &categories::deck_key(scheduler.group_id), category, &conn).map_err(|e| e.to_string())?;
    scheduling::update_scheduler(scheduler, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn preview_scheduler(scheduler: Scheduler, state: tauri::State<AppState>) -> Result<((i64, i64), (i64, i64)), String> {
    let conn = state.db();
    scheduling::preview_scheduler(scheduler, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn pause_all(group_id: i64, state: tauri::State<AppState>) -> Result<(), String> {
    let conn = state.db();
    scheduling::pause_all(group_id, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn unpause_all(group_id: i64, state: tauri::State<AppState>) -> Result<(), String> {
    let conn = state.db();
    scheduling::unpause_all(group_id, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn skip_deck(group_id: i64, days: Option<i64>, state: tauri::State<AppState>) -> Result<(), String> {
    let conn = state.db();
    scheduling::skip_deck(group_id, days, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn unskip_deck(group_id: i64, state: tauri::State<AppState>) -> Result<(), String> {
    let conn = state.db();
    scheduling::unskip_deck(group_id, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn is_all_paused(group_id: i64, state: tauri::State<AppState>) -> Result<bool, String> {
    let conn = state.db();
    scheduling::is_all_paused(group_id, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn clamp_group(group_id: i64, state: tauri::State<AppState>) -> Result<(), String> {
    let conn = state.db();
    scheduling::clamp_group(group_id, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn max_clamp_group(group_id: i64, state: tauri::State<AppState>) -> Result<(), String> {
    let conn = state.db();
    scheduling::max_clamp_group(group_id, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn clear_cram(group_id: i64, state: tauri::State<AppState>) -> Result<(), String> {
    let conn = state.db();
    scheduling::clear_cram(group_id, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn advance_group(group_id: i64, state: tauri::State<AppState>) -> Result<(), String> {
    let conn = state.db();
    scheduling::advance_group(group_id, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn add_group_time(
    group_id: i64,
    minutes: f64,
    state: tauri::State<AppState>,
) -> Result<(), String> {
    let conn = state.db();
    scheduling::add_group_time(group_id, minutes, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_studied_today(group_id: i64, state: tauri::State<AppState>) -> Result<(i64, i64, f64), String> {
    let conn = state.db();
    scheduling::get_studied_with_time(group_id, &conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_group_time_today(group_id: i64, state: tauri::State<AppState>) -> Result<f64, String> {
    let conn = state.db();
    scheduling::get_group_time_today(group_id, &conn).map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn update_date(until: Option<String>, state: tauri::State<AppState>) -> Result<u32, String> {
    crate::guard(|| {
        let until = parse_until(until)?;
        let conn = state.db();
        scheduling::update_date_until(&conn, until).map_err(|e| {
            log::error!("update_date failed: {e}");
            e.to_string()
        })
    })
}

#[tauri::command]
pub fn get_current_date(state: tauri::State<AppState>) -> Result<String, String> {
    let conn = state.db();
    scheduling::get_date(&conn).map_err(|e| e.to_string())
}

// Meaningful only before update_date runs, which inserts the app_date row
#[tauri::command]
pub fn is_first_launch(state: tauri::State<AppState>) -> Result<bool, String> {
    let conn = state.db();
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM app_date", [], |row| row.get(0))
        .map_err(|e| e.to_string())?;
    Ok(count == 0)
}

#[tauri::command(async)]
pub fn is_day_stale(state: tauri::State<AppState>) -> Result<bool, String> {
    let conn = state.db();
    let days = scheduling::pending_rollover_days(&conn, None).map_err(|e| e.to_string())?;
    Ok(days > 0)
}

// How many days a refresh would move the stored date forward
#[tauri::command]
pub fn pending_rollover_days(until: Option<String>, state: tauri::State<AppState>) -> Result<i64, String> {
    let until = parse_until(until)?;
    let conn = state.db();
    scheduling::pending_rollover_days(&conn, until).map_err(|e| e.to_string())
}

/// The last day the frontend's refresh hour has fully reached, sent as YYYY-MM-DD
fn parse_until(until: Option<String>) -> Result<Option<chrono::NaiveDate>, String> {
    until
        .map(|d| chrono::NaiveDate::parse_from_str(&d, "%Y-%m-%d").map_err(|e| e.to_string()))
        .transpose()
}
