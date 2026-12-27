use crate::app_utils::card_media::parse_media;
use crate::crud::models::*;
use rusqlite::{Connection, Result};

pub fn get_plans(conn: &Connection) -> Result<Vec<Plan>> {
    conn.prepare("SELECT id, name, is_disabled FROM plan ORDER BY name COLLATE NOCASE ASC")?
        .query_map([], |row| {
            Ok(Plan {
                id: row.get(0)?,
                name: row.get(1)?,
                is_disabled: row.get(2)?,
            })
        })?
        .collect()
}

/// One summary row per plan, with its todo, resource and linked deck counts
pub fn get_plan_summaries(conn: &Connection) -> Result<Vec<(i64, i64, i64, i64)>> {
    conn.prepare(
        r#"
        SELECT
            p.id,
            (SELECT COUNT(*) FROM todo t WHERE t.plan_id = p.id),
            (SELECT COUNT(*) FROM resource r WHERE r.plan_id = p.id),
            (SELECT COUNT(*) FROM "group" g WHERE g.plan_id = p.id AND g.group_type = 'deck')
        FROM plan p
        "#,
    )?
    .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))?
    .collect()
}

pub fn get_todos(plan_id: i64, conn: &Connection) -> Result<Vec<Todo>> {
    conn.prepare(
        r#"
        SELECT t.id, t.plan_id, t.text, t.frequency, t.category, t.is_done, t.is_disabled,
               t.is_skipped, t.position, t.variant_id, v.name, v.plural
        FROM todo t
        LEFT JOIN unit_variant v ON v.id = t.variant_id
        WHERE t.plan_id = ?1
        ORDER BY CASE WHEN t.position IS NULL THEN 1 ELSE 0 END, t.position ASC, t.text COLLATE NOCASE ASC
        "#,
    )?
    .query_map([plan_id], |row| {
        Ok(Todo {
            id: row.get(0)?,
            plan_id: row.get(1)?,
            text: row.get(2)?,
            frequency: row.get(3)?,
            category: row.get(4)?,
            is_done: row.get(5)?,
            is_disabled: row.get(6)?,
            is_skipped: row.get(7)?,
            position: row.get(8)?,
            variant_id: row.get(9)?,
            unit_label: row.get(10)?,
            unit_plural: row.get(11)?,
        })
    })?
    .collect()
}

pub fn get_groups(conn: &Connection) -> Result<Vec<Group>> {
    let mut stmt = conn.prepare(
        r#"
        SELECT id, plan_id, name, group_type
        FROM "group"
        ORDER BY group_type ASC, name COLLATE NOCASE ASC
        "#,
    )?;

    let groups = stmt.query_map([], |row| {
        let group_type_str: String = row.get(3)?;

        let group_type = match group_type_str.as_str() {
            "deck" => GroupType::Deck,
            "notebook" => GroupType::Notebook,
            other => {
                return Err(rusqlite::Error::FromSqlConversionFailure(
                    3,
                    rusqlite::types::Type::Text,
                    Box::new(std::io::Error::new(
                        std::io::ErrorKind::InvalidData,
                        format!("Unknown group_type: {}", other),
                    )),
                ));
            }
        };

        Ok(Group {
            id: row.get(0)?,
            plan_id: row.get(1)?,
            name: row.get(2)?,
            group_type,
        })
    })?;

    groups.collect()
}

pub fn get_decks(conn: &Connection) -> Result<Vec<Group>> {
    conn.prepare(
        r#"
        SELECT
            id,
            plan_id,
            name
        FROM "group"
        WHERE
            group_type = 'deck'
        ORDER BY name COLLATE NOCASE ASC
        "#,
    )?
    .query_map([], |row| {
        Ok(Group {
            id: row.get(0)?,
            plan_id: row.get(1)?,
            name: row.get(2)?,
            group_type: GroupType::Deck,
        })
    })?
    .collect()
}

// Column order is load-bearing, card_from_row indexes into it
pub const CARD_COLUMNS: &str = r#"
    id, group_id, front, back, show_similar, support,
    media, is_uploaded,
    tier, ease, sequence, is_due, is_paused, position, is_cram, last_seen, import_source
"#;

pub fn card_from_row(row: &rusqlite::Row) -> Result<Card> {
    Ok(Card {
        id: row.get(0)?,
        group_id: row.get(1)?,
        front: row.get(2)?,
        back: row.get(3)?,
        show_similar: row.get(4)?,
        support: row.get(5)?,
        media: parse_media(&row.get::<_, String>(6)?),
        is_uploaded: row.get(7)?,
        tier: row.get(8)?,
        ease: row.get(9)?,
        sequence: row.get(10)?,
        is_due: row.get(11)?,
        is_paused: row.get(12)?,
        position: row.get(13)?,
        is_cram: row.get(14)?,
        last_seen: row.get(15)?,
        import_source: row.get(16)?,
    })
}

