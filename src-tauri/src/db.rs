use crate::app_utils::paths::{relativize_html_media, relativize_image_nodes, to_relative};
use crate::app_utils::card_media::{media_json, split_html_media, CardMedia, SIDES};
use crate::app_utils::import_anki::strip_template_tokens;
use rusqlite::{params, Connection};
use std::path::Path;

/// Written into Toast to Go packages, pull rejects a mismatch, bump on schema change
/// v4, stat runs replaced numbered versions, old Toast would query dropped columns
/// v5, show_similar, Anki columns folded into the card fields, is_overdue and the scheduler's studied counts dropped
/// v6, plan_category
/// v7, card media folded into one list per card
/// v8, logged todo categories stored as a bitmask, plan_category constrained
/// v9, todo_stats.num_fraction
/// v10, card.import_source
/// v11, deck_category
/// v12, todo and resource ids are never reused, logged links keep the id of a deleted item
pub const SCHEMA_VERSION: u32 = 12;

/// CREATE TABLE IF NOT EXISTS won't touch existing tables, old databases migrate here
fn add_column_if_missing(
    conn: &Connection,
    table: &str,
    column: &str,
    definition: &str,
) -> rusqlite::Result<()> {
    let exists = conn
        .prepare(&format!("PRAGMA table_info({table})"))?
        .query_map([], |row| row.get::<_, String>(1))?
        .filter_map(|r| r.ok())
        .any(|name| name == column);
    if !exists {
        conn.execute_batch(&format!(
            "ALTER TABLE {table} ADD COLUMN {column} {definition}"
        ))?;
    }
    Ok(())
}

/// Drops the archive and merge flags from older stats, deleting archived rows first
fn drop_stat_archive(conn: &Connection) -> rusqlite::Result<()> {
    let names: Vec<String> = conn
        .prepare("PRAGMA table_info(group_stats)")?
        .query_map([], |row| row.get::<_, String>(1))?
        .filter_map(|r| r.ok())
        .collect();
    if names.iter().any(|n| n == "is_archived") {
        conn.execute_batch("DELETE FROM group_stats WHERE is_archived = TRUE;")?;
        fold_same_day_stats(conn)?;
        conn.execute_batch("ALTER TABLE group_stats DROP COLUMN is_archived;")?;
    }
    if names.iter().any(|n| n == "is_merged") {
        conn.execute_batch("ALTER TABLE group_stats DROP COLUMN is_merged;")?;
    }
    Ok(())
}

/// Folds same-day deck stats into one row, keyed like the one-per-day index so it can always be built.
/// The earliest row survives with its origin. Rows of deleted decks fold by origin, since each was a different deck.
fn fold_same_day_stats(conn: &Connection) -> rusqlite::Result<()> {
    fold_stats_by(conn, "group_id IS NOT NULL", "group_id, plan_id, date",
        "group_id = ?3 AND plan_id = ?4 AND date = ?5")?;
    fold_stats_by(conn, "group_id IS NULL", "origin_group_id, plan_id, date",
        "group_id IS NULL AND origin_group_id IS ?2 AND plan_id = ?4 AND date = ?5")
}

fn fold_stats_by(conn: &Connection, scope: &str, key: &str, same: &str) -> rusqlite::Result<()> {
    type Fold = (i64, i64, i64, i64, f64, Option<i64>, Option<i64>, i64, String);
    let folds: Vec<Fold> = conn
        .prepare(&format!(
            "SELECT MIN(id), SUM(num_promote), SUM(num_demote), SUM(num_new), SUM(time_spent_minutes),
                    origin_group_id, group_id, plan_id, date
             FROM group_stats
             WHERE {scope}
             GROUP BY {key}
             HAVING COUNT(*) > 1"
        ))?
        .query_map([], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?))
        })?
        .collect::<rusqlite::Result<_>>()?;
    for (keep, promote, demote, new, minutes, origin, group, plan, date) in folds {
        let retention = if promote + demote > 0 { promote as f64 / (promote + demote) as f64 } else { 0.0 };
        conn.execute(
            "UPDATE group_stats SET num_promote = ?2, num_demote = ?3, num_new = ?4,
                    time_spent_minutes = ?5, retention_rate = ?6
             WHERE id = ?1",
            rusqlite::params![keep, promote, demote, new, minutes, retention],
        )?;
        conn.execute(
            &format!("DELETE FROM group_stats WHERE {same} AND id != ?1"),
            rusqlite::params![keep, origin, group, plan, date],
        )?;
    }
    Ok(())
}

/// Renames a column on older databases, skipped once the new name is already present
fn rename_column_if_present(
    conn: &Connection,
    table: &str,
    old_name: &str,
    new_name: &str,
) -> rusqlite::Result<()> {
    let names: Vec<String> = conn
        .prepare(&format!("PRAGMA table_info({table})"))?
        .query_map([], |row| row.get::<_, String>(1))?
        .filter_map(|r| r.ok())
        .collect();
    if names.iter().any(|n| n == old_name) && !names.iter().any(|n| n == new_name) {
        conn.execute_batch(&format!(
            "ALTER TABLE {table} RENAME COLUMN {old_name} TO {new_name}"
        ))?;
    }
    Ok(())
}

/// v1.3.0 rewrite absolute media paths to app-dir-relative so they still resolve after the app dir moves
/// Idempotent, relative paths pass through to_relative unchanged
fn migrate_media_paths(conn: &Connection, app_dir: &Path) -> rusqlite::Result<()> {
    let tx = conn.unchecked_transaction()?;
    let mut changed_cards = 0usize;
    let mut changed_pages = 0usize;

    // Card media lists are written relative, so only the old per-side columns need this
    let legacy = has_column(&tx, "card", "front_image")?;
    let legacy_cols = if legacy { "front_image, back_image, front_audio, back_audio" } else { "NULL, NULL, NULL, NULL" };
    {
        type CardRow = (
            i64,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            bool,
        );
        let rows: Vec<CardRow> = tx
            .prepare(&format!(
                "SELECT id, {legacy_cols},
                        front, back, support, is_uploaded
                 FROM card"
            ))?
            .query_map([], |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                    row.get(7)?,
                    row.get(8)?,
                ))
            })?
            .filter_map(|r| r.ok())
            .collect();

        let mut update = tx.prepare(if legacy {
            "UPDATE card SET front_image = ?2, back_image = ?3, front_audio = ?4,
                             back_audio = ?5, front = ?6, back = ?7, support = ?8
             WHERE id = ?1"
        } else {
            "UPDATE card SET front = ?6, back = ?7, support = ?8 WHERE id = ?1"
        })?;

        for (id, fi, bi, fa, ba, front, back, support, is_uploaded) in rows {
            let rel = |v: &Option<String>| v.as_ref().map(|p| to_relative(p, app_dir));
            let (nfi, nbi, nfa, nba) = (rel(&fi), rel(&bi), rel(&fa), rel(&ba));

            // Only uploaded cards hold HTML
            let rel_html =
                |v: &Option<String>| v.as_ref().and_then(|s| relativize_html_media(s, app_dir));
            let (nfront, nback, nsupport) = if is_uploaded {
                (rel_html(&front), rel_html(&back), rel_html(&support))
            } else {
                (None, None, None)
            };

            let cols_changed = nfi != fi || nbi != bi || nfa != fa || nba != ba;
            if cols_changed || nfront.is_some() || nback.is_some() || nsupport.is_some() {
                update.execute(params![
                    id,
                    nfi,
                    nbi,
                    nfa,
                    nba,
                    nfront.as_deref().or(front.as_deref()),
                    nback.as_deref().or(back.as_deref()),
                    nsupport.as_deref().or(support.as_deref()),
                ])?;
                changed_cards += 1;
            }
        }
    }

    {
        let rows: Vec<(i64, String, Option<String>)> = tx
            .prepare("SELECT id, content, audio_file FROM page")?
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
            .filter_map(|r| r.ok())
            .collect();

        let mut update =
            tx.prepare("UPDATE page SET content = ?2, audio_file = ?3 WHERE id = ?1")?;

        for (id, content, audio_file) in rows {
            let new_audio = audio_file.as_ref().map(|p| to_relative(p, app_dir));

            // Leave unparseable content untouched
            let new_content = serde_json::from_str::<serde_json::Value>(&content)
                .ok()
                .and_then(|mut json| {
                    relativize_image_nodes(&mut json, app_dir).then(|| json.to_string())
                });

            if new_content.is_some() || new_audio != audio_file {
                update.execute(params![
                    id,
                    new_content.as_deref().unwrap_or(&content),
                    new_audio.as_deref().or(audio_file.as_deref()),
                ])?;
                changed_pages += 1;
            }
        }
    }

    tx.commit()?;

    if changed_cards > 0 || changed_pages > 0 {
        log::info!(
            "media path migration: rewrote {changed_cards} cards, {changed_pages} pages to app-dir-relative paths"
        );
    }
    Ok(())
}

fn has_column(conn: &Connection, table: &str, column: &str) -> rusqlite::Result<bool> {
    Ok(conn
        .prepare(&format!("PRAGMA table_info({table})"))?
        .query_map([], |row| row.get::<_, String>(1))?
        .filter_map(|r| r.ok())
        .any(|name| name == column))
}

/// Each side's single image and audio columns, and the images and audio inside imported
/// HTML, fold into one ordered media list per card, in the order the card showed them
fn fold_card_media(conn: &Connection) -> rusqlite::Result<()> {
    if !has_column(conn, "card", "front_image")? {
        return Ok(());
    }
    type Row = (i64, [Option<String>; 4], String, String, Option<String>, bool);
    let tx = conn.unchecked_transaction()?;
    let rows: Vec<Row> = tx
        .prepare(
            "SELECT id, front_image, back_image, front_audio, back_audio,
                    front, back, support, is_uploaded
             FROM card",
        )?
        .query_map([], |r| {
            Ok((
                r.get(0)?,
                [r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?],
                r.get(5)?,
                r.get(6)?,
                r.get(7)?,
                r.get(8)?,
            ))
        })?
        .collect::<rusqlite::Result<_>>()?;
    {
        let mut update = tx.prepare(
            "UPDATE card SET media = ?2, front = ?3, back = ?4, support = ?5 WHERE id = ?1",
        )?;
        for (id, [fi, bi, fa, ba], front, back, support, is_uploaded) in rows {
            let own = [(fi, fa), (bi, ba), (None, None)];
            let mut fields = [Some(front), Some(back), support];
            let mut media = Vec::new();
            for (i, side) in SIDES.iter().enumerate() {
                let found = match fields[i].as_deref() {
                    Some(html) if is_uploaded => {
                        let (text, found) = split_html_media(html);
                        fields[i] = Some(text);
                        found
                    }
                    _ => vec![],
                };
                let (image, audio) = &own[i];
                let mut push = |kind: &str, path: &str| {
                    if !path.is_empty() {
                        media.push(CardMedia::new(side, kind, path));
                    }
                };
                if let Some(p) = image { push("image", p); }
                found.iter().filter(|(k, _)| k == "image").for_each(|(k, p)| push(k, p));
                if let Some(p) = audio { push("audio", p); }
                found.iter().filter(|(k, _)| k == "audio").for_each(|(k, p)| push(k, p));
            }
            let [front, back, support] = fields;
            let support = support.filter(|s| !(is_uploaded && s.trim().is_empty()));
            update.execute(params![id, media_json(&media), front, back, support])?;
        }
    }
    tx.execute_batch(
        "ALTER TABLE card DROP COLUMN front_image;
         ALTER TABLE card DROP COLUMN back_image;
         ALTER TABLE card DROP COLUMN front_audio;
         ALTER TABLE card DROP COLUMN back_audio;",
    )?;
    tx.commit()
}

fn has_autoincrement(conn: &Connection, table: &str) -> rusqlite::Result<bool> {
    // MAX over no rows still returns a row, never hits QueryReturnedNoRows
    let sql: String = conn.query_row(
        "SELECT COALESCE(MAX(sql), '') FROM sqlite_master WHERE type = 'table' AND name = ?1",
        [table],
        |r| r.get(0),
    )?;
    Ok(sql.contains("AUTOINCREMENT"))
}

/// Rebuild a table with an AUTOINCREMENT key, which SQLite only sets at create, with the
/// counter bumped past the highest id the stats tables still reference
fn rebuild_with_autoincrement(
    conn: &Connection,
    table: &str,
    create_rebuild: &str,
    columns: &str,
    high_water_sql: &str,
) -> rusqlite::Result<()> {
    if has_autoincrement(conn, table)? {
        return Ok(());
    }
    let high: i64 = conn.query_row(high_water_sql, [], |r| r.get(0))?;

    conn.execute_batch("PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON;")?;

    let rebuild = || -> rusqlite::Result<()> {
        let tx = conn.unchecked_transaction()?;
        tx.execute_batch(&format!(
            r#"
            {create_rebuild}
            INSERT INTO "{table}_rebuild" ({columns}) SELECT {columns} FROM "{table}";
            DROP TABLE "{table}";
            ALTER TABLE "{table}_rebuild" RENAME TO "{table}";
            "#
        ))?;
        // sqlite_sequence exists only after the rebuilt table is declared AUTOINCREMENT, so only here
        tx.execute("DELETE FROM sqlite_sequence WHERE name = ?1", [table])?;
        tx.execute(
            "INSERT INTO sqlite_sequence (name, seq) VALUES (?1, ?2)",
            rusqlite::params![table, high],
        )?;
        tx.commit()
    };
    let result = rebuild();

    conn.execute_batch("PRAGMA legacy_alter_table = OFF; PRAGMA foreign_keys = ON;")?;
    result
}

/// Splits a logged amount from its unit name, skipping leading junk to the first number
/// None if either half is missing
fn parse_legacy_unit(raw: &str) -> Option<(f64, String)> {
    let bytes = raw.as_bytes();
    let start = bytes.iter().position(|b| b.is_ascii_digit())?;
    let mut end = start;
    let mut seen_dot = false;
    while end < bytes.len() {
        let c = bytes[end];
        if c.is_ascii_digit() {
            end += 1;
        } else if c == b'.' && !seen_dot {
            seen_dot = true;
            end += 1;
        } else {
            break;
        }
    }
    // Eat a trailing dot so the name starts clean after it
    let value: f64 = raw[start..end].trim_end_matches('.').parse().ok()?;
    let name = raw[end..].trim().to_string();
    // Zero or less isn't an allowed record, leave it unmigrated and blank
    if name.is_empty() || value <= 0.0 {
        return None;
    }
    Some((value, name))
}

/// Every todo has an order number, so unnumbered ones go after the numbered in name order
fn number_unpositioned_todos(conn: &Connection) -> rusqlite::Result<()> {
    let rows: Vec<(i64, i64)> = conn
        .prepare(
            "SELECT id, plan_id FROM todo WHERE position IS NULL
             ORDER BY plan_id, text COLLATE NOCASE, id",
        )?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    for (id, plan_id) in rows {
        conn.execute(
            "UPDATE todo SET position =
                (SELECT COALESCE(MAX(position), 0) + 1 FROM todo WHERE plan_id = ?1)
             WHERE id = ?2",
            params![plan_id, id],
        )?;
    }
    Ok(())
}

