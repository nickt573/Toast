use crate::app_utils::card_media::{delete_card_media_file, parse_media};
use crate::app_utils::paths::to_relative;
use crate::app_utils::{delete_img::*, manage_audio::*, manage_img::*};
use crate::crud::categories::prune_deck_categories;
use crate::crud::scheduling::*;
use rusqlite::{Connection, OptionalExtension, Result};
use std::path::Path;

pub fn delete_plan(id: i64, conn: &mut Connection) -> Result<()> {
    let tx = conn.transaction()?;
    let group_ids: Vec<i64> = tx
        .prepare("SELECT group_id FROM scheduler INNER JOIN \"group\" g ON g.id = scheduler.group_id WHERE g.plan_id = ?1")?
        .query_map([id], |row| row.get(0))?
        .collect::<Result<_>>()?;

    for group_id in group_ids {
        unlink_group(group_id, &tx)?;
    }

    tx.execute("DELETE FROM plan WHERE id = ?1", [id])?;
    prune_deck_categories(&tx)?;

    tx.commit()
}

pub fn delete_todo(id: i64, conn: &mut Connection) -> Result<()> {
    let tx = conn.transaction()?;

    let row: Option<(i64, Option<i64>)> = tx
        .query_row(
            "SELECT plan_id, position FROM todo WHERE id = ?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;

    // Today's checked entry keeps the deleted todo's place on the checklist
    if let Some((_, position)) = row {
        tx.execute(
            "UPDATE todo_stats SET todo_position = ?1 WHERE todo_id = ?2 AND date = ?3",
            rusqlite::params![position, id, get_date(&tx)?],
        )?;
    }
    tx.execute("DELETE FROM todo WHERE id = ?1", [id])?;

    // Close the gap so numbered todos stay contiguous
    if let Some((plan_id, Some(pos))) = row {
        tx.execute(
            "UPDATE todo SET position = position - 1 WHERE plan_id = ?1 AND position > ?2",
            rusqlite::params![plan_id, pos],
        )?;
    }

    tx.commit()
}

/// Collects the image and audio file paths embedded in an uploaded card's HTML
fn html_media_paths(
    front: Option<&str>,
    back: Option<&str>,
    support: Option<&str>,
) -> (Vec<String>, Vec<String>) {
    let mut images = Vec::new();
    let mut audio = Vec::new();
    for html in [front, back, support]
        .into_iter()
        .flatten()
    {
        images.extend(extract_image_paths_from_html(html));
        audio.extend(extract_audio_paths_from_html(html));
    }
    (images, audio)
}

/// Every file a card references, its media list plus anything left in imported HTML
fn card_files(media: &str, html: [Option<&str>; 3], is_uploaded: bool) -> Vec<String> {
    let mut files: Vec<String> = parse_media(media).into_iter().map(|m| m.path).collect();
    if is_uploaded {
        let (images, audio) = html_media_paths(html[0], html[1], html[2]);
        files.extend(images);
        files.extend(audio);
    }
    files
}

/// One card through the bulk path, its files removed right after
pub fn delete_card(id: i64, conn: &Connection, app_dir: &Path) -> Result<()> {
    for path in delete_cards(&[id], conn)? {
        delete_card_media_file(app_dir, &path);
    }
    Ok(())
}

/// Deletes the rows and hands back their files, which the caller removes once committed
pub fn delete_cards(ids: &[i64], conn: &Connection) -> Result<Vec<String>> {
    type CardMediaRow = (String, bool, Option<String>, Option<String>, Option<String>, bool, i64);
    let mut files = Vec::new();
    let mut refill: Vec<i64> = Vec::new();
    {
        let mut read = conn.prepare_cached(
            "SELECT media, is_uploaded, front, back, support, is_due, group_id FROM card WHERE id = ?1",
        )?;
        let mut remove = conn.prepare_cached("DELETE FROM card WHERE id = ?1")?;
        for &id in ids {
            let row: Option<CardMediaRow> = read
                .query_row([id], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?))
                })
                .optional()?;
            let Some((media, is_uploaded, front, back, support, is_due, group_id)) = row else { continue };
            files.extend(card_files(&media, [front.as_deref(), back.as_deref(), support.as_deref()], is_uploaded));
            remove.execute([id])?;
            if is_due && !refill.contains(&group_id) {
                refill.push(group_id);
            }
        }
    }
    for group_id in refill {
        let _ = on_item_removed(group_id, true, conn);
    }
    Ok(files)
}