pub fn get_card(card_id: i64, conn: &Connection) -> Result<Card> {
    conn.query_row(
        &format!("SELECT {CARD_COLUMNS} FROM card WHERE id = ?1"),
        [card_id],
        card_from_row,
    )
}

/// Picks the next card for a study session, preferring any due or cram card other than the
/// one just shown, then falling back to that one again when it is the last card left
pub fn next_session_card(
    conn: &Connection,
    group_id: i64,
    exclude_id: Option<i64>,
) -> Result<Option<Card>> {
    // Cram waits until the deck has a stats line today, so it never makes a session alone
    let pool = if crate::crud::scheduling::cram_open(group_id, conn)? {
        "(is_due = TRUE OR is_cram = TRUE)"
    } else {
        "is_due = TRUE"
    };
    for use_exclude in [true, false] {
        let exclude = use_exclude && exclude_id.is_some();
        let exclude_clause = if exclude { "AND id != ?2" } else { "" };
        let sql = format!(
            "SELECT {CARD_COLUMNS} FROM card
             WHERE group_id = ?1 AND {pool}
               AND is_paused = FALSE {exclude_clause}
             ORDER BY RANDOM() LIMIT 1"
        );
        let result = if exclude {
            conn.query_row(&sql, rusqlite::params![group_id, exclude_id.unwrap()], card_from_row)
        } else {
            conn.query_row(&sql, rusqlite::params![group_id], card_from_row)
        };
        match result {
            Ok(card) => return Ok(Some(card)),
            Err(rusqlite::Error::QueryReturnedNoRows) => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(None)
}

pub fn get_cards(deck_id: i64, conn: &Connection) -> Result<Vec<Card>> {
    conn.prepare(&format!(
        r#"
        SELECT {CARD_COLUMNS}
        FROM card
        WHERE group_id = ?1
        ORDER BY CASE WHEN position IS NULL THEN 1 ELSE 0 END, position ASC, id ASC
        "#
    ))?
    .query_map([deck_id], card_from_row)?
    .collect()
}

pub fn get_card_last_seen_dates(deck_id: i64, conn: &Connection) -> Result<Vec<(i64, String)>> {
    conn.prepare(
        r#"
        SELECT id, last_seen FROM card
        WHERE group_id = ?1 AND last_seen IS NOT NULL
        "#,
    )?
    .query_map([deck_id], |row| Ok((row.get(0)?, row.get(1)?)))?
    .collect()
}

/// Review retention and review count per card. Only cards with at least one review
/// event appear, so a card never reviewed has no rate and reads as N/A
pub fn get_card_review_stats(deck_id: i64, conn: &Connection) -> Result<Vec<(i64, f64, i64)>> {
    conn.prepare(
        r#"
        SELECT card.id,
            CAST(SUM(CASE WHEN cgl.grade >= 2 THEN 1 ELSE 0 END) AS REAL) / COUNT(*) AS rate,
            COUNT(*) AS reviews
        FROM card
        JOIN card_grade_log cgl ON card.id = cgl.card_id
        WHERE card.group_id = ?1 AND cgl.old_tier != 0
        GROUP BY card.id
        "#,
    )?
    .query_map([deck_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
    .collect()
}

/// The card count for every deck, including decks with no cards
pub fn get_deck_card_counts(conn: &Connection) -> Result<Vec<(i64, i64)>> {
    conn.prepare(
        r#"
        SELECT g.id, COUNT(c.id)
        FROM "group" g
        LEFT JOIN card c ON c.group_id = g.id
        WHERE g.group_type = 'deck'
        GROUP BY g.id
        "#,
    )?
    .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
    .collect()
}

pub fn get_notebooks(conn: &Connection) -> Result<Vec<Group>> {
    conn.prepare(
        r#"
        SELECT
            id,
            plan_id,
            name
        FROM "group"
        WHERE
            group_type = 'notebook'
        ORDER BY name COLLATE NOCASE ASC
        "#,
    )?
    .query_map([], |row| {
        Ok(Group {
            id: row.get(0)?,
            plan_id: row.get(1)?,
            name: row.get(2)?,
            group_type: GroupType::Notebook,
        })
    })?
    .collect()
}

pub fn get_pages(notebook_id: i64, conn: &Connection) -> Result<Vec<Page>> {
    conn.prepare(
        r#"
        SELECT id, group_id, title, description, content, audio_file, created_date
        FROM page
        WHERE group_id = ?1
        ORDER BY created_date ASC, id ASC
        "#,
    )?
    .query_map([notebook_id], page_from_row)?
    .collect()
}

pub fn get_page(id: i64, conn: &Connection) -> Result<Page> {
    conn.query_row(
        "SELECT id, group_id, title, description, content, audio_file, created_date FROM page WHERE id = ?1",
        [id],
        page_from_row,
    )
}

fn page_from_row(row: &rusqlite::Row) -> Result<Page> {
    Ok(Page {
        id: row.get(0)?,
        group_id: row.get(1)?,
        title: row.get(2)?,
        description: row.get(3)?,
        content: row.get(4)?,
        audio_file: row.get(5)?,
        created_date: row.get(6)?,
    })
}

/// The new and review totals for every deck
pub fn get_deck_srs_summaries(conn: &Connection) -> Result<Vec<(i64, i64, i64)>> {
    conn.prepare(
        r#"
        SELECT g.id,
            COUNT(c.id) FILTER (WHERE c.tier = 0),
            COUNT(c.id) FILTER (WHERE c.tier > 0)
        FROM "group" g
        LEFT JOIN card c ON c.group_id = g.id
        WHERE g.group_type = 'deck'
        GROUP BY g.id
        "#,
    )?
    .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
    .collect()
}

/// The page count for every notebook, including empty notebooks
pub fn get_notebook_page_counts(conn: &Connection) -> Result<Vec<(i64, i64)>> {
    conn.prepare(
        r#"
        SELECT g.id, COUNT(p.id)
        FROM "group" g
        LEFT JOIN page p ON p.group_id = g.id
        WHERE g.group_type = 'notebook'
        GROUP BY g.id
        "#,
    )?
    .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
    .collect()
}

/// Whether a scheduler row s is skipped today, then its first skipped day and its return day
const SKIP_COLUMNS: &str = "s.skip_from IS NOT NULL
    AND s.skip_from <= (SELECT date FROM app_date WHERE id = 0)
    AND (s.skip_until IS NULL OR s.skip_until > (SELECT date FROM app_date WHERE id = 0)),
    s.skip_from, s.skip_until";

/// Every group in a plan that has a scheduler, along with the scheduler
pub fn get_plan_srs_groups(plan_id: i64, conn: &Connection) -> Result<Vec<(Group, Scheduler)>> {
    let mut stmt = conn.prepare(&format!(
        r#"
        SELECT
            g.id, g.plan_id, g.name, g.group_type,
            s.group_id, s.max_new, s.max_review, s.can_overflow,
            {SKIP_COLUMNS}
        FROM "group" g
        INNER JOIN scheduler s ON s.group_id = g.id
        WHERE g.plan_id = ?1
        ORDER BY g.name COLLATE NOCASE ASC
        "#,
    ))?;

    let results = stmt.query_map([plan_id], |row| {
        let group_type_str: String = row.get(3)?;
        let group_type = match group_type_str.as_str() {
            "deck" => GroupType::Deck,
            "notebook" => GroupType::Notebook,
            _ => return Err(rusqlite::Error::InvalidQuery),
        };

        let group = Group {
            id: row.get(0)?,
            plan_id: row.get(1)?,
            name: row.get(2)?,
            group_type,
        };

        let scheduler = Scheduler {
            group_id: row.get(4)?,
            max_new: row.get(5)?,
            max_review: row.get(6)?,
            can_overflow: row.get(7)?,
            is_skipped: row.get(8)?,
            skip_from: row.get(9)?,
            skip_until: row.get(10)?,
        };

        Ok((group, scheduler))
    })?;

    results.collect()
}

pub fn get_scheduler(group_id: i64, conn: &Connection) -> Result<Scheduler> {
    conn.query_row(
        &format!(
            "SELECT s.group_id, s.max_new, s.max_review, s.can_overflow, {SKIP_COLUMNS}
             FROM scheduler s WHERE s.group_id = ?1"
        ),
        [group_id],
        |row| {
            Ok(Scheduler {
                group_id: row.get(0)?,
                max_new: row.get(1)?,
                max_review: row.get(2)?,
                can_overflow: row.get(3)?,
                is_skipped: row.get(4)?,
                skip_from: row.get(5)?,
                skip_until: row.get(6)?,
            })
        },
    )
}

/// Every group not currently assigned to any plan, available to add to one
pub fn get_unassigned_groups(conn: &Connection) -> Result<Vec<Group>> {
    let mut stmt = conn.prepare(
        r#"
        SELECT id, plan_id, name, group_type
        FROM "group"
        WHERE plan_id IS NULL
            AND group_type = 'deck'
        ORDER BY name COLLATE NOCASE ASC
        "#,
    )?;

    let results = stmt.query_map([], |row| {
        Ok(Group {
            id: row.get(0)?,
            plan_id: row.get(1)?,
            name: row.get(2)?,
            group_type: GroupType::Deck,
        })
    })?;

    results.collect()
}

pub fn get_resources(plan_id: i64, conn: &Connection) -> Result<Vec<Resource>> {
    let mut stmt = conn.prepare(
        "SELECT id, plan_id, name, type, url, notes FROM resource WHERE plan_id = ?1 ORDER BY name COLLATE NOCASE ASC"
    )?;
    let rows = stmt
        .query_map([plan_id], |row| {
            Ok(Resource {
                id: row.get(0)?,
                plan_id: row.get(1)?,
                name: row.get(2)?,
                resource_type: row.get(3)?,
                url: row.get(4)?,
                notes: row.get(5)?,
            })
        })?
        .filter_map(|r| r.ok())
        .collect();
    Ok(rows)
}

pub fn get_todo_resources(todo_id: i64, conn: &Connection) -> Result<Vec<Resource>> {
    let mut stmt = conn.prepare(
        r#"
        SELECT r.id, r.plan_id, r.name, r.type, r.url, r.notes
        FROM resource r
        INNER JOIN todo_resource tr ON tr.resource_id = r.id
        WHERE tr.todo_id = ?1
        ORDER BY r.name COLLATE NOCASE ASC
        "#,
    )?;
    let rows = stmt
        .query_map([todo_id], |row| {
            Ok(Resource {
                id: row.get(0)?,
                plan_id: row.get(1)?,
                name: row.get(2)?,
                resource_type: row.get(3)?,
                url: row.get(4)?,
                notes: row.get(5)?,
            })
        })?
        .filter_map(|r| r.ok())
        .collect();
    Ok(rows)
}

pub fn get_todo_groups(todo_id: i64, conn: &Connection) -> Result<Vec<Group>> {
    let mut stmt = conn.prepare(
        r#"
        SELECT g.id, g.plan_id, g.name, g.group_type
        FROM "group" g
        INNER JOIN todo_group tg ON tg.group_id = g.id
        WHERE tg.todo_id = ?1
        ORDER BY g.group_type ASC, g.name COLLATE NOCASE ASC
        "#,
    )?;
    let rows = stmt
        .query_map([todo_id], |row| {
            let group_type_str: String = row.get(3)?;
            let group_type = match group_type_str.as_str() {
                "deck" => GroupType::Deck,
                _ => GroupType::Notebook,
            };
            Ok(Group {
                id: row.get(0)?,
                plan_id: row.get(1)?,
                name: row.get(2)?,
                group_type,
            })
        })?
        .filter_map(|r| r.ok())
        .collect();
    Ok(rows)
}

/// group_name is a snapshot taken when the session was logged, so the live deck's name wins
/// and the snapshot is only the fallback for decks that no longer exist
pub fn get_group_stats(plan_id: i64, conn: &Connection) -> Result<Vec<GroupStat>> {
    conn.prepare(
        r#"
        SELECT gs.id, gs.group_id, gs.origin_group_id, gs.plan_id, gs.plan_name,
               COALESCE(g.name, gs.group_name), gs.date,
               gs.num_promote, gs.num_demote, gs.num_new, gs.time_spent_minutes, gs.retention_rate
        FROM group_stats gs
        LEFT JOIN "group" g ON g.id = gs.group_id
        WHERE gs.plan_id = ?1
        ORDER BY gs.date DESC, gs.id DESC
        "#,
    )?
    .query_map([plan_id], |row| {
        Ok(GroupStat {
            id: row.get(0)?,
            group_id: row.get(1)?,
            origin_group_id: row.get(2)?,
            plan_id: row.get(3)?,
            plan_name: row.get(4)?,
            group_name: row.get(5)?,
            date: row.get(6)?,
            num_promote: row.get(7)?,
            num_demote: row.get(8)?,
            num_new: row.get(9)?,
            time_spent_minutes: row.get(10)?,
            retention_rate: row.get(11)?,
        })
    })?
    .collect()
}

/// A deleted plan's name survives only in its stat rows and a rename never rewrote them, so
/// group by the plan and keep the name from its most recent recorded day
pub fn get_deleted_plan_ids(conn: &Connection) -> Result<Vec<(i64, String)>> {
    conn.prepare(
        r#"
        SELECT plan_id, plan_name FROM (
            SELECT plan_id, plan_name, date FROM group_stats
            UNION ALL
            SELECT plan_id, plan_name, date FROM todo_stats
        )
        WHERE plan_id NOT IN (SELECT id FROM plan)
        GROUP BY plan_id
        HAVING date = MAX(date)
        "#,
    )?
    .query_map([], |row| {
        Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
    })?
    .collect()
}

pub fn get_todo_stats(plan_id: i64, conn: &Connection) -> Result<Vec<TodoStat>> {
    let cats = crate::crud::categories::get_plan_categories(plan_id, conn)?;
    type Row = (
        i64,
        Option<i64>,
        i64,
        String,
        String,
        String,
        i64,
        Option<String>,
        f64,
        Option<f64>,
        Option<i64>,
        Option<i64>,
        Option<String>,
        Option<String>,
        Option<i64>,
        Option<String>,
        (Option<String>, Option<String>),
    );
    let rows: Vec<Row> = conn
        .prepare(
            r#"
            SELECT ts.id, ts.todo_id, ts.plan_id, ts.plan_name, ts.date, ts.text, ts.category,
                   ts.details, ts.time_spent_minutes, ts.num_value, ts.variant_id, v.group_id,
                   v.name,
                   m.name, ts.todo_position, ts.num_fraction, v.plural, m.plural
            FROM todo_stats ts
            LEFT JOIN unit_variant v ON v.id = ts.variant_id
            LEFT JOIN unit_variant m ON m.id = (SELECT f.id FROM unit_variant f WHERE f.group_id = v.group_id
                                                ORDER BY f.position, f.id LIMIT 1)
            WHERE ts.plan_id = ?1
            ORDER BY ts.date DESC, ts.id ASC
            "#,
        )?
        .query_map([plan_id], |row| {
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
                row.get(9)?,
                row.get(10)?,
                row.get(11)?,
                row.get(12)?,
                row.get(13)?,
                row.get(14)?,
                row.get(15)?,
                (row.get(16)?, row.get(17)?),
            ))
        })?
        .filter_map(|r| r.ok())
        .collect();

    // Batch-load all groups and resources for this plan's stats in two queries
    use std::collections::HashMap;

    let mut stat_groups: HashMap<i64, Vec<TodoStatGroup>> = HashMap::new();
    conn.prepare(
        r#"
        SELECT tsg.stat_id, tsg.rowid, tsg.group_id, COALESCE(g.name, tsg.group_name), COALESCE(g.group_type, tsg.group_type),
               tp.id,
               CASE WHEN tp.id IS NULL THEN NULL ELSE
                 (SELECT COUNT(*) FROM page p2 WHERE p2.group_id = tp.group_id
                    AND (p2.created_date < tp.created_date
                         OR (p2.created_date = tp.created_date AND p2.id <= tp.id)))
               END,
               tsg.origin_group_id
        FROM todo_stat_group tsg
        LEFT JOIN "group" g ON g.id = tsg.group_id
        LEFT JOIN page tp ON tp.id = tsg.page_id AND tp.group_id = tsg.group_id
        WHERE tsg.stat_id IN (SELECT id FROM todo_stats WHERE plan_id = ?1)
        "#,
    )?
    .query_map([plan_id], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            TodoStatGroup {
                row_id: row.get::<_, i64>(1)?,
                group_id: row.get::<_, Option<i64>>(2)?,
                name: row.get::<_, String>(3)?,
                group_type: row.get::<_, Option<String>>(4)?,
                page_id: row.get::<_, Option<i64>>(5)?,
                page_number: row.get::<_, Option<i64>>(6)?,
                origin_id: row.get::<_, Option<i64>>(7)?,
            },
        ))
    })?
    .filter_map(|r| r.ok())
    .for_each(|(sid, group)| stat_groups.entry(sid).or_default().push(group));

    // Resources persist their full info the way the name does, live values winning through
    // COALESCE while the resource exists and the snapshot remaining after it's deleted
    let mut stat_resources: HashMap<i64, Vec<StatResource>> = HashMap::new();
    conn.prepare(
        r#"
        SELECT tsr.stat_id, tsr.rowid, tsr.resource_id,
               COALESCE(r.name, tsr.resource_name),
               COALESCE(r.url, tsr.resource_url),
               COALESCE(r."type", tsr.resource_type),
               COALESCE(r.notes, tsr.resource_notes),
               tsr.origin_resource_id
        FROM todo_stat_resource tsr
        LEFT JOIN resource r ON r.id = tsr.resource_id
        WHERE tsr.stat_id IN (SELECT id FROM todo_stats WHERE plan_id = ?1)
        "#,
    )?
    .query_map([plan_id], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            StatResource {
                row_id: row.get::<_, i64>(1)?,
                resource_id: row.get::<_, Option<i64>>(2)?,
                name: row.get::<_, String>(3)?,
                url: row.get::<_, Option<String>>(4)?,
                resource_type: row.get::<_, Option<String>>(5)?,
                notes: row.get::<_, Option<String>>(6)?,
                origin_id: row.get::<_, Option<i64>>(7)?,
            },
        ))
    })?
    .filter_map(|r| r.ok())
    .for_each(|(sid, res)| stat_resources.entry(sid).or_default().push(res));

    let result = rows
        .into_iter()
        .map(
            |(
                id,
                todo_id,
                plan_id,
                plan_name,
                date,
                text,
                category,
                details,
                time_spent_minutes,
                num_value,
                variant_id,
                unit_group_id,
                unit_label,
                unit_name,
                todo_position,
                num_fraction,
                (unit_plural, unit_name_plural),
            )| {
                TodoStat {
                    id,
                    todo_id,
                    plan_id,
                    plan_name,
                    date,
                    text,
                    category: crate::crud::categories::labels_of(&cats, category),
                    category_mask: category,
                    details,
                    time_spent_minutes,
                    num_value,
                    num_fraction,
                    variant_id,
                    unit_group_id,
                    unit_label,
                    unit_plural,
                    unit_name,
                    unit_name_plural,
                    todo_position,
                    groups: stat_groups.remove(&id).unwrap_or_default(),
                    resources: stat_resources.remove(&id).unwrap_or_default(),
                }
            },
        )
        .collect();

    Ok(result)
}

