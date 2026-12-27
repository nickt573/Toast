use crate::app_utils::card_media::{media_json, parse_media, require_a_side, store_media};
use crate::app_utils::duplicate_media::{
    copy_html_media, copy_media_file, copy_media_opt, copy_page_content_media, remove_copied_files,
};
use crate::app_utils::manage_img::*;
use crate::crud::{
    models::*,
    read::get_card,
    scheduling::{fill_group, get_date, on_item_added},
};
use rusqlite::{Connection, Result};
use std::collections::HashMap;
use std::path::Path;

/// The most cards one deck can hold.
pub const MAX_DECK_CARDS: i64 = 9_999;

/// Refuses adding cards a deck has no room for.
pub fn require_deck_room(group_id: i64, adding: i64, conn: &Connection) -> Result<()> {
    let have: i64 = conn.query_row("SELECT COUNT(*) FROM card WHERE group_id = ?1", [group_id], |r| r.get(0))?;
    if have + adding <= MAX_DECK_CARDS {
        Ok(())
    } else {
        Err(rusqlite::Error::InvalidParameterName("deck is full".into()))
    }
}

pub fn create_plan(name: &str, conn: &mut Connection) -> Result<Plan> {
    conn.execute(
        r#"
        INSERT INTO plan (name)
        VALUES (?1)
        "#,
        rusqlite::params![name],
    )?;

    let id = conn.last_insert_rowid();

    Ok(Plan {
        id,
        name: name.to_string(),
        is_disabled: false,
    })
}

pub fn create_todo(todo: NewTodo, conn: &mut Connection) -> Result<Todo> {
    use chrono::Datelike;
    let today = get_date(conn)?;
    let weekday = chrono::NaiveDate::parse_from_str(&today, "%Y-%m-%d")
        .map_err(|e| rusqlite::Error::InvalidParameterName(e.to_string()))?
        .weekday()
        .num_days_from_sunday();
    let is_disabled = (todo.frequency & (1 << weekday)) == 0;
    crate::crud::categories::check_mask(todo.plan_id, todo.category, conn)?;
    crate::crud::update::check_variant_plan(todo.plan_id, todo.variant_id, conn)?;

    // One transaction, so a todo never exists without the links and order it was given
    let tx = conn.transaction()?;
    let conn = &tx;
    conn.execute(
        r#"
        INSERT INTO todo (plan_id, text, frequency, category, is_done, is_disabled, variant_id, position)
        VALUES (?1, ?2, ?3, ?4, FALSE, ?5, ?6,
            (SELECT COALESCE(MAX(position), 0) + 1 FROM todo WHERE plan_id = ?1))
        "#,
        rusqlite::params![
            todo.plan_id,
            todo.text,
            todo.frequency,
            todo.category,
            is_disabled,
            todo.variant_id
        ],
    )?;

    let id = conn.last_insert_rowid();
    for group_id in &todo.group_ids {
        conn.execute("INSERT OR IGNORE INTO todo_group (todo_id, group_id) VALUES (?1, ?2)", [id, *group_id])?;
    }
    for resource_id in &todo.resource_ids {
        conn.execute("INSERT OR IGNORE INTO todo_resource (todo_id, resource_id) VALUES (?1, ?2)", [id, *resource_id])?;
    }
    if let Some(position) = todo.position {
        crate::crud::update::place_todo(id, position, conn)?;
    }
    let position: i64 = conn.query_row("SELECT position FROM todo WHERE id = ?1", [id], |r| r.get(0))?;
    tx.commit()?;

    Ok(Todo {
        id,
        plan_id: todo.plan_id,
        text: todo.text,
        frequency: todo.frequency,
        category: todo.category,
        is_done: false,
        is_disabled,
        is_skipped: false,
        position,
        variant_id: todo.variant_id,
        unit_label: None,
        unit_plural: None,
    })
}

// Every deck owns a scheduler from birth so plan_id alone marks plan membership
fn create_deck_scheduler(group_id: i64, conn: &Connection) -> Result<()> {
    conn.execute(
        "INSERT INTO scheduler (group_id, max_new, max_review, can_overflow) VALUES (?1, 20, 50, FALSE)",
        [group_id],
    )?;
    Ok(())
}

pub fn create_deck(name: String, conn: &Connection) -> Result<Group> {
    conn.execute(
        r#"
        INSERT INTO "group" (
            name,
            group_type
        )
        VALUES (?1, 'deck')
        "#,
        rusqlite::params![name],
    )?;

    let id = conn.last_insert_rowid();
    create_deck_scheduler(id, conn)?;

    Ok(Group {
        id,

        plan_id: None,

        name,

        group_type: GroupType::Deck,
    })
}

fn repoint_group_refs(
    conn: &Connection,
    a_id: i64,
    b_id: i64,
    new_id: i64,
    new_name: &str,
) -> Result<()> {
    conn.execute(
        "UPDATE OR IGNORE todo_group SET group_id = ?1 WHERE group_id IN (?2, ?3)",
        rusqlite::params![new_id, a_id, b_id],
    )?;
    conn.execute(
        "DELETE FROM todo_group WHERE group_id IN (?1, ?2)",
        rusqlite::params![a_id, b_id],
    )?;
    conn.execute(
        "UPDATE todo_stat_group SET group_id = ?1, origin_group_id = ?1, group_name = ?2 WHERE group_id IN (?3, ?4)",
        rusqlite::params![new_id, new_name, a_id, b_id],
    )?;
    conn.execute(
        "DELETE FROM todo_stat_group WHERE group_id = ?1 AND rowid NOT IN
            (SELECT MIN(rowid) FROM todo_stat_group WHERE group_id = ?1 GROUP BY stat_id, page_id)",
        [new_id],
    )?;
    Ok(())
}

/// A merge screen can still name something deleted after it opened
fn require_groups(ids: [i64; 2], group_type: &str, conn: &Connection) -> Result<()> {
    let found: i64 = conn.query_row(
        r#"SELECT COUNT(*) FROM "group" WHERE id IN (?1, ?2) AND group_type = ?3"#,
        rusqlite::params![ids[0], ids[1], group_type],
        |r| r.get(0),
    )?;
    if found == 2 {
        Ok(())
    } else {
        Err(rusqlite::Error::InvalidParameterName(format!("a {group_type} to merge is missing")))
    }
}

pub fn merge_decks(
    deck_a_id: i64,
    deck_b_id: i64,
    new_name: String,
    append: bool,
    conn: &mut Connection,
) -> Result<Group> {
    let tx = conn.transaction()?;
    require_groups([deck_a_id, deck_b_id], "deck", &tx)?;

    // Card ids from each source deck before moving, in the order the deck shows them
    let fetch_ids = |gid: i64| -> Result<Vec<i64>> {
        tx.prepare("SELECT id FROM card WHERE group_id = ?1 ORDER BY (position IS NULL) ASC, position ASC, id ASC")?
            .query_map([gid], |r| r.get(0))?
            .collect()
    };
    let a_ids = fetch_ids(deck_a_id)?;
    let b_ids = fetch_ids(deck_b_id)?;
    if (a_ids.len() + b_ids.len()) as i64 > MAX_DECK_CARDS {
        return Err(rusqlite::Error::InvalidParameterName("deck is full".into()));
    }

    tx.execute(
        // The first deck's layout wins, and the second's fills in when the first has none
        r#"INSERT INTO "group" (name, group_type, card_layout)
           VALUES (?1, 'deck', COALESCE((SELECT card_layout FROM "group" WHERE id = ?2),
                                        (SELECT card_layout FROM "group" WHERE id = ?3)))"#,
        rusqlite::params![new_name, deck_a_id, deck_b_id],
    )?;
    let new_deck_id = tx.last_insert_rowid();
    create_deck_scheduler(new_deck_id, &tx)?;

    tx.execute(
        "UPDATE card SET group_id = ?1 WHERE group_id = ?2 OR group_id = ?3",
        rusqlite::params![new_deck_id, deck_a_id, deck_b_id],
    )?;

    // Merged deck starts unlinked from any plan, so nothing can be due, cram carries over
    tx.execute(
        "UPDATE card SET is_due = FALSE WHERE group_id = ?1",
        [new_deck_id],
    )?;

    tx.execute(
        "INSERT INTO group_stats (group_id, origin_group_id, plan_id, plan_name, group_name, date,
                                  num_promote, num_demote, num_new, time_spent_minutes, retention_rate)
         SELECT ?1, ?1, plan_id, MAX(plan_name), ?2, date,
                SUM(num_promote), SUM(num_demote), SUM(num_new), SUM(time_spent_minutes),
                CASE WHEN SUM(num_promote) + SUM(num_demote) > 0
                     THEN CAST(SUM(num_promote) AS REAL) / (SUM(num_promote) + SUM(num_demote))
                     ELSE 0.0 END
         FROM group_stats
         WHERE group_id IN (?3, ?4)
         GROUP BY plan_id, date
         ORDER BY date, plan_id",
        rusqlite::params![new_deck_id, new_name, deck_a_id, deck_b_id],
    )?;
    tx.execute(
        "DELETE FROM group_stats WHERE group_id IN (?1, ?2)",
        rusqlite::params![deck_a_id, deck_b_id],
    )?;
    repoint_group_refs(&tx, deck_a_id, deck_b_id, new_deck_id, &new_name)?;
    crate::crud::categories::copy_deck_categories(&[deck_a_id, deck_b_id], new_deck_id, &tx)?;

    // Delete the two source decks, cards already moved so no cascade loss
    tx.execute(
        r#"DELETE FROM "group" WHERE id = ?1 AND group_type = 'deck'"#,
        [deck_a_id],
    )?;
    tx.execute(
        r#"DELETE FROM "group" WHERE id = ?1 AND group_type = 'deck'"#,
        [deck_b_id],
    )?;
    crate::crud::categories::prune_deck_categories(&tx)?;

    // Order the merged cards: append lays deck B's cards after deck A's, zipper alternates them
    let ordered: Vec<i64> = if append {
        let mut v = Vec::with_capacity(a_ids.len() + b_ids.len());
        v.extend_from_slice(&a_ids);
        v.extend_from_slice(&b_ids);
        v
    } else {
        let max_len = a_ids.len().max(b_ids.len());
        let mut v = Vec::with_capacity(a_ids.len() + b_ids.len());
        for i in 0..max_len {
            if i < a_ids.len() {
                v.push(a_ids[i]);
            }
            if i < b_ids.len() {
                v.push(b_ids[i]);
            }
        }
        v
    };
    if ordered.len() > 1 {
        let mut stmt = tx.prepare("UPDATE card SET position = ?1 WHERE id = ?2")?;
        for (p, &card_id) in ordered.iter().enumerate() {
            stmt.execute(rusqlite::params![p as i64, card_id])?;
        }
    }

    tx.commit()?;

    Ok(Group {
        id: new_deck_id,
        plan_id: None,
        name: new_name,
        group_type: GroupType::Deck,
    })
}