pub fn delete_deck(id: i64, conn: &Connection, app_dir: &Path) -> Result<()> {
    let mut files: Vec<String> = {
        let mut stmt = conn.prepare(
            "SELECT media, is_uploaded, front, back, support FROM card WHERE group_id = ?1",
        )?;
        let rows: Vec<(String, bool, Option<String>, Option<String>, Option<String>)> = stmt
            .query_map([id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)))?
            .filter_map(|r| r.ok())
            .collect();
        rows.iter()
            .flat_map(|(media, up, f, b, s)| card_files(media, [f.as_deref(), b.as_deref(), s.as_deref()], *up))
            .collect()
    };
    files.sort();
    files.dedup();

    conn.execute(
        r#"DELETE FROM "group" WHERE id = ?1 AND group_type = 'deck'"#,
        [id],
    )?;
    prune_deck_categories(conn)?;

    for path in files {
        delete_card_media_file(app_dir, &path);
    }

    Ok(())
}

pub fn delete_notebook(id: i64, conn: &Connection, app_dir: &Path) -> Result<()> {
    let pages: Vec<(String, Option<String>)> = conn
        .prepare("SELECT content, audio_file FROM page WHERE group_id = ?1")?
        .query_map([id], |row| Ok((row.get(0)?, row.get(1)?)))?
        .filter_map(|r| r.ok())
        .collect();

    let files: Vec<String> = pages
        .into_iter()
        .flat_map(|(content, audio_file)| extract_image_paths(&content).into_iter().chain(audio_file))
        .collect();

    // Drop any page tags on this notebook before its pages go, so no stat bar keeps a number
    // for a page that no longer exists
    conn.execute(
        "UPDATE todo_stat_group SET page_id = NULL WHERE page_id IN (SELECT id FROM page WHERE group_id = ?1)",
        [id],
    )?;

    conn.execute(
        r#"DELETE FROM "group" WHERE id = ?1 AND group_type = 'notebook'"#,
        [id],
    )?;

    for path in files {
        if !crate::app_utils::manage_img::page_media_in_use(conn, &to_relative(&path, app_dir)) {
            delete_media_file(app_dir, Some(path));
        }
    }

    Ok(())
}