/// One plan's units, each plan keeping its own list
pub fn get_units(plan_id: i64, conn: &Connection) -> Result<Vec<Unit>> {
    // One pass over the variants, grouped in Rust, ordered so a group's rows arrive together
    // with the main first, and each carries a count of the entries that chose it
    let rows: Vec<(i64, UnitVariant)> = conn
        .prepare(
            "SELECT v.group_id, v.id, v.name, v.plural,
                    (SELECT COUNT(*) FROM todo_stats t WHERE t.variant_id = v.id)
             FROM unit_variant v
             WHERE v.plan_id = ?1
             ORDER BY v.group_id, v.position, v.id",
        )?
        .query_map([plan_id], |row| {
            Ok((row.get(0)?, UnitVariant { id: row.get(1)?, name: row.get(2)?, plural: row.get(3)?, uses: row.get(4)? }))
        })?
        .filter_map(|r| r.ok())
        .collect();

    let mut units: Vec<Unit> = Vec::new();
    for (group_id, variant) in rows {
        match units.last_mut() {
            Some(u) if u.id == group_id => u.variants.push(variant),
            _ => units.push(Unit { id: group_id, variants: vec![variant] }),
        }
    }
    units.sort_by(|a, b| {
        let an = a.variants.first().map(|v| v.name.to_lowercase()).unwrap_or_default();
        let bn = b.variants.first().map(|v| v.name.to_lowercase()).unwrap_or_default();
        an.cmp(&bn)
    });
    Ok(units)
}