// One source card's copyable columns for duplicate_deck
struct DupCardRow {
    front: String,
    back: String,
    show_similar: bool,
    support: Option<String>,
    media: String,
    is_uploaded: bool,
    tier: i32,
    ease: f32,
    sequence: i32,
    is_paused: bool,
    is_cram: bool,
    position: Option<i64>,
    import_source: Option<String>,
}

// Copy a deck and its cards into a new unassigned deck, media copied under fresh names so
// the two never share files, and reset wipes SRS state on the copy
pub fn duplicate_deck(
    deck_id: i64,
    new_name: String,
    reset: bool,
    conn: &mut Connection,
    app_dir: &Path,
) -> Result<Group> {
    let tx = conn.transaction()?;

    let group_type: String = tx.query_row(
        r#"SELECT group_type FROM "group" WHERE id = ?1"#,
        [deck_id],
        |r| r.get(0),
    )?;
    if group_type != "deck" {
        return Err(rusqlite::Error::InvalidParameterName(
            "That group is not a deck.".to_string(),
        ));
    }

    tx.execute(
        r#"INSERT INTO "group" (name, group_type, card_layout)
           SELECT ?1, 'deck', card_layout FROM "group" WHERE id = ?2"#,
        rusqlite::params![new_name, deck_id],
    )?;
    let new_deck_id = tx.last_insert_rowid();
    create_deck_scheduler(new_deck_id, &tx)?;
    crate::crud::categories::copy_deck_categories(&[deck_id], new_deck_id, &tx)?;
    // The copy has no history, so a deleted plan has nothing to keep for it
    crate::crud::categories::prune_deck_categories(&tx)?;

    let cards: Vec<DupCardRow> = {
        let mut stmt = tx.prepare(
            r#"
            SELECT front, back, show_similar, support,
                   media, is_uploaded,
                   tier, ease, sequence, is_paused, position, is_cram, import_source
            FROM card WHERE group_id = ?1
            ORDER BY CASE WHEN position IS NULL THEN 1 ELSE 0 END, position ASC, id ASC
            "#,
        )?;
        let rows = stmt
            .query_map([deck_id], |r| {
            Ok(DupCardRow {
                front: r.get(0)?,
                back: r.get(1)?,
                show_similar: r.get(2)?,
                support: r.get(3)?,
                media: r.get(4)?,
                is_uploaded: r.get(5)?,
                tier: r.get(6)?,
                ease: r.get(7)?,
                sequence: r.get(8)?,
                is_paused: r.get(9)?,
                position: r.get(10)?,
                is_cram: r.get(11)?,
                import_source: r.get(12)?,
            })
        })?
            .collect::<Result<Vec<_>>>()?;
        rows
    };

    // If anything fails mid-copy, the copies made so far are deleted and the transaction rolls back
    let mut cache: HashMap<String, String> = HashMap::new();
    let inserted = (|| -> Result<()> {
        let mut insert = tx.prepare(
            r#"
            INSERT INTO card (
                group_id, front, back, show_similar, support,
                media, is_uploaded,
                tier, ease, sequence, is_due, is_paused, position, is_cram, import_source
            )
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
            "#,
        )?;
        for c in &cards {
            let media = parse_media(&c.media)
                .into_iter()
                .map(|m| Ok(CardMedia { path: copy_media_file(&m.path, app_dir, &mut cache)?, ..m }))
                .collect::<Result<Vec<_>>>()?;
            let (front, back, support) = if c.is_uploaded {
                (
                    copy_html_media(&Some(c.front.clone()), app_dir, &mut cache)?.unwrap_or_default(),
                    copy_html_media(&Some(c.back.clone()), app_dir, &mut cache)?.unwrap_or_default(),
                    copy_html_media(&c.support, app_dir, &mut cache)?,
                )
            } else {
                (c.front.clone(), c.back.clone(), c.support.clone())
            };

            // Copy is unlinked from any plan, so nothing can be due, and an identical copy keeps cram
            let (tier, ease, sequence, is_due, is_paused, is_cram) = if reset {
                (0i32, 0.0f32, 0i32, false, false, false)
            } else {
                (c.tier, c.ease, c.sequence, false, c.is_paused, c.is_cram)
            };

            insert.execute(rusqlite::params![
                new_deck_id,
                front,
                back,
                c.show_similar,
                support,
                media_json(&media),
                c.is_uploaded,
                tier,
                ease,
                sequence,
                is_due,
                is_paused,
                c.position,
                is_cram,
                c.import_source,
            ])?;
        }
        Ok(())
    })();
    if let Err(e) = inserted {
        remove_copied_files(&cache, app_dir);
        return Err(e);
    }

    if let Err(e) = tx.commit() {
        remove_copied_files(&cache, app_dir);
        return Err(e);
    }

    Ok(Group {
        id: new_deck_id,
        plan_id: None,
        name: new_name,
        group_type: GroupType::Deck,
    })
}

pub fn create_card(card: NewCard, conn: &mut Connection, app_dir: &Path) -> Result<Card> {
    require_a_side(&card.front, &card.back, &card.media)?;
    require_deck_room(card.group_id, 1, conn)?;
    // A stored file another card already lists, such as a recording on a flipped copy, gets its
    // own copy so deleting one card never takes the other's media
    let mut cache: HashMap<String, String> = HashMap::new();
    let media = store_media(&card.media, app_dir)?
        .into_iter()
        .map(|m| {
            let needle = format!("\"path\":{}", serde_json::to_string(&m.path).unwrap_or_default());
            let shared: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM card WHERE instr(media, ?1) > 0)",
                [&needle],
                |r| r.get(0),
            )?;
            if shared {
                Ok(CardMedia { path: copy_media_file(&m.path, app_dir, &mut cache)?, ..m })
            } else {
                Ok(m)
            }
        })
        .collect::<Result<Vec<_>>>()?;

    conn.execute(
        r#"
        INSERT INTO card (
            group_id, front, back, show_similar, support,
            media, is_uploaded, import_source
        )
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
        "#,
        rusqlite::params![
            card.group_id,
            card.front,
            card.back,
            card.show_similar,
            card.support,
            media_json(&media),
            card.is_uploaded,
            card.import_source,
        ],
    )?;

    let id = conn.last_insert_rowid();
    let _ = on_item_added(card.group_id, conn);
    // Re-read after on_item_added since fill_group may have made the card due
    get_card(id, conn)
}

pub fn create_card_imported(card: NewCard, conn: &Connection) -> Result<Card> {
    require_deck_room(card.group_id, 1, conn)?;
    conn.execute(
        r#"
        INSERT INTO card (
            group_id, front, back, show_similar, support,
            media, is_uploaded, import_source
        )
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
        "#,
        rusqlite::params![
            card.group_id,
            card.front,
            card.back,
            card.show_similar,
            card.support,
            media_json(&card.media),
            card.is_uploaded,
            card.import_source,
        ],
    )?;

    let id = conn.last_insert_rowid();

    Ok(Card {
        id,
        group_id: card.group_id,
        front: card.front,
        back: card.back,
        tier: 0,
        ease: 0.0,
        sequence: 0,
        show_similar: card.show_similar,
        support: card.support,
        media: card.media,
        is_uploaded: card.is_uploaded,
        import_source: card.import_source,
        is_due: false,
        is_paused: false,
        is_cram: false,
        position: None,
        last_seen: None,
    })
}

pub fn create_notebook(name: String, conn: &Connection) -> Result<Group> {
    conn.execute(
        r#"
        INSERT INTO "group" (name, group_type)
        VALUES (?1, 'notebook')
        "#,
        rusqlite::params![name],
    )?;

    let id = conn.last_insert_rowid();

    Ok(Group {
        id,
        plan_id: None,
        name,
        group_type: GroupType::Notebook,
    })
}