/// Turn retired free-text units into unit variants, once, skipping already-migrated entries
/// Names match exactly, no case or plural folding
fn migrate_legacy_units(conn: &Connection) -> rusqlite::Result<()> {
    // Existing variants by exact name, so a partial earlier run is reused not doubled
    let mut by_name: std::collections::HashMap<String, i64> = conn
        .prepare("SELECT id, name FROM unit_variant")?
        .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?
        .filter_map(|r| r.ok())
        .map(|(id, name)| (name, id))
        .collect();

    let rows: Vec<(i64, String)> = conn
        .prepare(
            "SELECT id, num_unit FROM todo_stats
             WHERE num_unit IS NOT NULL AND variant_id IS NULL",
        )?
        .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?
        .filter_map(|r| r.ok())
        .collect();

    for (id, raw) in rows {
        let Some((value, name)) = parse_legacy_unit(&raw) else {
            continue;
        };
        let variant_id = match by_name.get(&name) {
            Some(&existing) => existing,
            None => {
                let vid = new_unit_group(conn, &name)?;
                by_name.insert(name, vid);
                vid
            }
        };
        conn.execute(
            "UPDATE todo_stats SET num_value = ?1, variant_id = ?2, num_unit = NULL WHERE id = ?3",
            params![value, variant_id, id],
        )?;
    }
    // Spent legacy text goes, so deleting the unit later can't bring it back on the next launch
    conn.execute("UPDATE todo_stats SET num_unit = NULL WHERE num_unit IS NOT NULL AND variant_id IS NOT NULL", [])?;
    Ok(())
}

/// Units used to be shared by every plan, so each plan using one gets its own copy and the
/// entries and todos in that plan point at it, while an unused unit goes to every plan
fn scope_units_to_plans(conn: &Connection) -> rusqlite::Result<()> {
    let tx = conn.unchecked_transaction()?;
    if !has_column(&tx, "unit_variant", "plan_id")? {
        tx.execute_batch("ALTER TABLE unit_variant ADD COLUMN plan_id INTEGER;")?;
    }
    // Only units with no plan yet, which a pre-v1.6 upgrade leaves behind after the table already has the column
    let all_plans: Vec<i64> = tx
        .prepare("SELECT id FROM plan ORDER BY id")?
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let groups: Vec<i64> = tx
        .prepare("SELECT DISTINCT group_id FROM unit_variant WHERE plan_id IS NULL ORDER BY group_id")?
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    for group in groups {
        let in_group = "SELECT id FROM unit_variant WHERE group_id = ?1";
        let mut users: Vec<i64> = tx
            .prepare(&format!(
                "SELECT plan_id FROM todo WHERE variant_id IN ({in_group})
                 UNION SELECT plan_id FROM todo_stats WHERE variant_id IN ({in_group})
                 ORDER BY 1"
            ))?
            .query_map([group], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        if users.is_empty() {
            users = all_plans.clone();
        }
        let Some((&first, rest)) = users.split_first() else {
            tx.execute("DELETE FROM unit_variant WHERE group_id = ?1", [group])?;
            continue;
        };
        tx.execute("UPDATE unit_variant SET plan_id = ?1 WHERE group_id = ?2", params![first, group])?;
        for &plan in rest {
            for (old, new) in migration_copy_unit_group(group, plan, &tx)? {
                tx.execute("UPDATE todo SET variant_id = ?1 WHERE variant_id = ?2 AND plan_id = ?3", params![new, old, plan])?;
                tx.execute("UPDATE todo_stats SET variant_id = ?1 WHERE variant_id = ?2 AND plan_id = ?3", params![new, old, plan])?;
            }
        }
    }
    tx.commit()
}

/// A frozen copy of the unit copy as it stood for scope_units_to_plans, so this migration never
/// moves with the runtime copy_unit_group
fn migration_copy_unit_group(group_id: i64, plan_id: i64, conn: &Connection) -> rusqlite::Result<Vec<(i64, i64)>> {
    let variants: Vec<(i64, String, i64)> = conn
        .prepare("SELECT id, name, position FROM unit_variant WHERE group_id = ?1 ORDER BY position, id")?
        .query_map([group_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<rusqlite::Result<_>>()?;
    let mut map = Vec::with_capacity(variants.len());
    let mut new_group = 0i64;
    for (old, name, position) in variants {
        conn.execute(
            "INSERT INTO unit_variant (group_id, name, position, plan_id) VALUES (?1, ?2, ?3, ?4)",
            params![new_group, name, position, plan_id],
        )?;
        let id = conn.last_insert_rowid();
        if new_group == 0 {
            new_group = id;
            conn.execute("UPDATE unit_variant SET group_id = ?1 WHERE id = ?1", [id])?;
        }
        map.push((old, id));
    }
    Ok(map)
}

/// Start a new unit as one variant anchoring its own group, return its id
/// The group is the shared group_id, named by the anchor's id so it never shifts on rename or removal
fn new_unit_group(conn: &Connection, name: &str) -> rusqlite::Result<i64> {
    conn.execute(
        "INSERT INTO unit_variant (group_id, name, position) VALUES (0, ?1, 0)",
        params![name],
    )?;
    let vid = conn.last_insert_rowid();
    conn.execute(
        "UPDATE unit_variant SET group_id = ?1 WHERE id = ?1",
        params![vid],
    )?;
    Ok(vid)
}

fn escape_html(text: &str) -> String {
    text.replace('\r', "")
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('\n', "<br>")
}

fn fold_imported_columns(conn: &Connection) -> rusqlite::Result<()> {
    let columns: Vec<String> = conn
        .prepare("PRAGMA table_info(card)")?
        .query_map([], |row| row.get::<_, String>(1))?
        .filter_map(|r| r.ok())
        .collect();
    let tx = conn.unchecked_transaction()?;
    for (imported_col, field) in [
        ("imported_front", "front"),
        ("imported_back", "back"),
        ("imported_support", "support"),
    ] {
        if !columns.iter().any(|c| c == imported_col) {
            continue;
        }
        let rows: Vec<(i64, Option<String>, Option<String>)> = tx
            .prepare(&format!(
                "SELECT id, {imported_col}, {field} FROM card
                 WHERE is_uploaded = TRUE OR ({imported_col} IS NOT NULL AND {imported_col} != '')"
            ))?
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
            .collect::<rusqlite::Result<_>>()?;
        let mut update = tx.prepare(&format!(
            "UPDATE card SET {field} = ?2, is_uploaded = TRUE WHERE id = ?1"
        ))?;
        for (id, imported, own) in rows {
            let imported = strip_template_tokens(&imported.unwrap_or_default());
            let own = escape_html(&own.unwrap_or_default());
            let merged = match (imported.trim().is_empty(), own.trim().is_empty()) {
                (_, true) => imported,
                (true, false) => own,
                (false, false) => format!("{imported}<br>{own}"),
            };
            let value = if field == "support" && merged.trim().is_empty() {
                None
            } else {
                Some(merged)
            };
            update.execute(params![id, value])?;
        }
        drop(update);
        tx.execute_batch(&format!("ALTER TABLE card DROP COLUMN {imported_col}"))?;
    }
    tx.commit()
}

/// Migrations for older databases, each call idempotent
fn migrate_schema(conn: &Connection, app_dir: &Path) -> rusqlite::Result<()> {
    // v1.2.0 manual todo order, numbered sort first, contiguous per plan via set_todo_position
    add_column_if_missing(conn, "todo", "position", "INTEGER DEFAULT NULL")?;
    // v1.2.0 todo time is whole minutes now, round decimals from older releases
    conn.execute_batch("UPDATE todo_stats SET time_spent_minutes = ROUND(time_spent_minutes);")?;
    // Runs before the media-path pass, which reads uploaded HTML from front, back and support
    fold_imported_columns(conn)?;
    // v1.3.0 media paths relative to the app data dir
    migrate_media_paths(conn, app_dir)?;
    // Runs after the media-path pass, which reads the old per-side columns
    add_column_if_missing(conn, "card", "media", "TEXT NOT NULL DEFAULT '[]'")?;
    fold_card_media(conn)?;
    // v1.5.0 skip a todo for today only, cleared on rollover and frequency change
    add_column_if_missing(conn, "todo", "is_skipped", "BOOLEAN NOT NULL DEFAULT FALSE")?;
    // Optional page a notebook link points at, so a logged todo can jump to one page rather
    // than the notebook's first. ALTER can't carry the page FK, so the page-delete path nulls
    // this by hand for migrated databases
    add_column_if_missing(conn, "todo_stat_group", "page_id", "INTEGER")?;
    // Deck identity kept after deletion, so same-named decks never merge into one card
    add_column_if_missing(conn, "group_stats", "origin_group_id", "INTEGER")?;
    conn.execute_batch(
        "UPDATE group_stats SET origin_group_id = group_id
         WHERE origin_group_id IS NULL AND group_id IS NOT NULL;",
    )?;
    drop_stat_archive(conn)?;
    add_column_if_missing(conn, "card", "is_cram", "BOOLEAN NOT NULL DEFAULT FALSE")?;
    add_column_if_missing(conn, "scheduler", "cram_done", "INTEGER NOT NULL DEFAULT 0")?;
    // A logged todo's units split into a number and a unit variant
    add_column_if_missing(conn, "todo_stats", "num_value", "FLOAT")?;
    add_column_if_missing(conn, "todo_stats", "variant_id", "INTEGER")?;
    add_column_if_missing(conn, "todo", "variant_id", "INTEGER")?;
    migrate_legacy_units(conn)?;
    scope_units_to_plans(conn)?;
    add_column_if_missing(conn, "unit_variant", "plural", "TEXT")?;
    add_column_if_missing(conn, "todo_stats", "todo_position", "INTEGER")?;
    number_unpositioned_todos(conn)?;
    add_column_if_missing(conn, "\"group\"", "card_layout", "TEXT")?;
    add_card_last_seen(conn)?;
    // v1.6.0 stat rows are kept after their deck and plan are deleted, so a reused rowid would mix their history into a new one
    // Runs last so the rebuilt tables include every column added above
    rebuild_with_autoincrement(
        conn,
        "plan",
        r#"CREATE TABLE "plan_rebuild" (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL
        );"#,
        "id, name",
        "SELECT MAX(v) FROM (
            SELECT COALESCE(MAX(id), 0) AS v FROM plan
            UNION ALL SELECT COALESCE(MAX(plan_id), 0) FROM group_stats
            UNION ALL SELECT COALESCE(MAX(plan_id), 0) FROM todo_stats
         )",
    )?;
    rebuild_with_autoincrement(
        conn,
        "group",
        r#"CREATE TABLE "group_rebuild" (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            plan_id INTEGER,
            name TEXT NOT NULL,
            group_type TEXT NOT NULL
                CHECK(group_type IN ('deck', 'notebook')),
            card_layout TEXT,
            FOREIGN KEY(plan_id)
                REFERENCES plan(id)
                ON DELETE SET NULL
        );"#,
        "id, plan_id, name, group_type, card_layout",
        r#"SELECT MAX(v) FROM (
            SELECT COALESCE(MAX(id), 0) AS v FROM "group"
            UNION ALL SELECT COALESCE(MAX(origin_group_id), 0) FROM group_stats
            UNION ALL SELECT COALESCE(MAX(group_id), 0) FROM group_stats
            UNION ALL SELECT COALESCE(MAX(group_id), 0) FROM todo_stat_group
         )"#,
    )?;
    rebuild_with_autoincrement(
        conn,
        "group_stats",
        r#"CREATE TABLE "group_stats_rebuild" (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            group_id INTEGER,
            origin_group_id INTEGER,
            plan_id INTEGER NOT NULL,
            plan_name TEXT NOT NULL DEFAULT '',
            group_name TEXT NOT NULL,
            date DATE NOT NULL,
            num_promote INTEGER NOT NULL DEFAULT 0,
            num_demote INTEGER NOT NULL DEFAULT 0,
            num_new INTEGER NOT NULL DEFAULT 0,
            time_spent_minutes FLOAT NOT NULL DEFAULT 0,
            retention_rate REAL NOT NULL DEFAULT 0,
            FOREIGN KEY(group_id)
                REFERENCES "group"(id)
                ON DELETE SET NULL
        );"#,
        "id, group_id, origin_group_id, plan_id, plan_name, group_name, date,
         num_promote, num_demote, num_new, time_spent_minutes, retention_rate",
        "SELECT COALESCE(MAX(id), 0) FROM group_stats",
    )?;
    // Added after the plan rebuild above, which only carries id and name across
    add_column_if_missing(conn, "plan", "longest_streak", "INTEGER NOT NULL DEFAULT 0")?;
    add_column_if_missing(conn, "plan", "is_disabled", "BOOLEAN NOT NULL DEFAULT FALSE")?;

    // Backfill a scheduler for any deck predating per-deck schedulers
    conn.execute_batch(
        r#"INSERT INTO scheduler (group_id, max_new, max_review, can_overflow)
           SELECT id, 20, 50, FALSE FROM "group"
           WHERE group_type = 'deck' AND id NOT IN (SELECT group_id FROM scheduler);"#,
    )?;
    // v1.8.1 rename is_searchable to show_similar, flag now gates the studied card's own panel
    rename_column_if_present(conn, "card", "is_searchable", "show_similar")?;
    // Older notebook merges orphaned logged page links
    conn.execute_batch(
        r#"UPDATE todo_stat_group
           SET group_id = (SELECT p.group_id FROM page p WHERE p.id = todo_stat_group.page_id),
               group_name = (SELECT g.name FROM page p JOIN "group" g ON g.id = p.group_id
                             WHERE p.id = todo_stat_group.page_id)
           WHERE group_id IS NULL AND page_id IN (SELECT id FROM page);"#,
    )?;
    conn.execute_batch("DROP TABLE IF EXISTS deck_reset;")?;
    add_column_if_missing(conn, "scheduler", "pending_minutes", "FLOAT NOT NULL DEFAULT 0")?;
    add_column_if_missing(conn, "scheduler", "pending_date", "TEXT")?;
    add_column_if_missing(conn, "scheduler", "skip_from", "TEXT")?;
    add_column_if_missing(conn, "scheduler", "skip_until", "TEXT")?;
    drop_column_if_present(conn, "scheduler", "is_skipped")?;
    drop_overdue_flag(conn)?;
    drop_scheduler_studied(conn)?;
    drop_column_if_present(conn, "scheduler", "last_synced_date")?;
    // A deck has one stats row per plan per day, older lines fold together first
    fold_same_day_stats(conn)?;
    conn.execute_batch(
        "CREATE UNIQUE INDEX IF NOT EXISTS group_stats_one_per_day ON group_stats(group_id, plan_id, date);
         CREATE INDEX IF NOT EXISTS card_grade_log_card ON card_grade_log(card_id);
         CREATE INDEX IF NOT EXISTS card_group ON card(group_id);",
    )?;
    // Runs before the entry pass, which names categories through this table
    constrain_plan_categories(conn)?;
    entry_categories_to_masks(conn)?;
    constrain_todo_categories(conn)?;
    // After the todo_stats rebuild above, which carries only its own column list
    add_column_if_missing(conn, "todo_stats", "num_fraction", "TEXT")?;
    rename_unsafe_media(conn, app_dir)?;
    // Every import before this column came from Anki
    add_column_if_missing(conn, "card", "import_source", "TEXT")?;
    conn.execute_batch("UPDATE card SET import_source = 'anki' WHERE is_uploaded = TRUE AND import_source IS NULL;")?;
    keep_logged_link_ids(conn)?;
    never_reuse_todo_ids(conn)
}