pub fn get_card_grade_log(card_id: i64, conn: &Connection) -> Result<Vec<CardGradeLog>> {
    conn.prepare(
        "SELECT id, card_id, grade, graded_at, old_tier, new_tier FROM card_grade_log WHERE card_id = ?1 ORDER BY id DESC LIMIT 200",
    )?
    .query_map([card_id], |row| {
        Ok(CardGradeLog {
            id: row.get(0)?,
            card_id: row.get(1)?,
            grade: row.get(2)?,
            graded_at: row.get(3)?,
            old_tier: row.get(4)?,
            new_tier: row.get(5)?,
        })
    })?
    .collect()
}

/// Number of most recent graduated reviews that must all be failures for a card to leech
const LEECH_STREAK: usize = 6;

/// A card is a leech when its most recent graduated reviews were an unbroken run of Nope or
/// Rough. Only graduated grades count (old_tier != 0, always 0 to 3), any Fine or Easy breaks
/// the run, and a reset wipes the card's grade log so a reset card starts clean.
pub fn is_card_leech(card_id: i64, conn: &Connection) -> Result<bool> {
    let grades: Vec<i64> = conn
        .prepare(
            "SELECT grade FROM card_grade_log
             WHERE card_id = ?1 AND old_tier != 0
             ORDER BY id DESC LIMIT ?2",
        )?
        .query_map(rusqlite::params![card_id, LEECH_STREAK as i64], |r| r.get(0))?
        .filter_map(|r| r.ok())
        .collect();
    Ok(grades.len() == LEECH_STREAK && grades.iter().all(|g| *g < 2))
}