pub fn merge_notebooks(
    notebook_a_id: i64,
    notebook_b_id: i64,
    new_name: String,
    conn: &mut Connection,
) -> Result<Group> {
    if notebook_a_id == notebook_b_id {
        return Err(rusqlite::Error::InvalidParameterName(
            "Cannot merge a notebook with itself".to_string(),
        ));
    }

    let tx = conn.transaction()?;
    require_groups([notebook_a_id, notebook_b_id], "notebook", &tx)?;

    tx.execute(
        r#"INSERT INTO "group" (name, group_type) VALUES (?1, 'notebook')"#,
        rusqlite::params![new_name],
    )?;
    let new_notebook_id = tx.last_insert_rowid();

    tx.execute(
        "UPDATE page SET group_id = ?1 WHERE group_id = ?2 OR group_id = ?3",
        rusqlite::params![new_notebook_id, notebook_a_id, notebook_b_id],
    )?;
    repoint_group_refs(&tx, notebook_a_id, notebook_b_id, new_notebook_id, &new_name)?;

    tx.execute(
        r#"DELETE FROM "group" WHERE id = ?1 AND group_type = 'notebook'"#,
        [notebook_a_id],
    )?;
    tx.execute(
        r#"DELETE FROM "group" WHERE id = ?1 AND group_type = 'notebook'"#,
        [notebook_b_id],
    )?;

    tx.commit()?;

    Ok(Group {
        id: new_notebook_id,
        plan_id: None,
        name: new_name,
        group_type: GroupType::Notebook,
    })
}

/// Fold one plan into another, moving its decks, todos, resources and stats, then delete it
/// An exact copy of a plan's todos, resources, categories and units, linked to the same decks
/// and notebooks, while the decks themselves stay with the original plan and no history comes.
/// The copy always starts enabled
pub fn copy_plan(plan_id: i64, new_name: &str, conn: &mut Connection) -> Result<Plan> {
    use chrono::Datelike;
    let tx = conn.transaction()?;
    let copied = tx.execute(
        "INSERT INTO plan (name) SELECT ?1 FROM plan WHERE id = ?2",
        rusqlite::params![new_name, plan_id],
    )?;
    if copied == 0 {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }
    let new_id = tx.last_insert_rowid();
    let today_bit = 1i64
        << chrono::NaiveDate::parse_from_str(&get_date(&tx)?, "%Y-%m-%d")
            .map_err(|e| rusqlite::Error::InvalidParameterName(e.to_string()))?
            .weekday()
            .num_days_from_sunday();
    tx.execute(
        "INSERT INTO plan_category (plan_id, bit, name, color)
         SELECT ?1, bit, name, color FROM plan_category WHERE plan_id = ?2",
        rusqlite::params![new_id, plan_id],
    )?;

    let groups: Vec<i64> = tx
        .prepare("SELECT DISTINCT group_id FROM unit_variant WHERE plan_id = ?1")?
        .query_map([plan_id], |r| r.get(0))?
        .collect::<Result<_>>()?;
    let mut variants: HashMap<i64, i64> = HashMap::new();
    for g in groups {
        variants.extend(crate::crud::update::copy_unit_group(g, new_id, &tx)?);
    }

    let resources: Vec<i64> = tx
        .prepare("SELECT id FROM resource WHERE plan_id = ?1 ORDER BY id")?
        .query_map([plan_id], |r| r.get(0))?
        .collect::<Result<_>>()?;
    let mut res_map: HashMap<i64, i64> = HashMap::new();
    for id in resources {
        tx.execute(
            r#"INSERT INTO resource (plan_id, name, "type", url, notes)
               SELECT ?1, name, "type", url, notes FROM resource WHERE id = ?2"#,
            rusqlite::params![new_id, id],
        )?;
        res_map.insert(id, tx.last_insert_rowid());
    }

    let todos: Vec<(i64, Option<i64>)> = tx
        .prepare("SELECT id, variant_id FROM todo WHERE plan_id = ?1 ORDER BY id")?
        .query_map([plan_id], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<Result<_>>()?;
    for (id, variant) in todos {
        let variant = variant.and_then(|v| variants.get(&v).copied());
        tx.execute(
            // A copy starts its day fresh, nothing done or skipped yet
            "INSERT INTO todo (plan_id, text, frequency, category, is_done, is_disabled, is_skipped, position, variant_id)
             SELECT ?1, text, frequency, category, FALSE, (frequency & ?4) = 0, FALSE, position, ?2 FROM todo WHERE id = ?3",
            rusqlite::params![new_id, variant, id, today_bit],
        )?;
        let new_todo = tx.last_insert_rowid();
        tx.execute(
            "INSERT INTO todo_group (todo_id, group_id) SELECT ?1, group_id FROM todo_group WHERE todo_id = ?2",
            rusqlite::params![new_todo, id],
        )?;
        let linked: Vec<i64> = tx
            .prepare("SELECT resource_id FROM todo_resource WHERE todo_id = ?1")?
            .query_map([id], |r| r.get(0))?
            .collect::<Result<_>>()?;
        for r in linked.into_iter().filter_map(|r| res_map.get(&r)) {
            tx.execute(
                "INSERT INTO todo_resource (todo_id, resource_id) VALUES (?1, ?2)",
                rusqlite::params![new_todo, r],
            )?;
        }
    }

    tx.commit()?;
    Ok(Plan { id: new_id, name: new_name.to_string(), is_disabled: false })
}

pub fn merge_plans(from_id: i64, into_id: i64, new_name: &str, conn: &mut Connection) -> Result<()> {
    if from_id == into_id {
        return Err(rusqlite::Error::InvalidParameterName(
            "Cannot merge a plan with itself".to_string(),
        ));
    }
    let new_name = new_name.trim();
    if new_name.is_empty() {
        return Err(rusqlite::Error::InvalidParameterName(
            "Please enter a name for the merged plan.".to_string(),
        ));
    }
    let tx = conn.transaction()?;

    let into_name: String = tx.query_row("SELECT name FROM plan WHERE id = ?1", [into_id], |r| r.get(0))?;
    tx.query_row("SELECT 1 FROM plan WHERE id = ?1", [from_id], |_| Ok(()))?;
    // The combined plan always starts enabled
    tx.execute("UPDATE plan SET is_disabled = FALSE WHERE id = ?1", [into_id])?;

    crate::crud::categories::merge_plan_categories(from_id, into_id, &tx)?;
    crate::crud::update::merge_plan_units(from_id, into_id, &tx)?;

    tx.execute(
        r#"UPDATE "group" SET plan_id = ?1 WHERE plan_id = ?2"#,
        rusqlite::params![into_id, from_id],
    )?;
    tx.execute(
        "UPDATE resource SET plan_id = ?1 WHERE plan_id = ?2",
        rusqlite::params![into_id, from_id],
    )?;

    // The second plan's todos number on after the first plan's last one
    let offset: i64 = tx.query_row(
        "SELECT COALESCE(MAX(position), 0) FROM todo WHERE plan_id = ?1",
        [from_id],
        |r| r.get(0),
    )?;
    tx.execute(
        "UPDATE todo SET position = position + ?2 WHERE plan_id = ?1",
        rusqlite::params![into_id, offset],
    )?;
    tx.execute(
        "UPDATE todo_stats SET todo_position = todo_position + ?2 WHERE plan_id = ?1",
        rusqlite::params![into_id, offset],
    )?;
    tx.execute("UPDATE todo SET plan_id = ?1 WHERE plan_id = ?2", rusqlite::params![into_id, from_id])?;
    tx.execute(
        "UPDATE todo_stats SET plan_id = ?1, plan_name = ?2 WHERE plan_id = ?3",
        rusqlite::params![into_id, into_name, from_id],
    )?;

    // A deck studied under both plans on one day folds into the target's row first
    let same_day = "g.plan_id = ?2 AND g.origin_group_id = group_stats.origin_group_id AND g.date = group_stats.date";
    tx.execute(
        &format!(
            "UPDATE group_stats SET
                 num_promote = num_promote + (SELECT SUM(g.num_promote) FROM group_stats g WHERE {same_day}),
                 num_demote = num_demote + (SELECT SUM(g.num_demote) FROM group_stats g WHERE {same_day}),
                 num_new = num_new + (SELECT SUM(g.num_new) FROM group_stats g WHERE {same_day}),
                 time_spent_minutes = time_spent_minutes + (SELECT SUM(g.time_spent_minutes) FROM group_stats g WHERE {same_day})
             WHERE plan_id = ?1 AND origin_group_id IS NOT NULL
               AND EXISTS (SELECT 1 FROM group_stats g WHERE {same_day})"
        ),
        rusqlite::params![into_id, from_id],
    )?;
    tx.execute(
        "DELETE FROM group_stats
         WHERE plan_id = ?2 AND origin_group_id IS NOT NULL
           AND EXISTS (SELECT 1 FROM group_stats t WHERE t.plan_id = ?1
                       AND t.origin_group_id = group_stats.origin_group_id AND t.date = group_stats.date)",
        rusqlite::params![into_id, from_id],
    )?;
    tx.execute(
        "UPDATE group_stats SET plan_id = ?1, plan_name = ?2 WHERE plan_id = ?3",
        rusqlite::params![into_id, into_name, from_id],
    )?;
    tx.execute(
        "UPDATE group_stats SET retention_rate = CASE WHEN num_promote + num_demote > 0
             THEN CAST(num_promote AS REAL) / (num_promote + num_demote) ELSE 0.0 END
         WHERE plan_id = ?1",
        [into_id],
    )?;

    tx.execute("DELETE FROM plan WHERE id = ?1", [from_id])?;
    // The merged plan takes the new name, its logged history included
    crate::crud::update::update_plan(into_id, new_name.to_string(), &tx)?;
    tx.commit()
}

// Copy a notebook and its pages into a new unassigned notebook, images and audio copied
// under fresh names so the two never share files, and created dates kept so ordering holds
pub fn duplicate_notebook(
    notebook_id: i64,
    new_name: String,
    conn: &mut Connection,
    app_dir: &Path,
) -> Result<Group> {
    let tx = conn.transaction()?;

    let group_type: String = tx.query_row(
        r#"SELECT group_type FROM "group" WHERE id = ?1"#,
        [notebook_id],
        |r| r.get(0),
    )?;
    if group_type != "notebook" {
        return Err(rusqlite::Error::InvalidParameterName(
            "That group is not a notebook.".to_string(),
        ));
    }

    tx.execute(
        r#"INSERT INTO "group" (name, group_type) VALUES (?1, 'notebook')"#,
        rusqlite::params![new_name],
    )?;
    let new_id = tx.last_insert_rowid();

    let pages: Vec<(String, Option<String>, String, Option<String>, String)> = {
        let mut stmt = tx.prepare(
            r#"
            SELECT title, description, content, audio_file, created_date
            FROM page WHERE group_id = ?1
            ORDER BY created_date ASC, id ASC
            "#,
        )?;
        let rows = stmt
            .query_map([notebook_id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
            })?
            .collect::<Result<Vec<_>>>()?;
        rows
    };

    // Same unwind as duplicate_deck, a failed copy deletes the new files and rolls back
    let mut cache: HashMap<String, String> = HashMap::new();
    let inserted = (|| -> Result<()> {
        let mut insert = tx.prepare(
            r#"
            INSERT INTO page (group_id, title, description, content, audio_file, created_date)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6)
            "#,
        )?;
        for (title, description, content, audio_file, created_date) in &pages {
            let new_content = copy_page_content_media(content, app_dir, &mut cache)?;
            let new_audio = copy_media_opt(audio_file, app_dir, &mut cache)?;
            insert.execute(rusqlite::params![
                new_id,
                title,
                description,
                new_content,
                new_audio,
                created_date,
            ])?;
        }
        Ok(())
    })();
    if let Err(e) = inserted {
        remove_copied_files(&cache, app_dir);
        return Err(e);
    }

    if let Err(e) = tx.commit() {
        remove_copied_files(&cache, app_dir);
        return Err(e);
    }

    Ok(Group {
        id: new_id,
        plan_id: None,
        name: new_name,
        group_type: GroupType::Notebook,
    })
}

