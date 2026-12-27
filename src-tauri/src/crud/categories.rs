use rusqlite::{Connection, OptionalExtension, Result};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

pub const BUILTIN: [(i64, &str); 7] = [
    (1, "Reading"),
    (2, "Writing"),
    (4, "Speaking"),
    (8, "Listening"),
    (16, "Vocabulary"),
    (32, "Grammar"),
    (64, "Culture"),
];

pub const CUSTOM_BITS: [i64; 2] = [128, 256];

pub const NAME_MAX: usize = 12;

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct PlanCategory {
    pub bit: i64,
    pub label: String,
    pub color: Option<String>,
    pub custom: bool,
}

#[derive(Serialize, Deserialize, Debug, PartialEq)]
pub struct CategoryUsage {
    pub todos: i64,
    pub entries: i64,
    pub decks: i64,
    pub orphaned: i64,
}

fn invalid(msg: &str) -> rusqlite::Error {
    rusqlite::Error::InvalidParameterName(msg.into())
}

pub fn get_plan_categories(plan_id: i64, conn: &Connection) -> Result<Vec<PlanCategory>> {
    let mut stmt = conn.prepare("SELECT bit, name, color FROM plan_category WHERE plan_id = ?1")?;
    let rows: Vec<(i64, Option<String>, Option<String>)> = stmt
        .query_map([plan_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<Result<_>>()?;
    let color_of = |bit: i64| rows.iter().find(|(b, _, _)| *b == bit).and_then(|(_, _, c)| c.clone());

    let mut cats: Vec<PlanCategory> = BUILTIN
        .iter()
        .map(|(bit, label)| PlanCategory { bit: *bit, label: label.to_string(), color: color_of(*bit), custom: false })
        .collect();
    for bit in CUSTOM_BITS {
        if let Some((_, Some(name), color)) = rows.iter().find(|(b, _, _)| *b == bit) {
            cats.push(PlanCategory { bit, label: name.clone(), color: color.clone(), custom: true });
        }
    }
    Ok(cats)
}

pub fn labels_of(cats: &[PlanCategory], mask: i64) -> String {
    let parts: Vec<&str> = cats.iter().filter(|c| mask & c.bit != 0).map(|c| c.label.as_str()).collect();
    parts.join(", ")
}

pub fn mask_to_string(plan_id: i64, mask: i64, conn: &Connection) -> Result<String> {
    Ok(labels_of(&get_plan_categories(plan_id, conn)?, mask))
}

pub fn check_mask(plan_id: i64, mask: i64, conn: &Connection) -> Result<()> {
    let cats = get_plan_categories(plan_id, conn)?;
    let known = cats.iter().fold(0, |m, c| m | c.bit);
    if mask & !known != 0 {
        return Err(invalid("unknown category"));
    }
    Ok(())
}

fn check_color(color: &str) -> Result<()> {
    let ok = color.len() == 7
        && color.starts_with('#')
        && color[1..].chars().all(|c| c.is_ascii_hexdigit());
    if ok { Ok(()) } else { Err(invalid("color must be #RRGGBB")) }
}

fn clean_name(plan_id: i64, name: &str, skip_bits: &[i64], conn: &Connection) -> Result<String> {
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err(invalid("category name required"));
    }
    if name.chars().count() > NAME_MAX {
        return Err(invalid("category name is too long"));
    }
    if name.contains(',') {
        return Err(invalid("category name can't contain a comma"));
    }
    // "Other" is the old name for Culture
    let lower = name.to_lowercase();
    let taken = lower == "other"
        || get_plan_categories(plan_id, conn)?
            .iter()
            .any(|c| !skip_bits.contains(&c.bit) && c.label.to_lowercase() == lower);
    if taken {
        return Err(invalid("a category with that name already exists"));
    }
    Ok(name)
}

fn custom_name(plan_id: i64, bit: i64, conn: &Connection) -> Result<String> {
    if !CUSTOM_BITS.contains(&bit) {
        return Err(invalid("only custom categories can be changed this way"));
    }
    conn.query_row(
        "SELECT name FROM plan_category WHERE plan_id = ?1 AND bit = ?2 AND name IS NOT NULL",
        rusqlite::params![plan_id, bit],
        |r| r.get(0),
    )
    .optional()?
    .ok_or_else(|| invalid("category not found"))
}

pub fn create_category(plan_id: i64, name: &str, color: &str, conn: &Connection) -> Result<i64> {
    check_color(color)?;
    let name = clean_name(plan_id, name, &[], conn)?;
    let filled: Vec<i64> = get_plan_categories(plan_id, conn)?.iter().filter(|c| c.custom).map(|c| c.bit).collect();
    let bit = CUSTOM_BITS
        .into_iter()
        .find(|b| !filled.contains(b))
        .ok_or_else(|| invalid("a plan can have at most 2 custom categories"))?;
    conn.execute(
        "INSERT OR REPLACE INTO plan_category (plan_id, bit, name, color) VALUES (?1, ?2, ?3, ?4)",
        rusqlite::params![plan_id, bit, name, color],
    )?;
    Ok(bit)
}

pub fn rename_category(plan_id: i64, bit: i64, name: &str, conn: &Connection) -> Result<()> {
    rename_categories(plan_id, &[(bit, name.to_string())], conn)
}

/// Renames checked against the names they end with, so two categories can swap names in one save
pub fn rename_categories(plan_id: i64, renames: &[(i64, String)], conn: &Connection) -> Result<()> {
    let bits: Vec<i64> = renames.iter().map(|(bit, _)| *bit).collect();
    let mut seen = std::collections::HashSet::new();
    let mut clean = Vec::with_capacity(renames.len());
    for (bit, name) in renames {
        custom_name(plan_id, *bit, conn)?;
        let name = clean_name(plan_id, name, &bits, conn)?;
        if !seen.insert(name.to_lowercase()) {
            return Err(invalid("a category with that name already exists"));
        }
        clean.push((*bit, name));
    }
    let tx = conn.unchecked_transaction()?;
    for (bit, name) in clean {
        tx.execute(
            "UPDATE plan_category SET name = ?1 WHERE plan_id = ?2 AND bit = ?3",
            rusqlite::params![name, plan_id, bit],
        )?;
    }
    tx.commit()
}

pub fn set_category_color(plan_id: i64, bit: i64, color: Option<&str>, conn: &Connection) -> Result<()> {
    if let Some(c) = color {
        check_color(c)?;
    }
    if CUSTOM_BITS.contains(&bit) {
        custom_name(plan_id, bit, conn)?;
        let Some(c) = color else {
            return Err(invalid("custom categories need a color"));
        };
        conn.execute(
            "UPDATE plan_category SET color = ?1 WHERE plan_id = ?2 AND bit = ?3",
            rusqlite::params![c, plan_id, bit],
        )?;
        return Ok(());
    }
    if !BUILTIN.iter().any(|(b, _)| *b == bit) {
        return Err(invalid("unknown category"));
    }
    match color {
        Some(c) => conn.execute(
            "INSERT INTO plan_category (plan_id, bit, color) VALUES (?1, ?2, ?3)
             ON CONFLICT(plan_id, bit) DO UPDATE SET color = excluded.color",
            rusqlite::params![plan_id, bit, c],
        )?,
        None => conn.execute(
            "DELETE FROM plan_category WHERE plan_id = ?1 AND bit = ?2",
            rusqlite::params![plan_id, bit],
        )?,
    };
    Ok(())
}

pub fn get_category_usage(plan_id: i64, bit: i64, conn: &Connection) -> Result<CategoryUsage> {
    custom_name(plan_id, bit, conn)?;
    let count = |table: &str| -> Result<(i64, i64)> {
        conn.query_row(
            &format!("SELECT COUNT(*), COALESCE(SUM(category = ?2), 0) FROM {table} WHERE plan_id = ?1 AND (category & ?2) != 0"),
            rusqlite::params![plan_id, bit],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
    };
    let (todos, lone_todos) = count("todo")?;
    let (entries, lone_entries) = count("todo_stats")?;
    // A deck may count for nothing, so losing its only category never blocks a delete
    let (decks, _) = count("deck_category")?;
    Ok(CategoryUsage { todos, entries, decks, orphaned: lone_todos + lone_entries })
}

pub fn delete_category(plan_id: i64, bit: i64, conn: &Connection) -> Result<()> {
    custom_name(plan_id, bit, conn)?;
    if get_category_usage(plan_id, bit, conn)?.orphaned > 0 {
        return Err(invalid("some todos or entries have only this category, give them another first"));
    }
    let tx = conn.unchecked_transaction()?;
    for table in ["todo", "todo_stats"] {
        tx.execute(
            &format!("UPDATE {table} SET category = category & ~?2 WHERE plan_id = ?1"),
            rusqlite::params![plan_id, bit],
        )?;
    }
    tx.execute("DELETE FROM deck_category WHERE plan_id = ?1 AND category = ?2", rusqlite::params![plan_id, bit])?;
    tx.execute("UPDATE deck_category SET category = category & ~?2 WHERE plan_id = ?1", rusqlite::params![plan_id, bit])?;
    tx.execute(
        "DELETE FROM plan_category WHERE plan_id = ?1 AND bit = ?2",
        rusqlite::params![plan_id, bit],
    )?;
    tx.commit()
}

pub fn merge_plan_categories(from_id: i64, into_id: i64, conn: &Connection) -> Result<()> {
    let from: Vec<PlanCategory> = get_plan_categories(from_id, conn)?.into_iter().filter(|c| c.custom).collect();
    let mut into: Vec<PlanCategory> = get_plan_categories(into_id, conn)?.into_iter().filter(|c| c.custom).collect();

    let mut remap: Vec<(i64, i64)> = Vec::new();
    for cat in &from {
        let lower = cat.label.to_lowercase();
        if let Some(same) = into.iter().find(|c| c.label.to_lowercase() == lower) {
            // A shared category takes the first plan's spelling
            conn.execute(
                "UPDATE plan_category SET name = ?1 WHERE plan_id = ?2 AND bit = ?3",
                rusqlite::params![cat.label, into_id, same.bit],
            )?;
            remap.push((cat.bit, same.bit));
            continue;
        }
        let free = CUSTOM_BITS.into_iter().find(|b| !into.iter().any(|c| c.bit == *b)).ok_or_else(|| {
            invalid("The merged plan would have more than 2 custom categories. Delete or rename one first.")
        })?;
        conn.execute(
            "INSERT OR REPLACE INTO plan_category (plan_id, bit, name, color) VALUES (?1, ?2, ?3, ?4)",
            rusqlite::params![into_id, free, cat.label, cat.color],
        )?;
        into.push(PlanCategory { bit: free, ..cat.clone() });
        remap.push((cat.bit, free));
    }

    let custom_mask = CUSTOM_BITS.iter().fold(0, |m, b| m | b);
    let remapped = |mask: i64| {
        remap.iter().fold(mask & !custom_mask, |m, (src, dst)| if mask & src != 0 { m | dst } else { m })
    };
    for table in ["todo", "todo_stats"] {
        let mut stmt = conn.prepare(&format!("SELECT id, category FROM {table} WHERE plan_id = ?1 AND (category & ?2) != 0"))?;
        let rows: Vec<(i64, i64)> = stmt
            .query_map(rusqlite::params![from_id, custom_mask], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<_>>()?;
        for (id, mask) in rows {
            conn.execute(&format!("UPDATE {table} SET category = ?1 WHERE id = ?2"), rusqlite::params![remapped(mask), id])?;
        }
    }
    // A deck with categories in both plans counts for all of them
    for (key, mask) in get_deck_categories(from_id, conn)? {
        add_deck_category(into_id, &key, remapped(mask), conn)?;
    }
    conn.execute("DELETE FROM deck_category WHERE plan_id = ?1", [from_id])?;
    conn.execute("DELETE FROM plan_category WHERE plan_id = ?1", [from_id])?;
    Ok(())
}

pub fn deck_key(deck_id: i64) -> String {
    format!("o:{deck_id}")
}

pub fn get_deck_categories(plan_id: i64, conn: &Connection) -> Result<HashMap<String, i64>> {
    conn.prepare("SELECT deck_key, category FROM deck_category WHERE plan_id = ?1")?
        .query_map([plan_id], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect()
}

pub fn set_deck_category(plan_id: i64, key: &str, mask: i64, conn: &Connection) -> Result<()> {
    check_mask(plan_id, mask, conn)?;
    if mask == 0 {
        conn.execute("DELETE FROM deck_category WHERE plan_id = ?1 AND deck_key = ?2", rusqlite::params![plan_id, key])?;
        return Ok(());
    }
    conn.execute(
        "INSERT INTO deck_category (plan_id, deck_key, category) VALUES (?1, ?2, ?3)
         ON CONFLICT(plan_id, deck_key) DO UPDATE SET category = excluded.category",
        rusqlite::params![plan_id, key, mask],
    )?;
    Ok(())
}

fn add_deck_category(plan_id: i64, key: &str, mask: i64, conn: &Connection) -> Result<()> {
    if mask == 0 {
        return Ok(());
    }
    conn.execute(
        "INSERT INTO deck_category (plan_id, deck_key, category) VALUES (?1, ?2, ?3)
         ON CONFLICT(plan_id, deck_key) DO UPDATE SET category = category | excluded.category",
        rusqlite::params![plan_id, key, mask],
    )?;
    Ok(())
}

/// Gives a copied or merged deck every category its sources had, plan by plan
pub fn copy_deck_categories(from_ids: &[i64], into_id: i64, conn: &Connection) -> Result<()> {
    for from in from_ids {
        let rows: Vec<(i64, i64)> = conn
            .prepare("SELECT plan_id, category FROM deck_category WHERE deck_key = ?1")?
            .query_map([deck_key(*from)], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<_>>()?;
        for (plan_id, mask) in rows {
            add_deck_category(plan_id, &deck_key(into_id), mask, conn)?;
        }
    }
    Ok(())
}

/// Moves choices kept by older versions into the database, a choice already here wins
pub fn import_deck_categories(plan_id: i64, masks: &HashMap<String, i64>, conn: &Connection) -> Result<()> {
    let known = get_plan_categories(plan_id, conn)?.iter().fold(0, |m, c| m | c.bit);
    let tx = conn.unchecked_transaction()?;
    for (key, mask) in masks {
        if mask & known != 0 {
            tx.execute(
                "INSERT OR IGNORE INTO deck_category (plan_id, deck_key, category) VALUES (?1, ?2, ?3)",
                rusqlite::params![plan_id, key, mask & known],
            )?;
        }
    }
    prune_deck_categories(&tx)?;
    tx.commit()
}

/// Drops choices nothing can show again, with no history left and the deck or the plan gone
pub fn prune_deck_categories(conn: &Connection) -> Result<()> {
    conn.execute(
        r#"DELETE FROM deck_category
           WHERE NOT (EXISTS (SELECT 1 FROM plan p WHERE p.id = deck_category.plan_id)
                      AND EXISTS (SELECT 1 FROM "group" g WHERE 'o:' || g.id = deck_category.deck_key))
             AND NOT EXISTS (SELECT 1 FROM group_stats s WHERE s.plan_id = deck_category.plan_id
                             AND deck_category.deck_key = CASE WHEN s.origin_group_id IS NULL
                                 THEN 'n:' || s.group_name ELSE 'o:' || s.origin_group_id END)"#,
        [],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> (tempfile::TempDir, Connection) {
        let tmp = tempfile::tempdir().unwrap();
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn, tmp.path()).unwrap();
        conn.execute_batch("INSERT INTO plan (id, name) VALUES (1, 'a'), (2, 'b'); INSERT INTO app_date (id, date) VALUES (0, '2026-01-02');").unwrap();
        (tmp, conn)
    }

    fn entry(conn: &Connection, plan: i64, cat: i64) -> i64 {
        conn.execute(
            "INSERT INTO todo_stats (plan_id, date, text, category) VALUES (?1, '2026-01-01', 't', ?2)",
            rusqlite::params![plan, cat],
        )
        .unwrap();
        conn.last_insert_rowid()
    }

    fn todo(conn: &Connection, plan: i64, mask: i64) -> i64 {
        conn.execute(
            "INSERT INTO todo (plan_id, text, category) VALUES (?1, 't', ?2)",
            rusqlite::params![plan, mask],
        )
        .unwrap();
        conn.last_insert_rowid()
    }

    fn cat_of(conn: &Connection, id: i64) -> i64 {
        conn.query_row("SELECT category FROM todo_stats WHERE id = ?1", [id], |r| r.get(0)).unwrap()
    }

    #[test]
    fn plans_get_two_custom_slots_and_no_more() {
        let (_t, conn) = setup();
        assert_eq!(create_category(1, "Music", "#123456", &conn).unwrap(), 128);
        assert_eq!(create_category(1, "Travel", "#123456", &conn).unwrap(), 256);
        assert!(create_category(1, "Third", "#123456", &conn).is_err());
        assert_eq!(get_plan_categories(2, &conn).unwrap().len(), 7);
        assert_eq!(mask_to_string(1, 1 | 256, &conn).unwrap(), "Reading, Travel");
        assert!(check_mask(1, 256, &conn).is_ok());
        assert!(check_mask(2, 256, &conn).is_err());
    }

    #[test]
    fn names_are_capped_unique_and_comma_free() {
        let (_t, conn) = setup();
        assert!(create_category(1, "Thirteen chrs", "#123456", &conn).is_err());
        assert!(create_category(1, "Twelve chars", "#123456", &conn).is_ok());
        assert!(create_category(1, "a,b", "#123456", &conn).is_err());
        assert!(create_category(1, "reading", "#123456", &conn).is_err());
        assert!(create_category(1, "Other", "#123456", &conn).is_err());
        assert!(create_category(1, "twelve chars", "#123456", &conn).is_err());
        assert!(create_category(1, "Fine", "red", &conn).is_err());
    }

    #[test]
    fn renaming_touches_no_entries_and_only_that_plan() {
        let (_t, conn) = setup();
        create_category(1, "Music", "#123456", &conn).unwrap();
        create_category(2, "Music", "#123456", &conn).unwrap();
        let mine = entry(&conn, 1, 1 | 128);
        rename_category(1, 128, "Songs", &conn).unwrap();
        assert_eq!(cat_of(&conn, mine), 1 | 128);
        assert_eq!(mask_to_string(1, 1 | 128, &conn).unwrap(), "Reading, Songs");
        assert_eq!(mask_to_string(2, 128, &conn).unwrap(), "Music");
    }

    #[test]
    fn delete_is_blocked_by_sole_category_items() {
        let (_t, conn) = setup();
        create_category(1, "Music", "#123456", &conn).unwrap();
        let shared = entry(&conn, 1, 1 | 128);
        let t = todo(&conn, 1, 128 | 2);
        let lone = entry(&conn, 1, 128);
        let usage = get_category_usage(1, 128, &conn).unwrap();
        assert_eq!(usage, CategoryUsage { todos: 1, entries: 2, decks: 0, orphaned: 1 });
        assert!(delete_category(1, 128, &conn).is_err());

        conn.execute("DELETE FROM todo_stats WHERE id = ?1", [lone]).unwrap();
        delete_category(1, 128, &conn).unwrap();
        assert_eq!(cat_of(&conn, shared), 1);
        let mask: i64 = conn.query_row("SELECT category FROM todo WHERE id = ?1", [t], |r| r.get(0)).unwrap();
        assert_eq!(mask, 2);
        assert_eq!(get_plan_categories(1, &conn).unwrap().len(), 7);
    }

    #[test]
    fn builtin_colors_override_and_reset() {
        let (_t, conn) = setup();
        set_category_color(1, 1, Some("#000000"), &conn).unwrap();
        assert_eq!(get_plan_categories(1, &conn).unwrap()[0].color.as_deref(), Some("#000000"));
        assert_eq!(get_plan_categories(2, &conn).unwrap()[0].color, None);
        set_category_color(1, 1, None, &conn).unwrap();
        assert_eq!(get_plan_categories(1, &conn).unwrap()[0].color, None);
        assert!(set_category_color(1, 128, Some("#000000"), &conn).is_err());
    }

    #[test]
    fn merging_matches_by_name_then_fills_free_slots() {
        let (_t, conn) = setup();
        create_category(1, "Travel", "#111111", &conn).unwrap();
        create_category(1, "music", "#222222", &conn).unwrap();
        create_category(2, "Music", "#333333", &conn).unwrap();
        let t = todo(&conn, 1, 128 | 256);
        let e = entry(&conn, 1, 128 | 256);
        merge_plan_categories(1, 2, &conn).unwrap();

        let into = get_plan_categories(2, &conn).unwrap();
        let labels: Vec<_> = into.iter().filter(|c| c.custom).map(|c| (c.bit, c.label.as_str())).collect();
        assert_eq!(labels, vec![(128, "music"), (256, "Travel")], "the first plan's spelling wins");
        let mask: i64 = conn.query_row("SELECT category FROM todo WHERE id = ?1", [t], |r| r.get(0)).unwrap();
        assert_eq!(mask, 128 | 256);
        assert_eq!(cat_of(&conn, e), 128 | 256);
    }

    #[test]
    fn merging_refuses_a_third_custom_category() {
        let (_t, conn) = setup();
        create_category(1, "Travel", "#111111", &conn).unwrap();
        create_category(2, "Music", "#333333", &conn).unwrap();
        create_category(2, "Art", "#333333", &conn).unwrap();
        assert!(merge_plan_categories(1, 2, &conn).is_err());
    }

    #[test]
    fn two_custom_categories_can_swap_names() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn, std::path::Path::new("/x")).unwrap();
        conn.execute("INSERT INTO plan (id, name) VALUES (1, 'p')", []).unwrap();
        let a = create_category(1, "Songs", "#111111", &conn).unwrap();
        let b = create_category(1, "Games", "#222222", &conn).unwrap();
        rename_categories(1, &[(a, "Games".into()), (b, "Songs".into())], &conn).unwrap();
        let cats = get_plan_categories(1, &conn).unwrap();
        assert_eq!(cats.iter().find(|c| c.bit == a).unwrap().label, "Games");
        assert!(rename_categories(1, &[(a, "X".into()), (b, "x".into())], &conn).is_err());
        assert!(rename_categories(1, &[(a, "Reading".into())], &conn).is_err());
    }

    fn deck(conn: &Connection, name: &str) -> i64 {
        crate::crud::create::create_deck(name.into(), conn).unwrap().id
    }

    fn studied(conn: &Connection, plan: i64, deck: i64) -> i64 {
        conn.execute(
            "INSERT INTO group_stats (group_id, origin_group_id, plan_id, group_name, date, num_new) VALUES (?1, ?1, ?2, 'd', '2026-01-01', 1)",
            rusqlite::params![deck, plan],
        )
        .unwrap();
        conn.last_insert_rowid()
    }

    fn deck_mask(conn: &Connection, plan: i64, deck: i64) -> i64 {
        get_deck_categories(plan, conn).unwrap().get(&deck_key(deck)).copied().unwrap_or(0)
    }

    #[test]
    fn a_deck_counts_differently_in_each_plan_and_can_count_for_nothing() {
        let (_t, conn) = setup();
        let d = deck(&conn, "d");
        set_deck_category(1, &deck_key(d), 1 | 8, &conn).unwrap();
        set_deck_category(2, &deck_key(d), 8, &conn).unwrap();
        set_deck_category(1, &deck_key(d), 1, &conn).unwrap();
        assert_eq!((deck_mask(&conn, 1, d), deck_mask(&conn, 2, d)), (1, 8));
        set_deck_category(1, &deck_key(d), 0, &conn).unwrap();
        assert_eq!((deck_mask(&conn, 1, d), deck_mask(&conn, 2, d)), (0, 8));
        assert!(set_deck_category(1, &deck_key(d), 128, &conn).is_err(), "a custom category the plan does not have");
    }

    #[test]
    fn merged_decks_combine_their_categories_plan_by_plan() {
        let (_t, mut conn) = setup();
        let (a, b) = (deck(&conn, "a"), deck(&conn, "b"));
        set_deck_category(1, &deck_key(a), 1, &conn).unwrap();
        set_deck_category(2, &deck_key(a), 8, &conn).unwrap();
        set_deck_category(2, &deck_key(b), 1, &conn).unwrap();
        studied(&conn, 1, a);
        studied(&conn, 2, b);
        let m = crate::crud::create::merge_decks(a, b, "m".into(), true, &mut conn).unwrap().id;
        assert_eq!((deck_mask(&conn, 1, m), deck_mask(&conn, 2, m)), (1, 1 | 8));
        assert_eq!(get_deck_categories(1, &conn).unwrap().len(), 1, "the source decks leave nothing behind");
        assert_eq!(get_deck_categories(2, &conn).unwrap().len(), 1);
    }

    #[test]
    fn a_copied_deck_keeps_the_categories_of_plans_that_still_exist() {
        let (t, mut conn) = setup();
        let d = deck(&conn, "d");
        set_deck_category(1, &deck_key(d), 4, &conn).unwrap();
        set_deck_category(2, &deck_key(d), 2, &conn).unwrap();
        studied(&conn, 2, d);
        crate::crud::delete::delete_plan(2, &mut conn).unwrap();
        let c = crate::crud::create::duplicate_deck(d, "c".into(), true, &mut conn, t.path()).unwrap().id;
        assert_eq!((deck_mask(&conn, 1, c), deck_mask(&conn, 2, c)), (4, 0));
        assert_eq!((deck_mask(&conn, 1, d), deck_mask(&conn, 2, d)), (4, 2));
    }

    #[test]
    fn unlinking_and_deleting_keep_a_choice_until_its_history_is_gone() {
        let (t, mut conn) = setup();
        let d = deck(&conn, "d");
        let sched = crate::crud::models::NewScheduler { group_id: d, max_new: 1, max_review: 1, can_overflow: false };
        crate::crud::create::add_group_to_plan(d, 1, sched, &mut conn).unwrap();
        set_deck_category(1, &deck_key(d), 1, &conn).unwrap();
        set_deck_category(2, &deck_key(d), 2, &conn).unwrap();
        let stat = studied(&conn, 1, d);
        crate::crud::delete::remove_group_from_plan(d, &mut conn).unwrap();
        assert_eq!(deck_mask(&conn, 1, d), 1);
        crate::crud::delete::delete_deck(d, &conn, t.path()).unwrap();
        assert_eq!((deck_mask(&conn, 1, d), deck_mask(&conn, 2, d)), (1, 0), "plan 2 has no time for it");
        set_deck_category(1, &deck_key(d), 8, &conn).unwrap();
        crate::crud::delete::delete_group_stats(&[stat], &conn).unwrap();
        assert_eq!(deck_mask(&conn, 1, d), 0);
    }

    #[test]
    fn a_deleted_plan_keeps_deck_choices_until_its_stats_go() {
        let (_t, mut conn) = setup();
        let (d, idle) = (deck(&conn, "d"), deck(&conn, "idle"));
        set_deck_category(1, &deck_key(d), 1, &conn).unwrap();
        set_deck_category(1, &deck_key(idle), 1, &conn).unwrap();
        studied(&conn, 1, d);
        crate::crud::delete::delete_plan(1, &mut conn).unwrap();
        assert_eq!((deck_mask(&conn, 1, d), deck_mask(&conn, 1, idle)), (1, 0));
        crate::crud::delete::delete_deleted_plan_stats(1, &conn).unwrap();
        assert!(get_deck_categories(1, &conn).unwrap().is_empty());
    }

    #[test]
    fn merged_plans_combine_deck_categories_and_follow_moved_custom_ones() {
        let (_t, mut conn) = setup();
        create_category(1, "Travel", "#111111", &conn).unwrap();
        create_category(2, "Music", "#333333", &conn).unwrap();
        let (d, e) = (deck(&conn, "d"), deck(&conn, "e"));
        set_deck_category(1, &deck_key(d), 1 | 128, &conn).unwrap();
        set_deck_category(2, &deck_key(d), 8 | 128, &conn).unwrap();
        set_deck_category(1, &deck_key(e), 128, &conn).unwrap();
        crate::crud::create::merge_plans(1, 2, "m", &mut conn).unwrap();
        assert_eq!((deck_mask(&conn, 2, d), deck_mask(&conn, 2, e)), (1 | 8 | 128 | 256, 256));
        assert!(get_deck_categories(1, &conn).unwrap().is_empty());
    }

    #[test]
    fn deleting_a_category_takes_it_off_decks_and_is_never_blocked_by_them() {
        let (_t, conn) = setup();
        let bit = create_category(1, "Travel", "#111111", &conn).unwrap();
        let (d, e) = (deck(&conn, "d"), deck(&conn, "e"));
        set_deck_category(1, &deck_key(d), bit, &conn).unwrap();
        set_deck_category(1, &deck_key(e), bit | 1, &conn).unwrap();
        assert_eq!(get_category_usage(1, bit, &conn).unwrap(), CategoryUsage { todos: 0, entries: 0, decks: 2, orphaned: 0 });
        delete_category(1, bit, &conn).unwrap();
        assert_eq!((deck_mask(&conn, 1, d), deck_mask(&conn, 1, e)), (0, 1));
    }

    #[test]
    fn older_choices_move_in_once_without_replacing_newer_ones() {
        let (_t, conn) = setup();
        let (d, e) = (deck(&conn, "d"), deck(&conn, "e"));
        conn.execute("INSERT INTO group_stats (plan_id, group_name, date, num_new) VALUES (1, 'old', '2025-01-01', 1)", []).unwrap();
        set_deck_category(1, &deck_key(d), 2, &conn).unwrap();
        let masks = HashMap::from([
            (deck_key(d), 1), (deck_key(e), 4 | 256), ("n:old".to_string(), 8), ("n:gone".to_string(), 8), ("o:999".to_string(), 1), ("o:bad".to_string(), 0),
        ]);
        import_deck_categories(1, &masks, &conn).unwrap();
        let got = get_deck_categories(1, &conn).unwrap();
        assert_eq!((deck_mask(&conn, 1, d), deck_mask(&conn, 1, e), got["n:old"], got.len()), (2, 4, 8, 3));
    }
}