/// The ids of every leech card in a deck, the batch form of is_card_leech for the deck filter.
/// A card's most recent LEECH_STREAK graduated grades must all be failures, so a full run
/// (COUNT = the streak) whose best grade is still below Fine (MAX < 2) leeches.
pub fn get_deck_leech_ids(deck_id: i64, conn: &Connection) -> Result<Vec<i64>> {
    conn.prepare(&format!(
        "SELECT card_id FROM (
            SELECT cgl.card_id AS card_id, cgl.grade AS grade,
                ROW_NUMBER() OVER (PARTITION BY cgl.card_id ORDER BY cgl.id DESC) AS rn
            FROM card_grade_log cgl
            JOIN card c ON c.id = cgl.card_id
            WHERE c.group_id = ?1 AND cgl.old_tier != 0
        )
        WHERE rn <= {LEECH_STREAK}
        GROUP BY card_id
        HAVING COUNT(*) = {LEECH_STREAK} AND MAX(grade) < 2"
    ))?
    .query_map([deck_id], |row| row.get(0))?
    .collect()
}

#[cfg(test)]
mod cram_tests {
    use super::next_session_card;
    use crate::crud::create::add_group_to_plan;
    use crate::crud::models::NewScheduler;
    use crate::crud::read::get_card;
    use crate::crud::scheduling::{count_due_items, grade_item, mark_for_review, update_date};
    use crate::db::init_schema;
    use rusqlite::Connection;
    use std::path::PathBuf;