/// A logged link keeps the id of its deck, notebook or resource after that item is deleted
fn keep_logged_link_ids(conn: &Connection) -> rusqlite::Result<()> {
    add_column_if_missing(conn, "todo_stat_group", "origin_group_id", "INTEGER")?;
    add_column_if_missing(conn, "todo_stat_resource", "origin_resource_id", "INTEGER")?;
    conn.execute_batch(
        "UPDATE todo_stat_group SET origin_group_id = group_id
         WHERE origin_group_id IS NULL AND group_id IS NOT NULL;
         UPDATE todo_stat_resource SET origin_resource_id = resource_id
         WHERE origin_resource_id IS NULL AND resource_id IS NOT NULL;",
    )?;
    rebuild_with_autoincrement(
        conn,
        "resource",
        r#"CREATE TABLE "resource_rebuild" (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            plan_id INTEGER NOT NULL,
            name TEXT NOT NULL,
            type TEXT,
            url TEXT,
            notes TEXT,
            FOREIGN KEY(plan_id)
                REFERENCES plan(id)
                ON DELETE CASCADE
        );"#,
        "id, plan_id, name, type, url, notes",
        "SELECT MAX(v) FROM (
            SELECT COALESCE(MAX(id), 0) AS v FROM resource
            UNION ALL SELECT COALESCE(MAX(origin_resource_id), 0) FROM todo_stat_resource
         )",
    )
}

/// Runs after constrain_todo_categories, whose rebuild carries no counter
fn never_reuse_todo_ids(conn: &Connection) -> rusqlite::Result<()> {
    rebuild_with_autoincrement(
        conn,
        "todo",
        r#"CREATE TABLE "todo_rebuild" (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            plan_id INTEGER NOT NULL,
            text TEXT NOT NULL,
            frequency INTEGER DEFAULT 127,
            category INTEGER NOT NULL DEFAULT 64 CHECK(category > 0),
            is_done BOOLEAN NOT NULL DEFAULT FALSE,
            is_disabled BOOLEAN NOT NULL DEFAULT FALSE,
            is_skipped BOOLEAN NOT NULL DEFAULT FALSE,
            position INTEGER DEFAULT NULL,
            variant_id INTEGER,
            FOREIGN KEY(plan_id)
                REFERENCES plan(id)
                ON DELETE CASCADE
        );"#,
        "id, plan_id, text, frequency, category, is_done, is_disabled, is_skipped, position, variant_id",
        "SELECT MAX(v) FROM (
            SELECT COALESCE(MAX(id), 0) AS v FROM todo
            UNION ALL SELECT COALESCE(MAX(todo_id), 0) FROM todo_stats
         )",
    )
}

pub const UPGRADE_BACKUP: &str = "Backup Before Last Update";

/// Opens the database, copying it first when this version has to upgrade it, and putting the copy
/// back when the upgrade fails so the older version can still open it
pub fn open_database(app_dir: &Path) -> rusqlite::Result<Connection> {
    let db_path = app_dir.join("database.db");
    let existed = db_path.exists();
    let conn = Connection::open(&db_path)?;
    let version: u32 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    let backup = (existed && version != SCHEMA_VERSION)
        .then(|| match back_up_database(&conn, app_dir) {
            Ok(path) => Some(path),
            Err(e) => {
                log::error!("couldn't copy the database before upgrading it: {e}");
                None
            }
        })
        .flatten();
    let upgraded = init_schema(&conn, app_dir).and_then(|_| conn.pragma_update(None, "user_version", SCHEMA_VERSION));
    let Err(e) = upgraded else { return Ok(conn) };
    log::error!("database upgrade failed: {e}");
    drop(conn);
    if let Some(backup) = backup {
        for leftover in ["database.db-wal", "database.db-shm", "database.db-journal"] {
            let _ = std::fs::remove_file(app_dir.join(leftover));
        }
        if let Err(e) = std::fs::copy(&backup, &db_path) {
            log::error!("couldn't put the database copy back: {e}");
        }
    }
    Err(e)
}

/// The new copy is finished before it replaces the last one
fn back_up_database(conn: &Connection, app_dir: &Path) -> Result<std::path::PathBuf, String> {
    let dir = app_dir.join(UPGRADE_BACKUP);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let (tmp, dest) = (dir.join("database.tmp"), dir.join("database.db"));
    let _ = std::fs::remove_file(&tmp);
    conn.execute("VACUUM INTO ?1", [tmp.to_string_lossy()]).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &dest).map_err(|e| e.to_string())?;
    Ok(dest)
}