pub fn delete_page(id: i64, conn: &Connection, app_dir: &Path) -> Result<()> {
    let (content, audio_file): (Option<String>, Option<String>) = conn
        .query_row(
            "SELECT content, audio_file FROM page WHERE id = ?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap_or((None, None));

    let files: Vec<String> = content.map(|c| extract_image_paths(&c)).unwrap_or_default().into_iter().chain(audio_file).collect();

    // Migrated databases never got the page FK, so drop the tag by hand. This also guards
    // against SQLite handing the freed rowid to a new page and a stale tag pointing at it
    conn.execute(
        "UPDATE todo_stat_group SET page_id = NULL WHERE page_id = ?1",
        [id],
    )?;

    conn.execute("DELETE FROM page WHERE id = ?1", [id])?;

    for path in files {
        if !crate::app_utils::manage_img::page_media_in_use(conn, &to_relative(&path, app_dir)) {
            delete_media_file(app_dir, Some(path));
        }
    }

    Ok(())
}

pub fn remove_group_from_plan(group_id: i64, conn: &mut Connection) -> Result<()> {
    // Sequences freeze like a pause, and the plan's stats row stays for a same-day re-add
    let tx = conn.transaction()?;
    unlink_group(group_id, &tx)?;
    tx.commit()
}

fn unlink_group(group_id: i64, tx: &Connection) -> Result<()> {
    tx.execute(r#"UPDATE "group" SET plan_id = NULL WHERE id = ?1"#, [group_id])?;
    tx.execute("UPDATE card SET is_due = FALSE WHERE group_id = ?1", [group_id])?;
    tx.execute("UPDATE scheduler SET skip_from = NULL, skip_until = NULL, pending_minutes = 0, pending_date = NULL WHERE group_id = ?1", [group_id])?;
    Ok(())
}

use std::collections::HashSet;
use std::time::Duration;

/// Files younger than this are kept, since recordings and picked bytes land on disk before
/// the save that references them
const CLEANUP_GRACE: Duration = Duration::from_secs(60 * 60);

pub fn cleanup_orphaned_media(conn: &Connection, app_dir: &Path) -> Result<usize> {
    sweep_orphaned_media(conn, app_dir, CLEANUP_GRACE)
}

/// Adds every media path mentioned anywhere in raw text, as a safety net for content the
/// structured walks can't parse
fn collect_mentioned_media(text: &str, out: &mut HashSet<String>) {
    use crate::app_utils::paths::MEDIA_SUBDIRS;
    let norm = text.replace("\\\\", "/").replace('\\', "/");
    for subdir in MEDIA_SUBDIRS {
        let marker = format!("{subdir}/");
        for (i, _) in norm.match_indices(&marker) {
            let rest = &norm[i + marker.len()..];
            let end = rest
                .find(|c: char| matches!(c, '"' | '\'' | '<' | '>' | '/' | '?' | '#') || c.is_control())
                .unwrap_or(rest.len());
            if end > 0 {
                out.insert(format!("{marker}{}", &rest[..end]));
            }
        }
    }
}

/// OS bookkeeping files that sit in any folder and are never app media
fn is_os_file(name: &str) -> bool {
    name.starts_with('.') || name.eq_ignore_ascii_case("thumbs.db") || name.eq_ignore_ascii_case("desktop.ini")
}

/// An unreadable or future timestamp counts as fresh, so the file is kept
fn is_fresh(path: &Path, grace: Duration) -> bool {
    if grace.is_zero() {
        return false;
    }
    match std::fs::metadata(path).and_then(|m| m.modified()) {
        Ok(t) => t.elapsed().map_or(true, |age| age < grace),
        Err(_) => true,
    }
}

pub fn sweep_orphaned_media(conn: &Connection, app_dir: &Path, grace: Duration) -> Result<usize> {
    // All sets hold app-dir-relative keys, and stored paths are normalized through
    // to_relative so legacy absolute rows still protect their files
    let mut referenced_images: HashSet<String> = HashSet::new();
    let mut referenced_audio: HashSet<String> = HashSet::new();
    let mut referenced_page_media: HashSet<String> = HashSet::new();
    let mut referenced_page_audio: HashSet<String> = HashSet::new();
    let mut mentioned: HashSet<String> = HashSet::new();

    // Row errors abort the sweep, since a skipped row would make its files look orphaned
    {
        let mut stmt = conn.prepare("SELECT media, is_uploaded, front, back, support FROM card")?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, Option<String>>(0)?,
                    row.get::<_, Option<bool>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, Option<String>>(4)?,
                ))
            })?
            .collect::<Result<Vec<_>>>()?;
        for (media, is_uploaded, ifront, iback, isupport) in rows {
            let media = media.unwrap_or_default();
            for m in parse_media(&media) {
                let set = if m.kind == "audio" { &mut referenced_audio } else { &mut referenced_images };
                set.insert(to_relative(&m.path, app_dir));
            }
            if is_uploaded.unwrap_or(false) {
                let (images, audio) =
                    html_media_paths(ifront.as_deref(), iback.as_deref(), isupport.as_deref());
                referenced_images.extend(images.iter().map(|p| to_relative(p, app_dir)));
                referenced_audio.extend(audio.iter().map(|p| to_relative(p, app_dir)));
            }
            for text in [Some(&media), ifront.as_ref(), iback.as_ref(), isupport.as_ref()].into_iter().flatten() {
                collect_mentioned_media(text, &mut mentioned);
            }
        }
    }

    // Page content images and videos, plus page audio
    {
        let mut stmt = conn.prepare("SELECT content, audio_file FROM page")?;
        let rows = stmt
            .query_map([], |row| Ok((row.get::<_, Option<String>>(0)?, row.get::<_, Option<String>>(1)?)))?
            .collect::<Result<Vec<_>>>()?;
        for (content, audio_file) in rows {
            if let Some(content) = content {
                for p in extract_image_paths(&content) {
                    referenced_page_media.insert(to_relative(&p, app_dir));
                }
                collect_mentioned_media(&content, &mut mentioned);
            }
            if let Some(p) = audio_file {
                referenced_page_audio.insert(to_relative(&p, app_dir));
            }
        }
    }

    let mut deleted = 0;

    // Keys are the subdir and filename so comparisons don't depend on absolute paths or OS
    // separators, and liveness checks the union since a file can land under another subdir
    let all_referenced: HashSet<&String> = referenced_images
        .iter()
        .chain(referenced_audio.iter())
        .chain(referenced_page_media.iter())
        .chain(referenced_page_audio.iter())
        .chain(mentioned.iter())
        .collect();
    let dirs = [
        ("cards/images", &referenced_images),
        ("cards/audio", &referenced_audio),
        ("pages/images", &referenced_page_media),
        ("pages/audio", &referenced_page_audio),
    ];
    for (subdir, referenced) in dirs {
        let dir = app_dir.join(subdir);
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        let files: Vec<(std::path::PathBuf, String)> = entries
            .filter_map(|e| e.ok())
            .map(|e| e.path())
            .filter(|p| p.is_file())
            .filter_map(|p| {
                let name = p.file_name()?.to_str()?.to_string();
                (!is_os_file(&name)).then_some((p, name))
            })
            .collect();

        let orphans: Vec<&std::path::PathBuf> = files
            .iter()
            .filter(|(_, name)| !all_referenced.contains(&format!("{subdir}/{name}")))
            .map(|(p, _)| p)
            .collect();

        // Files and references both exist yet none match, which is a systematic key
        // mismatch rather than real orphans, and deleting here would wipe every file
        if !referenced.is_empty() && !files.is_empty() && orphans.len() == files.len() {
            log::error!(
                "cleanup_orphaned_media: refusing to delete all {} files in {subdir}: \
                 no stored reference matches any file, which indicates a path-format bug",
                files.len()
            );
            continue;
        }

        for path in orphans {
            // A file still open elsewhere fails to delete on Windows and is retried next sweep
            if !is_fresh(path, grace) && std::fs::remove_file(path).is_ok() {
                deleted += 1;
            }
        }
    }

    Ok(deleted)
}