    fn counts(conn: &Connection) -> (i64, i64, i64) {
        count_due_items(&1, conn).unwrap()
    }

    fn is_cram(conn: &Connection, id: i64) -> bool {
        get_card(id, conn).unwrap().is_cram
    }

    // Reproduces the reported session, a due new card plus one that gets crammed, then the
    // mark for review while crammed case, then a day tick
    #[test]
    fn cram_serving_counts_and_clearing() {
        let mut conn = Connection::open_in_memory().unwrap();
        init_schema(&conn, &PathBuf::from("/tmp/toast-cram-test")).unwrap();
        conn.execute_batch(
            "INSERT INTO \"group\" (id, name, group_type) VALUES (1, 'deck', 'deck');
             INSERT INTO plan (id, name) VALUES (1, 'plan');",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO app_date (id, date) VALUES (0, ?1)",
            [chrono::Local::now().date_naive().to_string()],
        )
        .unwrap();
        add_group_to_plan(
            1,
            1,
            NewScheduler { group_id: 1, max_new: 10, max_review: 10, can_overflow: false },
            &mut conn,
        )
        .unwrap();
        // id 10 is a fresh new card and id 20 a graduated review card, and fill_group
        // schedules whatever exists, so insert then top up
        conn.execute_batch(
            "INSERT INTO card (id, group_id, front, back, tier, ease, sequence)
             VALUES (10, 1, 'nf', 'nb', 0, 0.0, 0), (20, 1, 'rf', 'rb', 3, 0.0, 0);",
        )
        .unwrap();
        crate::crud::scheduling::fill_group(1, &conn).unwrap();
        assert_eq!(counts(&conn), (1, 1, 0), "one new + one review due, no cram");

        // Rate the review card poorly, so it leaves the due pool and enters cram
        grade_item(20, 1, &mut conn).unwrap();
        assert!(is_cram(&conn, 20), "demote flags the card as cram");
        assert!(!get_card(20, &conn).unwrap().is_due, "a crammed card is not due");
        assert_eq!(counts(&conn), (1, 0, 1), "review clears, cram appears");

        // Cram now interleaves, so with the due card excluded the crammed card surfaces
        // mid session rather than waiting for the due pool to empty
        grade_item(10, 4, &mut conn).unwrap();
        assert!(get_card(10, &conn).unwrap().is_due, "One More Time keeps the new card due");
        let served = next_session_card(&conn, 1, Some(10)).unwrap().unwrap();
        assert_eq!(served.id, 20, "cram interleaves while a due card remains");
        assert!(!served.is_due, "the interleaved cram serving carries is_due = false");

        // Clear the new card, so cram is the legitimate next serving and is_due is false,
        // which is what makes the frontend render the cram buttons
        grade_item(10, 5, &mut conn).unwrap();
        assert_eq!(counts(&conn), (0, 0, 1), "only the cram card is left");
        let served = next_session_card(&conn, 1, Some(10)).unwrap().unwrap();
        assert_eq!(served.id, 20, "cram card served once no due cards remain");
        assert!(!served.is_due, "cram serving carries is_due = false");

        // One More Time on the last cram card loops it rather than ending the session
        let looped = next_session_card(&conn, 1, Some(20)).unwrap().unwrap();
        assert_eq!(looped.id, 20, "the sole cram card repeats");

        // Marking for review while crammed counts the card in both pools
        mark_for_review(20, &conn).unwrap();
        assert_eq!(counts(&conn), (0, 1, 1), "counts as review AND cram at once");
        let review = next_session_card(&conn, 1, None).unwrap().unwrap();
        assert_eq!(review.id, 20);
        assert!(review.is_due, "the card is due again, so it serves as review not cram");

        // Rating the review version poorly clears the review but keeps the cram flag
        grade_item(20, 1, &mut conn).unwrap();
        assert_eq!(counts(&conn), (0, 0, 1), "review cleared, still crammed");
        assert!(!next_session_card(&conn, 1, None).unwrap().unwrap().is_due, "back to cram-only");

        // A new day keeps cram, but with no stats line yet only due cards are served
        conn.execute("UPDATE app_date SET date = date(date, '-1 day')", []).unwrap();
        conn.execute("UPDATE group_stats SET date = date(date, '-1 day')", []).unwrap();
        update_date(&conn).unwrap();
        assert!(is_cram(&conn, 20), "the day tick keeps the cram flag");
        conn.execute("UPDATE card SET is_due = FALSE", []).unwrap();
        assert!(next_session_card(&conn, 1, None).unwrap().is_none(), "cram alone is blocked");

        // The base card is due and in cram at once, so it serves as a review first
        mark_for_review(20, &conn).unwrap();
        let base = next_session_card(&conn, 1, None).unwrap().unwrap();
        assert_eq!(base.id, 20);
        assert!(base.is_due && base.is_cram, "the base card serves before its cram version");

        // Promoting clears cram along with the review
        grade_item(20, 3, &mut conn).unwrap();
        assert!(!is_cram(&conn, 20), "a promote clears cram");
        assert_eq!(counts(&conn), (0, 0, 0));
    }

