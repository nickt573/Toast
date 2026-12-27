// Notebooks as SRS groups is deprecated, some backend support remains but the UI no longer
// exposes it

use rusqlite::Connection;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};
use tauri::Manager;

pub mod app_utils;
pub mod commands;
pub mod crud;
mod db;

pub struct AppState {
    pub conn: Mutex<Connection>,
    pub app_dir: PathBuf,
    /// False while the database couldn't be opened or upgraded, when conn holds nothing
    pub is_open: AtomicBool,
}

impl AppState {
    pub fn db(&self) -> MutexGuard<'_, Connection> {
        lock_db(&self.conn)
    }
}

/// A panic mid-command rolls its transaction back, so the connection stays usable afterwards
pub fn lock_db(conn: &Mutex<Connection>) -> MutexGuard<'_, Connection> {
    conn.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Whether the database is open, trying once more when it wasn't. Runs before every page load, so a page
/// draft is also saved when a phone ended only the page and the app itself never closed
#[tauri::command]
fn open_data(state: tauri::State<AppState>) -> bool {
    let mut conn = state.db();
    if !state.is_open.load(Ordering::Relaxed) {
        if let Ok(opened) = db::open_database(&state.app_dir) {
            *conn = opened;
            state.is_open.store(true, Ordering::Relaxed);
        }
    }
    let is_open = state.is_open.load(Ordering::Relaxed);
    if is_open {
        app_utils::page_draft::restore(&conn, &state.app_dir);
    }
    is_open
}

/// Turns a panicking command into a rejected call, since an unwind into the webview ends the app
fn guard_commands<R: tauri::Runtime>(
    handler: impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static,
) -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static {
    move |invoke| {
        let resolver = invoke.resolver.clone();
        catch_unwind(AssertUnwindSafe(|| handler(invoke))).unwrap_or_else(|_| {
            resolver.reject("Toast hit an internal error.");
            true
        })
    }
}

/// The same guard for a command run off the main thread, where a panic would leave the call waiting forever
pub fn guard<T>(work: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    catch_unwind(AssertUnwindSafe(work)).unwrap_or_else(|_| Err("Toast hit an internal error.".into()))
}

/// Panics go to the log file, which is the only place a release build can show them
fn log_panics() {
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        log::error!("panic: {info}");
        default(info);
    }));
}