pub fn delete_resource(id: i64, conn: &Connection) -> Result<()> {
    conn.execute("DELETE FROM resource WHERE id = ?1", [id])?;
    Ok(())
}

pub fn delete_group_stat(id: i64, conn: &Connection) -> Result<()> {
    // Deleting today's line in the deck's current plan frees its studied slots, so the queue refills
    let row: Option<(Option<i64>, i64, String)> = conn
        .query_row("SELECT group_id, plan_id, date FROM group_stats WHERE id = ?1", [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .optional()?;
    conn.execute("DELETE FROM group_stats WHERE id = ?1", [id])?;
    prune_deck_categories(conn)?;
    if let Some((Some(group_id), plan_id, date)) = row {
        let current_plan: Option<i64> = conn
            .query_row(r#"SELECT plan_id FROM "group" WHERE id = ?1"#, [group_id], |r| r.get(0))?;
        if date == get_date(conn)? && current_plan == Some(plan_id) {
            fill_group(group_id, conn)?;
        }
    }
    Ok(())
}

/// Clears the lines behind one deck card on the stats page, which sends their ids since it
/// is what decides the grouping, so nothing is re-derived from a description here
pub fn delete_group_stats(ids: &[i64], conn: &Connection) -> Result<()> {
    let tx = conn.unchecked_transaction()?;
    for id in ids {
        delete_group_stat(*id, &tx)?;
    }
    tx.commit()
}

pub fn delete_todo_stat(id: i64, conn: &Connection) -> Result<()> {
    // Deleting today's stat unchecks the todo it came from
    let row: Option<(Option<i64>, String)> = conn
        .query_row(
            "SELECT todo_id, date FROM todo_stats WHERE id = ?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    conn.execute("DELETE FROM todo_stats WHERE id = ?1", [id])?;
    if let Some((Some(todo_id), date)) = row {
        if date == get_date(conn)? {
            conn.execute("UPDATE todo SET is_done = FALSE WHERE id = ?1", [todo_id])?;
        }
    }
    Ok(())
}

/// Deletes many todo history entries at once, unchecking any of today's source todos.
pub fn bulk_delete_todo_stats(ids: &[i64], conn: &Connection) -> Result<()> {
    let tx = conn.unchecked_transaction()?;
    for id in ids {
        delete_todo_stat(*id, &tx)?;
    }
    tx.commit()
}

// Deletes a whole unit, clearing it off every entry that counted in any of its names, and
// since an amount can't sit without a unit those entries keep their time but lose the count
pub fn delete_unit(group_id: i64, conn: &Connection) -> Result<()> {
    let tx = conn.unchecked_transaction()?;
    let conn = &tx;
    conn.execute(
        "UPDATE todo_stats SET variant_id = NULL, num_value = NULL, num_fraction = NULL, num_unit = NULL
         WHERE variant_id IN (SELECT id FROM unit_variant WHERE group_id = ?1)",
        [group_id],
    )?;
    conn.execute(
        "UPDATE todo SET variant_id = NULL
         WHERE variant_id IN (SELECT id FROM unit_variant WHERE group_id = ?1)",
        [group_id],
    )?;
    conn.execute("DELETE FROM unit_variant WHERE group_id = ?1", [group_id])?;
    tx.commit()
}

// Deletes one name, moving the entries and todos that chose it to the unit's main name, and the
// last name can't leave alone, while removing the main promotes the next lowest-positioned one
pub fn delete_variant(id: i64, conn: &Connection) -> Result<()> {
    let siblings: i64 = conn.query_row(
        "SELECT COUNT(*) FROM unit_variant WHERE group_id = (SELECT group_id FROM unit_variant WHERE id = ?1)",
        [id],
        |r| r.get(0),
    )?;
    if siblings <= 1 {
        return Err(rusqlite::Error::InvalidParameterName(
            "a unit needs at least one name".into(),
        ));
    }
    let tx = conn.unchecked_transaction()?;
    let conn = &tx;
    let main: i64 = conn.query_row(
        "SELECT id FROM unit_variant
         WHERE group_id = (SELECT group_id FROM unit_variant WHERE id = ?1) AND id != ?1
         ORDER BY position, id LIMIT 1",
        [id],
        |r| r.get(0),
    )?;
    conn.execute("UPDATE todo_stats SET variant_id = ?1 WHERE variant_id = ?2", [main, id])?;
    conn.execute("UPDATE todo SET variant_id = ?1 WHERE variant_id = ?2", [main, id])?;
    conn.execute("DELETE FROM unit_variant WHERE id = ?1", [id])?;
    tx.commit()
}

pub fn delete_deleted_plan_stats(plan_id: i64, conn: &Connection) -> Result<()> {
    conn.execute("DELETE FROM group_stats WHERE plan_id = ?1", [plan_id])?;
    conn.execute("DELETE FROM todo_stats WHERE plan_id = ?1", [plan_id])?;
    conn.execute("DELETE FROM plan_category WHERE plan_id = ?1", [plan_id])?;
    conn.execute("DELETE FROM deck_category WHERE plan_id = ?1", [plan_id])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app_utils::card_media::{media_json, CardMedia};

    fn setup(app_dir: &Path) -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn, app_dir).unwrap();
        conn.execute(
            "INSERT INTO \"group\" (id, name, group_type) VALUES (1, 'g', 'deck')",
            [],
        )
        .unwrap();
        conn
    }

    fn touch(dir: &Path, name: &str) {
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(dir.join(name), b"x").unwrap();
    }

    // Units are global, so deleting one clears it off entries in every plan, and the amount
    // goes with it since a count can't sit unit-less
    #[test]
    fn deleting_a_unit_clears_it_from_entries_in_every_plan() {
        let tmp = tempfile::tempdir().unwrap();
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn, tmp.path()).unwrap();

        conn.execute("INSERT INTO plan (name) VALUES ('plan A')", []).unwrap();
        let plan_a = conn.last_insert_rowid();
        conn.execute("INSERT INTO plan (name) VALUES ('plan B')", []).unwrap();
        let plan_b = conn.last_insert_rowid();

        let group = crate::crud::update::create_unit(plan_a, vec!["page".into(), "pages".into()], &conn).unwrap();
        let main_variant: i64 = conn
            .query_row("SELECT id FROM unit_variant WHERE group_id = ?1 ORDER BY position LIMIT 1", [group], |r| r.get(0))
            .unwrap();
        let alt: i64 = conn
            .query_row("SELECT id FROM unit_variant WHERE group_id = ?1 AND id != ?2", [group, main_variant], |r| r.get(0))
            .unwrap();
        // Logged under both plans, one against each name
        for (plan, variant) in [(plan_a, main_variant), (plan_b, alt)] {
            conn.execute(
                "INSERT INTO todo_stats (plan_id, date, text, category, time_spent_minutes, num_value, variant_id)
                 VALUES (?1, '2026-01-01', 't', 'Reading', 30, 5, ?2)",
                [plan, variant],
            )
            .unwrap();
        }

        // Deleting one name moves its entries to the main name, amounts included
        delete_variant(alt, &conn).unwrap();
        let on_main: i64 = conn
            .query_row("SELECT COUNT(*) FROM todo_stats WHERE variant_id = ?1 AND num_value = 5", [main_variant], |r| r.get(0))
            .unwrap();
        assert_eq!(on_main, 2, "the alt's entry now counts under the main name");

        // Deleting the whole unit clears the rest and removes the group entirely
        delete_unit(group, &conn).unwrap();
        let variants: i64 = conn.query_row("SELECT COUNT(*) FROM unit_variant WHERE group_id = ?1", [group], |r| r.get(0)).unwrap();
        assert_eq!(variants, 0, "the unit is gone");
        let still_linked: i64 = conn.query_row("SELECT COUNT(*) FROM todo_stats WHERE variant_id IS NOT NULL", [], |r| r.get(0)).unwrap();
        assert_eq!(still_linked, 0, "no entry still points at a deleted unit");
    }

    #[test]
    fn deleting_a_name_moves_todo_presets_and_a_unit_clears_them() {
        let tmp = tempfile::tempdir().unwrap();
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn, tmp.path()).unwrap();
        conn.execute("INSERT INTO plan (name) VALUES ('p')", []).unwrap();
        let plan = conn.last_insert_rowid();

        let group = crate::crud::update::create_unit(plan, vec!["page".into(), "pages".into()], &conn).unwrap();
        let ids: Vec<i64> = conn
            .prepare("SELECT id FROM unit_variant WHERE group_id = ?1 ORDER BY position")
            .unwrap()
            .query_map([group], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        for v in &ids {
            conn.execute("INSERT INTO todo (plan_id, text, variant_id) VALUES (?1, 't', ?2)", [plan, *v]).unwrap();
        }
        let presets = || -> i64 {
            conn.query_row("SELECT COUNT(*) FROM todo WHERE variant_id IS NOT NULL", [], |r| r.get(0)).unwrap()
        };

        delete_variant(ids[1], &conn).unwrap();
        assert_eq!(presets(), 2, "the deleted name's todo falls back to the main name");
        let main: i64 = conn.query_row("SELECT COUNT(*) FROM todo WHERE variant_id = ?1", [ids[0]], |r| r.get(0)).unwrap();
        assert_eq!(main, 2);
        delete_unit(group, &conn).unwrap();
        assert_eq!(presets(), 0, "no todo keeps a preset from a deleted unit");
    }

    #[test]
    fn cleanup_keeps_referenced_media_and_deletes_orphans() {
        let tmp = tempfile::tempdir().unwrap();
        let app_dir = tmp.path();
        let conn = setup(app_dir);

        let audio_dir = app_dir.join("cards/audio");
        touch(&audio_dir, "kept-rel.mp3");
        touch(&audio_dir, "kept-abs.mp3");
        touch(&audio_dir, "orphan.mp3");

        // one relative reference, one legacy absolute reference
        let abs = app_dir.join("cards/audio/kept-abs.mp3");
        let media = media_json(&[
            CardMedia::new("front", "audio", "cards/audio/kept-rel.mp3"),
            CardMedia::new("back", "audio", &abs.to_string_lossy()),
        ]);
        conn.execute(
            "INSERT INTO card (group_id, front, back, media) VALUES (1, 'f', 'b', ?1)",
            [media],
        )
        .unwrap();

        let deleted = sweep_orphaned_media(&conn, app_dir, std::time::Duration::ZERO).unwrap();

        assert_eq!(deleted, 1);
        assert!(audio_dir.join("kept-rel.mp3").exists());
        assert!(audio_dir.join("kept-abs.mp3").exists());
        assert!(!audio_dir.join("orphan.mp3").exists());
    }

    #[test]
    fn cleanup_keeps_media_referenced_as_another_kind() {
        // An audio src can point into the images folder when the importer didn't classify
        // the extension as audio, so the images walk must not reap it
        let tmp = tempfile::tempdir().unwrap();
        let app_dir = tmp.path();
        let conn = setup(app_dir);

        touch(&app_dir.join("cards/images"), "clip.xyz");
        conn.execute(
            "INSERT INTO card (group_id, front, back, is_uploaded)
             VALUES (1, '<audio controls src=\"cards/images/clip.xyz\"></audio>', '', TRUE)",
            [],
        )
        .unwrap();

        let deleted = sweep_orphaned_media(&conn, app_dir, std::time::Duration::ZERO).unwrap();

        assert_eq!(deleted, 0);
        assert!(app_dir.join("cards/images/clip.xyz").exists());
    }

    #[test]
    fn cleanup_refuses_to_wipe_directory_on_systematic_mismatch() {
        let tmp = tempfile::tempdir().unwrap();
        let app_dir = tmp.path();
        let conn = setup(app_dir);

        let audio_dir = app_dir.join("cards/audio");
        touch(&audio_dir, "a.mp3");
        touch(&audio_dir, "b.mp3");

        // references exist but match no file at all, must not delete anything
        conn.execute(
            r#"INSERT INTO card (group_id, front, back, media)
             VALUES (1, 'f', 'b', '[{"side":"front","kind":"audio","path":"cards/audio/elsewhere.mp3"}]')"#,
            [],
        )
        .unwrap();

        let deleted = sweep_orphaned_media(&conn, app_dir, std::time::Duration::ZERO).unwrap();

        assert_eq!(deleted, 0);
        assert!(audio_dir.join("a.mp3").exists());
        assert!(audio_dir.join("b.mp3").exists());
    }

    #[test]
    fn cleanup_deletes_everything_when_nothing_is_referenced() {
        let tmp = tempfile::tempdir().unwrap();
        let app_dir = tmp.path();
        let conn = setup(app_dir);

        touch(&app_dir.join("cards/audio"), "a.mp3");

        let deleted = sweep_orphaned_media(&conn, app_dir, std::time::Duration::ZERO).unwrap();
        assert_eq!(deleted, 1);
    }

    fn add_page(conn: &Connection, content: &str, audio: Option<&str>) {
        conn.execute(
            r#"INSERT OR IGNORE INTO "group" (id, name, group_type) VALUES (2, 'n', 'notebook')"#,
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO page (group_id, title, content, audio_file, created_date)
             VALUES (2, 'p', ?1, ?2, '2026-01-01')",
            rusqlite::params![content, audio],
        )
        .unwrap();
    }

    #[test]
    fn cleanup_sweeps_page_images_and_videos() {
        let tmp = tempfile::tempdir().unwrap();
        let app_dir = tmp.path();
        let conn = setup(app_dir);

        let dir = app_dir.join("pages/images");
        for name in ["pic.png", "clip.mp4", "old.png", "old.mov"] {
            touch(&dir, name);
        }
        touch(&app_dir.join("pages/audio"), "rec.wav");
        touch(&app_dir.join("pages/audio"), "gone.wav");
        add_page(
            &conn,
            r#"{"type":"doc","content":[
                {"type":"image","attrs":{"src":"pages/images/pic.png","rawPath":"pages/images/pic.png"}},
                {"type":"video","attrs":{"src":"pages/images/clip.mp4","rawPath":"pages/images/clip.mp4"}}]}"#,
            Some("pages/audio/rec.wav"),
        );

        let deleted = sweep_orphaned_media(&conn, app_dir, Duration::ZERO).unwrap();

        assert_eq!(deleted, 3);
        assert!(dir.join("pic.png").exists());
        assert!(dir.join("clip.mp4").exists());
        assert!(!dir.join("old.png").exists());
        assert!(!dir.join("old.mov").exists());
        assert!(app_dir.join("pages/audio/rec.wav").exists());
        assert!(!app_dir.join("pages/audio/gone.wav").exists());
    }

    #[test]
    fn cleanup_keeps_media_named_in_unparseable_page_content() {
        let tmp = tempfile::tempdir().unwrap();
        let app_dir = tmp.path();
        let conn = setup(app_dir);

        let dir = app_dir.join("pages/images");
        touch(&dir, "kept.png");
        touch(&dir, "orphan.png");
        add_page(&conn, r#"{"broken": "pages/images/kept.png" "#, None);

        let deleted = sweep_orphaned_media(&conn, app_dir, Duration::ZERO).unwrap();

        assert_eq!(deleted, 1);
        assert!(dir.join("kept.png").exists());
    }

    #[test]
    fn cleanup_matches_windows_and_stale_absolute_paths() {
        let tmp = tempfile::tempdir().unwrap();
        let app_dir = tmp.path();
        let conn = setup(app_dir);

        let dir = app_dir.join("pages/images");
        touch(&dir, "win.png");
        touch(&dir, "mac.mp4");
        touch(&dir, "orphan.png");
        let content = serde_json::json!({"type": "doc", "content": [
            {"type": "image", "attrs": {"src": r"C:\Users\a\AppData\Roaming\com.toast.app\pages\images\win.png"}},
            {"type": "video", "attrs": {"src": "/Users/old/Library/Application Support/com.toast.app/pages/images/mac.mp4"}},
        ]});
        add_page(&conn, &content.to_string(), None);

        let deleted = sweep_orphaned_media(&conn, app_dir, Duration::ZERO).unwrap();

        assert_eq!(deleted, 1);
        assert!(dir.join("win.png").exists());
        assert!(dir.join("mac.mp4").exists());
    }

    #[test]
    fn cleanup_keeps_fresh_files_and_ignores_os_files() {
        let tmp = tempfile::tempdir().unwrap();
        let app_dir = tmp.path();
        let conn = setup(app_dir);

        let dir = app_dir.join("pages/audio");
        touch(&dir, "just-recorded.wav");
        touch(&dir, ".DS_Store");
        touch(&dir, "Thumbs.db");

        assert_eq!(cleanup_orphaned_media(&conn, app_dir).unwrap(), 0);
        assert!(dir.join("just-recorded.wav").exists(), "unsaved recording swept");

        assert_eq!(sweep_orphaned_media(&conn, app_dir, Duration::ZERO).unwrap(), 1);
        assert!(dir.join(".DS_Store").exists());
        assert!(dir.join("Thumbs.db").exists());
    }

    #[test]
    fn collect_mentioned_media_reads_escaped_and_html_paths() {
        let mut out = HashSet::new();
        collect_mentioned_media(r#"<img src="cards/images/a b.png"> "C:\\x\\pages\\audio\\r.wav""#, &mut out);
        assert!(out.contains("cards/images/a b.png"));
        assert!(out.contains("pages/audio/r.wav"));
    }
}