pub fn create_page(page: NewPage, conn: &Connection, app_dir: &Path) -> Result<Page> {
    let content = rewrite_images_in_content(&page.content, app_dir)?;
    let content = crate::app_utils::manage_img::own_pasted_media(&content, "{}", None, conn, app_dir)?;
    let created_date = get_date(conn)?;

    conn.execute(
        r#"
        INSERT INTO page (group_id, title, description, content, audio_file, created_date)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6)
        "#,
        rusqlite::params![
            page.group_id,
            page.title,
            page.description,
            content,
            page.audio_file,
            created_date,
        ],
    )?;

    let id = conn.last_insert_rowid();

    Ok(Page {
        id,
        group_id: page.group_id,
        title: page.title,
        description: page.description,
        content,
        audio_file: page.audio_file,
        created_date,
    })
}

pub fn add_group_to_plan(
    group_id: i64,
    plan_id: i64,
    scheduler: NewScheduler,
    conn: &mut Connection,
) -> Result<Scheduler> {
    let tx = conn.transaction()?;

    tx.execute(
        r#"UPDATE "group" SET plan_id = ?1 WHERE id = ?2"#,
        rusqlite::params![plan_id, group_id],
    )?;

    tx.execute(
        r#"
        INSERT INTO scheduler (group_id, max_new, max_review, can_overflow)
        VALUES (?1, ?2, ?3, ?4)
        ON CONFLICT(group_id) DO UPDATE SET
            max_new = ?2, max_review = ?3, can_overflow = ?4, skip_from = NULL, skip_until = NULL
        "#,
        rusqlite::params![
            group_id,
            scheduler.max_new,
            scheduler.max_review,
            scheduler.can_overflow
        ],
    )?;

    // Removal left nothing due, so this fills to max minus what this plan's stats show for today
    fill_group(group_id, &tx)?;

    let result = crate::crud::read::get_scheduler(group_id, &tx)?;

    tx.commit()?;
    Ok(result)
}

pub fn create_resource(resource: NewResource, conn: &Connection) -> Result<Resource> {
    conn.execute(
        "INSERT INTO resource (plan_id, name, type, url, notes) VALUES (?1, ?2, ?3, ?4, ?5)",
        rusqlite::params![
            resource.plan_id,
            resource.name,
            resource.resource_type,
            resource.url,
            resource.notes,
        ],
    )?;
    Ok(Resource {
        id: conn.last_insert_rowid(),
        plan_id: resource.plan_id,
        name: resource.name,
        resource_type: resource.resource_type,
        url: resource.url,
        notes: resource.notes,
    })
}

// Rules that must hold in any order, checked after every step of every sequence
#[cfg(test)]
mod stat_row_invariant_tests {
    use super::*;
    use crate::crud::{
        delete::remove_group_from_plan,
        scheduling::open_stat_line,
    };

    #[derive(Clone, Copy, Debug)]
    enum Op {
        AddP1,
        AddP2,
        Remove,
        Study,
        RollDay,
        Merge,
    }

    const OPS: [Op; 6] = [Op::AddP1, Op::AddP2, Op::Remove, Op::Study, Op::RollDay, Op::Merge];

    fn fresh() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn, &std::path::PathBuf::from("/tmp/toast-test")).unwrap();
        conn.execute_batch(
            "INSERT INTO \"group\" (id, name, group_type) VALUES (1, 'd', 'deck');
             INSERT INTO plan (id, name) VALUES (1, 'p one'), (2, 'p two');",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO app_date (id, date) VALUES (0, ?1)",
            [chrono::Local::now().date_naive().to_string()],
        )
        .unwrap();
        conn
    }

    fn in_plan(conn: &Connection, deck: i64) -> bool {
        conn.query_row(
            r#"SELECT plan_id IS NOT NULL FROM "group" WHERE id = ?1"#,
            [deck],
            |r| r.get(0),
        )
        .unwrap()
    }

    fn rows(conn: &Connection, deck: i64) -> i64 {
        conn.query_row(
            "SELECT COUNT(*) FROM group_stats WHERE group_id = ?1",
            [deck],
            |r| r.get(0),
        )
        .unwrap()
    }

    fn apply(conn: &mut Connection, deck: i64, op: Op) -> Option<i64> {
        match op {
            Op::AddP1 | Op::AddP2 => {
                if in_plan(conn, deck) {
                    return None;
                }
                let plan = if matches!(op, Op::AddP1) { 1 } else { 2 };
                add_group_to_plan(
                    deck,
                    plan,
                    NewScheduler {
                        group_id: deck,
                        max_new: 10,
                        max_review: 10,
                        can_overflow: false,
                    },
                    conn,
                )
                .unwrap();
            }
            Op::Remove => {
                if !in_plan(conn, deck) {
                    return None;
                }
                remove_group_from_plan(deck, conn).unwrap();
            }
            Op::Study => {
                // Opening the session creates the line, and out of a plan there's nowhere to write
                let line = open_stat_line(deck, conn).unwrap()?;
                conn.execute(
                    "UPDATE group_stats SET num_new = num_new + 1 WHERE id = ?1",
                    [line],
                )
                .unwrap();
            }
            Op::RollDay => {
                conn.execute(
                    "UPDATE app_date SET date = date(date, '+1 day') WHERE id = 0",
                    [],
                )
                .unwrap();
            }
            Op::Merge => {
                // A merge unlinks the result, so only run it from outside a plan
                if in_plan(conn, deck) {
                    return None;
                }
                let partner = create_deck("partner".into(), conn).unwrap().id;
                let merged = merge_decks(deck, partner, "merged".into(), false, conn).unwrap();
                return Some(merged.id);
            }
        }
        Some(deck)
    }

    // One line per deck, plan and day
    fn check_one_plain_line_per_day(conn: &Connection, trace: &str) {
        let dupes: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM group_stats a
                 WHERE EXISTS (SELECT 1 FROM group_stats b
                               WHERE b.origin_group_id IS a.origin_group_id
                                 AND b.plan_id = a.plan_id AND b.date = a.date
                                 AND b.id > a.id)",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(dupes, 0, "duplicate plain line for one day after {trace}");
    }

    // Only opening a session writes a line, joining, leaving and day rolls do not
    fn check_only_sessions_write(before: i64, now: i64, op: Op, trace: &str) {
        if matches!(op, Op::Study) {
            return;
        }
        assert_eq!(now, before, "line count moved without a session after {trace}");
    }

    fn sweep(depth: usize) {
        let mut seq = vec![OPS[0]; depth];
        let total = OPS.len().pow(depth as u32);

        for n in 0..total {
            let mut k = n;
            for slot in seq.iter_mut() {
                *slot = OPS[k % OPS.len()];
                k /= OPS.len();
            }

            let mut conn = fresh();
            let mut deck = 1i64;
            let mut done: Vec<Op> = Vec::new();

            for &op in seq.iter() {
                let carried = matches!(op, Op::Merge);
                let before = rows(&conn, deck);
                let Some(next) = apply(&mut conn, deck, op) else {
                    continue;
                };
                done.push(op);
                let trace = format!("{done:?}");

                // A merge starts a new deck, so the line count baseline restarts too
                if carried {
                    deck = next;
                } else {
                    check_only_sessions_write(before, rows(&conn, deck), op, &trace);
                }

                check_one_plain_line_per_day(&conn, &trace);
            }
        }
    }

    #[test]
    fn every_three_step_sequence_holds_the_invariants() {
        sweep(3);
    }

    #[test]
    fn every_four_step_sequence_holds_the_invariants() {
        sweep(4);
    }
}