// The release app's identity, which a dev build must never take on
#[cfg(debug_assertions)]
const RELEASE_ID: &str = "com.toast.app";

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    log_panics();
    let context = tauri::generate_context!();

    // Android shares the identifier but installs debug builds under their own id, checked below
    #[cfg(all(debug_assertions, not(target_os = "android")))]
    if context.config().identifier == RELEASE_ID {
        eprintln!("This dev build has the release identifier {RELEASE_ID}, so it would open the release app's data. Use npm run app, npm run ios or npm run android.");
        std::process::exit(1);
    }

    // reqwest's rustls panics on mobile without a process-wide provider
    #[cfg(mobile)]
    let _ = rustls::crypto::ring::default_provider().install_default();

    let builder = tauri::Builder::default()
        .plugin(
            tauri_plugin_log::Builder::default()
                .level(log::LevelFilter::Info)
                .targets([tauri_plugin_log::Target::new(
                    tauri_plugin_log::TargetKind::LogDir {
                        file_name: Some("Toast".to_string()),
                    },
                )])
                .build(),
        )
        .plugin(tauri_plugin_dialog::init());

    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init());

    builder
        .setup(|app| {
            let app_dir = app
                .path()
                .app_data_dir()
                .expect("failed to get app data dir");

            #[cfg(debug_assertions)]
            if app_dir.components().any(|c| c.as_os_str() == RELEASE_ID) {
                eprintln!("This dev build would open the release app's data at {}; refusing.", app_dir.display());
                std::process::exit(1);
            }

            std::fs::create_dir_all(&app_dir).expect("failed to create app dir");

            // Android's default temp dir is not writable by apps
            #[cfg(target_os = "android")]
            if let Ok(cache) = app.path().app_cache_dir() {
                let tmp = cache.join("tmp");
                if std::fs::create_dir_all(&tmp).is_ok() {
                    std::env::set_var("TMPDIR", &tmp);
                }
            }

            app_utils::togo::recover_interrupted_swap(&app_dir);
            app_utils::togo::sweep_stale_temp();

            // A failed open still shows a window, which explains it and can try again
            let opened = db::open_database(&app_dir);
            let is_open = opened.is_ok();
            let conn = match opened {
                Ok(conn) => conn,
                Err(_) => rusqlite::Connection::open_in_memory()?,
            };

            log::info!("App started, db at {}", app_dir.display());

            app.manage(AppState {
                conn: Mutex::new(conn),
                is_open: AtomicBool::new(is_open),
                app_dir: app_dir,
            });

            if let Some(window) = app.get_webview_window("main") {
                app_utils::media_permissions::allow_media_permissions(&window);
            }

            Ok(())
        })
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(guard_commands(tauri::generate_handler![
            #[cfg(all(debug_assertions, target_os = "macos"))]
            app_utils::look::look_input,
            #[cfg(all(debug_assertions, target_os = "macos"))]
            app_utils::look::look_snapshot,
            commands::plans::create_plan,
            commands::plans::get_plans,
            commands::plans::get_plan_summaries,
            commands::plans::update_plan,
            commands::plans::set_plan_disabled,
            commands::plans::delete_plan,
            commands::plans::merge_plans,
            commands::plans::copy_plan,
            commands::todos::create_todo,
            commands::todos::get_todos,
            commands::todos::update_todo,
            commands::todos::set_todo_skipped,
            commands::todos::delete_todo,
            commands::todos::set_todo_position,
            commands::todos::get_todo_resources,
            commands::todos::set_todo_resources,
            commands::todos::get_todo_groups,
            commands::todos::set_todo_groups,
            commands::todos::complete_todo,
            commands::todos::uncomplete_todo,
            commands::todos::log_free_todo,
            commands::groups::get_groups,
            commands::groups::get_card_layout,
            commands::groups::set_card_layout,
            commands::groups::get_unassigned_groups,
            commands::groups::create_deck,
            commands::groups::merge_decks,
            commands::groups::duplicate_deck,
            commands::groups::get_decks,
            commands::groups::get_deck_card_counts,
            commands::groups::get_deck_srs_summaries,
            commands::groups::update_deck,
            commands::groups::delete_deck,
            commands::groups::create_notebook,
            commands::groups::merge_notebooks,
            commands::groups::duplicate_notebook,
            commands::groups::get_notebooks,
            commands::groups::get_notebook_page_counts,
            commands::groups::update_notebook,
            commands::groups::delete_notebook,
            commands::cards::create_card,
            commands::cards::save_media_bytes,
            commands::cards::add_card_media,
            #[cfg(mobile)]
            commands::cards::save_media_b64,
            commands::cards::get_cards,
            commands::cards::update_card,
            commands::cards::delete_card,
            commands::cards::set_all_show_similar,
            commands::cards::mark_for_review,
            commands::cards::prioritize_card,
            commands::cards::set_card_paused,
            commands::cards::swap_card,
            commands::cards::undo_swap,
            commands::cards::get_next_due_card,
            commands::cards::count_due_items,
            commands::cards::grade_item,
            commands::cards::grade_cram,
            commands::cards::undo_rating,
            commands::cards::get_card_grade_log,
            commands::cards::is_card_leech,
            commands::cards::get_deck_leech_ids,
            commands::cards::reset_card,
            commands::cards::bulk_card_action,
            commands::cards::get_card_last_seen_dates,
            commands::cards::get_card_review_stats,
            #[cfg(mobile)]
            app_utils::keep_awake::keep_awake,
            commands::pages::create_page,
            commands::pages::get_pages,
            commands::pages::update_page,
            commands::pages::save_page_draft,
            commands::pages::clear_page_draft,
            commands::pages::delete_page,
            commands::pages::read_audio_b64,
            commands::pages::export_page_audio,
            commands::srs::add_group_to_plan,
            commands::srs::remove_group_from_plan,
            commands::srs::get_plan_srs_groups,
            commands::srs::get_scheduler,
            commands::srs::update_scheduler,
            commands::srs::preview_scheduler,
            commands::srs::pause_all,
            commands::srs::unpause_all,
            commands::srs::is_all_paused,
            commands::srs::skip_deck,
            commands::srs::unskip_deck,
            commands::srs::clamp_group,
            commands::srs::max_clamp_group,
            commands::srs::advance_group,
            commands::srs::clear_cram,
            commands::srs::add_group_time,
            commands::srs::get_studied_today,
            commands::srs::get_group_time_today,
            commands::srs::update_date,
            commands::srs::get_current_date,
            commands::srs::is_day_stale,
            commands::srs::pending_rollover_days,
            commands::srs::is_first_launch,
            commands::resources::create_resource,
            commands::resources::get_resources,
            commands::resources::update_resource,
            commands::resources::delete_resource,
            commands::stats::get_plan_streak,
            commands::stats::get_group_stats,
            commands::stats::get_todo_stats,
            commands::stats::delete_group_stat,
            commands::stats::delete_group_stats,
            commands::stats::delete_todo_stat,
            commands::stats::update_todo_stat,
            commands::stats::bulk_delete_todo_stats,
            commands::stats::bulk_update_todo_stats,
            commands::stats::set_todo_stat_group_page,
            commands::stats::get_deleted_plan_ids,
            commands::stats::delete_deleted_plan_stats,
            commands::categories::get_plan_categories,
            commands::categories::create_category,
            commands::categories::rename_categories,
            commands::categories::set_category_color,
            commands::categories::get_category_usage,
            commands::categories::delete_category,
            commands::categories::get_deck_categories,
            commands::categories::set_deck_category,
            commands::categories::import_deck_categories,
            commands::units::get_units,
            commands::units::create_unit,
            commands::units::add_variant,
            commands::units::rename_variant,
            commands::units::set_main_variant,
            commands::units::merge_units,
            commands::units::delete_variant,
            commands::units::delete_unit,
            commands::similar::get_similar_cards,
            commands::import::peek_anki_fields,
            commands::import::import_anki_deck,
            commands::import::peek_text_fields,
            commands::import::import_text_deck,
            commands::import::cleanup_orphaned_media,
            commands::togo::get_togo_config,
            commands::togo::set_close_behavior,
            commands::togo::label_recent_pull,
            commands::togo::forget_recent_pull,
            commands::togo::slot_exists,
            commands::togo::push_package,
            commands::togo::pull_package,
            commands::togo::restore_before_pull,
            commands::togo::forget_failed_push,
            open_data,
        ]))
        .run(context)
        .expect("error while running tauri application");
}

#[cfg(test)]
mod guard_tests {
    use super::*;

    #[test]
    fn a_panic_becomes_an_error_and_the_database_still_opens() {
        assert_eq!(guard(|| Ok(1)), Ok(1));
        let conn = Mutex::new(Connection::open_in_memory().unwrap());
        let failed: Result<(), String> = guard(|| {
            let _held = lock_db(&conn);
            panic!("test");
        });
        assert_eq!(failed, Err("Toast hit an internal error.".into()));
        assert_eq!(lock_db(&conn).query_row("SELECT 1", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
    }
}