    #[test]
    fn a_rating_today_opens_cram() {
        let mut conn = Connection::open_in_memory().unwrap();
        init_schema(&conn, &PathBuf::from("/tmp/toast-cram-open-test")).unwrap();
        conn.execute_batch(
            "INSERT INTO \"group\" (id, name, group_type) VALUES (1, 'deck', 'deck');
             INSERT INTO plan (id, name) VALUES (1, 'plan');",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO app_date (id, date) VALUES (0, ?1)",
            [chrono::Local::now().date_naive().to_string()],
        )
        .unwrap();
        add_group_to_plan(
            1,
            1,
            NewScheduler { group_id: 1, max_new: 10, max_review: 10, can_overflow: false },
            &mut conn,
        )
        .unwrap();
        conn.execute_batch(
            "INSERT INTO card (id, group_id, front, back, tier, ease, sequence, is_cram)
             VALUES (10, 1, 'nf', 'nb', 0, 0.0, 0, FALSE), (20, 1, 'rf', 'rb', 3, 0.0, 5, TRUE);",
        )
        .unwrap();
        crate::crud::scheduling::fill_group(1, &conn).unwrap();

        let first = next_session_card(&conn, 1, None).unwrap().unwrap();
        assert_eq!(first.id, 10, "cram waits while no stats line exists");
        let again = next_session_card(&conn, 1, Some(10)).unwrap().unwrap();
        assert_eq!(again.id, 10, "the due card repeats rather than serving cram");

        grade_item(10, 5, &mut conn).unwrap();
        let cram = next_session_card(&conn, 1, None).unwrap().unwrap();
        assert_eq!(cram.id, 20, "a rating opens today's line and cram with it");
    }
}

