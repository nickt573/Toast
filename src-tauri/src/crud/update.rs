use crate::app_utils::card_media::{delete_card_media_file, media_json, parse_media, require_a_side, store_media};
use crate::app_utils::import_anki::merge_edited_html;
use crate::app_utils::{delete_img::*, manage_img::*};
use crate::crud::{categories, models::*, scheduling::*};
use chrono::Datelike;
use rusqlite::{Connection, OptionalExtension, Result};
use std::path::Path;

/// The page tagged for a group when a todo is logged, if any. Pairs are (group_id, page_id)
/// and only notebook links a page was chosen for appear
fn page_for(pairs: &[(i64, i64)], group_id: i64) -> Option<i64> {
    pairs.iter().find(|(g, _)| *g == group_id).map(|(_, p)| *p)
}

/// Snapshot a resource's full info into a todo_stats log row, kept after the resource is
/// deleted while live values override it through COALESCE in the read query
fn insert_stat_resource(stat_id: i64, resource_id: i64, conn: &Connection) -> Result<()> {
    let snap: (String, Option<String>, Option<String>, Option<String>) = conn
        .query_row(
            "SELECT name, url, \"type\", notes FROM resource WHERE id = ?1",
            [resource_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap_or_default();
    conn.execute(
        "INSERT INTO todo_stat_resource (stat_id, resource_id, origin_resource_id, resource_name, resource_url, resource_type, resource_notes) VALUES (?1, ?2, ?2, ?3, ?4, ?5, ?6)",
        rusqlite::params![stat_id, resource_id, snap.0, snap.1, snap.2, snap.3],
    )?;
    Ok(())
}


pub fn set_plan_disabled(id: i64, disabled: bool, conn: &Connection) -> Result<()> {
    conn.execute(
        "UPDATE plan SET is_disabled = ?1 WHERE id = ?2",
        rusqlite::params![disabled, id],
    )?;
    Ok(())
}

pub fn update_plan(id: i64, name: String, conn: &Connection) -> Result<()> {
    conn.execute(
        "UPDATE plan SET name = ?1 WHERE id = ?2",
        rusqlite::params![name, id],
    )?;
    conn.execute(
        "UPDATE group_stats SET plan_name = ?1 WHERE plan_id = ?2",
        rusqlite::params![name, id],
    )?;
    conn.execute(
        "UPDATE todo_stats SET plan_name = ?1 WHERE plan_id = ?2",
        rusqlite::params![name, id],
    )?;
    Ok(())
}

pub fn update_todo(todo: Todo, conn: &Connection) -> Result<()> {
    let plan_id: i64 = conn.query_row("SELECT plan_id FROM todo WHERE id = ?1", [todo.id], |r| r.get(0))?;
    categories::check_mask(plan_id, todo.category, conn)?;
    // Recalculate is_disabled based on today's weekday
    let date_str = get_date(conn)?;
    let today = chrono::NaiveDate::parse_from_str(&date_str, "%Y-%m-%d")
        .map_err(|e| rusqlite::Error::InvalidParameterName(e.to_string()))?
        .weekday()
        .num_days_from_sunday();
    let today_bit = 1i64 << today;

    // Changing the frequency drops the skip, so disabling and re-enabling a day starts it
    // fresh instead of coming back still skipped
    let (old_frequency, old_skipped, plan_id): (i64, bool, i64) = conn.query_row(
        "SELECT frequency, is_skipped, plan_id FROM todo WHERE id = ?1",
        [todo.id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    // A unit deleted while the todo was open for editing just comes off it
    let variant_id = match todo.variant_id {
        Some(id) if !variant_exists(id, conn)? => None,
        other => other,
    };
    check_variant_plan(plan_id, variant_id, conn)?;
    let is_skipped = old_skipped && old_frequency == todo.frequency;
    let is_disabled = (todo.frequency & today_bit) == 0 || is_skipped;

    conn.execute(
        r#"
        UPDATE todo
        SET text = ?1, frequency = ?2, category = ?3, is_done = ?4, is_disabled = ?5, is_skipped = ?6,
            variant_id = ?7
        WHERE id = ?8
        "#,
        rusqlite::params![
            todo.text,
            todo.frequency,
            todo.category,
            todo.is_done,
            is_disabled,
            is_skipped,
            variant_id,
            todo.id
        ],
    )?;
    Ok(())
}

pub fn set_todo_skipped(todo_id: i64, skipped: bool, conn: &Connection) -> Result<()> {
    let date_str = get_date(conn)?;
    let today = chrono::NaiveDate::parse_from_str(&date_str, "%Y-%m-%d")
        .map_err(|e| rusqlite::Error::InvalidParameterName(e.to_string()))?
        .weekday()
        .num_days_from_sunday();
    let today_bit = 1i64 << today;

    conn.execute(
        "UPDATE todo SET is_skipped = ?1, is_disabled = ((frequency & ?2) = 0) OR ?1 WHERE id = ?3",
        rusqlite::params![skipped, today_bit, todo_id],
    )?;
    Ok(())
}

/// Sets a todo's manual order, keeping todos contiguous within the plan
/// by pulling the todo out, compacting the gap, then reinserting and shifting later ones up
pub fn set_todo_position(todo_id: i64, position: i64, conn: &mut Connection) -> Result<()> {
    let tx = conn.transaction()?;
    place_todo(todo_id, position, &tx)?;
    tx.commit()
}

pub fn place_todo(todo_id: i64, position: i64, tx: &Connection) -> Result<()> {
    let (plan_id, old_pos): (i64, Option<i64>) = tx.query_row(
        "SELECT plan_id, position FROM todo WHERE id = ?1",
        [todo_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;

    if let Some(old) = old_pos {
        tx.execute(
            "UPDATE todo SET position = position - 1 WHERE plan_id = ?1 AND position > ?2",
            rusqlite::params![plan_id, old],
        )?;
    }

    let numbered: i64 = tx.query_row(
        "SELECT COUNT(*) FROM todo WHERE plan_id = ?1 AND position IS NOT NULL AND id != ?2",
        rusqlite::params![plan_id, todo_id],
        |row| row.get(0),
    )?;
    let new_pos = position.clamp(1, numbered + 1);
    tx.execute(
        "UPDATE todo SET position = position + 1 WHERE plan_id = ?1 AND position >= ?2 AND id != ?3",
        rusqlite::params![plan_id, new_pos, todo_id],
    )?;

    tx.execute(
        "UPDATE todo SET position = ?1 WHERE id = ?2",
        rusqlite::params![new_pos, todo_id],
    )?;
    Ok(())
}

pub fn set_card_layout(group_id: i64, layout: Option<String>, conn: &Connection) -> Result<()> {
    conn.execute(
        r#"UPDATE "group" SET card_layout = ?1 WHERE id = ?2"#,
        rusqlite::params![layout, group_id],
    )?;
    Ok(())
}

pub fn update_deck(deck: Group, conn: &Connection) -> Result<()> {
    conn.execute(
        r#"
        UPDATE "group"
        SET
            name = ?1
        WHERE id = ?2
        "#,
        rusqlite::params![deck.name, deck.id],
    )?;

    conn.execute(
        "UPDATE group_stats SET group_name = ?1 WHERE group_id = ?2",
        rusqlite::params![deck.name, deck.id],
    )?;

    conn.execute(
        "UPDATE todo_stat_group SET group_name = ?1 WHERE group_id = ?2",
        rusqlite::params![deck.name, deck.id],
    )?;

    Ok(())
}

pub fn update_card(card: Card, conn: &Connection, app_dir: &Path) -> Result<()> {
    let (is_uploaded, old_front, old_back, old_support): (bool, String, String, Option<String>) = conn.query_row(
        "SELECT is_uploaded, front, back, support FROM card WHERE id = ?1",
        [card.id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    )?;
    let (front, back, support) = if is_uploaded {
        let support = merge_edited_html(
            old_support.as_deref().unwrap_or(""),
            card.support.as_deref().unwrap_or(""),
        );
        (
            merge_edited_html(&old_front, &card.front),
            merge_edited_html(&old_back, &card.back),
            (!support.trim().is_empty()).then_some(support),
        )
    } else {
        (card.front.clone(), card.back.clone(), card.support.clone())
    };
    require_a_side(&front, &back, &card.media)?;

    let (old_paused, old_is_due, old_media): (bool, bool, String) = conn.query_row(
        "SELECT is_paused, is_due, media FROM card WHERE id = ?1",
        [card.id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;

    // Picked files are copied in, and files the card no longer lists are removed once the row is saved
    let media = store_media(&card.media, app_dir)?;
    let gone: Vec<String> = parse_media(&old_media)
        .into_iter()
        .filter(|old| !media.iter().any(|m| m.path == old.path))
        .map(|old| old.path)
        .collect();

    conn.execute(
        r#"
        UPDATE card SET
            group_id = ?1, front = ?2, back = ?3,
            show_similar = ?4, support = ?5,
            media = ?6, is_paused = ?7
        WHERE id = ?8
        "#,
        rusqlite::params![
            card.group_id,
            front,
            back,
            card.show_similar,
            support,
            media_json(&media),
            card.is_paused,
            card.id
        ],
    )?;
    for path in gone {
        delete_card_media_file(app_dir, &path);
    }

    if card.is_paused != old_paused {
        on_pause_changed(card.id, card.group_id, card.is_paused, old_is_due, conn)?;
    }

    Ok(())
}

/// Appends one media item to a card that isn't open in the editor, such as a recording finished after leaving it
pub fn add_card_media(card_id: i64, media: CardMedia, conn: &Connection, app_dir: &Path) -> Result<()> {
    let tx = conn.unchecked_transaction()?;
    let raw: String = tx.query_row("SELECT media FROM card WHERE id = ?1", [card_id], |r| r.get(0))?;
    let mut list = parse_media(&raw);
    for m in store_media(&[media], app_dir)? {
        if !list.iter().any(|x| x.path == m.path) {
            list.push(m);
        }
    }
    tx.execute("UPDATE card SET media = ?1 WHERE id = ?2", rusqlite::params![media_json(&list), card_id])?;
    tx.commit()
}

/// Flips one card's pause without touching the rest of it, which update_card would, and
/// on_pause_changed refills the queue so something eligible takes a freed slot
pub fn set_card_paused(card_id: i64, paused: bool, conn: &Connection) -> Result<()> {
    let (group_id, was_paused, was_due): (i64, bool, bool) = conn.query_row(
        "SELECT group_id, is_paused, is_due FROM card WHERE id = ?1",
        [card_id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    if was_paused == paused {
        return Ok(());
    }
    conn.execute(
        "UPDATE card SET is_paused = ?1 WHERE id = ?2",
        rusqlite::params![paused, card_id],
    )?;
    on_pause_changed(card_id, group_id, paused, was_due, conn)
}

/// Pauses a card mid-session so the queue refills its slot, and returns what that changed
pub fn swap_card(card_id: i64, conn: &mut Connection) -> Result<SwapUndo> {
    let tx = conn.transaction()?;
    let (group_id, was_due): (i64, bool) =
        tx.query_row("SELECT group_id, is_due FROM card WHERE id = ?1", [card_id], |r| Ok((r.get(0)?, r.get(1)?)))?;
    let due = |tx: &Connection| -> Result<Vec<i64>> {
        tx.prepare("SELECT id FROM card WHERE group_id = ?1 AND is_due = TRUE")?.query_map([group_id], |r| r.get(0))?.collect()
    };
    let before = due(&tx)?;
    set_card_paused(card_id, true, &tx)?;
    let pulled = due(&tx)?.into_iter().filter(|id| !before.contains(id)).collect();
    let undo = SwapUndo { card_id, date: get_date(&tx)?, was_due, pulled };
    tx.commit()?;
    Ok(undo)
}

/// Takes back one swap, the card returning to the queue and its replacement leaving it
pub fn undo_swap(undo: &SwapUndo, conn: &mut Connection) -> Result<()> {
    let tx = conn.transaction()?;
    if get_date(&tx)? != undo.date {
        return Err(rusqlite::Error::InvalidParameterName("the day has changed since that swap".into()));
    }
    // A card no longer paused means this swap was taken back before
    let restored = tx.execute(
        "UPDATE card SET is_paused = FALSE, is_due = ?2 WHERE id = ?1 AND is_paused = TRUE",
        rusqlite::params![undo.card_id, undo.was_due],
    )?;
    if restored == 0 {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }
    for id in &undo.pulled {
        tx.execute("UPDATE card SET is_due = FALSE WHERE id = ?1", [id])?;
    }
    tx.commit()
}

pub fn set_all_show_similar(group_id: i64, show_similar: bool, conn: &Connection) -> Result<()> {
    conn.execute(
        "UPDATE card SET show_similar = ?1 WHERE group_id = ?2",
        rusqlite::params![show_similar, group_id],
    )?;
    Ok(())
}

pub fn update_notebook(notebook: Group, conn: &Connection) -> Result<()> {
    conn.execute(
        r#"
        UPDATE "group"
        SET name = ?1
        WHERE id = ?2
          AND group_type = 'notebook'
        "#,
        rusqlite::params![notebook.name, notebook.id],
    )?;

    conn.execute(
        "UPDATE todo_stat_group SET group_name = ?1 WHERE group_id = ?2",
        rusqlite::params![notebook.name, notebook.id],
    )?;

    Ok(())
}

/// Returns the page as stored, since picked and pasted pictures change path on the way in
pub fn update_page(page: Page, conn: &Connection, app_dir: &Path) -> Result<Page> {
    let (old_content, old_audio): (String, Option<String>) = conn.query_row(
        "SELECT content, audio_file FROM page WHERE id = ?1",
        [page.id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;

    let new_content = rewrite_images_in_content(&page.content, app_dir)?;
    let new_content = crate::app_utils::manage_img::own_pasted_media(&new_content, &old_content, Some(page.id), conn, app_dir)?;

    let removed_images = removed_image_paths(&old_content, &new_content, app_dir);

    conn.execute(
        r#"
        UPDATE page
        SET title = ?1, description = ?2, content = ?3, audio_file = ?4
        WHERE id = ?5
        "#,
        rusqlite::params![
            page.title,
            page.description,
            new_content,
            page.audio_file,
            page.id
        ],
    )?;

    // Files go only after the row no longer points at them
    if old_audio != page.audio_file {
        delete_media_file(app_dir, old_audio);
    }
    for path in removed_images {
        if !crate::app_utils::manage_img::page_media_in_use(conn, &path) {
            delete_media_file(app_dir, Some(path));
        }
    }

    crate::crud::read::get_page(page.id, conn)
}

pub fn update_resource(resource: Resource, conn: &Connection) -> Result<()> {
    conn.execute(
        "UPDATE resource SET name = ?1, type = ?2, url = ?3, notes = ?4 WHERE id = ?5",
        rusqlite::params![
            resource.name,
            resource.resource_type,
            resource.url,
            resource.notes,
            resource.id
        ],
    )?;
    // Keep the snapshot in sync with the current resource info
    conn.execute(
        "UPDATE todo_stat_resource SET resource_name = ?1, resource_url = ?2, resource_type = ?3, resource_notes = ?4 WHERE resource_id = ?5",
        rusqlite::params![resource.name, resource.url, resource.resource_type, resource.notes, resource.id],
    )?;
    Ok(())
}

pub fn set_todo_resources(
    todo_id: i64,
    resource_ids: Vec<i64>,
    conn: &mut Connection,
) -> Result<()> {
    let tx = conn.transaction()?;
    tx.execute("DELETE FROM todo_resource WHERE todo_id = ?1", [todo_id])?;
    for resource_id in &resource_ids {
        tx.execute(
            "INSERT INTO todo_resource (todo_id, resource_id) VALUES (?1, ?2)",
            rusqlite::params![todo_id, resource_id],
        )?;
    }
    tx.commit()
}

pub fn set_todo_groups(todo_id: i64, group_ids: Vec<i64>, conn: &mut Connection) -> Result<()> {
    let tx = conn.transaction()?;
    tx.execute("DELETE FROM todo_group WHERE todo_id = ?1", [todo_id])?;
    for group_id in &group_ids {
        tx.execute(
            "INSERT INTO todo_group (todo_id, group_id) VALUES (?1, ?2)",
            rusqlite::params![todo_id, group_id],
        )?;
    }
    tx.commit()
}

pub fn complete_todo(
    todo_id: i64,
    time_spent_minutes: f64,
    num_value: Option<f64>,
    num_fraction: Option<String>,
    variant_id: Option<i64>,
    details: Option<String>,
    resource_ids: Vec<i64>,
    group_ids: Vec<i64>,
    group_pages: Vec<(i64, i64)>,
    category: i64,
    text_override: Option<String>,
    conn: &Connection,
) -> Result<()> {
    let tx = conn.unchecked_transaction()?;
    let conn = &tx;
    let today = get_date(&conn)?;

    let (plan_id, text, is_done): (i64, String, bool) = conn.query_row(
        "SELECT plan_id, text, is_done FROM todo WHERE id = ?1",
        [todo_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    // A second click landing after the first would log the same todo twice
    if is_done {
        return Err(rusqlite::Error::InvalidParameterName("that todo is already done today".into()));
    }

    // Only the logged entry uses the override, the todo keeps its name
    let text = match text_override.map(|t| t.trim().to_string()) {
        Some(t) if !t.is_empty() => t,
        _ => text,
    };

    if category == 0 {
        return Err(rusqlite::Error::InvalidParameterName(
            "category required".into(),
        ));
    }
    if time_spent_minutes < 0.0 {
        return Err(rusqlite::Error::InvalidParameterName(
            "time_spent must be >= 0".into(),
        ));
    }
    let (num_value, num_fraction) = amount_of(num_value, num_fraction)?;
    require_unit_pairing(num_value, variant_id)?;
    check_variant_plan(plan_id, variant_id, conn)?;
    // Todo time is stored as whole minutes, the column stays FLOAT
    let time_spent_minutes = time_spent_minutes.round();

    categories::check_mask(plan_id, category, conn)?;
    let plan_name: String = conn
        .query_row("SELECT name FROM plan WHERE id = ?1", [plan_id], |r| {
            r.get(0)
        })
        .unwrap_or_default();

    conn.execute(
        r#"
        INSERT INTO todo_stats (todo_id, plan_id, plan_name, date, text, category, details, time_spent_minutes, num_value, num_fraction, variant_id)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
        "#,
        rusqlite::params![todo_id, plan_id, plan_name, &today, text, category, details, time_spent_minutes, num_value, num_fraction, variant_id],
    )?;

    let stat_id = conn.last_insert_rowid();

    for group_id in &group_ids {
        let (group_name, group_type): (String, String) = conn
            .query_row(
                r#"SELECT name, group_type FROM "group" WHERE id = ?1"#,
                [group_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap_or_default();
        conn.execute(
            "INSERT INTO todo_stat_group (stat_id, group_id, origin_group_id, group_name, group_type, page_id) VALUES (?1, ?2, ?2, ?3, ?4, ?5)",
            rusqlite::params![stat_id, group_id, group_name, group_type, page_for(&group_pages, *group_id)],
        )?;
    }

    for resource_id in &resource_ids {
        insert_stat_resource(stat_id, *resource_id, conn)?;
    }

    conn.execute("UPDATE todo SET is_done = TRUE WHERE id = ?1", [todo_id])?;

    tx.commit()
}

pub fn log_free_todo(
    plan_id: i64,
    text: String,
    category: i64,
    details: Option<String>,
    time_spent_minutes: f64,
    num_value: Option<f64>,
    num_fraction: Option<String>,
    variant_id: Option<i64>,
    group_ids: Vec<i64>,
    group_pages: Vec<(i64, i64)>,
    resource_ids: Vec<i64>,
    date: Option<String>,
    conn: &Connection,
) -> Result<()> {
    let tx = conn.unchecked_transaction()?;
    let conn = &tx;
    if category == 0 {
        return Err(rusqlite::Error::InvalidParameterName(
            "category required".into(),
        ));
    }
    if time_spent_minutes < 0.0 {
        return Err(rusqlite::Error::InvalidParameterName(
            "time_spent must be >= 0".into(),
        ));
    }
    let (num_value, num_fraction) = amount_of(num_value, num_fraction)?;
    require_unit_pairing(num_value, variant_id)?;
    // Todo time is stored as whole minutes, the column stays FLOAT
    let time_spent_minutes = time_spent_minutes.round();

    let app_today = get_date(&conn)?;
    let today = match date {
        Some(d) => {
            check_entry_date(&d, &app_today)?;
            d
        }
        None => app_today,
    };
    check_variant_plan(plan_id, variant_id, conn)?;
    categories::check_mask(plan_id, category, conn)?;
    let plan_name: String = conn
        .query_row("SELECT name FROM plan WHERE id = ?1", [plan_id], |r| {
            r.get(0)
        })
        .unwrap_or_default();

    conn.execute(
        r#"
        INSERT INTO todo_stats (todo_id, plan_id, plan_name, date, text, category, details, time_spent_minutes, num_value, num_fraction, variant_id)
        VALUES (NULL, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
        "#,
        rusqlite::params![plan_id, plan_name, &today, text, category, details, time_spent_minutes, num_value, num_fraction, variant_id],
    )?;

    let stat_id = conn.last_insert_rowid();

    for group_id in &group_ids {
        let (group_name, group_type): (String, String) = conn
            .query_row(
                r#"SELECT name, group_type FROM "group" WHERE id = ?1"#,
                [group_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap_or_default();
        conn.execute(
            "INSERT INTO todo_stat_group (stat_id, group_id, origin_group_id, group_name, group_type, page_id) VALUES (?1, ?2, ?2, ?3, ?4, ?5)",
            rusqlite::params![stat_id, group_id, group_name, group_type, page_for(&group_pages, *group_id)],
        )?;
    }

    for resource_id in &resource_ids {
        insert_stat_resource(stat_id, *resource_id, conn)?;
    }

    tx.commit()
}

pub fn uncomplete_todo(todo_id: i64, conn: &Connection) -> Result<()> {
    let today = get_date(&conn)?;
    conn.execute(
        "DELETE FROM todo_stats WHERE todo_id = ?1 AND date = ?2",
        rusqlite::params![todo_id, &today],
    )?;
    conn.execute("UPDATE todo SET is_done = FALSE WHERE id = ?1", [todo_id])?;
    Ok(())
}

/// Tag or clear the page on a notebook link that already exists, used by the stat editor for
/// links it kept. Setting a page only takes when the page belongs to the link's own notebook
pub fn set_todo_stat_group_page(
    row_id: i64,
    page_id: Option<i64>,
    conn: &Connection,
) -> Result<()> {
    match page_id {
        Some(pid) => conn.execute(
            r#"
            UPDATE todo_stat_group SET page_id = ?1
            WHERE rowid = ?2 AND group_id = (SELECT group_id FROM page WHERE id = ?1)
            "#,
            rusqlite::params![pid, row_id],
        )?,
        None => conn.execute(
            "UPDATE todo_stat_group SET page_id = NULL WHERE rowid = ?1",
            rusqlite::params![row_id],
        )?,
    };
    Ok(())
}

/// Re-dates a stat to a fresh id at the bottom of its new day, returning the id to keep using.
fn redate_todo_stat(conn: &Connection, id: i64, old_date: &str, new_date: &str) -> Result<i64> {
    if old_date == new_date {
        return Ok(id);
    }
    // A moved entry detaches into an extra, and leaving today unchecks its todo like a delete
    let todo_id: Option<i64> =
        conn.query_row("SELECT todo_id FROM todo_stats WHERE id=?1", [id], |r| r.get(0))?;
    if let Some(todo_id) = todo_id {
        if old_date == get_date(conn)? {
            conn.execute("UPDATE todo SET is_done = FALSE WHERE id = ?1", [todo_id])?;
        }
    }
    // Defer foreign keys so the join rows can follow the parent to its new id
    conn.execute_batch("PRAGMA defer_foreign_keys = ON")?;
    let new_id: i64 =
        conn.query_row("SELECT COALESCE(MAX(id), 0) + 1 FROM todo_stats", [], |r| {
            r.get(0)
        })?;
    conn.execute(
        "UPDATE todo_stats SET id=?1, date=?2, todo_id=NULL WHERE id=?3",
        rusqlite::params![new_id, new_date, id],
    )?;
    conn.execute(
        "UPDATE todo_stat_group SET stat_id=?1 WHERE stat_id=?2",
        rusqlite::params![new_id, id],
    )?;
    conn.execute(
        "UPDATE todo_stat_resource SET stat_id=?1 WHERE stat_id=?2",
        rusqlite::params![new_id, id],
    )?;
    Ok(new_id)
}

/// Snapshots a live deck or notebook onto a stat, skipping ones already linked.
fn add_group_to_stat(
    conn: &Connection,
    stat_id: i64,
    group_id: i64,
    page_id: Option<i64>,
) -> Result<()> {
    conn.execute(
        r#"
        INSERT INTO todo_stat_group (stat_id, group_id, origin_group_id, group_name, group_type, page_id)
        SELECT ?1, g.id, g.id, g.name, g.group_type, ?3 FROM "group" g
        WHERE g.id = ?2
          AND NOT EXISTS (SELECT 1 FROM todo_stat_group WHERE stat_id = ?1 AND group_id = ?2)
        "#,
        rusqlite::params![stat_id, group_id, page_id],
    )?;
    Ok(())
}

/// Snapshots a live resource onto a stat, skipping ones already linked.
fn add_resource_to_stat(conn: &Connection, stat_id: i64, resource_id: i64) -> Result<()> {
    conn.execute(
        r#"
        INSERT INTO todo_stat_resource (stat_id, resource_id, origin_resource_id, resource_name, resource_url, resource_type, resource_notes)
        SELECT ?1, r.id, r.id, r.name, r.url, r."type", r.notes FROM resource r
        WHERE r.id = ?2
          AND NOT EXISTS (SELECT 1 FROM todo_stat_resource WHERE stat_id = ?1 AND resource_id = ?2)
        "#,
        rusqlite::params![stat_id, resource_id],
    )?;
    Ok(())
}

pub fn update_todo_stat(
    id: i64,
    date: String,
    text: String,
    category: i64,
    details: Option<String>,
    time_spent_minutes: f64,
    num_value: Option<f64>,
    num_fraction: Option<String>,
    variant_id: Option<i64>,
    remove_group_row_ids: Vec<i64>,
    remove_resource_row_ids: Vec<i64>,
    add_group_ids: Vec<i64>,
    add_group_pages: Vec<(i64, i64)>,
    add_resource_ids: Vec<i64>,
    conn: &Connection,
) -> Result<()> {
    if category == 0 {
        return Err(rusqlite::Error::InvalidParameterName(
            "category required".into(),
        ));
    }
    if time_spent_minutes < 0.0 {
        return Err(rusqlite::Error::InvalidParameterName(
            "time_spent must be >= 0".into(),
        ));
    }
    check_entry_date(&date, &get_date(conn)?)?;
    let (num_value, num_fraction) = amount_of(num_value, num_fraction)?;
    require_unit_pairing(num_value, variant_id)?;
    // One transaction for the whole edit, since re-dating moves the row to a new id and a
    // failure partway would leave the entry at that new id with the old text and time
    let tx = conn.unchecked_transaction()?;
    let conn = &tx;

    let old_date: String = conn.query_row("SELECT date FROM todo_stats WHERE id=?1", [id], |r| {
        r.get(0)
    })?;
    let id = redate_todo_stat(conn, id, &old_date, &date)?;
    // Todo time is stored as whole minutes, the column stays FLOAT
    let time_spent_minutes = time_spent_minutes.round();
    let plan_id: i64 = conn.query_row("SELECT plan_id FROM todo_stats WHERE id=?1", [id], |r| r.get(0))?;
    categories::check_mask(plan_id, category, conn)?;
    check_variant_plan(plan_id, variant_id, conn)?;
    conn.execute(
        "UPDATE todo_stats SET text=?1, category=?2, details=?3, time_spent_minutes=?4, num_value=?5, num_fraction=?6, variant_id=?7 WHERE id=?8",
        rusqlite::params![text, category, details, time_spent_minutes, num_value, num_fraction, variant_id, id],
    )?;
    // By rowid, never by name, since the snapshot keeps whatever the group or resource was
    // called when it was logged, and the stat_id guard keeps a stray id out of another entry
    for row_id in &remove_group_row_ids {
        conn.execute(
            "DELETE FROM todo_stat_group WHERE stat_id=?1 AND rowid=?2",
            rusqlite::params![id, row_id],
        )?;
    }
    for row_id in &remove_resource_row_ids {
        conn.execute(
            "DELETE FROM todo_stat_resource WHERE stat_id=?1 AND rowid=?2",
            rusqlite::params![id, row_id],
        )?;
    }
    for group_id in &add_group_ids {
        add_group_to_stat(conn, id, *group_id, page_for(&add_group_pages, *group_id))?;
    }
    for resource_id in &add_resource_ids {
        add_resource_to_stat(conn, id, *resource_id)?;
    }
    tx.commit()
}

/// Applies one set of changes to many stats at once. Provided scalar fields overwrite, blank
/// ones are left alone, categories and links add and remove, and a shared unit sets when paired.
pub fn bulk_update_todo_stats(
    ids: Vec<i64>,
    set_text: Option<String>,
    set_date: Option<String>,
    set_time: Option<f64>,
    set_num_value: Option<f64>,
    set_num_fraction: Option<String>,
    set_variant_id: Option<i64>,
    add_category_mask: i64,
    remove_category_mask: i64,
    add_group_ids: Vec<i64>,
    remove_group_ids: Vec<i64>,
    remove_group_row_ids: Vec<i64>,
    add_resource_ids: Vec<i64>,
    remove_resource_ids: Vec<i64>,
    remove_resource_row_ids: Vec<i64>,
    conn: &Connection,
) -> Result<()> {
    if let Some(ref d) = set_date {
        check_entry_date(d, &get_date(conn)?)?;
    }
    if matches!(set_time, Some(t) if t < 0.0) {
        return Err(rusqlite::Error::InvalidParameterName(
            "time_spent must be >= 0".into(),
        ));
    }
    // A shared unit rides along only when both its amount and name are given, otherwise units hold
    let (set_num_value, set_num_fraction) = amount_of(set_num_value, set_num_fraction)?;
    let set_units = set_num_value.is_some() && set_variant_id.is_some();
    if set_units {
        require_unit_pairing(set_num_value, set_variant_id)?;
    }

    let tx = conn.unchecked_transaction()?;
    let conn = &tx;
    for stat_id in &ids {
        let (cur_date, mask, plan_id): (String, i64, i64) = conn.query_row(
            "SELECT date, category, plan_id FROM todo_stats WHERE id=?1",
            [stat_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        let new_date = set_date.clone().unwrap_or_else(|| cur_date.clone());
        let id = redate_todo_stat(conn, *stat_id, &cur_date, &new_date)?;

        if let Some(ref t) = set_text {
            conn.execute(
                "UPDATE todo_stats SET text=?1 WHERE id=?2",
                rusqlite::params![t, id],
            )?;
        }
        if let Some(t) = set_time {
            conn.execute(
                "UPDATE todo_stats SET time_spent_minutes=?1 WHERE id=?2",
                rusqlite::params![t.round(), id],
            )?;
        }
        if set_units {
            check_variant_plan(plan_id, set_variant_id, conn)?;
            conn.execute(
                "UPDATE todo_stats SET num_value=?1, num_fraction=?2, variant_id=?3 WHERE id=?4",
                rusqlite::params![set_num_value, set_num_fraction, set_variant_id, id],
            )?;
        }
        if add_category_mask != 0 || remove_category_mask != 0 {
            let mut next = (mask | add_category_mask) & !remove_category_mask;
            // A todo must keep at least one category, so a removal that would empty it is dropped
            if next == 0 {
                next = mask;
            }
            if next != mask {
                categories::check_mask(plan_id, next, conn)?;
                conn.execute(
                    "UPDATE todo_stats SET category=?1 WHERE id=?2",
                    rusqlite::params![next, id],
                )?;
            }
        }

        // Live links go by id, deleted ones by their own row since their names can clash
        for gid in &remove_group_ids {
            conn.execute(
                "DELETE FROM todo_stat_group WHERE stat_id=?1 AND group_id=?2",
                rusqlite::params![id, gid],
            )?;
        }
        for row_id in &remove_group_row_ids {
            conn.execute(
                "DELETE FROM todo_stat_group WHERE stat_id=?1 AND group_id IS NULL AND rowid=?2",
                rusqlite::params![id, row_id],
            )?;
        }
        for rid in &remove_resource_ids {
            conn.execute(
                "DELETE FROM todo_stat_resource WHERE stat_id=?1 AND resource_id=?2",
                rusqlite::params![id, rid],
            )?;
        }
        for row_id in &remove_resource_row_ids {
            conn.execute(
                "DELETE FROM todo_stat_resource WHERE stat_id=?1 AND resource_id IS NULL AND rowid=?2",
                rusqlite::params![id, row_id],
            )?;
        }
        for gid in &add_group_ids {
            add_group_to_stat(conn, id, *gid, None)?;
        }
        for rid in &add_resource_ids {
            add_resource_to_stat(conn, id, *rid)?;
        }
    }
    tx.commit()
}

// A typed fraction is kept as written for display and its value is worked out here, so the two never disagree
fn amount_of(num_value: Option<f64>, num_fraction: Option<String>) -> Result<(Option<f64>, Option<String>)> {
    let Some(raw) = num_fraction else { return Ok((num_value, None)) };
    let text: String = raw.chars().filter(|c| !c.is_whitespace()).collect();
    let bad = || rusqlite::Error::InvalidParameterName("a fraction must be two positive numbers like 11/19".into());
    let (a, b) = text.split_once('/').ok_or_else(bad)?;
    let (a, b): (f64, f64) = (a.parse().map_err(|_| bad())?, b.parse().map_err(|_| bad())?);
    // Each side stays short so a fraction reads like an amount and fits where entries show it
    let short = text.split('/').all(|side| side.chars().count() <= 4);
    if !(a > 0.0 && b > 0.0 && a.is_finite() && b.is_finite() && short) {
        return Err(bad());
    }
    Ok((Some(a / b), Some(text)))
}

/// A unit belongs to one plan, so a todo or entry may only count in its own plan's units
/// A real date from 2000 up to the day the app is on, since the charts and the streak end there
fn check_entry_date(date: &str, today: &str) -> Result<()> {
    let invalid = |m: &str| rusqlite::Error::InvalidParameterName(m.into());
    chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d").map_err(|_| invalid("that isn't a date"))?;
    if date > today {
        return Err(invalid("date can't be in the future"));
    }
    if date < "2000-01-01" {
        return Err(invalid("date is too long ago"));
    }
    Ok(())
}

fn variant_exists(id: i64, conn: &Connection) -> Result<bool> {
    conn.query_row("SELECT EXISTS(SELECT 1 FROM unit_variant WHERE id = ?1)", [id], |r| r.get(0))
}

/// An id no unit or name has, since a unit keeps its first name's id after that name is gone
fn free_unit_id(conn: &Connection) -> Result<i64> {
    conn.query_row("SELECT COALESCE(MAX(MAX(id, group_id)), 0) + 1 FROM unit_variant", [], |r| r.get(0))
}

/// Refuses a name another unit name in the plan already has, ignoring case
fn check_unit_name(plan_id: Option<i64>, name: &str, except: Option<i64>, conn: &Connection) -> Result<()> {
    let taken = conn
        .prepare("SELECT name FROM unit_variant WHERE plan_id IS ?1 AND id IS NOT ?2")?
        .query_map(rusqlite::params![plan_id, except], |r| r.get::<_, String>(0))?
        .collect::<Result<Vec<_>>>()?
        .iter()
        .any(|n| n.to_lowercase() == name.to_lowercase());
    if taken {
        return Err(rusqlite::Error::InvalidParameterName("a unit with that name already exists".into()));
    }
    Ok(())
}

pub fn check_variant_plan(plan_id: i64, variant_id: Option<i64>, conn: &Connection) -> Result<()> {
    let Some(variant_id) = variant_id else { return Ok(()) };
    let owner: Option<i64> = conn
        .query_row("SELECT plan_id FROM unit_variant WHERE id = ?1", [variant_id], |r| r.get(0))
        .optional()?
        .flatten();
    if owner != Some(plan_id) {
        return Err(rusqlite::Error::InvalidParameterName("that unit belongs to another plan".into()));
    }
    Ok(())
}

// A logged amount and its unit travel together, both filled or both empty, since one
// without the other is a number with no meaning or a unit counting nothing
fn require_unit_pairing(num_value: Option<f64>, variant_id: Option<i64>) -> Result<()> {
    if num_value.is_some() != variant_id.is_some() {
        return Err(rusqlite::Error::InvalidParameterName(
            "a unit and its amount must both be set or both be empty".into(),
        ));
    }
    // Counting zero of something isn't a record worth keeping, so a zero amount is refused
    if matches!(num_value, Some(v) if v <= 0.0) {
        return Err(rusqlite::Error::InvalidParameterName(
            "a unit amount must be more than 0".into(),
        ));
    }
    Ok(())
}

// Starts a new unit from its spellings, the first as the main, whose id names the group
// every variant carries, so the grouping holds after that spelling is renamed or removed
pub fn create_unit(plan_id: i64, names: Vec<UnitWords>, conn: &Connection) -> Result<i64> {
    let cleaned: Vec<UnitWords> = names
        .into_iter()
        .map(UnitWords::cleaned)
        .filter(|w| !w.name.is_empty())
        .collect();
    let (main, alts) = cleaned.split_first().ok_or_else(|| {
        rusqlite::Error::InvalidParameterName("unit name required".into())
    })?;
    let tx = conn.unchecked_transaction()?;
    let conn = &tx;
    check_unit_name(Some(plan_id), &main.name, None, conn)?;
    let group_id = free_unit_id(conn)?;
    conn.execute(
        "INSERT INTO unit_variant (id, group_id, name, plural, position, plan_id) VALUES (?1, ?1, ?2, ?3, 0, ?4)",
        rusqlite::params![group_id, main.name, main.plural, plan_id],
    )?;
    for (i, alt) in alts.iter().enumerate() {
        check_unit_name(Some(plan_id), &alt.name, None, conn)?;
        conn.execute(
            "INSERT INTO unit_variant (group_id, name, plural, position, plan_id) VALUES (?1, ?2, ?3, ?4, ?5)",
            rusqlite::params![group_id, alt.name, alt.plural, (i as i64) + 1, plan_id],
        )?;
    }
    tx.commit()?;
    Ok(group_id)
}

/// Copies one unit and all its spellings into a plan, returning each old variant id with its copy
pub fn copy_unit_group(group_id: i64, plan_id: i64, conn: &Connection) -> Result<Vec<(i64, i64)>> {
    let variants: Vec<(i64, String, Option<String>, i64)> = conn
        .prepare("SELECT id, name, plural, position FROM unit_variant WHERE group_id = ?1 ORDER BY position, id")?
        .query_map([group_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
        .collect::<Result<_>>()?;
    let mut map = Vec::with_capacity(variants.len());
    let new_group = free_unit_id(conn)?;
    for (i, (old, name, plural, position)) in variants.into_iter().enumerate() {
        let id = new_group + i as i64;
        conn.execute(
            "INSERT INTO unit_variant (id, group_id, name, plural, position, plan_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params![id, new_group, name, plural, position, plan_id],
        )?;
        map.push((old, id));
    }
    Ok(map)
}

/// Folds a merged plan's units into the target's. Units sharing any spelling, ignoring case,
/// chain into one, the first plan's spelling and main name win, and the rest move across whole
pub fn merge_plan_units(from_id: i64, into_id: i64, conn: &Connection) -> Result<()> {
    let units: Vec<Unit> = crate::crud::read::get_units(from_id, conn)?
        .into_iter()
        .chain(crate::crud::read::get_units(into_id, conn)?)
        .collect();

    // Union-find over the units, joined whenever two share a spelling
    let mut parent: Vec<usize> = (0..units.len()).collect();
    fn root(parent: &mut [usize], mut i: usize) -> usize {
        while parent[i] != i {
            parent[i] = parent[parent[i]];
            i = parent[i];
        }
        i
    }
    let mut first_with: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for (i, unit) in units.iter().enumerate() {
        for v in &unit.variants {
            let key = v.name.to_lowercase();
            match first_with.get(&key) {
                Some(&j) => {
                    let (a, b) = (root(&mut parent, i), root(&mut parent, j));
                    // The earlier unit roots the set, so a first-plan unit always leads it
                    if a != b {
                        parent[a.max(b)] = a.min(b);
                    }
                }
                None => {
                    first_with.insert(key, i);
                }
            }
        }
    }

    for i in 0..units.len() {
        let base = root(&mut parent, i);
        if base != i {
            continue;
        }
        let members: Vec<usize> = (0..units.len()).filter(|&k| root(&mut parent, k) == base).collect();
        let target = units[base].id;
        let mut kept: Vec<(String, i64)> = Vec::new();
        for &k in &members {
            for v in &units[k].variants {
                let key = v.name.to_lowercase();
                if let Some((_, same)) = kept.iter().find(|(n, _)| *n == key) {
                    conn.execute("UPDATE todo SET variant_id = ?1 WHERE variant_id = ?2", rusqlite::params![same, v.id])?;
                    conn.execute("UPDATE todo_stats SET variant_id = ?1 WHERE variant_id = ?2", rusqlite::params![same, v.id])?;
                    // The kept spelling takes the other plan's plural when it has none
                    conn.execute(
                        "UPDATE unit_variant SET plural = COALESCE(plural, ?1) WHERE id = ?2",
                        rusqlite::params![v.plural, same],
                    )?;
                    conn.execute("DELETE FROM unit_variant WHERE id = ?1", [v.id])?;
                } else {
                    conn.execute(
                        "UPDATE unit_variant SET group_id = ?1, plan_id = ?2, position = ?3 WHERE id = ?4",
                        rusqlite::params![target, into_id, kept.len() as i64, v.id],
                    )?;
                    kept.push((key, v.id));
                }
            }
        }
    }
    Ok(())
}

pub fn add_variant(group_id: i64, words: impl Into<UnitWords>, conn: &Connection) -> Result<i64> {
    let UnitWords { name, plural } = words.into().cleaned();
    if name.is_empty() {
        return Err(rusqlite::Error::InvalidParameterName(
            "unit name required".into(),
        ));
    }
    let (next, plan_id): (i64, Option<i64>) = conn.query_row(
        "SELECT MAX(position) + 1, plan_id FROM unit_variant WHERE group_id = ?1 GROUP BY group_id",
        [group_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    check_unit_name(plan_id, &name, None, conn)?;
    conn.execute(
        "INSERT INTO unit_variant (id, group_id, name, plural, position, plan_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        rusqlite::params![free_unit_id(conn)?, group_id, name, plural, next, plan_id],
    )?;
    Ok(conn.last_insert_rowid())
}

// Folds one unit into another, its names becoming alternates kept after the target's own,
// and logged entries need no touching since each name now belongs to the target's group
pub fn merge_units(from_group: i64, into_group: i64, conn: &Connection) -> Result<()> {
    if from_group == into_group {
        return Err(rusqlite::Error::InvalidParameterName(
            "cannot merge a unit into itself".into(),
        ));
    }
    let same_plan: bool = conn.query_row(
        "SELECT (SELECT plan_id FROM unit_variant WHERE group_id = ?1 LIMIT 1)
             IS (SELECT plan_id FROM unit_variant WHERE group_id = ?2 LIMIT 1)",
        rusqlite::params![from_group, into_group],
        |r| r.get(0),
    )?;
    if !same_plan {
        return Err(rusqlite::Error::InvalidParameterName("units from different plans can't merge".into()));
    }
    // Positions go negative once a main name changes, so both ends of the gap are measured
    let offset: i64 = conn.query_row(
        "SELECT (SELECT COALESCE(MAX(position), -1) + 1 FROM unit_variant WHERE group_id = ?1)
              - (SELECT COALESCE(MIN(position), 0) FROM unit_variant WHERE group_id = ?2)",
        rusqlite::params![into_group, from_group],
        |r| r.get(0),
    )?;
    conn.execute(
        "UPDATE unit_variant SET group_id = ?1, position = position + ?2 WHERE group_id = ?3",
        rusqlite::params![into_group, offset, from_group],
    )?;
    Ok(())
}

// Makes a name the main by dropping its position below the rest of the group, since the
// group reads its main as the lowest-positioned name and positions may go negative
pub fn set_main_variant(id: i64, conn: &Connection) -> Result<()> {
    let min: i64 = conn.query_row(
        "SELECT COALESCE(MIN(position), 0) FROM unit_variant
         WHERE group_id = (SELECT group_id FROM unit_variant WHERE id = ?1)",
        [id],
        |r| r.get(0),
    )?;
    conn.execute(
        "UPDATE unit_variant SET position = ?1 WHERE id = ?2",
        rusqlite::params![min - 1, id],
    )?;
    Ok(())
}

// Rewords one name and its plural, and entries showing it read through a live join so the change reaches
// all of them, the way renaming a deck reaches its logged sessions
pub fn rename_variant(id: i64, words: impl Into<UnitWords>, conn: &Connection) -> Result<()> {
    let UnitWords { name, plural } = words.into().cleaned();
    if name.is_empty() {
        return Err(rusqlite::Error::InvalidParameterName(
            "unit name required".into(),
        ));
    }
    let plan_id: Option<i64> = conn.query_row("SELECT plan_id FROM unit_variant WHERE id = ?1", [id], |r| r.get(0))?;
    check_unit_name(plan_id, &name, Some(id), conn)?;
    conn.execute(
        "UPDATE unit_variant SET name = ?1, plural = ?2 WHERE id = ?3",
        rusqlite::params![name, plural, id],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crud::models::Card;

    #[test]
    fn fraction_keeps_its_text_and_sets_the_value() {
        let (v, f) = amount_of(Some(9.0), Some(" 11 / 19 ".into())).unwrap();
        assert_eq!(f.as_deref(), Some("11/19"));
        assert!((v.unwrap() - 11.0 / 19.0).abs() < 1e-12);
        assert_eq!(amount_of(Some(1.5), None).unwrap(), (Some(1.5), None));
        for bad in ["11/0", "0/3", "11", "a/2", "1/2/3", "12345/2", "1/99999"] {
            assert!(amount_of(None, Some(bad.into())).is_err(), "{bad}");
        }
    }

    // What Swap promises during a session, the card steps out and an eligible one takes
    // the slot rather than the day quietly getting one card shorter
    #[test]
    fn pausing_a_due_card_pulls_in_a_replacement() {
        let tmp = tempfile::tempdir().unwrap();
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn, tmp.path()).unwrap();
        conn.execute_batch(
            r#"
            INSERT INTO plan (id, name) VALUES (1, 'p');
            INSERT INTO app_date (id, date) VALUES (0, '2026-07-30');
            INSERT INTO "group" (id, plan_id, name, group_type) VALUES (1, 1, 'd', 'deck');
            INSERT INTO scheduler (group_id, max_new, max_review, can_overflow)
            VALUES (1, 1, 0, FALSE);
            -- two eligible new cards, only one slot, so one is due and one waits
            INSERT INTO card (id, group_id, front, back, tier, sequence, is_due)
            VALUES (1, 1, 'a', 'a', 0, 0, TRUE),
                   (2, 1, 'b', 'b', 0, 0, FALSE);
            "#,
        )
        .unwrap();

        set_card_paused(1, true, &conn).unwrap();

        let (paused, due): (bool, bool) = conn
            .query_row("SELECT is_paused, is_due FROM card WHERE id = 1", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .unwrap();
        assert!(paused && !due, "the swapped card leaves the queue");

        let replacement_due: bool = conn
            .query_row("SELECT is_due FROM card WHERE id = 2", [], |r| r.get(0))
            .unwrap();
        assert!(replacement_due, "the freed slot goes to the next eligible card");
    }

    // Nothing eligible to promote just means the session is one card shorter
    #[test]
    fn pausing_with_no_candidates_just_removes_the_card() {
        let tmp = tempfile::tempdir().unwrap();
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn, tmp.path()).unwrap();
        conn.execute_batch(
            r#"
            INSERT INTO plan (id, name) VALUES (1, 'p');
            INSERT INTO app_date (id, date) VALUES (0, '2026-07-30');
            INSERT INTO "group" (id, plan_id, name, group_type) VALUES (1, 1, 'd', 'deck');
            INSERT INTO scheduler (group_id, max_new, max_review, can_overflow)
            VALUES (1, 1, 0, FALSE);
            INSERT INTO card (id, group_id, front, back, tier, sequence, is_due)
            VALUES (1, 1, 'a', 'a', 0, 0, TRUE),
            -- not ready: its countdown hasn't run out
                   (2, 1, 'b', 'b', 0, 5, FALSE);
            "#,
        )
        .unwrap();

        set_card_paused(1, true, &conn).unwrap();

        let due_now: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM card WHERE group_id = 1 AND is_due = TRUE AND is_paused = FALSE",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(due_now, 0, "no candidate, so nothing takes its place");
    }

    #[test]
    fn a_new_card_never_shares_a_stored_file_with_another_card() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        std::fs::create_dir_all(dir.join("cards/audio")).unwrap();
        std::fs::write(dir.join("cards/audio/rec.wav"), "RIFF").unwrap();
        let mut conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn, dir).unwrap();
        conn.execute(r#"INSERT INTO "group" (id, name, group_type) VALUES (1, 'g', 'deck')"#, []).unwrap();
        let new = || NewCard {
            group_id: 1,
            front: "f".into(),
            back: "b".into(),
            show_similar: true,
            is_uploaded: false,
            import_source: None,
            support: None,
            media: vec![CardMedia::new("front", "audio", "cards/audio/rec.wav")],
        };
        let first = crate::crud::create::create_card(new(), &mut conn, dir).unwrap();
        let second = crate::crud::create::create_card(new(), &mut conn, dir).unwrap();
        assert_eq!(first.media[0].path, "cards/audio/rec.wav");
        assert_ne!(second.media[0].path, first.media[0].path);
        assert_eq!(std::fs::read(dir.join(&second.media[0].path)).unwrap(), b"RIFF");
    }

    #[test]
    fn update_card_deletes_only_the_files_the_card_dropped() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        std::fs::create_dir_all(dir.join("cards/images")).unwrap();
        std::fs::write(dir.join("cards/images/keep.png"), "x").unwrap();
        std::fs::write(dir.join("cards/images/drop.png"), "x").unwrap();
        let picked = dir.join("picked.png");
        std::fs::write(&picked, "new").unwrap();
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn, dir).unwrap();
        conn.execute_batch(
            r#"INSERT INTO "group" (id, name, group_type) VALUES (1, 'g', 'deck');
               INSERT INTO card (id, group_id, front, back, media) VALUES (1, 1, 'f', 'b',
                 '[{"side":"front","kind":"image","path":"cards/images/keep.png"},{"side":"back","kind":"image","path":"cards/images/drop.png"}]');"#,
        )
        .unwrap();
        let mut card = crate::crud::read::get_card(1, &conn).unwrap();
        card.media = vec![
            CardMedia::new("support", "image", &picked.to_string_lossy()),
            CardMedia::new("front", "image", "cards/images/keep.png"),
        ];

        update_card(card, &conn, dir).unwrap();

        let saved = crate::crud::read::get_card(1, &conn).unwrap().media;
        assert_eq!(saved.len(), 2);
        assert!(saved[0].path.starts_with("cards/images/") && saved[0].side == "support");
        assert_eq!(std::fs::read(dir.join(&saved[0].path)).unwrap(), b"new");
        assert_eq!(saved[1].path, "cards/images/keep.png");
        assert!(dir.join("cards/images/keep.png").exists());
        assert!(!dir.join("cards/images/drop.png").exists());
    }

    #[test]
    fn update_card_keeps_uploaded_media_and_sanitizes_text() {
        let tmp = tempfile::tempdir().unwrap();
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn, tmp.path()).unwrap();
        conn.execute_batch(
            r#"INSERT INTO "group" (id, name, group_type) VALUES (1, 'g', 'deck');
               INSERT INTO card (id, group_id, front, back, support, is_uploaded)
               VALUES (1, 1, '<img src="cards/images/a.png">anki front', '<b>anki back</b>', 'anki support', TRUE);"#,
        )
        .unwrap();

        let card = Card {
            id: 1,
            group_id: 1,
            front: "my front<br>line".into(),
            back: "<b>my back</b><script>x()</script>".into(),
            tier: 0,
            ease: 0.0,
            sequence: 0,
            support: Some("".into()),
            media: vec![],
            show_similar: true,
            is_uploaded: true,
            import_source: None,
            is_due: false,
            is_paused: false,
            is_cram: false,
            position: None,
            last_seen: None,
        };
        update_card(card, &conn, tmp.path()).unwrap();

        let row: (String, String, Option<String>) = conn
            .query_row("SELECT front, back, support FROM card WHERE id = 1", [], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })
            .unwrap();
        assert_eq!(row.0, r#"<img src="cards/images/a.png">my front<br>line"#);
        assert_eq!(row.1, "<b>my back</b>");
        assert_eq!(row.2, None);
    }
}

#[cfg(test)]
mod invariant_tests {
    use super::{add_variant, copy_unit_group, create_unit, merge_plan_units, merge_units, rename_variant, set_main_variant, update_todo};
    use crate::crud::models::UnitWords;
    use rusqlite::Connection;

    fn setup(dir: &std::path::Path) -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn, dir).unwrap();
        conn.execute_batch(
            r#"INSERT INTO app_date (id, date) VALUES (0, '2026-07-30');
               INSERT INTO plan (id, name) VALUES (1, 'a'), (2, 'b');
               INSERT INTO todo (id, plan_id, text, frequency, category, position) VALUES (1, 1, 't', 127, 1, 1);"#,
        )
        .unwrap();
        conn
    }

    fn complete(conn: &Connection) -> rusqlite::Result<()> {
        super::complete_todo(1, 10.0, None, None, None, None, vec![], vec![], vec![], 1, None, conn)
    }

    fn unit_app() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn, std::path::Path::new("/tmp/toast-unit-test")).unwrap();
        conn.execute_batch("INSERT INTO plan (id, name) VALUES (1, 'p'), (2, 'q'); INSERT INTO app_date (id, date) VALUES (0, '2026-01-05');").unwrap();
        conn
    }

    fn unit_names(plan: i64, conn: &Connection) -> Vec<Vec<String>> {
        let units = crate::crud::read::get_units(plan, conn).unwrap();
        units.into_iter().map(|u| u.variants.into_iter().map(|v| v.name).collect()).collect()
    }

    #[test]
    fn a_unit_name_is_used_once_per_plan() {
        let conn = unit_app();
        let lessons = create_unit(1, vec!["lessons".into()], &conn).unwrap();
        assert!(create_unit(1, vec!["Lessons".into()], &conn).is_err());
        assert!(create_unit(1, vec!["new".into(), "LESSONS".into()], &conn).is_err());
        assert!(create_unit(1, vec!["same".into(), "Same".into()], &conn).is_err());
        assert_eq!(unit_names(1, &conn), [["lessons"]], "a refused unit leaves nothing behind");
        create_unit(2, vec!["lessons".into()], &conn).unwrap();
        let alt = add_variant(lessons, "class", &conn).unwrap();
        assert!(add_variant(lessons, "Class", &conn).is_err());
        assert!(rename_variant(alt, "LESSONS", &conn).is_err());
        rename_variant(alt, "Class", &conn).unwrap();
        assert_eq!(unit_names(1, &conn), [["lessons", "Class"]]);
    }

    fn words(name: &str, plural: &str) -> UnitWords {
        UnitWords { name: name.into(), plural: Some(plural.into()) }
    }

    fn plurals(plan: i64, conn: &Connection) -> Vec<Vec<Option<String>>> {
        let units = crate::crud::read::get_units(plan, conn).unwrap();
        units.into_iter().map(|u| u.variants.into_iter().map(|v| v.plural).collect()).collect()
    }

    #[test]
    fn a_plural_is_kept_only_when_it_differs_from_the_name() {
        let conn = unit_app();
        let some = |s: &str| Some(s.to_string());
        let page = create_unit(1, vec![words(" page ", " pages "), words("side", " "), words("sheep", "sheep")], &conn).unwrap();
        assert_eq!(plurals(1, &conn), [[some("pages"), None, None]]);
        let leaf = add_variant(page, words("leaf", "leaves"), &conn).unwrap();
        rename_variant(page, words("page", ""), &conn).unwrap();
        assert_eq!(plurals(1, &conn), [[None, None, None, some("leaves")]], "an emptied plural is cleared");

        conn.execute("INSERT INTO todo (id, plan_id, text, category, variant_id, position) VALUES (1, 1, 't', 64, ?1, 1)", [leaf]).unwrap();
        conn.execute("INSERT INTO todo_stats (plan_id, date, text, category, num_value, variant_id) VALUES (1, '2026-01-05', 't', 64, 2, ?1)", [leaf]).unwrap();
        rename_variant(page, words("page", "pages"), &conn).unwrap();
        assert_eq!(crate::crud::read::get_todos(1, &conn).unwrap()[0].unit_plural, some("leaves"));
        let stat = crate::crud::read::get_todo_stats(1, &conn).unwrap().remove(0);
        assert_eq!((stat.unit_plural, stat.unit_name_plural), (some("leaves"), some("pages")), "the entry's own name and its unit's");

        copy_unit_group(page, 2, &conn).unwrap();
        assert_eq!(plurals(2, &conn), plurals(1, &conn), "a copied plan keeps its plurals");
    }

    #[test]
    fn merged_plans_keep_whichever_plural_was_typed() {
        let conn = unit_app();
        create_unit(1, vec![words("page", "pages"), "ch".into()], &conn).unwrap();
        create_unit(2, vec!["page".into(), words("ch", "chs")], &conn).unwrap();
        merge_plan_units(1, 2, &conn).unwrap();
        let mut kept: Vec<_> = plurals(2, &conn).concat();
        kept.sort();
        assert_eq!(kept, [Some("chs".to_string()), Some("pages".to_string())]);
    }

    #[test]
    fn a_new_unit_never_joins_one_whose_first_name_is_gone() {
        let conn = unit_app();
        let chapter = create_unit(1, vec!["chapter".into()], &conn).unwrap();
        let lesson = create_unit(1, vec!["lesson".into()], &conn).unwrap();
        merge_units(chapter, lesson, &conn).unwrap();
        crate::crud::delete::delete_variant(lesson, &conn).unwrap();
        create_unit(1, vec!["minutes".into()], &conn).unwrap();
        assert_eq!(unit_names(1, &conn), [["chapter"], ["minutes"]]);
    }

    #[test]
    fn the_first_unit_picked_stays_the_main_after_a_merge() {
        let conn = unit_app();
        let ch = create_unit(1, vec!["ch".into(), "chap".into(), "chp".into()], &conn).unwrap();
        for name in ["chap", "chp"] {
            let id = conn.query_row("SELECT id FROM unit_variant WHERE name = ?1", [name], |r| r.get(0)).unwrap();
            set_main_variant(id, &conn).unwrap();
        }
        let chapters = create_unit(1, vec!["chapters".into()], &conn).unwrap();
        merge_units(ch, chapters, &conn).unwrap();
        assert_eq!(unit_names(1, &conn), [["chapters", "chp", "chap", "ch"]]);
    }

    #[test]
    fn a_todo_whose_unit_was_deleted_still_saves() {
        let conn = unit_app();
        let unit = create_unit(1, vec!["page".into()], &conn).unwrap();
        conn.execute("INSERT INTO todo (id, plan_id, text, category, variant_id, position) VALUES (1, 1, 't', 64, ?1, 1)", [unit]).unwrap();
        let mut todo = crate::crud::read::get_todos(1, &conn).unwrap().remove(0);
        crate::crud::delete::delete_unit(unit, &conn).unwrap();
        todo.text = "edited".into();
        todo.variant_id = Some(unit);
        update_todo(todo, &conn).unwrap();
        let after = crate::crud::read::get_todos(1, &conn).unwrap().remove(0);
        assert_eq!((after.text.as_str(), after.variant_id), ("edited", None));
    }

    #[test]
    fn completing_a_todo_that_is_already_done_is_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let conn = setup(tmp.path());
        complete(&conn).unwrap();
        assert!(complete(&conn).is_err());
        let rows: i64 = conn.query_row("SELECT COUNT(*) FROM todo_stats", [], |r| r.get(0)).unwrap();
        assert_eq!(rows, 1);
    }

    #[test]
    fn a_unit_from_another_plan_is_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let conn = setup(tmp.path());
        let mine = super::create_unit(1, vec!["page".into()], &conn).unwrap();
        let theirs = super::create_unit(2, vec!["page".into()], &conn).unwrap();
        let variant = |g: i64| -> i64 { conn.query_row("SELECT id FROM unit_variant WHERE group_id = ?1", [g], |r| r.get(0)).unwrap() };
        assert!(super::check_variant_plan(1, Some(variant(mine)), &conn).is_ok());
        assert!(super::check_variant_plan(1, Some(variant(theirs)), &conn).is_err());
        assert!(super::check_variant_plan(1, None, &conn).is_ok());
    }

    #[test]
    fn a_failed_card_delete_keeps_its_file() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let conn = setup(dir);
        std::fs::create_dir_all(dir.join("cards/images")).unwrap();
        std::fs::write(dir.join("cards/images/keep.png"), b"x").unwrap();
        conn.execute_batch(
            r#"INSERT INTO "group" (id, plan_id, name, group_type) VALUES (1, NULL, 'd', 'deck');
               INSERT INTO card (id, group_id, front, back, media, is_uploaded) VALUES (1, 1, 'f', 'b', '[{"side":"front","kind":"image","path":"cards/images/keep.png"}]', TRUE);
               CREATE TRIGGER no_delete BEFORE DELETE ON card BEGIN SELECT RAISE(ABORT, 'forced'); END;"#,
        )
        .unwrap();
        assert!(crate::crud::delete::delete_card(1, &conn, dir).is_err());
        assert!(dir.join("cards/images/keep.png").is_file());
        conn.execute("DROP TRIGGER no_delete", []).unwrap();
        crate::crud::delete::delete_card(1, &conn, dir).unwrap();
        assert!(!dir.join("cards/images/keep.png").exists());
    }

    #[test]
    fn a_rollover_that_fails_partway_leaves_the_old_day_and_rolls_once_later() {
        let tmp = tempfile::tempdir().unwrap();
        let conn = setup(tmp.path());
        let yesterday = (chrono::Local::now().date_naive() - chrono::Duration::days(1)).to_string();
        conn.execute("UPDATE app_date SET date = ?1", [&yesterday]).unwrap();
        conn.execute("UPDATE todo SET is_done = TRUE", []).unwrap();
        conn.execute_batch("CREATE TRIGGER crash BEFORE UPDATE ON app_date BEGIN SELECT RAISE(ABORT, 'crash'); END;").unwrap();
        assert!(crate::crud::scheduling::update_date(&conn).is_err());
        let (date, done): (String, bool) = conn
            .query_row("SELECT (SELECT date FROM app_date), (SELECT is_done FROM todo)", [], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap();
        assert_eq!((date.as_str(), done), (yesterday.as_str(), true), "nothing half-applied");
        conn.execute("DROP TRIGGER crash", []).unwrap();
        assert_eq!(crate::crud::scheduling::update_date_until(&conn, None).unwrap(), 1);
        assert_eq!(crate::crud::scheduling::update_date_until(&conn, None).unwrap(), 0, "a relaunch does not roll again");
    }

    #[test]
    fn deck_time_today_counts_only_the_current_plan() {
        let tmp = tempfile::tempdir().unwrap();
        let conn = setup(tmp.path());
        conn.execute_batch(
            r#"INSERT INTO "group" (id, plan_id, name, group_type) VALUES (1, 2, 'd', 'deck');
               INSERT INTO group_stats (group_id, plan_id, group_name, date, time_spent_minutes) VALUES
                 (1, 1, 'd', '2026-07-30', 10.0), (1, 2, 'd', '2026-07-30', 3.0);"#,
        )
        .unwrap();
        assert_eq!(crate::crud::scheduling::get_group_time_today(1, &conn).unwrap(), 3.0);
    }
}