// One test per documented behaviour, if it isn't provable here it isn't a behaviour
#[cfg(test)]
mod stat_row_tests {
    use super::*;
    use crate::crud::{
        delete::{delete_group_stats, remove_group_from_plan},
        read::get_group_stats,
        scheduling::open_stat_line,
    };

    fn setup() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn, &std::path::PathBuf::from("/tmp/toast-test")).unwrap();
        conn.execute_batch(
            "INSERT INTO \"group\" (id, name, group_type) VALUES (1, 'deck a', 'deck'), (2, 'deck b', 'deck');
             INSERT INTO plan (id, name) VALUES (1, 'p one'), (2, 'p two'), (3, 'p three');",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO app_date (id, date) VALUES (0, ?1)",
            [chrono::Local::now().date_naive().to_string()],
        )
        .unwrap();
        conn
    }

    fn add(conn: &mut Connection, deck: i64, plan: i64) {
        add_group_to_plan(
            deck,
            plan,
            NewScheduler { group_id: deck, max_new: 10, max_review: 10, can_overflow: false },
            conn,
        )
        .unwrap();
    }

    // Opening the session is what builds the line, so every test studies through here
    fn study(conn: &Connection, deck: i64, n: i64) {
        let line = open_stat_line(deck, conn).unwrap().expect("deck is not in a plan");
        conn.execute(
            "UPDATE group_stats SET num_new = num_new + ?2 WHERE id = ?1",
            rusqlite::params![line, n],
        )
        .unwrap();
    }

    fn roll_day(conn: &Connection) {
        conn.execute("UPDATE app_date SET date = date(date, '+1 day')", []).unwrap();
    }

    fn rows(conn: &Connection, deck: i64) -> i64 {
        conn.query_row("SELECT COUNT(*) FROM group_stats WHERE group_id = ?1", [deck], |r| r.get(0))
            .unwrap()
    }

    fn add_cards(conn: &Connection, deck: i64, fronts: &[&str]) {
        for f in fronts {
            conn.execute(
                "INSERT INTO card (group_id, front, back) VALUES (?1, ?2, '')",
                rusqlite::params![deck, f],
            )
            .unwrap();
        }
    }

    // Fronts of a deck's cards in position order, the order a study session draws them
    fn card_order(conn: &Connection, deck: i64) -> String {
        conn.prepare("SELECT front FROM card WHERE group_id = ?1 ORDER BY position")
            .unwrap()
            .query_map([deck], |r| r.get::<_, String>(0))
            .unwrap()
            .filter_map(|r| r.ok())
            .collect::<Vec<_>>()
            .join(",")
    }

    fn new_in(conn: &Connection, origin: i64, plan: i64) -> i64 {
        conn.query_row(
            "SELECT COALESCE(SUM(num_new), 0) FROM group_stats
             WHERE origin_group_id = ?1 AND plan_id = ?2",
            rusqlite::params![origin, plan],
            |r| r.get(0),
        )
        .unwrap()
    }

    fn plan_total(conn: &Connection, plan: i64) -> i64 {
        get_group_stats(plan, conn).unwrap().iter().map(|r| r.num_new).sum()
    }

    // Rows behind one deck card on the stats page, passed to bulk delete, where
    // live and dead decks are separate cards on the same id so group_id is part of the pick
    fn card_rows(conn: &Connection, origin: i64, plan: i64, dead: bool) -> Vec<i64> {
        conn.prepare(
            "SELECT id FROM group_stats
             WHERE plan_id = ?1 AND origin_group_id = ?2 AND (group_id IS NULL) = ?3",
        )
        .unwrap()
        .query_map(rusqlite::params![plan, origin, dead], |r| r.get(0))
        .unwrap()
        .filter_map(|r| r.ok())
        .collect()
    }

    fn lines(conn: &Connection, origin: i64) -> i64 {
        conn.query_row("SELECT COUNT(*) FROM group_stats WHERE origin_group_id = ?1", [origin], |r| r.get(0))
            .unwrap()
    }

    // Line lifecycle

    #[test]
    fn t01_joining_a_plan_writes_nothing() {
        let mut conn = setup();
        add(&mut conn, 1, 1);
        assert_eq!(rows(&conn, 1), 0, "the deck shows up with an empty table");
    }

    #[test]
    fn t02_opening_a_session_builds_the_line() {
        let mut conn = setup();
        add(&mut conn, 1, 1);
        study(&conn, 1, 5);
        assert_eq!(rows(&conn, 1), 1);
        assert_eq!(new_in(&conn, 1, 1), 5);
    }

    #[test]
    fn t03_a_second_session_the_same_day_reuses_the_line() {
        let mut conn = setup();
        add(&mut conn, 1, 1);
        study(&conn, 1, 5);
        study(&conn, 1, 3);
        assert_eq!(rows(&conn, 1), 1);
        assert_eq!(new_in(&conn, 1, 1), 8);
    }

    #[test]
    fn t04_a_new_day_opens_its_own_line() {
        let mut conn = setup();
        add(&mut conn, 1, 1);
        study(&conn, 1, 5);
        roll_day(&conn);
        study(&conn, 1, 3);
        assert_eq!(rows(&conn, 1), 2);
    }

    #[test]
    fn t05_out_of_a_plan_a_session_writes_nothing() {
        let conn = setup();
        assert!(open_stat_line(1, &conn).unwrap().is_none());
        assert_eq!(rows(&conn, 1), 0);
    }

    #[test]
    fn t06_leaving_a_plan_keeps_the_lines() {
        let mut conn = setup();
        add(&mut conn, 1, 1);
        study(&conn, 1, 5);
        remove_group_from_plan(1, &mut conn).unwrap();
        assert_eq!(rows(&conn, 1), 1, "study already done is real history");
        assert_eq!(new_in(&conn, 1, 1), 5);
    }

    #[test]
    fn t07_a_deck_never_studied_leaves_nothing_behind() {
        let mut conn = setup();
        add(&mut conn, 1, 1);
        remove_group_from_plan(1, &mut conn).unwrap();
        add(&mut conn, 1, 1);
        remove_group_from_plan(1, &mut conn).unwrap();
        assert_eq!(rows(&conn, 1), 0, "add and remove cycles write nothing at all");
    }

    #[test]
    fn t08_rejoining_the_same_day_resumes_the_line() {
        let mut conn = setup();
        add(&mut conn, 1, 1);
        study(&conn, 1, 5);
        remove_group_from_plan(1, &mut conn).unwrap();
        add(&mut conn, 1, 1);
        study(&conn, 1, 3);
        assert_eq!(rows(&conn, 1), 1);
        assert_eq!(new_in(&conn, 1, 1), 8);
    }

    #[test]
    fn t09_each_plan_keeps_its_own_line() {
        let mut conn = setup();
        add(&mut conn, 1, 1);
        study(&conn, 1, 5);
        remove_group_from_plan(1, &mut conn).unwrap();
        add(&mut conn, 1, 2);
        study(&conn, 1, 3);
        assert_eq!(new_in(&conn, 1, 1), 5);
        assert_eq!(new_in(&conn, 1, 2), 3);
    }

    fn todo(conn: &Connection, plan: i64, text: &str, pos: i64) {
        conn.execute(
            "INSERT INTO todo (plan_id, text, position) VALUES (?1, ?2, ?3)",
            rusqlite::params![plan, text, pos],
        )
        .unwrap();
    }

    #[test]
    fn merge_plans_moves_everything_and_deletes_the_source() {
        let mut conn = setup();
        add(&mut conn, 1, 1);
        study(&conn, 1, 5);
        todo(&conn, 1, "a", 1);
        todo(&conn, 2, "x", 1);
        todo(&conn, 2, "y", 2);
        conn.execute("INSERT INTO resource (plan_id, name) VALUES (1, 'r')", []).unwrap();

        merge_plans(1, 2, "p two", &mut conn).unwrap();
        let plan_of = |sql: &str| -> i64 { conn.query_row(sql, [], |r| r.get(0)).unwrap() };
        assert_eq!(plan_of(r#"SELECT plan_id FROM "group" WHERE id = 1"#), 2);
        assert_eq!(plan_of("SELECT plan_id FROM resource"), 2);
        assert_eq!(plan_of("SELECT position FROM todo WHERE text = 'a'"), 1, "the first plan's todos lead");
        assert_eq!(plan_of("SELECT position FROM todo WHERE text = 'y'"), 3, "the second plan's follow");
        assert_eq!(plan_of("SELECT COUNT(*) FROM plan WHERE id = 1"), 0);
        assert_eq!(new_in(&conn, 1, 2), 5);
        let name: String = conn.query_row("SELECT plan_name FROM group_stats", [], |r| r.get(0)).unwrap();
        assert_eq!(name, "p two");
    }

    #[test]
    fn merge_plans_renames_the_merged_plan_and_its_history() {
        let mut conn = setup();
        add(&mut conn, 1, 1);
        study(&conn, 1, 5);
        let plans = |c: &Connection| -> i64 { c.query_row("SELECT COUNT(*) FROM plan", [], |r| r.get(0)).unwrap() };
        let before = plans(&conn);
        assert!(merge_plans(1, 2, "  ", &mut conn).is_err());
        assert_eq!(plans(&conn), before, "a blank name changes nothing");

        merge_plans(1, 2, " Merged ", &mut conn).unwrap();
        let plan: String = conn.query_row("SELECT name FROM plan WHERE id = 2", [], |r| r.get(0)).unwrap();
        let stat: String = conn.query_row("SELECT plan_name FROM group_stats", [], |r| r.get(0)).unwrap();
        assert_eq!((plan.as_str(), stat.as_str()), ("Merged", "Merged"));
    }

    #[test]
    fn merge_plans_sums_a_deck_studied_under_both() {
        let mut conn = setup();
        add(&mut conn, 1, 1);
        study(&conn, 1, 5);
        remove_group_from_plan(1, &mut conn).unwrap();
        add(&mut conn, 1, 2);
        study(&conn, 1, 3);
        conn.execute_batch(
            "UPDATE group_stats SET num_promote = 3, num_demote = 1, time_spent_minutes = 4 WHERE plan_id = 1;
             UPDATE group_stats SET num_promote = 1, num_demote = 3, time_spent_minutes = 6 WHERE plan_id = 2;",
        )
        .unwrap();

        merge_plans(1, 2, "p two", &mut conn).unwrap();
        assert_eq!(rows(&conn, 1), 1);
        let (n, p, d, t, r): (i64, i64, i64, f64, f64) = conn
            .query_row(
                "SELECT num_new, num_promote, num_demote, time_spent_minutes, retention_rate FROM group_stats",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .unwrap();
        assert_eq!((n, p, d, t, r), (8, 4, 4, 10.0, 0.5));
    }

    #[test]
    fn merge_plans_always_ends_enabled() {
        let mut conn = setup();
        add(&mut conn, 1, 1);
        conn.execute("UPDATE plan SET is_disabled = TRUE", []).unwrap();
        merge_plans(1, 2, "p two", &mut conn).unwrap();
        let disabled: bool = conn.query_row("SELECT is_disabled FROM plan WHERE id = 2", [], |r| r.get(0)).unwrap();
        let plan: i64 = conn.query_row(r#"SELECT plan_id FROM "group" WHERE id = 1"#, [], |r| r.get(0)).unwrap();
        assert_eq!((disabled, plan), (false, 2));
    }

    #[test]
    fn duplicate_and_merge_keep_the_card_layout() {
        let mut conn = setup();
        conn.execute(r#"UPDATE "group" SET card_layout = 'L' WHERE id = 1"#, []).unwrap();
        let layout = |conn: &Connection, id: i64| crate::crud::read::get_card_layout(id, conn).unwrap();

        let copy = duplicate_deck(1, "copy".into(), false, &mut conn, std::path::Path::new("/tmp/toast-test")).unwrap();
        assert_eq!(layout(&conn, copy.id).as_deref(), Some("L"));
        let merged = merge_decks(1, 2, "joint".into(), false, &mut conn).unwrap();
        assert_eq!(layout(&conn, merged.id).as_deref(), Some("L"));
        // The first deck's layout wins, and the second's fills in when the first has none
        conn.execute_batch(r#"INSERT INTO "group" (id, name, group_type, card_layout) VALUES (50, 'x', 'deck', 'X'), (51, 'y', 'deck', NULL)"#).unwrap();
        let merged = merge_decks(50, merged.id, "j2".into(), true, &mut conn).unwrap();
        assert_eq!(layout(&conn, merged.id).as_deref(), Some("X"));
        let merged = merge_decks(51, merged.id, "j3".into(), true, &mut conn).unwrap();
        assert_eq!(layout(&conn, merged.id).as_deref(), Some("X"));
    }

    #[test]
    fn merging_a_merged_deck_keeps_its_order() {
        let mut conn = setup();
        for (deck, name) in [(1, "a"), (2, "b")] {
            for i in 0..3 {
                conn.execute("INSERT INTO card (group_id, front, back, position) VALUES (?1, ?2, 'x', ?3)", rusqlite::params![deck, format!("{name}{i}"), i]).unwrap();
            }
        }
        conn.execute_batch(r#"INSERT INTO "group" (id, name, group_type) VALUES (60, 'c', 'deck'); INSERT INTO card (group_id, front, back, position) VALUES (60, 'c0', 'x', 0);"#).unwrap();
        let first = merge_decks(1, 2, "ab".into(), false, &mut conn).unwrap();
        let both = merge_decks(first.id, 60, "abc".into(), true, &mut conn).unwrap();
        let fronts: Vec<String> = crate::crud::read::get_cards(both.id, &conn).unwrap().into_iter().map(|c| c.front).collect();
        assert_eq!(fronts, ["a0", "b0", "a1", "b1", "a2", "b2", "c0"]);
    }

    #[test]
    fn merging_something_already_deleted_changes_nothing() {
        let mut conn = setup();
        conn.execute_batch(r#"INSERT INTO "group" (id, name, group_type) VALUES (70, 'n', 'notebook')"#).unwrap();
        assert!(merge_decks(1, 99, "m".into(), true, &mut conn).is_err());
        assert!(merge_decks(99, 1, "m".into(), true, &mut conn).is_err());
        assert!(merge_notebooks(70, 99, "m".into(), &mut conn).is_err());
        assert!(merge_plans(99, 1, "m", &mut conn).is_err());
        assert!(merge_plans(1, 99, "m", &mut conn).is_err());
        let names: Vec<String> = conn.prepare(r#"SELECT name FROM "group" ORDER BY id"#).unwrap().query_map([], |r| r.get(0)).unwrap().map(|r| r.unwrap()).collect();
        assert_eq!(names, ["deck a", "deck b", "n"]);
        let plan: String = conn.query_row("SELECT name FROM plan WHERE id = 1", [], |r| r.get(0)).unwrap();
        assert_eq!(plan, "p one");
    }

    #[test]
    fn a_todo_is_created_whole_or_not_at_all() {
        let mut conn = setup();
        let new = |text: &str, position: Option<i64>, resource_ids: Vec<i64>| NewTodo {
            plan_id: 1, text: text.into(), frequency: 127, category: 64, variant_id: None, position, group_ids: vec![1], resource_ids,
        };
        create_todo(new("a", None, vec![]), &mut conn).unwrap();
        create_todo(new("b", None, vec![]), &mut conn).unwrap();
        assert_eq!(create_todo(new("c", Some(1), vec![]), &mut conn).unwrap().position, 1);
        assert_eq!(create_todo(new("d", Some(99999), vec![]), &mut conn).unwrap().position, 4);
        assert!(create_todo(new("e", Some(1), vec![12345]), &mut conn).is_err());
        let order: Vec<String> = conn.prepare("SELECT text FROM todo ORDER BY position").unwrap().query_map([], |r| r.get(0)).unwrap().map(|r| r.unwrap()).collect();
        assert_eq!(order, ["c", "a", "b", "d"]);
        let links: i64 = conn.query_row("SELECT COUNT(*) FROM todo_group", [], |r| r.get(0)).unwrap();
        assert_eq!(links, 4);
    }

    // Merging

    #[test]
    fn t21_merge_migrates_the_study_into_the_new_deck() {
        let mut conn = setup();
        add(&mut conn, 1, 1);
        study(&conn, 1, 5);
        remove_group_from_plan(1, &mut conn).unwrap();
        add(&mut conn, 2, 1);
        study(&conn, 2, 3);
        remove_group_from_plan(2, &mut conn).unwrap();

        let merged = merge_decks(1, 2, "joint".into(), false, &mut conn).unwrap();
        assert_eq!(new_in(&conn, merged.id, 1), 8, "5 + 3 on the same day");
        assert_eq!(rows(&conn, merged.id), 1, "and the same day is one line");
    }

    #[test]
    fn t21b_merge_recomputes_retention_from_the_combined_counts() {
        let mut conn = setup();
        add(&mut conn, 1, 1);
        add(&mut conn, 2, 1);
        open_stat_line(1, &conn).unwrap();
        open_stat_line(2, &conn).unwrap();
        conn.execute_batch(
            "UPDATE group_stats SET num_promote = 3, num_demote = 1, time_spent_minutes = 4 WHERE group_id = 1;
             UPDATE group_stats SET num_promote = 1, num_demote = 3, time_spent_minutes = 6 WHERE group_id = 2;",
        )
        .unwrap();
        remove_group_from_plan(1, &mut conn).unwrap();
        remove_group_from_plan(2, &mut conn).unwrap();

        let merged = merge_decks(1, 2, "joint".into(), false, &mut conn).unwrap();
        let (p, d, t, r): (i64, i64, f64, f64) = conn
            .query_row(
                "SELECT num_promote, num_demote, time_spent_minutes, retention_rate
                 FROM group_stats WHERE group_id = ?1",
                [merged.id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!((p, d, t, r), (4, 4, 10.0, 0.5));
    }

    #[test]
    fn t22_merge_leaves_no_trace_of_the_sources() {
        let mut conn = setup();
        add(&mut conn, 1, 1);
        study(&conn, 1, 5);
        roll_day(&conn);
        study(&conn, 1, 4);
        remove_group_from_plan(1, &mut conn).unwrap();
        add(&mut conn, 2, 1);
        study(&conn, 2, 3);
        remove_group_from_plan(2, &mut conn).unwrap();

        let merged = merge_decks(1, 2, "joint".into(), false, &mut conn).unwrap();
        assert_eq!(lines(&conn, 1), 0);
        assert_eq!(lines(&conn, 2), 0);
        assert_eq!(lines(&conn, merged.id), 2, "day two's lines combine");
    }

    #[test]
    fn t23_merge_does_not_double_count_the_plan() {
        let mut conn = setup();
        add(&mut conn, 1, 1);
        study(&conn, 1, 5);
        remove_group_from_plan(1, &mut conn).unwrap();
        add(&mut conn, 2, 1);
        study(&conn, 2, 3);
        remove_group_from_plan(2, &mut conn).unwrap();

        merge_decks(1, 2, "joint".into(), false, &mut conn).unwrap();
        assert_eq!(plan_total(&conn, 1), 8, "the copy counts, the sources don't");
    }

    #[test]
    fn t26_merge_splits_across_plans() {
        let mut conn = setup();
        add(&mut conn, 1, 1);
        study(&conn, 1, 5);
        remove_group_from_plan(1, &mut conn).unwrap();
        add(&mut conn, 1, 2);
        study(&conn, 1, 4);
        remove_group_from_plan(1, &mut conn).unwrap();
        add(&mut conn, 2, 1);
        study(&conn, 2, 3);
        remove_group_from_plan(2, &mut conn).unwrap();

        let merged = merge_decks(1, 2, "joint".into(), false, &mut conn).unwrap();
        assert_eq!(new_in(&conn, merged.id, 1), 8, "plan one keeps its own portion");
        assert_eq!(new_in(&conn, merged.id, 2), 4);
    }

    #[test]
    fn t27_a_merged_deck_can_be_merged_again() {
        let mut conn = setup();
        add(&mut conn, 1, 1);
        study(&conn, 1, 5);
        remove_group_from_plan(1, &mut conn).unwrap();
        add(&mut conn, 2, 1);
        study(&conn, 2, 3);
        remove_group_from_plan(2, &mut conn).unwrap();
        let first = merge_decks(1, 2, "joint".into(), false, &mut conn).unwrap();

        let third = create_deck("deck c".into(), &mut conn).unwrap().id;
        add(&mut conn, third, 1);
        study(&conn, third, 2);
        remove_group_from_plan(third, &mut conn).unwrap();

        let second = merge_decks(first.id, third, "joint two".into(), false, &mut conn).unwrap();
        assert_eq!(new_in(&conn, second.id, 1), 10, "8 carried forward plus 2");
        assert_eq!(plan_total(&conn, 1), 10, "and still counted once");
    }

    #[test]
    fn t27b_zipper_merge_alternates_the_two_decks() {
        let mut conn = setup();
        add_cards(&conn, 1, &["a1", "a2", "a3"]);
        add_cards(&conn, 2, &["b1", "b2"]);

        let merged = merge_decks(1, 2, "joint".into(), false, &mut conn).unwrap();
        assert_eq!(card_order(&conn, merged.id), "a1,b1,a2,b2,a3");
    }

    #[test]
    fn t27c_append_merge_lays_the_second_deck_after_the_first() {
        let mut conn = setup();
        add_cards(&conn, 1, &["a1", "a2", "a3"]);
        add_cards(&conn, 2, &["b1", "b2"]);

        let merged = merge_decks(1, 2, "joint".into(), true, &mut conn).unwrap();
        assert_eq!(card_order(&conn, merged.id), "a1,a2,a3,b1,b2");
    }

    // Deleting

    #[test]
    fn t28_deleting_a_decks_stats_clears_that_plan_only() {
        let mut conn = setup();
        add(&mut conn, 1, 1);
        study(&conn, 1, 5);
        remove_group_from_plan(1, &mut conn).unwrap();
        add(&mut conn, 1, 2);
        study(&conn, 1, 3);

        delete_group_stats(&card_rows(&conn, 1, 1, false), &conn).unwrap();
        assert_eq!(new_in(&conn, 1, 1), 0);
        assert_eq!(new_in(&conn, 1, 2), 3, "the other plan is untouched");
    }

    // On an old database that reused an id before the migration reserved it, a dead and live
    // deck can share origin_group_id, so clearing one card must not touch the other
    #[test]
    fn t30_clearing_a_dead_decks_stats_leaves_a_live_deck_on_the_same_id() {
        let mut conn = setup();
        add(&mut conn, 1, 1);
        study(&conn, 1, 5);
        // deck 1 deleted, then its id reused by a new deck that also gets studied
        conn.execute("UPDATE group_stats SET group_id = NULL WHERE group_id = 1", [])
            .unwrap();
        study(&conn, 1, 7);

        delete_group_stats(&card_rows(&conn, 1, 1, true), &conn).unwrap();
        assert_eq!(new_in(&conn, 1, 1), 7, "only the dead deck's history goes");

        delete_group_stats(&card_rows(&conn, 1, 1, false), &conn).unwrap();
        assert_eq!(new_in(&conn, 1, 1), 0);
    }

    #[test]
    fn t34_same_named_decks_stay_separate() {
        let mut conn = setup();
        conn.execute(
            "UPDATE \"group\" SET name = 'deck a' WHERE id = 2",
            [],
        )
        .unwrap();
        add(&mut conn, 1, 1);
        study(&conn, 1, 5);
        remove_group_from_plan(1, &mut conn).unwrap();
        add(&mut conn, 2, 1);
        study(&conn, 2, 3);

        delete_group_stats(&card_rows(&conn, 1, 1, false), &conn).unwrap();
        assert_eq!(new_in(&conn, 2, 1), 3, "origin id keeps them apart, not the name");
    }

    #[test]
    fn t37_merge_repoints_todo_links_and_logged_history() {
        let mut conn = setup();
        conn.execute_batch(
            "INSERT INTO todo (id, plan_id, text) VALUES (1, 1, 'both'), (2, 1, 'one');
             INSERT INTO todo_group (todo_id, group_id) VALUES (1, 1), (1, 2), (2, 2);
             INSERT INTO todo_stats (id, todo_id, plan_id, date, text, category)
                 VALUES (1, 1, 1, '2026-01-01', 'both', 'other');
             INSERT INTO todo_stat_group (stat_id, group_id, group_name, group_type)
                 VALUES (1, 1, 'deck a', 'deck'), (1, 2, 'deck b', 'deck');",
        )
        .unwrap();

        let merged = merge_decks(1, 2, "joint".into(), false, &mut conn).unwrap();
        let links: Vec<(i64, i64)> = conn
            .prepare("SELECT todo_id, group_id FROM todo_group ORDER BY todo_id")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert_eq!(links, vec![(1, merged.id), (2, merged.id)]);
        let logged: Vec<(i64, String)> = conn
            .prepare("SELECT group_id, group_name FROM todo_stat_group")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert_eq!(logged, vec![(merged.id, "joint".to_string())]);
    }

    #[test]
    fn t38_notebook_merge_repoints_page_links() {
        let mut conn = setup();
        conn.execute_batch(
            "INSERT INTO \"group\" (id, name, group_type) VALUES (3, 'nb a', 'notebook'), (4, 'nb b', 'notebook');
             INSERT INTO page (id, group_id, title, created_date) VALUES (1, 3, 'p', '2026-01-01');
             INSERT INTO todo (id, plan_id, text) VALUES (1, 1, 'read');
             INSERT INTO todo_group (todo_id, group_id) VALUES (1, 4);
             INSERT INTO todo_stats (id, todo_id, plan_id, date, text, category)
                 VALUES (1, 1, 1, '2026-01-01', 'read', 'other');
             INSERT INTO todo_stat_group (stat_id, group_id, group_name, group_type, page_id)
                 VALUES (1, 3, 'nb a', 'notebook', 1);",
        )
        .unwrap();

        let merged = merge_notebooks(3, 4, "joint".into(), &mut conn).unwrap();
        let linked: i64 = conn
            .query_row("SELECT group_id FROM todo_group WHERE todo_id = 1", [], |r| r.get(0))
            .unwrap();
        assert_eq!(linked, merged.id);
        let (gid, page): (i64, i64) = conn
            .query_row("SELECT group_id, page_id FROM todo_stat_group", [], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap();
        assert_eq!((gid, page), (merged.id, 1));
    }

}

#[cfg(test)]
mod plan_copy_tests {
    use super::*;

    fn setup() -> (tempfile::TempDir, Connection) {
        let tmp = tempfile::tempdir().unwrap();
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn, tmp.path()).unwrap();
        (tmp, conn)
    }

    fn unit_names(plan: i64, conn: &Connection) -> Vec<Vec<String>> {
        crate::crud::read::get_units(plan, conn)
            .unwrap()
            .into_iter()
            .map(|u| u.variants.into_iter().map(|v| v.name).collect())
            .collect()
    }

    #[test]
    fn copy_is_identical_but_takes_no_decks_or_history() {
        let (_t, mut conn) = setup();
        conn.execute_batch(
            r#"INSERT INTO app_date (id, date) VALUES (0, '2026-01-05');
               INSERT INTO plan (id, name) VALUES (1, 'P');
               INSERT INTO plan_category (plan_id, bit, name, color) VALUES (1, 128, 'Kanji', '#111'), (1, 1, NULL, '#222');
               INSERT INTO "group" (id, plan_id, name, group_type) VALUES (5, 1, 'deck', 'deck'), (6, NULL, 'nb', 'notebook');
               INSERT INTO resource (id, plan_id, name, url) VALUES (9, 1, 'book', 'u');
               INSERT INTO todo (id, plan_id, text, frequency, category, is_done, is_skipped, position) VALUES (3, 1, 't', 5, 129, TRUE, TRUE, 1);
               INSERT INTO todo_resource VALUES (3, 9);
               INSERT INTO todo_group VALUES (3, 5), (3, 6);
               INSERT INTO todo_stats (plan_id, date, text, category) VALUES (1, '2026-01-01', 't', 'Reading');"#,
        )
        .unwrap();
        let unit = crate::crud::update::create_unit(1, vec!["page".into(), "pages".into()], &conn).unwrap();
        conn.execute("UPDATE todo SET variant_id = ?1 WHERE id = 3", [unit]).unwrap();

        let copy = copy_plan(1, "P (copy)", &mut conn).unwrap();

        let (text, freq, cat, done, pos, variant): (String, i64, i64, bool, i64, i64) = conn
            .query_row(
                "SELECT text, frequency, category, is_done, position, variant_id FROM todo WHERE plan_id = ?1",
                [copy.id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
            )
            .unwrap();
        assert_eq!((text.as_str(), freq, cat, done, pos), ("t", 5, 129, false, 1), "the copy starts undone");
        let skipped: bool = conn.query_row("SELECT is_skipped FROM todo WHERE plan_id = ?1", [copy.id], |r| r.get(0)).unwrap();
        assert!(!skipped, "the copy starts unskipped");
        let disabled: bool = conn.query_row("SELECT is_disabled FROM todo WHERE plan_id = ?1", [copy.id], |r| r.get(0)).unwrap();
        assert!(disabled, "a Monday app date is off frequency 5, Sunday and Tuesday");
        assert!(copy_plan(999, "x", &mut conn).is_err(), "a missing plan copies nothing");
        assert_ne!(variant, unit, "the todo points at the copy's own unit");
        assert_eq!(unit_names(copy.id, &conn), vec![vec!["page".to_string(), "pages".to_string()]]);
        let cats = crate::crud::categories::get_plan_categories(copy.id, &conn).unwrap();
        assert!(cats.iter().any(|c| c.label == "Kanji" && c.color.as_deref() == Some("#111")));
        let links: Vec<i64> = conn
            .prepare("SELECT group_id FROM todo_group WHERE todo_id = (SELECT id FROM todo WHERE plan_id = ?1) ORDER BY group_id")
            .unwrap()
            .query_map([copy.id], |r| r.get(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert_eq!(links, vec![5, 6]);
        let res: (String, i64) = conn
            .query_row(
                "SELECT r.name, r.plan_id FROM todo_resource tr JOIN resource r ON r.id = tr.resource_id
                 WHERE tr.todo_id = (SELECT id FROM todo WHERE plan_id = ?1)",
                [copy.id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(res, ("book".to_string(), copy.id));
        let decks: i64 = conn.query_row(r#"SELECT COUNT(*) FROM "group" WHERE plan_id = ?1"#, [copy.id], |r| r.get(0)).unwrap();
        let stats: i64 = conn.query_row("SELECT COUNT(*) FROM todo_stats WHERE plan_id = ?1", [copy.id], |r| r.get(0)).unwrap();
        assert_eq!((decks, stats), (0, 0));
    }

    #[test]
    fn merging_combines_units_that_share_a_spelling() {
        let (_t, mut conn) = setup();
        conn.execute_batch("INSERT INTO plan (id, name) VALUES (1, 'from'), (2, 'into');").unwrap();
        let from = crate::crud::update::create_unit(1, vec!["Lesson".into(), "lessons".into()], &conn).unwrap();
        crate::crud::update::create_unit(1, vec!["post".into()], &conn).unwrap();
        crate::crud::update::create_unit(2, vec!["lesson".into()], &conn).unwrap();
        let alt: i64 = conn.query_row("SELECT id FROM unit_variant WHERE group_id = ?1 AND name = 'lessons'", [from], |r| r.get(0)).unwrap();
        conn.execute(
            "INSERT INTO todo_stats (plan_id, date, text, category, num_value, variant_id) VALUES (1, '2026-01-01', 't', 'x', 2, ?1), (1, '2026-01-01', 't', 'x', 3, ?2)",
            [from, alt],
        )
        .unwrap();

        merge_plans(1, 2, "p two", &mut conn).unwrap();

        assert_eq!(
            unit_names(2, &conn),
            vec![vec!["Lesson".to_string(), "lessons".to_string()], vec!["post".to_string()]],
            "the first plan's spelling wins"
        );
        let names: Vec<String> = conn
            .prepare("SELECT v.name FROM todo_stats t JOIN unit_variant v ON v.id = t.variant_id ORDER BY t.num_value")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert_eq!(names, vec!["Lesson", "lessons"]);
    }

    #[test]
    fn merging_chains_units_that_overlap_across_both_plans() {
        let (_t, mut conn) = setup();
        conn.execute_batch("INSERT INTO plan (id, name) VALUES (1, 'from'), (2, 'into');").unwrap();
        crate::crud::update::create_unit(1, vec!["a".into(), "b".into(), "c".into()], &conn).unwrap();
        let cd = crate::crud::update::create_unit(2, vec!["C".into(), "d".into()], &conn).unwrap();
        crate::crud::update::create_unit(2, vec!["a".into(), "e".into()], &conn).unwrap();
        crate::crud::update::create_unit(2, vec!["z".into()], &conn).unwrap();
        let big_c: i64 = conn.query_row("SELECT id FROM unit_variant WHERE group_id = ?1 AND name = 'C'", [cd], |r| r.get(0)).unwrap();
        conn.execute(
            "INSERT INTO todo_stats (plan_id, date, text, category, num_value, variant_id) VALUES (2, '2026-01-01', 't', 'x', 1, ?1)",
            [big_c],
        )
        .unwrap();

        merge_plans(1, 2, "p two", &mut conn).unwrap();

        let units = unit_names(2, &conn);
        assert_eq!(units.len(), 2);
        assert_eq!(units[0], vec!["a", "b", "c", "e", "d"], "one unit, each name once, the first plan's main first");
        assert_eq!(units[1], vec!["z"]);
        let logged: String = conn
            .query_row("SELECT v.name FROM todo_stats t JOIN unit_variant v ON v.id = t.variant_id", [], |r| r.get(0))
            .unwrap();
        assert_eq!(logged, "c", "an entry on a dropped spelling moves to the kept one");
    }
}

#[cfg(test)]
mod deck_room_tests {
    use super::*;

    fn setup() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn, &std::path::PathBuf::from("/tmp/toast-test")).unwrap();
        conn.execute_batch("INSERT INTO \"group\" (id, name, group_type) VALUES (1, 'a', 'deck'), (2, 'b', 'deck');").unwrap();
        conn
    }

    fn fill(conn: &Connection, deck: i64, n: i64) {
        conn.execute(
            "WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ?2)
             INSERT INTO card (group_id, front, back) SELECT ?1, 'f' || i, 'b' FROM k",
            rusqlite::params![deck, n],
        )
        .unwrap();
    }

    fn card(deck: i64) -> NewCard {
        serde_json::from_value(serde_json::json!({ "group_id": deck, "front": "f", "back": "b", "media": [], "show_similar": false, "is_uploaded": false })).unwrap()
    }

    #[test]
    fn a_full_deck_refuses_another_card() {
        let conn = setup();
        fill(&conn, 1, MAX_DECK_CARDS - 1);
        create_card_imported(card(1), &conn).unwrap();
        let err = create_card_imported(card(1), &conn).err().expect("a full deck took another card");
        assert!(err.to_string().contains("deck is full"));
        let n: i64 = conn.query_row("SELECT COUNT(*) FROM card WHERE group_id = 1", [], |r| r.get(0)).unwrap();
        assert_eq!(n, MAX_DECK_CARDS);
    }

    #[test]
    fn the_limit_is_per_deck() {
        let conn = setup();
        fill(&conn, 1, MAX_DECK_CARDS);
        create_card_imported(card(2), &conn).unwrap();
    }

    #[test]
    fn a_merge_past_the_limit_is_refused_and_changes_nothing() {
        let mut conn = setup();
        fill(&conn, 1, 6_000);
        fill(&conn, 2, 4_000);
        let err = merge_decks(1, 2, "ab".into(), false, &mut conn).err().expect("the merge went past the limit");
        assert!(err.to_string().contains("deck is full"));
        let decks: i64 = conn.query_row("SELECT COUNT(*) FROM \"group\"", [], |r| r.get(0)).unwrap();
        assert_eq!(decks, 2);
    }

    #[test]
    fn a_merge_up_to_the_limit_goes_through() {
        let mut conn = setup();
        fill(&conn, 1, 5_000);
        fill(&conn, 2, 4_999);
        merge_decks(1, 2, "ab".into(), false, &mut conn).unwrap();
    }
}