#[cfg(test)]
mod leech_tests {
    use super::is_card_leech;
    use crate::crud::scheduling::grade_item;
    use crate::db::init_schema;
    use rusqlite::Connection;
    use std::path::PathBuf;

    fn setup() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn, &PathBuf::from("/tmp/toast-leech-test")).unwrap();
        conn.execute(r#"INSERT INTO "group" (id, name, group_type) VALUES (1, 'deck', 'deck')"#, [])
            .unwrap();
        conn.execute("INSERT INTO app_date (id, date) VALUES (0, '2026-09-17')", []).unwrap();
        // A graduated card, high tier so a run of Roughs still logs old_tier != 0 the whole way
        conn.execute(
            "INSERT INTO card (id, group_id, front, back, tier, ease, sequence) VALUES (1, 1, 'f', 'b', 5, 0.0, 0)",
            [],
        )
        .unwrap();
        conn
    }

    #[test]
    fn six_failures_running_is_a_leech() {
        let mut conn = setup();
        for _ in 0..5 {
            grade_item(1, 1, &mut conn).unwrap();
            assert!(!is_card_leech(1, &conn).unwrap(), "five in a row is not yet a leech");
        }
        grade_item(1, 1, &mut conn).unwrap();
        assert!(is_card_leech(1, &conn).unwrap(), "the sixth failure in a row leeches");
    }

    #[test]
    fn nope_and_rough_both_extend_the_run() {
        let mut conn = setup();
        for i in 0..6 {
            // Alternate Nope and Rough, both are failures below Fine
            grade_item(1, if i % 2 == 0 { 0 } else { 1 }, &mut conn).unwrap();
        }
        assert!(is_card_leech(1, &conn).unwrap(), "a mix of Nope and Rough still leeches");
    }

    #[test]
    fn deck_leech_ids_lists_only_the_leeches() {
        let mut conn = setup();
        conn.execute(
            "INSERT INTO card (id, group_id, front, back, tier, ease, sequence) VALUES (2, 1, 'f', 'b', 5, 0.0, 0)",
            [],
        )
        .unwrap();
        // Card 1 fails six times running, card 2 only five
        for _ in 0..6 {
            grade_item(1, 1, &mut conn).unwrap();
        }
        for _ in 0..5 {
            grade_item(2, 1, &mut conn).unwrap();
        }
        assert_eq!(
            super::get_deck_leech_ids(1, &conn).unwrap(),
            vec![1],
            "only the card with six failures in a row is listed"
        );
    }

    #[test]
    fn a_fine_breaks_the_run() {
        let mut conn = setup();
        for _ in 0..6 {
            grade_item(1, 1, &mut conn).unwrap();
        }
        assert!(is_card_leech(1, &conn).unwrap());
        grade_item(1, 2, &mut conn).unwrap();
        assert!(!is_card_leech(1, &conn).unwrap(), "a Fine clears the streak");
    }
}

pub fn get_card_layout(group_id: i64, conn: &Connection) -> Result<Option<String>> {
    conn.query_row(r#"SELECT card_layout FROM "group" WHERE id = ?1"#, [group_id], |r| r.get(0))
}

#[cfg(test)]
mod resource_order_tests {
    #[test]
    fn resources_sort_ignoring_case() {
        let tmp = tempfile::tempdir().unwrap();
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn, tmp.path()).unwrap();
        conn.execute_batch("INSERT INTO plan (id, name) VALUES (1, 'p'); INSERT INTO resource (plan_id, name) VALUES (1, 'Banana'), (1, 'apple'), (1, 'Cherry');").unwrap();
        let names: Vec<String> = super::get_resources(1, &conn).unwrap().into_iter().map(|r| r.name).collect();
        assert_eq!(names, ["apple", "Banana", "Cherry"]);
    }
}