/// The spellings a stored reference to a media file can take: raw, HTML-escaped and percent-encoded
fn media_reference_forms(subdir: &str, name: &str) -> Vec<String> {
    let html = name.replace('&', "&amp;").replace('"', "&quot;").replace('\'', "&#39;").replace('<', "&lt;").replace('>', "&gt;");
    let pct: String = name
        .bytes()
        .map(|b| if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') { (b as char).to_string() } else { format!("%{b:02X}") })
        .collect();
    let mut forms = vec![format!("{subdir}/{name}"), format!("{subdir}/{html}"), format!("{subdir}/{pct}")];
    forms.dedup();
    forms
}

/// Replaces whole references only, so one name that prefixes another is never cut into
fn replace_media_reference(text: &str, from: &str, to: &str) -> Option<String> {
    let ends = |rest: &str| rest.chars().next().map_or(true, |c| matches!(c, '"' | '\'' | '<' | '>' | '?' | '#' | '&' | ')' | ']' | ',' | '\\') || c.is_whitespace() || c.is_control());
    let mut out = String::with_capacity(text.len());
    let mut last = 0;
    let mut changed = false;
    for (i, _) in text.match_indices(from) {
        if i < last || !ends(&text[i + from.len()..]) {
            continue;
        }
        out.push_str(&text[last..i]);
        out.push_str(to);
        last = i + from.len();
        changed = true;
    }
    changed.then(|| {
        out.push_str(&text[last..]);
        out
    })
}

/// Media named before names were cleaned can't sync through To Go, so each referenced one is copied
/// to a UUID name and its references follow, while the old file stays for the orphan sweep
fn rename_unsafe_media(conn: &Connection, app_dir: &Path) -> rusqlite::Result<()> {
    use crate::app_utils::paths::{uuid_media_name, MEDIA_SUBDIRS};
    use crate::app_utils::togo::valid_media_path;
    let mut unsafe_files: Vec<(&str, String)> = Vec::new();
    for subdir in MEDIA_SUBDIRS {
        let Ok(entries) = std::fs::read_dir(app_dir.join(subdir)) else { continue };
        for entry in entries.flatten() {
            let Some(name) = entry.file_name().to_str().map(str::to_string) else { continue };
            let os_file = name.starts_with('.') || name.eq_ignore_ascii_case("thumbs.db") || name.eq_ignore_ascii_case("desktop.ini");
            if !os_file && entry.path().is_file() && !valid_media_path(&format!("{subdir}/{name}")) {
                unsafe_files.push((subdir, name));
            }
        }
    }
    if unsafe_files.is_empty() {
        return Ok(());
    }
    // Longest first, so a name that is a prefix of another is handled after it
    unsafe_files.sort_by_key(|(_, name)| std::cmp::Reverse(name.len()));

    let tx = conn.unchecked_transaction()?;
    let mut cards: Vec<(i64, [Option<String>; 4])> = tx
        .prepare("SELECT id, media, front, back, support FROM card")?
        .query_map([], |r| Ok((r.get(0)?, [r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?])))?
        .collect::<rusqlite::Result<_>>()?;
    let mut pages: Vec<(i64, [Option<String>; 2])> = tx
        .prepare("SELECT id, content, audio_file FROM page")?
        .query_map([], |r| Ok((r.get(0)?, [r.get(1)?, r.get(2)?])))?
        .collect::<rusqlite::Result<_>>()?;
    let mut dirty_cards = std::collections::HashSet::new();
    let mut dirty_pages = std::collections::HashSet::new();

    for (subdir, name) in unsafe_files {
        let forms = media_reference_forms(subdir, &name);
        let used = |t: &Option<String>| t.as_deref().is_some_and(|t| forms.iter().any(|f| replace_media_reference(t, f, "").is_some()));
        let referenced = cards.iter().any(|(_, cols)| cols.iter().any(used)) || pages.iter().any(|(_, cols)| cols.iter().any(used));
        if !referenced {
            continue;
        }
        let ext = Path::new(&name).extension().and_then(|e| e.to_str()).unwrap_or("");
        let new_rel = format!("{subdir}/{}", uuid_media_name(ext));
        if let Err(e) = std::fs::copy(app_dir.join(subdir).join(&name), app_dir.join(&new_rel)) {
            log::warn!("could not copy {subdir}/{name} to a syncable name: {e}");
            continue;
        }
        let rewrite = |cols: &mut [Option<String>]| {
            let mut changed = false;
            for col in cols.iter_mut().flatten() {
                for form in &forms {
                    if let Some(next) = replace_media_reference(col, form, &new_rel) {
                        *col = next;
                        changed = true;
                    }
                }
            }
            changed
        };
        for (id, cols) in cards.iter_mut() {
            if rewrite(cols) {
                dirty_cards.insert(*id);
            }
        }
        for (id, cols) in pages.iter_mut() {
            if rewrite(cols) {
                dirty_pages.insert(*id);
            }
        }
    }

    for (id, [media, front, back, support]) in cards.iter().filter(|(id, _)| dirty_cards.contains(id)) {
        tx.execute("UPDATE card SET media = ?1, front = ?2, back = ?3, support = ?4 WHERE id = ?5", params![media, front, back, support, id])?;
    }
    for (id, [content, audio]) in pages.iter().filter(|(id, _)| dirty_pages.contains(id)) {
        tx.execute("UPDATE page SET content = ?1, audio_file = ?2 WHERE id = ?3", params![content, audio, id])?;
    }
    tx.commit()
}

/// Rebuilds todo so a category is always set, a missing one becoming Culture
fn constrain_todo_categories(conn: &Connection) -> rusqlite::Result<()> {
    let sql: String = conn.query_row(
        "SELECT COALESCE(MAX(sql), '') FROM sqlite_master WHERE type = 'table' AND name = 'todo'",
        [],
        |r| r.get(0),
    )?;
    if sql.contains("CHECK(category > 0)") {
        return Ok(());
    }
    const COLUMNS: &str = "id, plan_id, text, frequency, is_done, is_disabled, is_skipped, position, variant_id";
    // Foreign keys off so dropping the old table doesn't cascade into the link tables
    conn.execute_batch("PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON;")?;
    let rebuild = || -> rusqlite::Result<()> {
        let tx = conn.unchecked_transaction()?;
        tx.execute_batch(&format!(
            r#"
            CREATE TABLE todo_rebuild (
                id INTEGER PRIMARY KEY,
                plan_id INTEGER NOT NULL,
                text TEXT NOT NULL,
                frequency INTEGER DEFAULT 127,
                category INTEGER NOT NULL DEFAULT 64 CHECK(category > 0),
                is_done BOOLEAN NOT NULL DEFAULT FALSE,
                is_disabled BOOLEAN NOT NULL DEFAULT FALSE,
                is_skipped BOOLEAN NOT NULL DEFAULT FALSE,
                position INTEGER DEFAULT NULL,
                variant_id INTEGER,
                FOREIGN KEY(plan_id)
                    REFERENCES plan(id)
                    ON DELETE CASCADE
            );
            UPDATE todo SET frequency = 127 WHERE frequency IS NULL;
            INSERT INTO todo_rebuild ({COLUMNS}, category)
                SELECT {COLUMNS}, CASE WHEN CAST(category AS INTEGER) > 0 THEN CAST(category AS INTEGER) ELSE 64 END FROM todo;
            DROP TABLE todo;
            ALTER TABLE todo_rebuild RENAME TO todo;
            "#
        ))?;
        tx.commit()
    };
    let result = rebuild();
    conn.execute_batch("PRAGMA legacy_alter_table = OFF; PRAGMA foreign_keys = ON;")?;
    result
}

/// Rebuilds plan_category with its checks, dropping rows that break them
fn constrain_plan_categories(conn: &Connection) -> rusqlite::Result<()> {
    let sql: String = conn.query_row(
        "SELECT COALESCE(MAX(sql), '') FROM sqlite_master WHERE type = 'table' AND name = 'plan_category'",
        [],
        |r| r.get(0),
    )?;
    if sql.contains("CHECK") {
        return Ok(());
    }
    let tx = conn.unchecked_transaction()?;
    tx.execute_batch(
        r#"
        CREATE TABLE plan_category_rebuild (
            plan_id INTEGER NOT NULL,
            bit INTEGER NOT NULL CHECK(bit IN (1, 2, 4, 8, 16, 32, 64, 128, 256)),
            name TEXT,
            color TEXT NOT NULL,
            PRIMARY KEY(plan_id, bit),
            CHECK((bit >= 128) = (name IS NOT NULL))
        );
        INSERT INTO plan_category_rebuild (plan_id, bit, name, color)
            SELECT plan_id, bit, CASE WHEN bit >= 128 THEN name END, color FROM plan_category
            WHERE bit IN (1, 2, 4, 8, 16, 32, 64, 128, 256)
              AND color IS NOT NULL
              AND (bit < 128 OR name IS NOT NULL);
        DROP TABLE plan_category;
        ALTER TABLE plan_category_rebuild RENAME TO plan_category;
        "#,
    )?;
    tx.commit()
}

/// Logged entries used to store category names, now the same bitmask a todo does
/// A name its plan doesn't have is dropped, and an entry left with none becomes Culture
fn entry_categories_to_masks(conn: &Connection) -> rusqlite::Result<()> {
    let declared: String = conn
        .prepare("PRAGMA table_info(todo_stats)")?
        .query_map([], |row| Ok((row.get::<_, String>(1)?, row.get::<_, String>(2)?)))?
        .filter_map(|r| r.ok())
        .find(|(name, _)| name == "category")
        .map(|(_, ty)| ty)
        .unwrap_or_default();
    if !declared.eq_ignore_ascii_case("TEXT") {
        return Ok(());
    }

    let rows: Vec<(i64, i64, String)> = conn
        .prepare("SELECT id, plan_id, CAST(category AS TEXT) FROM todo_stats")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<rusqlite::Result<_>>()?;
    let mut plan_cats = std::collections::HashMap::new();
    let mut masks = Vec::with_capacity(rows.len());
    for (id, plan_id, labels) in rows {
        if !plan_cats.contains_key(&plan_id) {
            plan_cats.insert(plan_id, crate::crud::categories::get_plan_categories(plan_id, conn)?);
        }
        let cats = &plan_cats[&plan_id];
        let mask = labels.split(',').map(|l| l.trim().to_lowercase()).fold(0, |mask, label| {
            // "Other" is the old name for Culture
            let label = if label == "other" { "culture".to_string() } else { label };
            match cats.iter().find(|c| c.label.to_lowercase() == label) {
                Some(c) => mask | c.bit,
                None => mask,
            }
        });
        masks.push((id, if mask == 0 { 64 } else { mask }));
    }

    const COLUMNS: &str = "id, todo_id, plan_id, plan_name, date, text, details, time_spent_minutes, num_value, variant_id, num_unit, todo_position";
    // Foreign keys off so dropping the old table doesn't cascade into the link tables
    conn.execute_batch("PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON;")?;
    let rebuild = || -> rusqlite::Result<()> {
        let tx = conn.unchecked_transaction()?;
        tx.execute_batch(&format!(
            r#"
            CREATE TABLE todo_stats_rebuild (
                id INTEGER PRIMARY KEY,
                todo_id INTEGER,
                plan_id INTEGER NOT NULL,
                plan_name TEXT NOT NULL DEFAULT '',
                date DATE NOT NULL,
                text TEXT NOT NULL,
                category INTEGER NOT NULL DEFAULT 64 CHECK(category > 0),
                details TEXT,
                time_spent_minutes FLOAT NOT NULL DEFAULT 0,
                num_value FLOAT,
                variant_id INTEGER,
                num_unit TEXT,
                todo_position INTEGER
            );
            INSERT INTO todo_stats_rebuild ({COLUMNS}) SELECT {COLUMNS} FROM todo_stats;
            DROP TABLE todo_stats;
            ALTER TABLE todo_stats_rebuild RENAME TO todo_stats;
            "#
        ))?;
        let mut stmt = tx.prepare("UPDATE todo_stats SET category = ?2 WHERE id = ?1")?;
        for (id, mask) in &masks {
            stmt.execute(params![id, mask])?;
        }
        drop(stmt);
        tx.commit()
    };
    let result = rebuild();
    conn.execute_batch("PRAGMA legacy_alter_table = OFF; PRAGMA foreign_keys = ON;")?;
    result
}

fn drop_column_if_present(conn: &Connection, table: &str, column: &str) -> rusqlite::Result<()> {
    let present = conn
        .prepare(&format!("PRAGMA table_info({table})"))?
        .query_map([], |row| row.get::<_, String>(1))?
        .filter_map(|r| r.ok())
        .any(|name| name == column);
    if present {
        conn.execute_batch(&format!("ALTER TABLE {table} DROP COLUMN {column}"))?;
    }
    Ok(())
}

/// Runs once, while scheduler still holds the studied columns, which now come from the stats row
fn drop_scheduler_studied(conn: &Connection) -> rusqlite::Result<()> {
    let has_counts = conn
        .prepare("PRAGMA table_info(scheduler)")?
        .query_map([], |row| row.get::<_, String>(1))?
        .filter_map(|r| r.ok())
        .any(|name| name == "studied_new");
    if has_counts {
        // Removal used to freeze due flags, it now clears them, while cram survives an unlink
        let tx = conn.unchecked_transaction()?;
        tx.execute_batch(
            r#"UPDATE card SET is_due = FALSE
               WHERE group_id IN (SELECT id FROM "group" WHERE plan_id IS NULL);
               UPDATE scheduler SET cram_done = 0
               WHERE group_id IN (SELECT id FROM "group" WHERE plan_id IS NULL);
               ALTER TABLE scheduler DROP COLUMN studied_new;
               ALTER TABLE scheduler DROP COLUMN studied_review;"#,
        )?;
        tx.commit()?;
    }
    Ok(())
}

/// Runs once, filling the new column from each card's grade history
fn add_card_last_seen(conn: &Connection) -> rusqlite::Result<()> {
    let present = conn
        .prepare("PRAGMA table_info(card)")?
        .query_map([], |row| row.get::<_, String>(1))?
        .filter_map(|r| r.ok())
        .any(|name| name == "last_seen");
    if !present {
        let tx = conn.unchecked_transaction()?;
        tx.execute_batch(
            "ALTER TABLE card ADD COLUMN last_seen TEXT DEFAULT NULL;
             UPDATE card SET last_seen = (SELECT MAX(graded_at) FROM card_grade_log WHERE card_id = card.id);",
        )?;
        tx.commit()?;
    }
    Ok(())
}

/// Runs once, while is_overdue still exists, also clearing deck stat rows that hold only time
fn drop_overdue_flag(conn: &Connection) -> rusqlite::Result<()> {
    let has_flag = conn
        .prepare("PRAGMA table_info(card)")?
        .query_map([], |row| row.get::<_, String>(1))?
        .filter_map(|r| r.ok())
        .any(|name| name == "is_overdue");
    if has_flag {
        conn.execute_batch(
            "DELETE FROM group_stats WHERE num_new = 0 AND num_promote = 0 AND num_demote = 0;
             ALTER TABLE card DROP COLUMN is_overdue;",
        )?;
    }
    Ok(())
}

/// Creates all tables idempotently and enables foreign keys
pub fn init_schema(conn: &Connection, app_dir: &Path) -> rusqlite::Result<()> {
    conn.execute_batch(r#"
            PRAGMA foreign_keys = ON;

            -- AUTOINCREMENT not plain rowid, group_stats still has plan_id after the plan is deleted,
            -- so a reused id would attach that history to the next plan
            CREATE TABLE IF NOT EXISTS plan (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                longest_streak INTEGER NOT NULL DEFAULT 0, -- cache of the longest active-day run, recomputed by get_plan_streak
                is_disabled BOOLEAN NOT NULL DEFAULT FALSE -- hidden from the homepage, greyed on the plan list
            );

            -- AUTOINCREMENT because todo_stats.todo_id outlives the todo
            CREATE TABLE IF NOT EXISTS todo (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                plan_id INTEGER NOT NULL,

                text TEXT NOT NULL,
                frequency INTEGER DEFAULT 127, -- 0b1111111 (every day)
                category INTEGER NOT NULL DEFAULT 64 CHECK(category > 0), -- 0b1000000 (culture)

                is_done BOOLEAN NOT NULL DEFAULT FALSE,
                is_disabled BOOLEAN NOT NULL DEFAULT FALSE, -- disabled by frequency or skip
                is_skipped BOOLEAN NOT NULL DEFAULT FALSE, -- skipped for today, resets on rollover

                position INTEGER DEFAULT NULL, -- manual order, contiguous 1..N per plan
                variant_id INTEGER,

                FOREIGN KEY(plan_id)
                    REFERENCES plan(id)
                    ON DELETE CASCADE
            );

            -- AUTOINCREMENT like plan, group_stats.origin_group_id is still set after the deck is deleted,
            -- so an id must never go to a second deck
            CREATE TABLE IF NOT EXISTS "group" (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                plan_id INTEGER,

                name TEXT NOT NULL,

                group_type TEXT NOT NULL
                    CHECK(group_type IN ('deck', 'notebook')),

                card_layout TEXT, -- deck card part order as JSON, NULL is the default

                FOREIGN KEY(plan_id)
                    REFERENCES plan(id)
                    ON DELETE SET NULL
            );

            CREATE TABLE IF NOT EXISTS scheduler (
                group_id INTEGER PRIMARY KEY,

                max_new INTEGER NOT NULL,

                max_review INTEGER NOT NULL,

                can_overflow BOOLEAN NOT NULL DEFAULT FALSE, -- ex) 10/20 --> 20/20 (F) or 30/20 (T)

                cram_done INTEGER NOT NULL DEFAULT 0, -- cram cards resolved today

                pending_minutes FLOAT NOT NULL DEFAULT 0, -- study time held until the day's first rating
                pending_date TEXT, -- day the pending time belongs to

                skip_from TEXT, -- first day the deck sits out its tick, null when not skipped
                skip_until TEXT, -- day the deck comes back, null while the skip has no end

                FOREIGN KEY(group_id)
                    REFERENCES "group"(id)
                    ON DELETE CASCADE
            );



            CREATE TABLE IF NOT EXISTS card (
                id INTEGER PRIMARY KEY,
                group_id INTEGER NOT NULL,

                front TEXT NOT NULL,
                back TEXT NOT NULL,

                support TEXT, -- HTML on uploaded cards, plain text otherwise
                media TEXT NOT NULL DEFAULT '[]', -- ordered JSON list of side, kind and path

                tier INTEGER NOT NULL DEFAULT 0,
                ease FLOAT NOT NULL DEFAULT 0, -- (-.12 -.05 +.02 +.06)
                sequence INTEGER NOT NULL DEFAULT 0, -- set to tier's value, decrements 1 per day, and due when <= 0

                show_similar BOOLEAN NOT NULL DEFAULT FALSE,
                is_uploaded BOOLEAN NOT NULL DEFAULT FALSE, -- fields hold Anki's HTML
                import_source TEXT, -- anki, csv, json, tsv or txt, NULL on cards made in Toast

                is_due BOOLEAN NOT NULL DEFAULT FALSE, -- flagged to TRUE by scheduler
                is_paused BOOLEAN NOT NULL DEFAULT FALSE, -- ignored by scheduler, does not progress sequence
                is_cram BOOLEAN NOT NULL DEFAULT FALSE, -- set when a review card is demoted, cleared by day tick or Got It

                position INTEGER DEFAULT NULL, -- zipper order set on deck merge, tiebreaker in fill_track
                last_seen TEXT DEFAULT NULL, -- date of the latest grade, kept through a reset

                FOREIGN KEY(group_id)
                    REFERENCES "group"(id)
                    ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS page (
                id INTEGER PRIMARY KEY,
                group_id INTEGER NOT NULL,

                title TEXT NOT NULL,
                description TEXT,

                content TEXT NOT NULL DEFAULT '{}',
                audio_file TEXT,

                created_date DATE NOT NULL,

                FOREIGN KEY(group_id)
                    REFERENCES "group"(id)
                    ON DELETE CASCADE
            );

            -- AUTOINCREMENT because todo_stat_resource.origin_resource_id outlives the resource
            CREATE TABLE IF NOT EXISTS resource (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                plan_id INTEGER NOT NULL,
                name TEXT NOT NULL,
                type TEXT,
                url TEXT,
                notes TEXT,

                FOREIGN KEY(plan_id)
                    REFERENCES plan(id)
                    ON DELETE CASCADE
            );

            -- todo + resource join table
            CREATE TABLE IF NOT EXISTS todo_resource (
                todo_id INTEGER NOT NULL,
                resource_id INTEGER NOT NULL,
                PRIMARY KEY(todo_id, resource_id),

                FOREIGN KEY(todo_id)
                    REFERENCES todo(id)
                    ON DELETE CASCADE,

                FOREIGN KEY(resource_id)
                    REFERENCES resource(id)
                    ON DELETE CASCADE
            );

            -- todo + group join table
            CREATE TABLE IF NOT EXISTS todo_group (
                todo_id INTEGER NOT NULL,
                group_id INTEGER NOT NULL,
                PRIMARY KEY(todo_id, group_id),

                FOREIGN KEY(todo_id)
                    REFERENCES todo(id)
                    ON DELETE CASCADE,

                FOREIGN KEY(group_id)
                    REFERENCES "group"(id)
                    ON DELETE CASCADE
            );

            -- Stat table for a DECK ONLY (SRS), deprecated from Notebooks
            CREATE TABLE IF NOT EXISTS group_stats(
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                group_id INTEGER, -- NULL when the deck is deleted, how the stats page detects a dead deck
                origin_group_id INTEGER, -- still set after deletion, so same-named decks never merge into one card
                plan_id INTEGER NOT NULL, -- no FK, value persists after plan deletion so stats stay browsable
                plan_name TEXT NOT NULL DEFAULT '', -- kept for display after plan deletion, synced on rename

                group_name TEXT NOT NULL,
                date DATE NOT NULL,

                num_promote INTEGER NOT NULL DEFAULT 0, -- review card increasing in tier
                num_demote INTEGER NOT NULL DEFAULT 0, -- review card decreasing in tier (or tier 0 -> tier 0)
                num_new INTEGER NOT NULL DEFAULT 0, -- new card studied
                time_spent_minutes FLOAT NOT NULL DEFAULT 0,
                retention_rate REAL NOT NULL DEFAULT 0,

                FOREIGN KEY(group_id)
                    REFERENCES "group"(id)
                    ON DELETE SET NULL
            );

            -- Per-plan category colors and the two custom categories
            -- No FK so a deleted plan's entries keep their category names and colors
            CREATE TABLE IF NOT EXISTS plan_category (
                plan_id INTEGER NOT NULL,
                bit INTEGER NOT NULL CHECK(bit IN (1, 2, 4, 8, 16, 32, 64, 128, 256)),
                name TEXT, -- custom slots only
                color TEXT NOT NULL, -- a built-in has a row only while its color is overridden
                PRIMARY KEY(plan_id, bit),
                CHECK((bit >= 128) = (name IS NOT NULL))
            );

            -- Which categories a deck's time counts for in one plan, a deck with none has no row
            -- No FK so the choice survives unlinking and deletion, like group_stats
            CREATE TABLE IF NOT EXISTS deck_category (
                plan_id INTEGER NOT NULL,
                deck_key TEXT NOT NULL, -- 'o:' and the deck id, or 'n:' and the name for old rows with no id
                category INTEGER NOT NULL CHECK(category > 0), -- bitmask like todo.category
                PRIMARY KEY(plan_id, deck_key)
            );

            -- A custom unit a logged todo counts in (lessons, posts, pages), stored as its spellings
            -- Variants sharing a group_id are one unit, position orders them (lowest is "main"), each plan has its own
            CREATE TABLE IF NOT EXISTS unit_variant (
                id INTEGER PRIMARY KEY,
                group_id INTEGER NOT NULL,
                name TEXT NOT NULL,
                plural TEXT, -- shown for amounts over 1, null when the name never changes
                position INTEGER NOT NULL DEFAULT 0,
                plan_id INTEGER -- owning plan, no FK so a deleted plan's entries keep their unit names
            );

            CREATE TABLE IF NOT EXISTS todo_stats (
                id INTEGER PRIMARY KEY,
                todo_id INTEGER , -- for data and sorting, null if free
                plan_id INTEGER NOT NULL, -- no FK, value persists after plan deletion
                plan_name TEXT NOT NULL DEFAULT '', -- kept for display after plan deletion, synced on rename

                date DATE NOT NULL,

                text TEXT NOT NULL, -- pulled from the todo's name, locked in
                category INTEGER NOT NULL DEFAULT 64 CHECK(category > 0), -- bitmask like todo.category, named by plan_category

                details TEXT,

                time_spent_minutes FLOAT NOT NULL DEFAULT 0,
                -- How much got done and its unit variant, both filled or both empty
                -- No FK on variant_id so the delete guard stays in one place, live name comes via a join
                num_value FLOAT,
                variant_id INTEGER,
                num_unit TEXT, -- retired free-text units, kept only so older databases can migrate
                todo_position INTEGER, -- the todo's order number when it was deleted
                num_fraction TEXT -- the amount as typed when it was a fraction, num_value holds its value
            );

            -- todo_stat + group join table
            CREATE TABLE IF NOT EXISTS todo_stat_group (
                stat_id INTEGER NOT NULL,
                group_id INTEGER,
                group_name TEXT NOT NULL, -- flexible until id null
                group_type TEXT,          -- snapshot, kept after group deletion
                page_id INTEGER,          -- optional page in a notebook link, nulled if the page goes
                origin_group_id INTEGER,  -- still set after deletion, so same-named items stay apart

                FOREIGN KEY(stat_id)
                    REFERENCES todo_stats(id)
                    ON DELETE CASCADE,

                FOREIGN KEY(group_id)
                    REFERENCES "group"(id)
                    ON DELETE SET NULL,

                FOREIGN KEY(page_id)
                    REFERENCES page(id)
                    ON DELETE SET NULL
            );

            -- todo_stat + resource join table
            CREATE TABLE IF NOT EXISTS todo_stat_resource (
                stat_id INTEGER NOT NULL,
                resource_id INTEGER,
                resource_name TEXT NOT NULL, -- snapshot, live-overridden via COALESCE until id null
                resource_url TEXT,           -- snapshot of url / type / notes (same persistence as name)
                resource_type TEXT,
                resource_notes TEXT,
                origin_resource_id INTEGER, -- still set after deletion, so same-named items stay apart

                FOREIGN KEY(stat_id)
                    REFERENCES todo_stats(id)
                    ON DELETE CASCADE,

                FOREIGN KEY(resource_id)
                    REFERENCES resource(id)
                    ON DELETE SET NULL
            );

            -- Per-card grade event log
            CREATE TABLE IF NOT EXISTS card_grade_log (
                id         INTEGER PRIMARY KEY,
                card_id    INTEGER NOT NULL,
                grade      INTEGER NOT NULL,
                graded_at  TEXT NOT NULL,
                old_tier   INTEGER NOT NULL,
                new_tier   INTEGER NOT NULL,
                FOREIGN KEY(card_id) REFERENCES card(id) ON DELETE CASCADE
            );

            -- Singleton table
            CREATE TABLE IF NOT EXISTS app_date (
                id INTEGER UNIQUE DEFAULT 0, -- for querying this specific column
                date DATE NOT NULL
            );
            "#
    )?;

    migrate_schema(conn, app_dir)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn app_dir() -> PathBuf {
        PathBuf::from("/home/alice/.local/share/com.toast.app")
    }

    #[test]
    fn unnumbered_todos_follow_the_numbered_in_name_order() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn, &app_dir()).unwrap();
        conn.execute_batch(
            "INSERT INTO plan (id, name) VALUES (1, 'a'), (2, 'b');
             INSERT INTO todo (id, plan_id, text, position) VALUES
                (1, 1, 'zeta', 1), (2, 1, 'Beta', NULL), (3, 1, 'alpha', NULL), (4, 2, 'solo', NULL);",
        )
        .unwrap();
        number_unpositioned_todos(&conn).unwrap();
        let order: Vec<(i64, i64)> = conn
            .prepare("SELECT id, position FROM todo ORDER BY id")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(order, vec![(1, 1), (2, 3), (3, 2), (4, 1)]);
    }

    #[test]
    fn legacy_units_split_at_the_first_number() {
        assert_eq!(parse_legacy_unit("~5 pages"), Some((5.0, "pages".into())));
        assert_eq!(parse_legacy_unit("5.5 chapters"), Some((5.5, "chapters".into())));
        // Word before the number is skipped too
        assert_eq!(parse_legacy_unit("read 5 pages"), Some((5.0, "pages".into())));
        // Everything past the number is the name, spaces and all
        assert_eq!(parse_legacy_unit("3 lessons done"), Some((3.0, "lessons done".into())));
        // Trailing dot stays out of the number
        assert_eq!(parse_legacy_unit("2. articles"), Some((2.0, "articles".into())));
    }

    #[test]
    fn legacy_units_with_no_pair_migrate_to_nothing() {
        // No number at all
        assert_eq!(parse_legacy_unit("pages"), None);
        // Number but no name, neither field fills
        assert_eq!(parse_legacy_unit("5"), None);
        assert_eq!(parse_legacy_unit("  12  "), None);
        assert_eq!(parse_legacy_unit(""), None);
    }

    #[test]
    fn identical_legacy_unit_names_share_one_variant_but_others_stay_apart() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn, &app_dir()).unwrap();
        conn.execute("INSERT INTO plan (name) VALUES ('p')", []).unwrap();
        let plan_id = conn.last_insert_rowid();

        // Same spelling twice, a case variant which is its own unit, an unparseable
        // string, and a bare number
        for raw in ["5 pages", "read 3 pages", "2 Pages", "grandma's address", "10"] {
            conn.execute(
                "INSERT INTO todo_stats (plan_id, date, text, category, num_unit)
                 VALUES (?1, '2026-01-01', 't', 'Reading', ?2)",
                params![plan_id, raw],
            )
            .unwrap();
        }
        migrate_legacy_units(&conn).unwrap();

        // pages is one variant shared by both entries that spelled it that way
        let pages: i64 = conn
            .query_row("SELECT COUNT(*) FROM unit_variant WHERE name = 'pages'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(pages, 1, "identical spellings must not duplicate");
        // pages and Pages differ, so two separate units
        let variants: i64 = conn.query_row("SELECT COUNT(*) FROM unit_variant", [], |r| r.get(0)).unwrap();
        assert_eq!(variants, 2, "different spellings each get their own unit");
        let filled: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM todo_stats WHERE num_value IS NOT NULL AND variant_id IS NOT NULL",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(filled, 3, "the three parseable entries carry units");

        // Each migrated variant anchors its own group, group_id equal to its own id
        let anchored: i64 = conn
            .query_row("SELECT COUNT(*) FROM unit_variant WHERE group_id = id", [], |r| r.get(0))
            .unwrap();
        assert_eq!(anchored, 2, "a fresh variant names its own group");

        // Re-running changes nothing, converted rows skipped, failures stay blank
        migrate_legacy_units(&conn).unwrap();
        let after: i64 = conn.query_row("SELECT COUNT(*) FROM unit_variant", [], |r| r.get(0)).unwrap();
        assert_eq!(after, 2, "a second pass must not add units");
    }

    // group_stats keeps origin_group_id and plan_id after the deck or plan is deleted, so a
    // reused rowid would attach one thing's history to the next
    #[test]
    fn deleted_decks_and_plans_never_hand_their_id_to_the_next_one() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn, &app_dir()).unwrap();

        conn.execute(
            r#"INSERT INTO "group" (name, group_type) VALUES ('deck one', 'deck')"#,
            [],
        )
        .unwrap();
        let first_deck = conn.last_insert_rowid();
        conn.execute(r#"DELETE FROM "group" WHERE id = ?1"#, [first_deck])
            .unwrap();
        conn.execute(
            r#"INSERT INTO "group" (name, group_type) VALUES ('deck two', 'deck')"#,
            [],
        )
        .unwrap();
        assert_ne!(
            conn.last_insert_rowid(),
            first_deck,
            "a new deck must not inherit a deleted deck's stats"
        );

        conn.execute("INSERT INTO plan (name) VALUES ('plan one')", [])
            .unwrap();
        let first_plan = conn.last_insert_rowid();
        conn.execute("DELETE FROM plan WHERE id = ?1", [first_plan])
            .unwrap();
        conn.execute("INSERT INTO plan (name) VALUES ('plan two')", [])
            .unwrap();
        assert_ne!(
            conn.last_insert_rowid(),
            first_plan,
            "a new plan must not inherit a deleted plan's stats"
        );
    }

    // The migration must cover ids freed before it ran, since the row is gone and the max
    // misses it while group_stats still references it and would reuse it for the next deck
    #[test]
    fn upgrading_an_old_database_keeps_freed_ids_out_of_circulation() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE plan (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
            CREATE TABLE "group" (
                id INTEGER PRIMARY KEY,
                plan_id INTEGER,
                name TEXT NOT NULL,
                group_type TEXT NOT NULL CHECK(group_type IN ('deck', 'notebook'))
            );
            CREATE TABLE group_stats(
                id INTEGER PRIMARY KEY,
                group_id INTEGER,
                origin_group_id INTEGER,
                plan_id INTEGER NOT NULL,
                plan_name TEXT NOT NULL DEFAULT '',
                group_name TEXT NOT NULL,
                date DATE NOT NULL,
                num_promote INTEGER NOT NULL DEFAULT 0,
                num_demote INTEGER NOT NULL DEFAULT 0,
                num_new INTEGER NOT NULL DEFAULT 0,
                time_spent_minutes FLOAT NOT NULL DEFAULT 0,
                retention_rate REAL NOT NULL DEFAULT 0
            );
            INSERT INTO plan (id, name) VALUES (7, 'old plan');
            INSERT INTO "group" (id, plan_id, name, group_type) VALUES (9, 7, 'old deck', 'deck');
            -- study logged against both then both deleted, as before an upgrade. group_id goes null
            -- with the deck, origin_group_id is what makes the history addressable so it stays reserved
            INSERT INTO group_stats (group_id, origin_group_id, plan_id, group_name, date, num_new)
            VALUES (NULL, 9, 7, 'old deck', '2026-07-01', 12);
            DELETE FROM "group" WHERE id = 9;
            DELETE FROM plan WHERE id = 7;
            "#,
        )
        .unwrap();

        init_schema(&conn, &app_dir()).unwrap();

        conn.execute("INSERT INTO plan (name) VALUES ('brand new plan')", [])
            .unwrap();
        let new_plan = conn.last_insert_rowid();
        assert!(
            new_plan > 7,
            "a new plan reused id {new_plan}, inheriting the deleted plan's stats"
        );

        conn.execute(
            r#"INSERT INTO "group" (name, group_type) VALUES ('brand new deck', 'deck')"#,
            [],
        )
        .unwrap();
        let new_deck = conn.last_insert_rowid();
        assert!(
            new_deck > 9,
            "a new deck reused id {new_deck}, inheriting the deleted deck's stats"
        );

        // Rebuilding must not have cost anything that was already there
        let kept: i64 = conn
            .query_row("SELECT num_new FROM group_stats WHERE plan_id = 7", [], |r| r.get(0))
            .unwrap();
        assert_eq!(kept, 12, "existing history survives the rebuild");
    }

    #[test]
    fn upgrades_a_real_pre_stat_run_database() {
        // New columns come from migration since CREATE TABLE IF NOT EXISTS leaves a table alone
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE "group" (
                id INTEGER PRIMARY KEY,
                plan_id INTEGER,
                name TEXT NOT NULL,
                group_type TEXT NOT NULL CHECK(group_type IN ('deck', 'notebook'))
            );
            CREATE TABLE group_stats(
                id INTEGER PRIMARY KEY,
                group_id INTEGER,
                plan_id INTEGER NOT NULL,
                plan_name TEXT NOT NULL DEFAULT '',
                group_name TEXT NOT NULL,
                date DATE NOT NULL,
                num_promote INTEGER NOT NULL DEFAULT 0,
                num_demote INTEGER NOT NULL DEFAULT 0,
                num_new INTEGER NOT NULL DEFAULT 0,
                time_spent_minutes FLOAT NOT NULL DEFAULT 0,
                retention_rate REAL NOT NULL DEFAULT 0
            );
            INSERT INTO "group" (id, plan_id, name, group_type) VALUES (1, 1, 'deck a', 'deck');
            INSERT INTO group_stats (id, group_id, plan_id, group_name, date, num_new)
            VALUES (1, 1, 1, 'deck a', '2026-07-01', 4);
            "#,
        )
        .unwrap();

        init_schema(&conn, &app_dir()).unwrap();

        // The stats page reads through here, so this is the query that was failing
        let rows = crate::crud::read::get_group_stats(1, &conn).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].num_new, 4, "the study survives the upgrade");
        assert_eq!(
            rows[0].origin_group_id,
            Some(1),
            "backfilled so the deck keeps its identity"
        );

        // Rebuilt table must keep issuing ids above those in use
        conn.execute(
            "INSERT INTO group_stats (group_id, origin_group_id, plan_id, group_name, date)
             VALUES (1, 1, 1, 'deck a', '2026-07-02')",
            [],
        )
        .unwrap();
        assert!(
            conn.last_insert_rowid() > 1,
            "a new line reused the id of an existing one"
        );
    }

    #[test]
    fn archived_stats_are_dropped_and_same_day_lines_fold() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE "group" (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                plan_id INTEGER,
                name TEXT NOT NULL,
                group_type TEXT NOT NULL CHECK(group_type IN ('deck', 'notebook'))
            );
            CREATE TABLE group_stats(
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                group_id INTEGER,
                origin_group_id INTEGER,
                plan_id INTEGER NOT NULL,
                plan_name TEXT NOT NULL DEFAULT '',
                group_name TEXT NOT NULL,
                date DATE NOT NULL,
                num_promote INTEGER NOT NULL DEFAULT 0,
                num_demote INTEGER NOT NULL DEFAULT 0,
                num_new INTEGER NOT NULL DEFAULT 0,
                time_spent_minutes FLOAT NOT NULL DEFAULT 0,
                retention_rate REAL NOT NULL DEFAULT 0,
                is_merged BOOLEAN NOT NULL DEFAULT FALSE,
                is_archived BOOLEAN NOT NULL DEFAULT FALSE
            );
            CREATE TABLE deck_reset (id INTEGER PRIMARY KEY, origin_group_id INTEGER NOT NULL, date DATE NOT NULL, after_stat_id INTEGER NOT NULL);
            INSERT INTO "group" (id, plan_id, name, group_type) VALUES (1, 1, 'deck a', 'deck');
            INSERT INTO group_stats (group_id, origin_group_id, plan_id, group_name, date, num_new, num_promote, num_demote, is_archived)
            VALUES (1, 1, 1, 'deck a', '2026-07-01', 9, 9, 9, TRUE),
                   (1, 1, 1, 'deck a', '2026-07-01', 4, 3, 1, FALSE),
                   (1, 1, 1, 'deck a', '2026-07-01', 2, 0, 0, FALSE),
                   (1, 1, 1, 'deck a', '2026-07-02', 1, 1, 0, FALSE);
            "#,
        )
        .unwrap();

        init_schema(&conn, &app_dir()).unwrap();

        let rows = crate::crud::read::get_group_stats(1, &conn).unwrap();
        let days: Vec<(String, i64, f64)> = rows.iter().map(|r| (r.date.clone(), r.num_new, r.retention_rate)).collect();
        assert_eq!(
            days,
            vec![("2026-07-02".into(), 1, 0.0), ("2026-07-01".into(), 6, 0.75)],
            "the archived line is gone and the reset split folds into one"
        );
        let cols: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('group_stats') WHERE name IN ('is_archived', 'is_merged')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(cols, 0);
        let reset_table: i64 = conn
            .query_row("SELECT COUNT(*) FROM sqlite_master WHERE name = 'deck_reset'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(reset_table, 0);
    }

    fn setup() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn, &app_dir()).unwrap();
        conn.execute(
            "INSERT INTO \"group\" (id, name, group_type) VALUES (1, 'g', 'deck'), (2, 'n', 'notebook')",
            [],
        )
        .unwrap();
        conn
    }

    /// A card table from before media lists, with one column per side for image and audio
    fn add_legacy_media_columns(conn: &Connection) {
        conn.execute_batch(
            "ALTER TABLE card ADD COLUMN front_image TEXT;
             ALTER TABLE card ADD COLUMN back_image TEXT;
             ALTER TABLE card ADD COLUMN front_audio TEXT;
             ALTER TABLE card ADD COLUMN back_audio TEXT;",
        )
        .unwrap();
    }

    #[test]
    fn migrates_absolute_media_paths_to_relative() {
        let conn = setup();
        add_legacy_media_columns(&conn);
        let stale = "/home/renamed/.local/share/com.toast.app";
        let cur = "/home/alice/.local/share/com.toast.app";

        conn.execute(
            &format!(
                "INSERT INTO card (id, group_id, front, back, support, front_image, back_image, front_audio, back_audio, is_uploaded)
                 VALUES
                 (1, 1, 'plain front mentioning /home/alice/x.png', 'back', NULL,
                  '{cur}/cards/images/a.png', '{stale}/cards/images/b.png',
                  '{cur}/cards/audio/c.mp3', NULL, FALSE),
                 (2, 1, '<img src=\"{cur}/cards/images/d.png\">', '<audio controls src=\"{stale}/cards/audio/e.mp3\"></audio>',
                  '<img src=\"{cur}/cards/images/f.png\">', NULL, NULL, NULL, NULL, TRUE)"
            ),
            [],
        )
        .unwrap();
        conn.execute(
            &format!(
                "INSERT INTO page (id, group_id, title, content, audio_file, created_date)
                 VALUES (1, 2, 'p',
                 '{{\"type\":\"doc\",\"content\":[{{\"type\":\"image\",\"attrs\":{{\"src\":\"{cur}/pages/images/g.png\",\"rawPath\":\"/home/alice/Pictures/orig.png\"}}}}]}}',
                 '{stale}/pages/audio/h.mp4', '2026-01-01')"
            ),
            [],
        )
        .unwrap();

        migrate_media_paths(&conn, &app_dir()).unwrap();

        let (fi, bi, fa, front): (String, String, String, String) = conn
            .query_row(
                "SELECT front_image, back_image, front_audio, front FROM card WHERE id = 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(fi, "cards/images/a.png");
        assert_eq!(bi, "cards/images/b.png");
        assert_eq!(fa, "cards/audio/c.mp3");
        // non-uploaded card text is never rewritten
        assert_eq!(front, "plain front mentioning /home/alice/x.png");

        let (ufront, uback, usupport): (String, String, String) = conn
            .query_row(
                "SELECT front, back, support FROM card WHERE id = 2",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(ufront, "<img src=\"cards/images/d.png\">");
        assert_eq!(uback, "<audio controls src=\"cards/audio/e.mp3\"></audio>");
        assert_eq!(usupport, "<img src=\"cards/images/f.png\">");

        let (content, audio): (String, String) = conn
            .query_row(
                "SELECT content, audio_file FROM page WHERE id = 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert!(content.contains("\"src\":\"pages/images/g.png\""));
        // rawPath synced to the stored copy, not the originally picked file
        assert!(content.contains("\"rawPath\":\"pages/images/g.png\""));
        assert_eq!(audio, "pages/audio/h.mp4");

        // Idempotent, a second run must leave every row byte-identical
        migrate_media_paths(&conn, &app_dir()).unwrap();
        let content2: String = conn
            .query_row("SELECT content FROM page WHERE id = 1", [], |r| r.get(0))
            .unwrap();
        assert_eq!(content, content2);
    }

    #[test]
    fn per_side_media_and_imported_tags_fold_into_one_list_in_display_order() {
        let conn = setup();
        add_legacy_media_columns(&conn);
        conn.execute_batch(
            r#"INSERT INTO card (id, group_id, front, back, support, front_image, back_audio, is_uploaded) VALUES
                (1, 1, 'mine', 'b', NULL, 'cards/images/own.png', 'cards/audio/own.mp3', FALSE),
                (2, 1, '<audio controls src="cards/audio/a.mp3"></audio>word<img src="cards/images/i.png">',
                       'back', '<img src="cards/images/s.png">', 'cards/images/legacy.png', NULL, TRUE);"#,
        )
        .unwrap();

        migrate_schema(&conn, &app_dir()).unwrap();

        let row = |id: i64| -> (String, String, Option<String>) {
            conn.query_row("SELECT media, front, support FROM card WHERE id = ?1", [id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })
            .unwrap()
        };
        assert_eq!(
            row(1),
            (
                r#"[{"side":"front","kind":"image","path":"cards/images/own.png"},{"side":"back","kind":"audio","path":"cards/audio/own.mp3"}]"#.into(),
                "mine".into(),
                None
            )
        );
        assert_eq!(
            row(2),
            (
                concat!(
                    r#"[{"side":"front","kind":"image","path":"cards/images/legacy.png"},"#,
                    r#"{"side":"front","kind":"image","path":"cards/images/i.png"},"#,
                    r#"{"side":"front","kind":"audio","path":"cards/audio/a.mp3"},"#,
                    r#"{"side":"support","kind":"image","path":"cards/images/s.png"}]"#
                )
                .into(),
                "word".into(),
                None
            )
        );
        assert!(!has_column(&conn, "card", "front_image").unwrap());

        // Idempotent once the old columns are gone
        migrate_schema(&conn, &app_dir()).unwrap();
        assert_eq!(row(2).1, "word");
    }

    #[test]
    fn legacy_units_with_no_plans_are_dropped_without_error() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn, &app_dir()).unwrap();
        conn.execute_batch(
            "INSERT INTO unit_variant (id, group_id, name, position) VALUES (1, 1, 'page', 0), (2, 1, 'pages', 1);
             ALTER TABLE unit_variant DROP COLUMN plan_id;",
        )
        .unwrap();
        migrate_schema(&conn, &app_dir()).unwrap();
        migrate_schema(&conn, &app_dir()).unwrap();
        let units: i64 = conn.query_row("SELECT COUNT(*) FROM unit_variant", [], |r| r.get(0)).unwrap();
        assert_eq!(units, 0);
    }

    #[test]
    fn a_media_reference_to_a_missing_file_is_left_alone() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        for sub in ["cards/images", "cards/audio", "pages/images", "pages/audio"] {
            std::fs::create_dir_all(dir.join(sub)).unwrap();
        }
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn, dir).unwrap();
        conn.execute_batch(
            r#"INSERT INTO plan (id, name) VALUES (1, 'p');
               INSERT INTO "group" (id, plan_id, name, group_type) VALUES (1, 1, 'd', 'deck');
               INSERT INTO card (id, group_id, front, back, media) VALUES
                 (1, 1, '<img src="cards/images/gone pic.png">', 'b', '[{"kind":"image","path":"cards/images/gone pic.png"}]');"#,
        ).unwrap();
        init_schema(&conn, dir).unwrap();
        let (front, media): (String, String) = conn.query_row("SELECT front, media FROM card", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert!(front.contains("cards/images/gone pic.png"), "{front}");
        assert!(media.contains("cards/images/gone pic.png"), "{media}");
    }

    #[test]
    fn shared_units_split_per_plan_and_unused_ones_go_to_every_plan() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn, &app_dir()).unwrap();
        conn.execute_batch(
            "INSERT INTO unit_variant (id, group_id, name, position) VALUES (1, 1, 'page', 0), (2, 1, 'pages', 1), (3, 3, 'spare', 0);
             INSERT INTO plan (id, name) VALUES (10, 'a'), (20, 'b');
             INSERT INTO todo (id, plan_id, text, variant_id) VALUES (1, 10, 't', 1);
             INSERT INTO todo_stats (plan_id, date, text, category, num_value, variant_id) VALUES (20, '2026-01-01', 't', 'x', 1, 2);
             ALTER TABLE unit_variant DROP COLUMN plan_id;",
        )
        .unwrap();

        migrate_schema(&conn, &app_dir()).unwrap();

        let names = |plan: i64| -> Vec<String> {
            crate::crud::read::get_units(plan, &conn).unwrap().into_iter().map(|u| u.variants[0].name.clone()).collect()
        };
        assert_eq!(names(10), vec!["page", "spare"]);
        assert_eq!(names(20), vec!["page", "spare"]);
        let (todo_plan, stat_plan): (i64, i64) = conn
            .query_row(
                "SELECT (SELECT v.plan_id FROM todo t JOIN unit_variant v ON v.id = t.variant_id),
                        (SELECT v.plan_id FROM todo_stats t JOIN unit_variant v ON v.id = t.variant_id)",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!((todo_plan, stat_plan), (10, 20));
        let stat_name: String = conn
            .query_row("SELECT v.name FROM todo_stats t JOIN unit_variant v ON v.id = t.variant_id", [], |r| r.get(0))
            .unwrap();
        assert_eq!(stat_name, "pages");
    }

    #[test]
    fn repairs_page_links_orphaned_by_older_notebook_merges() {
        let conn = setup();
        conn.execute_batch(
            "INSERT INTO page (id, group_id, title, created_date) VALUES (7, 2, 'p', '2026-01-01');
             INSERT INTO todo_stats (id, plan_id, date, text, category) VALUES (1, 1, '2026-01-01', 't', 'other');
             INSERT INTO todo_stat_group (stat_id, group_id, group_name, group_type, page_id)
                 VALUES (1, NULL, 'old nb', 'notebook', 7), (1, NULL, 'gone', 'deck', NULL);",
        )
        .unwrap();
        migrate_schema(&conn, &app_dir()).unwrap();
        let rows: Vec<(Option<i64>, String)> = conn
            .prepare("SELECT group_id, group_name FROM todo_stat_group ORDER BY rowid")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        let nb_name: String = conn
            .query_row(r#"SELECT name FROM "group" WHERE id = 2"#, [], |r| r.get(0))
            .unwrap();
        assert_eq!(rows, vec![(Some(2), nb_name), (None, "gone".to_string())]);
    }

    #[test]
    fn folds_imported_columns_into_card_fields() {
        let conn = setup();
        let stale = "/home/renamed/.local/share/com.toast.app";
        conn.execute_batch(
            "ALTER TABLE card ADD COLUMN imported_front TEXT;
             ALTER TABLE card ADD COLUMN imported_back TEXT;
             ALTER TABLE card ADD COLUMN imported_support TEXT;",
        )
        .unwrap();
        conn.execute(
            &format!(
                "INSERT INTO card (id, group_id, front, back, support, imported_front, imported_back, imported_support, is_uploaded)
                 VALUES
                 (1, 1, 'a < b
c', '', 'note', '<img src=\"{stale}/cards/images/a.png\">', 'back html', NULL, TRUE),
                 (2, 1, '', '', NULL, '<b>only anki</b>', '', '', TRUE),
                 (3, 1, 'custom <front>', 'custom back', 'my support', NULL, NULL, NULL, FALSE)"
            ),
            [],
        )
        .unwrap();

        migrate_schema(&conn, &app_dir()).unwrap();

        let sources: Vec<Option<String>> = conn
            .prepare("SELECT import_source FROM card ORDER BY id")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert_eq!(sources, [Some("anki".to_string()), Some("anki".to_string()), None]);

        let fields = |id: i64| -> (String, String, Option<String>, bool) {
            conn.query_row(
                "SELECT front, back, support, is_uploaded FROM card WHERE id = ?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap()
        };
        assert_eq!(
            fields(1),
            (
                "<img src=\"cards/images/a.png\"><br>a &lt; b<br>c".into(),
                "back html".into(),
                Some("note".into()),
                true
            )
        );
        assert_eq!(fields(2), ("<b>only anki</b>".into(), "".into(), None, true));
        assert_eq!(
            fields(3),
            ("custom <front>".into(), "custom back".into(), Some("my support".into()), false)
        );
        let leftover: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('card') WHERE name LIKE 'imported_%'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(leftover, 0);

        conn.execute("UPDATE card SET front = 'edited' WHERE id = 1", []).unwrap();
        migrate_schema(&conn, &app_dir()).unwrap();
        assert_eq!(fields(1).0, "edited");
    }

    #[test]
    fn upgrades_a_real_pre_imported_columns_database() {
        // The card table as released before the imported columns existed
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE card (
                id INTEGER PRIMARY KEY,
                group_id INTEGER NOT NULL,
                front TEXT NOT NULL,
                back TEXT NOT NULL,
                support TEXT,
                imported_support TEXT,
                front_image TEXT,
                back_image TEXT,
                front_audio TEXT,
                back_audio TEXT,
                tier INTEGER NOT NULL DEFAULT 0,
                ease FLOAT NOT NULL DEFAULT 0,
                sequence INTEGER NOT NULL DEFAULT 0,
                show_similar BOOLEAN NOT NULL DEFAULT FALSE,
                is_uploaded BOOLEAN NOT NULL DEFAULT FALSE,
                is_overdue BOOLEAN DEFAULT NULL,
                is_due BOOLEAN NOT NULL DEFAULT FALSE,
                is_paused BOOLEAN NOT NULL DEFAULT FALSE,
                position INTEGER DEFAULT NULL
            );
            INSERT INTO card (id, group_id, front, back, imported_support, support, tier, is_uploaded)
            VALUES
              (1, 1, '<img src="/home/renamed/.local/share/com.toast.app/cards/images/a.png">',
                     '<b>anki back</b>', '<i>anki support</i>', NULL, 3, TRUE),
              (2, 1, 'custom front', 'custom back', NULL, 'my support', 5, FALSE);
            "#,
        )
        .unwrap();

        init_schema(&conn, &app_dir()).unwrap();

        let (front, back, support, tier): (String, String, String, i64) = conn
            .query_row(
                "SELECT front, back, support, tier FROM card WHERE id = 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(front, "", "the image moved into the media list");
        assert_eq!(back, "<b>anki back</b>");
        let media: String = conn
            .query_row("SELECT media FROM card WHERE id = 1", [], |r| r.get(0))
            .unwrap();
        assert_eq!(media, r#"[{"side":"front","kind":"image","path":"cards/images/a.png"}]"#);
        assert_eq!(support, "<i>anki support</i>");
        assert_eq!(tier, 3, "SRS state must survive the fold");

        let (cfront, cback, csupport): (String, String, String) = conn
            .query_row(
                "SELECT front, back, support FROM card WHERE id = 2",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(cfront, "custom front");
        assert_eq!(cback, "custom back");
        assert_eq!(csupport, "my support");

        conn.execute("UPDATE card SET front = 'my note' WHERE id = 1", [])
            .unwrap();
        init_schema(&conn, &app_dir()).unwrap();
        let front2: String = conn
            .query_row("SELECT front FROM card WHERE id = 1", [], |r| r.get(0))
            .unwrap();
        assert_eq!(front2, "my note");
    }

    /// The column move must carry media references, since cleanup only scans the imported
    /// columns and anything left in front or back would look orphaned
    #[test]
    fn migrated_html_media_survives_cleanup() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        std::fs::create_dir_all(dir.join("cards/images")).unwrap();
        std::fs::create_dir_all(dir.join("cards/audio")).unwrap();
        std::fs::write(dir.join("cards/images/pic.png"), "x").unwrap();
        std::fs::write(dir.join("cards/audio/say.mp3"), "x").unwrap();
        std::fs::write(dir.join("cards/images/orphan.png"), "x").unwrap();

        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE card (
                id INTEGER PRIMARY KEY, group_id INTEGER NOT NULL,
                front TEXT NOT NULL, back TEXT NOT NULL,
                support TEXT, imported_support TEXT,
                front_image TEXT, back_image TEXT, front_audio TEXT, back_audio TEXT,
                tier INTEGER NOT NULL DEFAULT 0, ease FLOAT NOT NULL DEFAULT 0,
                sequence INTEGER NOT NULL DEFAULT 0,
                show_similar BOOLEAN NOT NULL DEFAULT FALSE,
                is_uploaded BOOLEAN NOT NULL DEFAULT FALSE,
                is_overdue BOOLEAN DEFAULT NULL, is_due BOOLEAN NOT NULL DEFAULT FALSE,
                is_paused BOOLEAN NOT NULL DEFAULT FALSE, position INTEGER DEFAULT NULL
            );
            INSERT INTO card (id, group_id, front, back, is_uploaded) VALUES
              (1, 1, '<img src="cards/images/pic.png">',
                     '<audio controls src="cards/audio/say.mp3"></audio>', TRUE);
            "#,
        )
        .unwrap();

        init_schema(&conn, dir).unwrap();
        let deleted = crate::crud::delete::sweep_orphaned_media(&conn, dir, std::time::Duration::ZERO).unwrap();

        assert_eq!(deleted, 1, "only the genuine orphan should go");
        assert!(dir.join("cards/images/pic.png").exists(), "front media wiped");
        assert!(dir.join("cards/audio/say.mp3").exists(), "back media wiped");
        assert!(!dir.join("cards/images/orphan.png").exists());
    }

    #[test]
    fn migration_skips_unparseable_page_content() {
        let conn = setup();
        conn.execute(
            "INSERT INTO page (id, group_id, title, content, created_date)
             VALUES (1, 2, 'p', 'not valid json {', '2026-01-01')",
            [],
        )
        .unwrap();
        migrate_media_paths(&conn, &app_dir()).unwrap();
        let content: String = conn
            .query_row("SELECT content FROM page WHERE id = 1", [], |r| r.get(0))
            .unwrap();
        assert_eq!(content, "not valid json {");
    }

    #[test]
    fn old_scheduler_columns_drop_and_unlinked_decks_lose_due() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn, &app_dir()).unwrap();
        conn.execute_batch(
            r#"ALTER TABLE scheduler ADD COLUMN studied_new INTEGER NOT NULL DEFAULT 0;
               ALTER TABLE scheduler ADD COLUMN studied_review INTEGER NOT NULL DEFAULT 0;
               ALTER TABLE scheduler ADD COLUMN last_synced_date TEXT;
               INSERT INTO plan (id, name) VALUES (1, 'p');
               INSERT INTO "group" (id, plan_id, name, group_type) VALUES (1, 1, 'live', 'deck'), (2, NULL, 'out', 'deck');
               INSERT INTO scheduler (group_id, max_new, max_review, studied_new, studied_review, last_synced_date)
               VALUES (1, 5, 5, 3, 2, '2026-07-30'), (2, 5, 5, 4, 4, '2026-07-30');
               INSERT INTO card (id, group_id, front, back, is_due, is_cram) VALUES (1, 1, 'a', 'a', TRUE, FALSE), (2, 2, 'b', 'b', TRUE, TRUE);"#,
        )
        .unwrap();

        migrate_schema(&conn, &app_dir()).unwrap();
        migrate_schema(&conn, &app_dir()).unwrap();

        let flags: (bool, bool, bool) = conn
            .query_row("SELECT (SELECT is_due FROM card WHERE id = 1), (SELECT is_due FROM card WHERE id = 2), (SELECT is_cram FROM card WHERE id = 2)", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap();
        assert_eq!(flags, (true, false, true));
        let cols: Vec<String> = conn.prepare("PRAGMA table_info(scheduler)").unwrap()
            .query_map([], |r| r.get(1)).unwrap().map(|r| r.unwrap()).collect();
        assert!(!cols.iter().any(|c| c.starts_with("studied") || c == "last_synced_date"));
    }

    #[test]
    fn card_last_seen_backfills_from_the_grade_log_once() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn, &app_dir()).unwrap();
        conn.execute_batch(
            r#"ALTER TABLE card DROP COLUMN last_seen;
               INSERT INTO "group" (id, name, group_type) VALUES (1, 'd', 'deck');
               INSERT INTO card (id, group_id, front, back, tier) VALUES (1, 1, 'a', 'a', 2), (2, 1, 'b', 'b', 0);
               INSERT INTO card_grade_log (card_id, grade, graded_at, old_tier, new_tier)
               VALUES (1, 5, '2026-10-01', 0, 1), (1, 3, '2026-10-05', 1, 2);"#,
        )
        .unwrap();

        migrate_schema(&conn, &app_dir()).unwrap();
        // A later run must not overwrite a date the log no longer holds, as after a reset
        conn.execute_batch("DELETE FROM card_grade_log WHERE card_id = 1;").unwrap();
        migrate_schema(&conn, &app_dir()).unwrap();

        let seen: (Option<String>, Option<String>) = conn
            .query_row("SELECT (SELECT last_seen FROM card WHERE id = 1), (SELECT last_seen FROM card WHERE id = 2)", [], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap();
        assert_eq!(seen, (Some("2026-10-05".into()), None));
    }

    #[test]
    fn same_day_stat_rows_fold_into_one_and_stay_one() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn, &app_dir()).unwrap();
        conn.execute_batch(
            r#"DROP INDEX group_stats_one_per_day;
               INSERT INTO plan (id, name) VALUES (1, 'p');
               INSERT INTO "group" (id, plan_id, name, group_type) VALUES (1, 1, 'd', 'deck');
               INSERT INTO group_stats (group_id, origin_group_id, plan_id, group_name, date, num_new, num_promote, time_spent_minutes)
               VALUES (1, 1, 1, 'd', '2026-07-30', 2, 1, 3), (1, 1, 1, 'd', '2026-07-30', 1, 1, 4);"#,
        )
        .unwrap();

        migrate_schema(&conn, &app_dir()).unwrap();
        migrate_schema(&conn, &app_dir()).unwrap();

        let row: (i64, i64, i64, f64) = conn
            .query_row("SELECT COUNT(*), SUM(num_new), SUM(num_promote), SUM(time_spent_minutes) FROM group_stats", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .unwrap();
        assert_eq!(row, (1, 3, 2, 7.0));
        let second = conn.execute(
            "INSERT INTO group_stats (group_id, origin_group_id, plan_id, group_name, date) VALUES (1, 1, 1, 'd', '2026-07-30')",
            [],
        );
        assert!(second.is_err(), "a second row for the same day is refused");
    }

    #[test]
    fn same_day_rows_with_different_origins_fold_so_the_index_builds() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn, &app_dir()).unwrap();
        conn.execute_batch(
            r#"DROP INDEX group_stats_one_per_day;
               INSERT INTO plan (id, name) VALUES (1, 'p');
               INSERT INTO "group" (id, plan_id, name, group_type) VALUES (1, 1, 'd', 'deck');
               INSERT INTO group_stats (id, group_id, origin_group_id, plan_id, group_name, date, num_new, num_promote, time_spent_minutes)
               VALUES (10, 1, 7, 1, 'd', '2026-07-30', 2, 1, 3), (11, 1, 1, 1, 'd', '2026-07-30', 1, 1, 4),
                      (12, NULL, 8, 1, 'x', '2026-07-30', 1, 0, 1), (13, NULL, 9, 1, 'y', '2026-07-30', 1, 0, 1);"#,
        )
        .unwrap();

        migrate_schema(&conn, &app_dir()).unwrap();

        let kept: (i64, Option<i64>, i64, i64, f64) = conn
            .query_row("SELECT id, origin_group_id, num_new, num_promote, time_spent_minutes FROM group_stats WHERE group_id = 1", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))
            .unwrap();
        assert_eq!(kept, (10, Some(7), 3, 2, 7.0), "the earliest row survives with its origin and the sums");
        let deleted: i64 = conn.query_row("SELECT COUNT(*) FROM group_stats WHERE group_id IS NULL", [], |r| r.get(0)).unwrap();
        assert_eq!(deleted, 2, "two deleted decks' rows stay apart");
    }

    #[test]
    fn named_entry_categories_become_masks_and_links_survive() {
        let conn = setup();
        conn.execute_batch(
            "DROP TABLE todo_stats;
             CREATE TABLE todo_stats (
                id INTEGER PRIMARY KEY, todo_id INTEGER, plan_id INTEGER NOT NULL,
                plan_name TEXT NOT NULL DEFAULT '', date DATE NOT NULL, text TEXT NOT NULL,
                category TEXT NOT NULL, details TEXT, time_spent_minutes FLOAT NOT NULL DEFAULT 0,
                num_value FLOAT, variant_id INTEGER, num_unit TEXT, todo_position INTEGER
             );
             DROP TABLE plan_category;
             CREATE TABLE plan_category (plan_id INTEGER NOT NULL, bit INTEGER NOT NULL, name TEXT, color TEXT, PRIMARY KEY(plan_id, bit));
             INSERT INTO plan_category (plan_id, bit, name, color) VALUES
                (1, 128, 'Music', '#111111'), (1, 1, NULL, '#222222'), (1, 256, NULL, '#333333'), (1, 512, 'Bad', '#444444');
             INSERT INTO todo_stats (id, plan_id, date, text, category, details) VALUES
                (1, 1, '2026-01-01', 'a', 'Reading, Music', 'kept'),
                (2, 1, '2026-01-01', 'b', 'Other', NULL),
                (3, 1, '2026-01-01', 'c', 'Gone', NULL),
                (4, 9, '2026-01-01', 'd', 'Grammar, Music', NULL);
             INSERT INTO todo_stat_group (stat_id, group_id, group_name, group_type) VALUES (1, NULL, 'deck', 'deck');",
        )
        .unwrap();
        migrate_schema(&conn, &app_dir()).unwrap();
        migrate_schema(&conn, &app_dir()).unwrap();

        let masks: Vec<i64> = conn
            .prepare("SELECT category FROM todo_stats ORDER BY id")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert_eq!(masks, vec![1 | 128, 64, 64, 32]);
        let details: String = conn.query_row("SELECT details FROM todo_stats WHERE id = 1", [], |r| r.get(0)).unwrap();
        assert_eq!(details, "kept");
        let links: i64 = conn.query_row("SELECT COUNT(*) FROM todo_stat_group WHERE stat_id = 1", [], |r| r.get(0)).unwrap();
        assert_eq!(links, 1, "the rebuild leaves an entry's links in place");

        let bits: Vec<i64> = conn
            .prepare("SELECT bit FROM plan_category ORDER BY bit")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert_eq!(bits, vec![1, 128], "nameless custom rows and unknown bits are dropped");
        assert!(conn.execute("INSERT INTO plan_category (plan_id, bit, color) VALUES (1, 256, '#000000')", []).is_err());
        assert!(conn.execute("INSERT INTO todo_stats (plan_id, date, text, category) VALUES (1, '2026-01-01', 't', 0)", []).is_err());
    }

    #[test]
    fn todos_without_a_category_become_culture_and_keep_their_links() {
        let conn = setup();
        conn.execute_batch(
            "PRAGMA foreign_keys = OFF;
             DROP TABLE todo;
             CREATE TABLE todo (
                id INTEGER PRIMARY KEY, plan_id INTEGER NOT NULL, text TEXT NOT NULL,
                frequency INTEGER DEFAULT 127, category INTEGER DEFAULT 64,
                is_done BOOLEAN NOT NULL DEFAULT FALSE, is_disabled BOOLEAN NOT NULL DEFAULT FALSE,
                FOREIGN KEY(plan_id) REFERENCES plan(id) ON DELETE CASCADE
             );
             PRAGMA foreign_keys = ON;
             INSERT INTO plan (id, name) VALUES (1, 'p');
             INSERT INTO todo (id, plan_id, text, category) VALUES (1, 1, 'a', 3), (2, 1, 'b', 0), (3, 1, 'c', NULL);
             INSERT INTO todo_group (todo_id, group_id) VALUES (1, 2);",
        )
        .unwrap();
        migrate_schema(&conn, &app_dir()).unwrap();
        migrate_schema(&conn, &app_dir()).unwrap();
        let masks: Vec<i64> = conn
            .prepare("SELECT category FROM todo ORDER BY id")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert_eq!(masks, vec![3, 64, 64]);
        let links: i64 = conn.query_row("SELECT COUNT(*) FROM todo_group WHERE todo_id = 1", [], |r| r.get(0)).unwrap();
        assert_eq!(links, 1);
        assert!(conn.execute("INSERT INTO todo (plan_id, text, category) VALUES (1, 't', 0)", []).is_err());
    }

    // Real v1.8.0 and v1.5.0 schemas, so migrations are tested against what users actually have
    const V180: &str = include_str!("testdata/schema_v1.8.0.sql");
    const V150: &str = include_str!("testdata/schema_v1.5.0.sql");

    fn old_db(schema: &str) -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(schema).unwrap();
        conn.execute_batch("INSERT INTO app_date (id, date) VALUES (0, '2026-11-01'); INSERT INTO plan (id, name) VALUES (1, 'p');").unwrap();
        conn
    }

    #[test]
    fn v180_with_a_unit_upgrades_and_scopes_it_to_its_plan() {
        let conn = old_db(V180);
        conn.execute_batch(
            "INSERT INTO unit_variant (id, group_id, name, position) VALUES (5, 5, 'pages', 0);
             INSERT INTO todo (plan_id, text) VALUES (1, 't');
             INSERT INTO todo_stats (plan_id, date, text, category, num_value, variant_id) VALUES (1, '2026-10-01', 't', 'Reading', 3, 5);",
        ).unwrap();
        init_schema(&conn, &app_dir()).unwrap();
        init_schema(&conn, &app_dir()).unwrap();
        let plan: Option<i64> = conn.query_row("SELECT plan_id FROM unit_variant WHERE id = 5", [], |r| r.get(0)).unwrap();
        assert_eq!(plan, Some(1));
    }

    #[test]
    fn v180_unlinked_deck_keeps_cram_and_loses_due() {
        let conn = old_db(V180);
        conn.execute_batch(
            r#"INSERT INTO "group" (id, plan_id, name, group_type) VALUES (10, NULL, 'd', 'deck');
               INSERT INTO card (id, group_id, front, back, is_due, is_cram) VALUES (1, 10, 'a', 'b', TRUE, TRUE);"#,
        ).unwrap();
        init_schema(&conn, &app_dir()).unwrap();
        let (due, cram): (bool, bool) = conn.query_row("SELECT is_due, is_cram FROM card WHERE id = 1", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert!(!due);
        assert!(cram);
    }

    #[test]
    fn v150_legacy_units_land_in_a_plan_and_stay_deleted() {
        let conn = old_db(V150);
        conn.execute_batch(
            "INSERT INTO todo (plan_id, text) VALUES (1, 't');
             INSERT INTO todo_stats (plan_id, date, text, category, num_unit) VALUES (1, '2026-10-01', 't', 'Reading', '5 pages');",
        ).unwrap();
        init_schema(&conn, &app_dir()).unwrap();
        init_schema(&conn, &app_dir()).unwrap();
        let (group, plan): (i64, Option<i64>) = conn.query_row("SELECT group_id, plan_id FROM unit_variant WHERE name = 'pages'", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!(plan, Some(1));
        let (value, raw): (Option<f64>, Option<String>) = conn.query_row("SELECT num_value, num_unit FROM todo_stats", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!(value, Some(5.0));
        assert_eq!(raw, None);
        crate::crud::delete::delete_unit(group, &conn).unwrap();
        init_schema(&conn, &app_dir()).unwrap();
        let units: i64 = conn.query_row("SELECT COUNT(*) FROM unit_variant", [], |r| r.get(0)).unwrap();
        assert_eq!(units, 0);
    }

    #[test]
    fn every_released_schema_upgrades_twice_with_its_units() {
        for schema in [
            include_str!("testdata/schema_v1.0.0.sql"),
            include_str!("testdata/schema_v1.3.0.sql"),
            V150,
            include_str!("testdata/schema_v1.6.0.sql"),
            include_str!("testdata/schema_v1.7.1.sql"),
            V180,
        ] {
            let conn = old_db(schema);
            let legacy = has_column(&conn, "todo_stats", "num_unit").unwrap();
            conn.execute_batch("INSERT INTO todo (plan_id, text) VALUES (1, 't');").unwrap();
            if legacy {
                conn.execute_batch("INSERT INTO todo_stats (plan_id, date, text, category, num_unit) VALUES (1, '2026-10-01', 't', 'Reading', '5 pages');").unwrap();
            }
            init_schema(&conn, &app_dir()).unwrap();
            init_schema(&conn, &app_dir()).unwrap();
            let orphans: i64 = conn.query_row("SELECT COUNT(*) FROM unit_variant WHERE plan_id IS NULL", [], |r| r.get(0)).unwrap();
            assert_eq!(orphans, 0);
            if legacy {
                let value: Option<f64> = conn.query_row("SELECT num_value FROM todo_stats", [], |r| r.get(0)).unwrap();
                assert_eq!(value, Some(5.0));
            }
        }
    }

    #[test]
    fn unsafe_media_names_move_to_uuids_and_every_reference_follows() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        for sub in ["cards/images", "cards/audio", "pages/images", "pages/audio"] {
            std::fs::create_dir_all(dir.join(sub)).unwrap();
        }
        std::fs::write(dir.join("cards/images/my pic.png"), b"img").unwrap();
        std::fs::write(dir.join("cards/images/my pic.png extra.png"), b"img2").unwrap();
        std::fs::write(dir.join("cards/audio/a&b.mp3"), b"aud").unwrap();
        std::fs::write(dir.join("pages/audio/rec one.webm"), b"rec").unwrap();
        std::fs::write(dir.join("pages/images/unused one.png"), b"x").unwrap();
        std::fs::write(dir.join("cards/images/ok-name.png"), b"ok").unwrap();
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn, dir).unwrap();
        conn.execute_batch(
            r#"INSERT INTO plan (id, name) VALUES (1, 'p');
               INSERT INTO "group" (id, plan_id, name, group_type) VALUES (1, 1, 'd', 'deck');
               INSERT INTO card (id, group_id, front, back, support, media) VALUES
                 (1, 1, '<img src="cards/images/my%20pic.png">', '<img src="cards/images/my pic.png extra.png">', '<audio src="cards/audio/a&amp;b.mp3"></audio>',
                  '[{"kind":"image","path":"cards/images/my pic.png"},{"kind":"image","path":"cards/images/ok-name.png"}]');
               INSERT INTO "group" (id, plan_id, name, group_type) VALUES (2, 1, 'n', 'notebook');
               INSERT INTO page (id, group_id, title, created_date, content, audio_file) VALUES (1, 2, 't', '2026-11-01', '{"src":"cards/images/my pic.png"}', 'pages/audio/rec one.webm');"#,
        ).unwrap();
        init_schema(&conn, dir).unwrap();
        init_schema(&conn, dir).unwrap();

        let (media, front, back, support): (String, String, String, String) = conn
            .query_row("SELECT media, front, back, support FROM card", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .unwrap();
        let (content, audio): (String, String) = conn.query_row("SELECT content, audio_file FROM page", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        let all = format!("{media}{front}{back}{support}{content}{audio}");
        assert!(!all.contains("my pic") && !all.contains("my%20pic") && !all.contains("a&amp;b") && !all.contains("rec one"), "{all}");
        assert!(media.contains("cards/images/ok-name.png"));
        // Every rewritten reference names a syncable file holding the original bytes
        let mut found = std::collections::HashSet::new();
        collect_paths(&all, &mut found);
        for rel in &found {
            assert!(crate::app_utils::togo::valid_media_path(rel), "{rel}");
            assert!(dir.join(rel).is_file(), "{rel}");
        }
        assert_eq!(std::fs::read(dir.join(&audio)).unwrap(), b"rec");
        assert_ne!(front, back);
        // Old files stay for the sweep, and an unreferenced one isn't copied
        assert!(dir.join("cards/images/my pic.png").is_file());
        assert_eq!(std::fs::read_dir(dir.join("pages/images")).unwrap().count(), 1);
        assert_eq!(std::fs::read_dir(dir.join("cards/images")).unwrap().count(), 5);
    }

    fn collect_paths(text: &str, out: &mut std::collections::HashSet<String>) {
        for sub in ["cards/images/", "cards/audio/", "pages/images/", "pages/audio/"] {
            for (i, _) in text.match_indices(sub) {
                let rest = &text[i + sub.len()..];
                let end = rest.find(|c: char| matches!(c, '"' | '\'' | '<' | '>')).unwrap_or(rest.len());
                out.insert(format!("{sub}{}", &rest[..end]));
            }
        }
    }
}

#[cfg(test)]
mod upgrade_tests {
    use super::*;

    const DAY: &str = "2026-01-05";

    fn old_app(dir: &Path) {
        let conn = Connection::open(dir.join("database.db")).unwrap();
        conn.execute_batch(include_str!("testdata/schema_v1.8.0.sql")).unwrap();
        conn.execute_batch("INSERT INTO plan (id, name) VALUES (1, 'p'); INSERT INTO app_date (id, date) VALUES (0, '2026-01-05');").unwrap();
    }

    #[test]
    fn an_upgrade_copies_the_database_once_and_a_fresh_one_needs_no_copy() {
        let tmp = tempfile::tempdir().unwrap();
        let backup = tmp.path().join(UPGRADE_BACKUP).join("database.db");
        old_app(tmp.path());
        drop(open_database(tmp.path()).unwrap());
        let copy = Connection::open(&backup).unwrap();
        let old: bool = copy.query_row("SELECT COUNT(*) FROM pragma_table_info('todo_stat_resource') WHERE name = 'origin_resource_id'", [], |r| r.get::<_, i64>(0).map(|n| n == 0)).unwrap();
        assert!(old, "the copy is from before the upgrade");
        drop(copy);
        std::fs::remove_file(&backup).unwrap();
        drop(open_database(tmp.path()).unwrap());
        assert!(!backup.exists(), "no copy when nothing changes");

        let fresh = tempfile::tempdir().unwrap();
        drop(open_database(fresh.path()).unwrap());
        assert!(!fresh.path().join(UPGRADE_BACKUP).exists());
    }

    #[test]
    fn a_failed_upgrade_puts_the_old_database_back() {
        let tmp = tempfile::tempdir().unwrap();
        old_app(tmp.path());
        let db = tmp.path().join("database.db");
        // A view in the way of a table rebuild makes the upgrade fail partway
        Connection::open(&db).unwrap().execute_batch("CREATE VIEW todo_rebuild AS SELECT 1;").unwrap();
        assert!(open_database(tmp.path()).is_err());
        let conn = Connection::open(&db).unwrap();
        let count = |sql: &str| conn.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap();
        assert_eq!(count("SELECT COUNT(*) FROM plan"), 1);
        assert_eq!(count("SELECT COUNT(*) FROM pragma_table_info('todo_stats') WHERE name = 'num_fraction'"), 0);
        assert_eq!(count("PRAGMA user_version"), 0);
    }

    fn app() -> (tempfile::TempDir, Connection) {
        let tmp = tempfile::tempdir().unwrap();
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn, tmp.path()).unwrap();
        conn.execute_batch("INSERT INTO plan (id, name) VALUES (1, 'p'); INSERT INTO app_date (id, date) VALUES (0, '2026-01-05');").unwrap();
        (tmp, conn)
    }

    fn log(conn: &Connection, text: &str, resources: Vec<i64>, groups: Vec<i64>) {
        crate::crud::update::log_free_todo(1, text.into(), 64, None, 5.0, None, None, None, groups, vec![], resources, Some(DAY.into()), conn).unwrap();
    }

    fn resource(conn: &Connection, name: &str) -> i64 {
        conn.execute("INSERT INTO resource (plan_id, name) VALUES (1, ?1)", [name]).unwrap();
        conn.last_insert_rowid()
    }

    #[test]
    fn a_new_todo_never_takes_over_a_deleted_ones_entries() {
        let (_tmp, mut conn) = app();
        let add = |conn: &Connection| {
            conn.execute("INSERT INTO todo (plan_id, text) VALUES (1, 't')", []).unwrap();
            conn.last_insert_rowid()
        };
        let done = |id: i64, conn: &Connection| crate::crud::update::complete_todo(id, 5.0, None, None, None, None, vec![], vec![], vec![], 64, None, conn).unwrap();
        let first = add(&conn);
        done(first, &conn);
        crate::crud::delete::delete_todo(first, &mut conn).unwrap();
        let second = add(&conn);
        assert_ne!(first, second);
        done(second, &conn);
        crate::crud::update::uncomplete_todo(second, &conn).unwrap();
        let left: i64 = conn.query_row("SELECT COUNT(*) FROM todo_stats", [], |r| r.get(0)).unwrap();
        assert_eq!(left, 1, "the deleted todo's entry stays");
    }

    #[test]
    fn deleted_items_with_one_name_stay_apart_and_live_ones_follow_a_rename() {
        let (_tmp, conn) = app();
        let (a, b, live) = (resource(&conn, "Book"), resource(&conn, "Book"), resource(&conn, "Book"));
        log(&conn, "x", vec![a, live], vec![]);
        log(&conn, "y", vec![b], vec![]);
        conn.execute("DELETE FROM resource WHERE id IN (?1, ?2)", [a, b]).unwrap();
        conn.execute("UPDATE resource SET name = 'Novel' WHERE id = ?1", [live]).unwrap();
        let again = resource(&conn, "Book");
        assert!(again > live, "ids are never reused");
        let stats = crate::crud::read::get_todo_stats(1, &conn).unwrap();
        let mut seen: Vec<(Option<i64>, Option<i64>, String)> =
            stats.into_iter().flat_map(|s| s.resources).map(|r| (r.resource_id, r.origin_id, r.name)).collect();
        seen.sort();
        assert_eq!(
            seen,
            vec![
                (None, Some(a), "Book".to_string()),
                (None, Some(b), "Book".to_string()),
                (Some(live), Some(live), "Novel".to_string()),
            ]
        );
    }

    #[test]
    fn removing_one_deleted_link_leaves_its_namesake() {
        let (_tmp, conn) = app();
        let (a, b) = (resource(&conn, "Book"), resource(&conn, "Book"));
        log(&conn, "x", vec![a, b], vec![]);
        conn.execute("DELETE FROM resource", []).unwrap();
        let stat = crate::crud::read::get_todo_stats(1, &conn).unwrap().remove(0);
        let row = stat.resources.iter().find(|r| r.origin_id == Some(a)).unwrap().row_id;
        crate::crud::update::bulk_update_todo_stats(
            vec![stat.id], None, None, None, None, None, None, 0, 0, vec![], vec![], vec![], vec![], vec![], vec![row], &conn,
        )
        .unwrap();
        let left = crate::crud::read::get_todo_stats(1, &conn).unwrap().remove(0).resources;
        assert_eq!(left.iter().map(|r| r.origin_id).collect::<Vec<_>>(), vec![Some(b)]);
    }

    #[test]
    fn an_upgrade_from_1_8_fills_in_the_ids_it_still_can() {
        let tmp = tempfile::tempdir().unwrap();
        old_app(tmp.path());
        let conn = Connection::open(tmp.path().join("database.db")).unwrap();
        conn.execute_batch(
            "INSERT INTO resource (id, plan_id, name) VALUES (7, 1, 'Live');
             INSERT INTO todo_stats (id, todo_id, plan_id, plan_name, date, text, category, time_spent_minutes) VALUES (1, 40, 1, 'p', '2026-01-04', 'x', '64', 5);
             INSERT INTO todo_stat_resource (stat_id, resource_id, resource_name) VALUES (1, 7, 'Live'), (1, NULL, 'Gone');",
        )
        .unwrap();
        drop(conn);
        let conn = open_database(tmp.path()).unwrap();
        let ids: Vec<Option<i64>> = conn.prepare("SELECT origin_resource_id FROM todo_stat_resource ORDER BY resource_name").unwrap().query_map([], |r| r.get(0)).unwrap().map(|r| r.unwrap()).collect();
        assert_eq!(ids, vec![None, Some(7)]);
        conn.execute("INSERT INTO todo (plan_id, text) VALUES (1, 't')", []).unwrap();
        assert!(conn.last_insert_rowid() > 40, "a logged id is never handed out again");
    }
}
