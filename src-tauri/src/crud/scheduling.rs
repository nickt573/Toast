use crate::crud::models::*;
use chrono::Datelike;
use chrono::{self};
use rusqlite::{Connection, OptionalExtension, Result};

pub fn update_scheduler(scheduler: Scheduler, conn: &Connection) -> Result<()> {
    let old = maxes(scheduler.group_id, conn).optional()?;
    let overflowed: bool = conn
        .query_row("SELECT can_overflow FROM scheduler WHERE group_id = ?1", [scheduler.group_id], |r| r.get(0))
        .optional()?
        .unwrap_or(false);
    conn.execute(
        r#"
        UPDATE scheduler
        SET max_new = ?1, max_review = ?2, can_overflow = ?3
        WHERE group_id = ?4
        "#,
        rusqlite::params![
            scheduler.max_new,
            scheduler.max_review,
            scheduler.can_overflow,
            scheduler.group_id,
        ],
    )?;
    // A benched deck stays frozen, only an in-plan deck reschedules
    if in_plan(scheduler.group_id, conn) {
        // A lowered max cuts that track down to the new max minus studied, like a raise tops it up,
        // and turning overflow off cuts both since nothing may stay past the max
        let capped = overflowed && !scheduler.can_overflow;
        if let Some((old_new, old_review)) = old {
            let (studied_new, studied_review) = get_studied(scheduler.group_id, conn)?;
            if capped || (scheduler.max_new as i64) < old_new {
                trim_track(conn, scheduler.group_id, NEW, scheduler.max_new as i64 - studied_new)?;
            }
            if capped || (scheduler.max_review as i64) < old_review {
                trim_track(conn, scheduler.group_id, REVIEW, scheduler.max_review as i64 - studied_review)?;
            }
        }
        let _ = fill_group(scheduler.group_id, conn);
    }
    Ok(())
}

/// The new and review cards due now, then after saving these settings, without saving them
pub fn preview_scheduler(scheduler: Scheduler, conn: &Connection) -> Result<((i64, i64), (i64, i64))> {
    let group_id = scheduler.group_id;
    let due = |conn: &Connection| Ok::<_, rusqlite::Error>((due_in(conn, group_id, NEW)?, due_in(conn, group_id, REVIEW)?));
    let before = due(conn)?;
    let tx = conn.unchecked_transaction()?;
    update_scheduler(scheduler, &tx)?;
    let after = due(&tx)?;
    tx.rollback()?;
    Ok((before, after))
}

pub fn pause_all(group_id: i64, conn: &Connection) -> Result<()> {
    conn.execute(
        "UPDATE card SET is_due = FALSE, is_paused = TRUE WHERE group_id = ?1",
        [group_id],
    )?;
    Ok(())
}

pub fn unpause_all(group_id: i64, conn: &Connection) -> Result<()> {
    conn.execute(
        "UPDATE card SET is_paused = FALSE WHERE group_id = ?1",
        [group_id],
    )?;
    // A benched deck stays frozen, only an in-plan deck reschedules
    if in_plan(group_id, conn) {
        fill_group(group_id, conn)?;
    }
    Ok(())
}

/// True when the deck has cards and every one of them is paused
pub fn is_all_paused(group_id: i64, conn: &Connection) -> Result<bool> {
    conn.query_row(
        "SELECT COUNT(*) > 0 AND COUNT(*) FILTER (WHERE is_paused = FALSE) = 0 FROM card WHERE group_id = ?1",
        [group_id],
        |row| row.get(0),
    )
}

pub fn get_date(conn: &Connection) -> Result<String> {
    Ok(
        conn.query_row("SELECT date FROM app_date WHERE id = 0", [], |row| {
            row.get(0)
        })?,
    )
}

/// Days the system date is ahead of the stored date, 0 when it is not ahead or nothing is stored
pub fn pending_rollover_days(conn: &Connection, until: Option<chrono::NaiveDate>) -> Result<i64> {
    let stored: Option<String> = conn
        .query_row("SELECT date FROM app_date WHERE id = 0", [], |row| row.get(0))
        .optional()?;
    let Some(s) = stored else { return Ok(0) };
    let stored_date = chrono::NaiveDate::parse_from_str(&s, "%Y-%m-%d")
        .map_err(|e| rusqlite::Error::InvalidParameterName(e.to_string()))?;
    Ok((roll_target(until) - stored_date).num_days().max(0))
}

// Recalc is_disabled from the stored date's weekday, skips stay disabled so a relaunch can't
// revive a skipped todo
fn recalc_disabled(conn: &Connection) -> Result<()> {
    let stored = chrono::NaiveDate::parse_from_str(&get_date(conn)?, "%Y-%m-%d")
        .map_err(|e| rusqlite::Error::InvalidParameterName(e.to_string()))?;
    let today_bit = 1i64 << stored.weekday().num_days_from_sunday();
    conn.execute(
        "UPDATE todo SET is_disabled = ((frequency & ?1) = 0) OR is_skipped",
        [today_bit],
    )?;
    Ok(())
}

pub fn update_date(conn: &Connection) -> Result<()> {
    update_date_until(conn, None).map(|_| ())
}

/// The day to roll to, today or an earlier day the caller picks, never a later one
fn roll_target(until: Option<chrono::NaiveDate>) -> chrono::NaiveDate {
    let today = chrono::Local::now().date_naive();
    until.map_or(today, |d| d.min(today))
}

/// One transaction, so a crash mid-rollover leaves the old day intact instead of a half-ticked one.
/// Returns how many days it moved
pub fn update_date_until(conn: &Connection, until: Option<chrono::NaiveDate>) -> Result<u32> {
    let tx = conn.unchecked_transaction()?;
    let days = roll_date(&tx, roll_target(until))?;
    tx.commit()?;
    Ok(days)
}

fn roll_date(conn: &Connection, today: chrono::NaiveDate) -> Result<u32> {
    // The system clock only decides whether to roll, everything after reads the stored date

    let stored: Option<String> = conn
        .query_row("SELECT date FROM app_date WHERE id = 0", [], |row| {
            row.get(0)
        })
        .ok();

    let n_days = match stored {
        None => {
            // First launch, insert today, no tick needed
            conn.execute(
                "INSERT INTO app_date (id, date) VALUES (0, ?1)",
                rusqlite::params![today.to_string()],
            )?;
            recalc_disabled(conn)?;
            return Ok(0);
        }
        Some(s) => {
            let stored_date = chrono::NaiveDate::parse_from_str(&s, "%Y-%m-%d")
                .map_err(|e| rusqlite::Error::InvalidParameterName(e.to_string()))?;
            let delta = (today - stored_date).num_days();
            if delta <= 0 {
                recalc_disabled(conn)?;
                return Ok(0);
            } // same day or a clock behind the stored date, the stored date stands
            delta as u32
        }
    };

    // New day, reset todo completion and skips, then tick SRS
    conn.execute("UPDATE todo SET is_done = FALSE, is_skipped = FALSE", [])?;

    let stored_date = today - chrono::Duration::days(n_days as i64);
    for day in 0..n_days {
        tick_all(&(stored_date + chrono::Duration::days(day as i64)).to_string(), conn)?;
    }

    conn.execute(
        "UPDATE app_date SET date = ?1 WHERE id = 0",
        rusqlite::params![today.to_string()],
    )?;
    recalc_disabled(conn)?;
    // A skip that has run out is cleared, the queue it held stays as it was
    conn.execute(
        "UPDATE scheduler SET skip_from = NULL, skip_until = NULL WHERE skip_until <= ?1",
        [today.to_string()],
    )?;

    Ok(n_days)
}

/// Ticks every deck from this day into the next, except the ones skipped on this day
fn tick_all(day: &str, conn: &Connection) -> Result<()> {
    // Only decks in a plan advance, a benched deck stays frozen until it is re-added
    let groups: Vec<i64> = {
        let mut stmt = conn.prepare(
            r#"
            SELECT s.group_id
            FROM scheduler s
            INNER JOIN "group" g ON g.id = s.group_id
            INNER JOIN plan p ON p.id = g.plan_id
            WHERE g.group_type = 'deck' AND p.is_disabled = FALSE
              AND (s.skip_from IS NULL OR s.skip_from > ?1 OR s.skip_until <= ?1)
            "#,
        )?;
        let rows = stmt.query_map([day], |row| row.get::<_, i64>(0))?
            .filter_map(|r| r.ok())
            .collect();
        rows
    };

    for group_id in &groups {
        tick_one(*group_id, conn)?;
    }

    Ok(())
}

/// Advance one deck a single day on the daily rollover
fn tick_one(group_id: i64, conn: &Connection) -> Result<()> {
    let can_overflow: bool = conn.query_row(
        "SELECT can_overflow FROM scheduler WHERE group_id = ?1",
        [group_id],
        |r| r.get(0),
    )?;

    step_sequences(group_id, conn)?;

    // Carried cards stay due, overflow on adds a fresh round on top, off only tops up to the max
    let (max_new, max_review) = maxes(group_id, conn)?;
    for (tier, max) in [(NEW, max_new), (REVIEW, max_review)] {
        let target = if can_overflow { due_in(conn, group_id, tier)? + max } else { max };
        fill_track(conn, group_id, tier, target)?;
    }

    Ok(())
}

/// Locked cram counts as nothing due, so a deck with only cram left reads as idle until a card is due or rated
pub fn count_due_items(group_id: &i64, conn: &Connection) -> Result<(i64, i64, i64)> {
    let (new_due, review_due, cram_due): (i64, i64, i64) = conn.query_row(
        r#"
        SELECT
            COUNT(*) FILTER (WHERE is_due = TRUE AND tier = 0) AS new_due,
            COUNT(*) FILTER (WHERE is_due = TRUE AND tier > 0) AS review_due,
            COUNT(*) FILTER (WHERE is_cram = TRUE) AS cram_due
        FROM card
        WHERE group_id = ?1
          AND is_paused = FALSE
          AND (is_due = TRUE OR is_cram = TRUE)
        "#,
        [group_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    let unlocked = new_due + review_due > 0 || cram_open(*group_id, conn)?;
    Ok((new_due, review_due, if unlocked { cram_due } else { 0 }))
}

/// Clears cram from every card in the deck
pub fn clear_cram(group_id: i64, conn: &Connection) -> Result<()> {
    conn.execute("UPDATE card SET is_cram = FALSE WHERE group_id = ?1", [group_id])?;
    Ok(())
}

/// Cram is studyable only once the deck has a stats line in its plan today
pub fn cram_open(group_id: i64, conn: &Connection) -> Result<bool> {
    let today = get_date(conn)?;
    Ok(today_stat_line(group_id, &today, conn)?.is_some())
}

/// Keep leaves the card in the cram pool, clearing it drops the card
pub fn grade_cram(card_id: i64, keep: bool, conn: &Connection) -> Result<RatingUndo> {
    let undo = card_before_rating(card_id, conn)?;
    let group_id: i64 = conn.query_row("SELECT group_id FROM card WHERE id = ?1", [card_id], |r| r.get(0))?;
    if !cram_open(group_id, conn)? {
        return Err(rusqlite::Error::InvalidParameterName("cram opens once a card is rated today".into()));
    }
    if !keep {
        conn.execute("UPDATE card SET is_cram = FALSE WHERE id = ?1 AND is_cram = TRUE", [card_id])?;
    }
    Ok(undo)
}

fn card_before_rating(card_id: i64, conn: &Connection) -> Result<RatingUndo> {
    let date = get_date(conn)?;
    conn.query_row(
        "SELECT tier, ease, sequence, is_due, is_cram, last_seen FROM card WHERE id = ?1",
        [card_id],
        |r| Ok(RatingUndo {
            card_id,
            date,
            tier: r.get(0)?,
            ease: r.get(1)?,
            sequence: r.get(2)?,
            is_due: r.get(3)?,
            is_cram: r.get(4)?,
            last_seen: r.get(5)?,
            log_id: None,
            stat_id: None,
            opened_stat: false,
            promoted: false,
            demoted: false,
            learned: false,
        }),
    )
}

/// Takes back one rating, the card's schedule, its grade log line and the day's counts
pub fn undo_rating(undo: &RatingUndo, conn: &mut Connection) -> Result<()> {
    let tx = conn.transaction()?;
    let today = get_date(&tx)?;
    if today != undo.date {
        return Err(rusqlite::Error::InvalidParameterName("the day has changed since that rating".into()));
    }
    let restored = tx.execute(
        "UPDATE card SET tier = ?2, ease = ?3, sequence = ?4, is_due = ?5, is_cram = ?6, last_seen = ?7 WHERE id = ?1",
        rusqlite::params![undo.card_id, undo.tier, undo.ease, undo.sequence, undo.is_due, undo.is_cram, undo.last_seen],
    )?;
    if restored == 0 {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }
    if let Some(log_id) = undo.log_id {
        // A log line already gone means this rating was taken back before
        if tx.execute("DELETE FROM card_grade_log WHERE id = ?1 AND card_id = ?2", [log_id, undo.card_id])? == 0 {
            return Err(rusqlite::Error::QueryReturnedNoRows);
        }
    }
    if let Some(line) = undo.stat_id {
        tx.execute(
            "UPDATE group_stats
             SET num_promote = MAX(num_promote - ?2, 0),
                 num_demote = MAX(num_demote - ?3, 0),
                 num_new = MAX(num_new - ?4, 0)
             WHERE id = ?1",
            rusqlite::params![line, undo.promoted, undo.demoted, undo.learned],
        )?;
        tx.execute(
            "UPDATE group_stats
             SET retention_rate = CASE WHEN num_promote + num_demote > 0
                 THEN CAST(num_promote AS REAL) / (num_promote + num_demote) ELSE 0.0 END
             WHERE id = ?1",
            [line],
        )?;
        // The rating that opened the day's line closes it again, and its time waits as before
        if undo.opened_stat {
            tx.execute(
                "UPDATE scheduler
                 SET pending_minutes = (SELECT time_spent_minutes FROM group_stats WHERE id = ?1), pending_date = ?2
                 WHERE group_id = (SELECT group_id FROM group_stats WHERE id = ?1)",
                rusqlite::params![line, today],
            )?;
            tx.execute("DELETE FROM group_stats WHERE id = ?1", [line])?;
        }
    }
    tx.commit()
}

const NEW: &str = "tier = 0";
const REVIEW: &str = "tier > 0";

fn maxes(group_id: i64, conn: &Connection) -> Result<(i64, i64)> {
    conn.query_row(
        "SELECT max_new, max_review FROM scheduler WHERE group_id = ?1",
        [group_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
}

fn step_sequences(group_id: i64, conn: &Connection) -> Result<()> {
    conn.execute(
        "UPDATE card SET sequence = sequence - 1 WHERE group_id = ?1 AND is_paused = FALSE",
        [group_id],
    )?;
    Ok(())
}

/// New and review cards studied today in the deck's current plan, read from its stats row
pub fn get_studied(group_id: i64, conn: &Connection) -> Result<(i64, i64)> {
    let today = get_date(conn)?;
    Ok(conn
        .query_row(
            r#"SELECT s.num_new, s.num_promote + s.num_demote FROM group_stats s
               JOIN "group" g ON g.id = s.group_id AND g.plan_id = s.plan_id
               WHERE s.group_id = ?1 AND s.date = ?2"#,
            rusqlite::params![group_id, today],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .unwrap_or((0, 0)))
}

/// Studied new, studied review and minutes from today's stats line in the current plan.
pub fn get_studied_with_time(group_id: i64, conn: &Connection) -> Result<(i64, i64, f64)> {
    let today = get_date(conn)?;
    Ok(conn
        .query_row(
            r#"SELECT s.num_new, s.num_promote + s.num_demote, s.time_spent_minutes FROM group_stats s
               JOIN "group" g ON g.id = s.group_id AND g.plan_id = s.plan_id
               WHERE s.group_id = ?1 AND s.date = ?2"#,
            rusqlite::params![group_id, today],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?
        .unwrap_or((0, 0, 0.0)))
}

fn due_in(conn: &Connection, group_id: i64, tier_filter: &str) -> Result<i64> {
    conn.query_row(
        &format!(
            "SELECT COUNT(*) FROM card
             WHERE group_id = ?1 AND is_paused = FALSE AND is_due = TRUE AND {tier_filter}"
        ),
        [group_id],
        |r| r.get(0),
    )
}

/// Top up both tracks to max minus studied, never unscheduling
pub fn fill_group(group_id: i64, conn: &Connection) -> Result<()> {
    let (max_new, max_review) = maxes(group_id, conn)?;
    let (studied_new, studied_review) = get_studied(group_id, conn)?;
    fill_track(conn, group_id, NEW, max_new - studied_new)?;
    fill_track(conn, group_id, REVIEW, max_review - studied_review)?;
    Ok(())
}

/// Schedule the most due cards until the track holds target, lowest sequence first, then position, then id
fn fill_track(conn: &Connection, group_id: i64, tier_filter: &str, target: i64) -> Result<()> {
    let slots = target - due_in(conn, group_id, tier_filter)?;
    if slots > 0 {
        conn.execute(
            &format!(
                r#"UPDATE card SET is_due = TRUE
                   WHERE id IN (
                       SELECT id FROM card
                       WHERE group_id = ?1
                         AND is_paused = FALSE
                         AND is_due = FALSE
                         AND {tier_filter}
                         AND sequence <= 0
                       ORDER BY sequence ASC, (position IS NULL) ASC, position ASC, id ASC
                       LIMIT ?2
                   )"#
            ),
            rusqlite::params![group_id, slots],
        )?;
    }
    Ok(())
}

/// Unschedule the least due cards until the track holds target, the exact reverse of fill_track
fn trim_track(conn: &Connection, group_id: i64, tier_filter: &str, target: i64) -> Result<()> {
    let excess = due_in(conn, group_id, tier_filter)? - target.max(0);
    if excess > 0 {
        conn.execute(
            &format!(
                r#"UPDATE card SET is_due = FALSE
                   WHERE id IN (
                       SELECT id FROM card
                       WHERE group_id = ?1
                         AND is_paused = FALSE
                         AND is_due = TRUE
                         AND {tier_filter}
                       ORDER BY sequence DESC, (position IS NULL) DESC, position DESC, id DESC
                       LIMIT ?2
                   )"#
            ),
            rusqlite::params![group_id, excess],
        )?;
    }
    Ok(())
}

/// Trim or top up both tracks to exactly their targets
fn set_group(group_id: i64, target_new: i64, target_review: i64, conn: &Connection) -> Result<()> {
    trim_track(conn, group_id, NEW, target_new)?;
    fill_track(conn, group_id, NEW, target_new)?;
    trim_track(conn, group_id, REVIEW, target_review)?;
    fill_track(conn, group_id, REVIEW, target_review)?;
    Ok(())
}

/// Whether the deck is in a plan, the only decks that schedule
fn in_plan(group_id: i64, conn: &Connection) -> bool {
    conn.query_row(
        r#"SELECT plan_id IS NOT NULL FROM "group" WHERE id = ?1"#,
        [group_id],
        |row| row.get::<_, bool>(0),
    )
    .unwrap_or(false)
}

/// True while today is inside the deck's skip, false while a skip is only scheduled
pub fn is_skipped(group_id: i64, conn: &Connection) -> bool {
    crate::crud::read::get_scheduler(group_id, conn).is_ok_and(|s| s.is_skipped)
}

/// The longest skip with an end date
const MAX_SKIP_DAYS: i64 = 365;

/// Holds a deck back from the day ticks for a number of days, or until it is unskipped. A deck
/// studied today starts its skip tomorrow, since a half studied queue would refill when it wakes
pub fn skip_deck(group_id: i64, days: Option<i64>, conn: &Connection) -> Result<()> {
    if !in_plan(group_id, conn) {
        return Err(rusqlite::Error::InvalidParameterName("only a deck in a plan can be skipped".into()));
    }
    if days.is_some_and(|d| !(1..=MAX_SKIP_DAYS).contains(&d)) {
        return Err(rusqlite::Error::InvalidParameterName("a skip lasts 1 to 365 days".into()));
    }
    let today = get_date(conn)?;
    let studied = today_stat_line(group_id, &today, conn)?.is_some();
    let today = chrono::NaiveDate::parse_from_str(&today, "%Y-%m-%d")
        .map_err(|e| rusqlite::Error::InvalidParameterName(e.to_string()))?;
    let from = today + chrono::Duration::days(studied as i64);
    let until = days.map(|d| (from + chrono::Duration::days(d)).to_string());
    conn.execute(
        "UPDATE scheduler SET skip_from = ?1, skip_until = ?2 WHERE group_id = ?3",
        rusqlite::params![from.to_string(), until, group_id],
    )?;
    Ok(())
}

/// Ends a skip or cancels a scheduled one, the queue stays as it is
pub fn unskip_deck(group_id: i64, conn: &Connection) -> Result<()> {
    conn.execute("UPDATE scheduler SET skip_from = NULL, skip_until = NULL WHERE group_id = ?1", [group_id])?;
    Ok(())
}

pub fn on_item_added(group_id: i64, conn: &Connection) -> Result<()> {
    if !in_plan(group_id, conn) {
        return Ok(());
    }
    fill_group(group_id, conn)
}

pub fn on_item_removed(group_id: i64, was_due: bool, conn: &Connection) -> Result<()> {
    if !in_plan(group_id, conn) || !was_due {
        return Ok(());
    }

    fill_group(group_id, conn)
}

pub fn on_pause_changed(
    card_id: i64,
    group_id: i64,
    now_paused: bool,
    was_due: bool,
    conn: &Connection,
) -> Result<()> {
    if now_paused {
        conn.execute("UPDATE card SET is_due = FALSE WHERE id = ?1", [card_id])?;
    }

    if !in_plan(group_id, conn) {
        return Ok(());
    }

    if !now_paused || was_due {
        fill_group(group_id, conn)?;
    }

    Ok(())
}

pub fn grade_item(item_id: i64, grade: u8, conn: &mut Connection) -> Result<RatingUndo> {
    // Grades 0 to 3 are graduated-card ratings, 4 and 5 are the new-card ratings
    // New-card ratings never move ease, only graduated cards adjust it
    let (tier_delta, ease_delta): (i32, f64) = match grade {
        0 => (-2, -0.12),
        1 => (-1, -0.08),
        2 => (1, -0.08),
        3 => (1, 0.10),
        4 => (-1, 0.0),
        5 => (1, 0.0),
        _ => {
            return Err(rusqlite::Error::InvalidParameterName(format!(
                "Invalid grade: {}",
                grade
            )))
        }
    };

    let tx = conn.transaction()?;
    let mut undo = card_before_rating(item_id, &tx)?;

    let (group_id, old_tier, old_sequence, old_ease): (i64, i32, i32, f64) = tx.query_row(
        "SELECT group_id, tier, sequence, ease FROM card WHERE id = ?1",
        [item_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    )?;

    // Floor depends on graduation status, graduated cards clamp at tier 1, ungraduated at tier 0
    let floor = if old_tier > 0 { 1 } else { 0 };
    // Cap at tier 10, roughly a year and a half, beyond which a card is effectively retired
    let new_tier = (old_tier + tier_delta).max(floor).min(10);
    // A Fine rating never pushes ease below 0 or deepens an already-negative ease
    let ease_floor = if grade == 2 { old_ease.min(0.0) } else { -0.35 };
    let new_ease = (old_ease + ease_delta).max(ease_floor).min(0.35);

    let new_sequence: i32 = if new_tier == 0 {
        old_sequence
    } else {
        let raw = 2f64.powi(new_tier - 1) * (1.0 + new_ease);
        let base = raw.round() as i32;
        // Scatter same-day gradings a little so cards stop advancing in tandem but stay
        // within the tier
        let span = (raw * 0.15).round() as i32;
        let jitter = if span > 0 {
            let r: i64 = tx.query_row("SELECT random()", [], |row| row.get(0))?;
            (r.rem_euclid(2 * span as i64 + 1)) as i32 - span
        } else {
            0
        };
        (base + jitter).max(1)
    };

    let is_due = new_sequence <= 0;

    let is_new = old_tier == 0 && new_tier > 0;
    // Pass or fail follows the grade, since the tier clamps at 1 and 10
    let is_promote = old_tier > 0 && tier_delta > 0;
    let is_demote = old_tier > 0 && tier_delta < 0;

    let today = get_date(&tx)?;
    // A demote puts the card in cram and any other grade clears it
    tx.execute(
        r#"
        UPDATE card
        SET tier = ?1, ease = ?2, sequence = ?3,
            is_due = ?4,
            is_cram = ?5,
            last_seen = ?7
        WHERE id = ?6
        "#,
        rusqlite::params![
            new_tier,
            new_ease,
            new_sequence,
            is_due,
            is_demote,
            item_id,
            today
        ],
    )?;
    // Rows predating the new-card renumbering store One More Time and Got It as grades 1 and
    // 2, so any per-grade read of new-card history must handle both
    tx.execute(
        "INSERT INTO card_grade_log (card_id, grade, graded_at, old_tier, new_tier) VALUES (?1, ?2, ?3, ?4, ?5)",
        rusqlite::params![item_id, grade, today, old_tier, new_tier],
    )?;
    undo.log_id = Some(tx.last_insert_rowid());

    let line_before = today_stat_line(group_id, &today, &tx)?;
    undo.stat_id = write_group_stat(group_id, is_promote, is_demote, is_new, &tx)?;
    undo.opened_stat = undo.stat_id.is_some() && line_before.is_none();
    (undo.promoted, undo.demoted, undo.learned) = (is_promote, is_demote, is_new);
    tx.commit()?;
    Ok(undo)
}

/// Open today's line for a deck in its plan, None outside a plan
pub fn open_stat_line(group_id: i64, conn: &Connection) -> Result<Option<i64>> {
    let plan_id: Option<i64> = conn.query_row(
        r#"SELECT plan_id FROM "group" WHERE id = ?1"#,
        [group_id],
        |r| r.get(0),
    )?;
    let Some(plan_id) = plan_id else {
        return Ok(None);
    };
    let today = get_date(conn)?;

    let existing: Option<i64> = conn
        .query_row(
            "SELECT id FROM group_stats
             WHERE group_id = ?1 AND plan_id = ?2 AND date = ?3",
            rusqlite::params![group_id, plan_id, &today],
            |r| r.get(0),
        )
        .optional()?;

    if let Some(id) = existing {
        return Ok(Some(id));
    }

    // The day's first line takes over any time logged before a card was rated
    conn.execute(
        r#"
        INSERT INTO group_stats (group_id, origin_group_id, plan_id, plan_name, group_name, date, time_spent_minutes)
        SELECT g.id, g.id, p.id, p.name, g.name, ?3,
               COALESCE((SELECT pending_minutes FROM scheduler WHERE group_id = ?1 AND pending_date = ?3), 0)
        FROM "group" g, plan p
        WHERE g.id = ?1 AND p.id = ?2
        "#,
        rusqlite::params![group_id, plan_id, &today],
    )?;
    let line = conn.last_insert_rowid();
    clear_pending_time(group_id, conn)?;

    Ok(Some(line))
}

fn clear_pending_time(group_id: i64, conn: &Connection) -> Result<()> {
    conn.execute(
        "UPDATE scheduler SET pending_minutes = 0, pending_date = NULL WHERE group_id = ?1",
        [group_id],
    )?;
    Ok(())
}

/// Today's line for a deck if a rating has opened one, never creating it
fn today_stat_line(group_id: i64, today: &str, conn: &Connection) -> Result<Option<i64>> {
    conn.query_row(
        r#"SELECT s.id FROM group_stats s JOIN "group" g ON g.id = s.group_id
           WHERE s.group_id = ?1 AND s.plan_id = g.plan_id AND s.date = ?2"#,
        rusqlite::params![group_id, today],
        |r| r.get(0),
    )
    .optional()
}

fn write_group_stat(
    group_id: i64,
    is_promote: bool,
    is_demote: bool,
    is_new_review: bool,
    conn: &Connection,
) -> Result<Option<i64>> {
    // One More Time isn't a real rating, so it opens no line and the day's time keeps waiting
    if !(is_promote || is_demote || is_new_review) {
        return Ok(None);
    }
    let Some(line) = open_stat_line(group_id, conn)? else {
        return Ok(None);
    };

    conn.execute(
        "UPDATE group_stats
         SET num_promote = num_promote + ?2,
             num_demote = num_demote + ?3,
             num_new = num_new + ?4,
             retention_rate = CASE WHEN num_promote + ?2 + num_demote + ?3 > 0
                 THEN CAST(num_promote + ?2 AS REAL) / (num_promote + ?2 + num_demote + ?3)
                 ELSE 0.0 END
         WHERE id = ?1",
        rusqlite::params![line, is_promote as i32, is_demote as i32, is_new_review as i32],
    )?;
    Ok(Some(line))
}

/// Time recorded against a live deck today in its current plan, so the study session timer can pick up
/// where the day left off when the deck is reopened
pub fn get_group_time_today(group_id: i64, conn: &Connection) -> Result<f64> {
    let today = get_date(conn)?;
    conn.query_row(
        r#"SELECT COALESCE((SELECT SUM(time_spent_minutes) FROM group_stats WHERE group_id = ?1 AND date = ?2
                                AND plan_id = (SELECT plan_id FROM "group" WHERE id = ?1)), 0.0)
              + COALESCE((SELECT pending_minutes FROM scheduler WHERE group_id = ?1 AND pending_date = ?2), 0.0)"#,
        rusqlite::params![group_id, &today],
        |r| r.get(0),
    )
}

/// Time before the day's first rating waits on the scheduler, so no stat line exists until a card is graded
pub fn add_group_time(group_id: i64, minutes: f64, conn: &Connection) -> Result<()> {
    if !in_plan(group_id, conn) {
        return Ok(());
    }
    let today = get_date(conn)?;
    if let Some(line) = today_stat_line(group_id, &today, conn)? {
        conn.execute(
            "UPDATE group_stats SET time_spent_minutes = time_spent_minutes + ?2 WHERE id = ?1",
            rusqlite::params![line, minutes],
        )?;
    } else {
        conn.execute(
            "UPDATE scheduler
             SET pending_minutes = CASE WHEN pending_date = ?2 THEN pending_minutes ELSE 0 END + ?3,
                 pending_date = ?2
             WHERE group_id = ?1",
            rusqlite::params![group_id, &today, minutes],
        )?;
    }
    Ok(())
}

/// Soft-reset one card to a fresh tier 1 review, wiping its grade history so it is no longer a
/// leech and its individual retention resets, while the deck's daily stats are left untouched.
/// Tier 1 not 0 keeps it out of the new pile, so the next grade counts as a review not a new
/// card, and sequence 0 lets it fill an open review slot right away.
pub fn reset_card(card_id: i64, conn: &Connection) -> Result<Card> {
    reset_many(&[card_id], conn)?;
    crate::crud::read::get_card(card_id, conn)
}

pub fn clamp_group(group_id: i64, conn: &Connection) -> Result<()> {
    // A benched deck stays frozen
    if !in_plan(group_id, conn) {
        return Ok(());
    }
    let (max_new, max_review) = maxes(group_id, conn)?;
    let (studied_new, studied_review) = get_studied(group_id, conn)?;
    set_group(group_id, max_new - studied_new, max_review - studied_review, conn)
}

/// Moves every unpaused card a day closer, then tops up to the max ignoring studied, never cutting
pub fn advance_group(group_id: i64, conn: &Connection) -> Result<()> {
    if !in_plan(group_id, conn) {
        return Ok(());
    }
    step_sequences(group_id, conn)?;
    let (max_new, max_review) = maxes(group_id, conn)?;
    fill_track(conn, group_id, NEW, max_new)?;
    fill_track(conn, group_id, REVIEW, max_review)
}

pub fn max_clamp_group(group_id: i64, conn: &Connection) -> Result<()> {
    // A benched deck stays frozen
    if !in_plan(group_id, conn) {
        return Ok(());
    }
    let (max_new, max_review) = maxes(group_id, conn)?;
    set_group(group_id, max_new, max_review, conn)
}

/// Below PRIORITY_CEIL the daily tick can't reach, and an empty range anchors at
/// PRIORITY_ANCHOR with marks growing downward and priorities upward
const PRIORITY_CEIL: i64 = -50_000;
const PRIORITY_ANCHOR: i64 = -1_000_000;

/// The lowest and highest sequence among a group's priority-range cards, None if empty, and
/// per-group since order is only compared within a group
fn priority_bound(group_id: i64, agg: &str, conn: &Connection) -> Result<Option<i64>> {
    conn.query_row(
        &format!("SELECT {agg}(sequence) FROM card WHERE group_id = ?1 AND sequence < ?2"),
        rusqlite::params![group_id, PRIORITY_CEIL],
        |row| row.get(0),
    )
}

pub fn prioritize_card(card_id: i64, conn: &Connection) -> Result<()> {
    let (group_id, sequence): (i64, i64) = conn.query_row(
        "SELECT group_id, sequence FROM card WHERE id = ?1",
        [card_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;

    // Already queued, re-stamping past the highest would demote it to the back
    if sequence >= PRIORITY_CEIL {
        let next = match priority_bound(group_id, "MAX", conn)? {
            Some(max) => max + 1,
            None => PRIORITY_ANCHOR,
        };
        conn.execute(
            "UPDATE card SET sequence = ?1 WHERE id = ?2",
            rusqlite::params![next, card_id],
        )?;
    }

    // A queue jump not a forced due, only fills if the quota has a free slot
    if !in_plan(group_id, conn) {
        return Ok(());
    }
    fill_group(group_id, conn)
}

/// The streak, whether today was studied, and the longest run for a plan, where a day counts
/// with any todo_stats row or graded group_stats row
pub fn get_plan_streak(plan_id: i64, conn: &Connection) -> Result<(i64, bool, i64)> {
    use std::collections::HashSet;

    let today = get_date(conn)?;

    let stored_longest: i64 = conn
        .query_row("SELECT longest_streak FROM plan WHERE id = ?1", [plan_id], |r| r.get(0))
        .optional()?
        .unwrap_or(0);

    let active: HashSet<String> = {
        let mut set = HashSet::new();
        conn.prepare(
            r#"
            SELECT DISTINCT date FROM group_stats
            WHERE plan_id = ?1
              AND (num_new > 0 OR num_promote > 0 OR num_demote > 0)
            UNION
            SELECT DISTINCT date FROM todo_stats WHERE plan_id = ?1
            "#,
        )?
        .query_map([plan_id], |row| row.get::<_, String>(0))?
        .filter_map(|r| r.ok())
        .for_each(|d| {
            set.insert(d);
        });
        set
    };

    let studied_today = active.contains(&today);

    let today_date = chrono::NaiveDate::parse_from_str(&today, "%Y-%m-%d")
        .map_err(|e| rusqlite::Error::InvalidParameterName(e.to_string()))?;

    let mut d = if studied_today {
        today_date
    } else {
        match today_date.pred_opt() {
            Some(prev) => prev,
            None => return Ok((0, false, stored_longest)),
        }
    };

    let mut streak = 0i64;
    loop {
        if active.contains(&d.to_string()) {
            streak += 1;
            match d.pred_opt() {
                Some(prev) => d = prev,
                None => break,
            }
        } else {
            break;
        }
    }

    // Recompute the longest run from the active days so unstudying pulls an inflated record down
    let mut longest = 0i64;
    for day in &active {
        let Ok(nd) = chrono::NaiveDate::parse_from_str(day, "%Y-%m-%d") else { continue };
        let prev_studied = nd.pred_opt().is_some_and(|p| active.contains(&p.to_string()));
        if prev_studied {
            continue;
        }
        let mut run = 0i64;
        let mut cur = Some(nd);
        while let Some(c) = cur {
            if !active.contains(&c.to_string()) {
                break;
            }
            run += 1;
            cur = c.succ_opt();
        }
        longest = longest.max(run);
    }

    if longest != stored_longest {
        conn.execute(
            "UPDATE plan SET longest_streak = ?1 WHERE id = ?2",
            rusqlite::params![longest, plan_id],
        )?;
    }

    Ok((streak, studied_today, longest))
}

pub fn mark_for_review(card_id: i64, conn: &Connection) -> Result<()> {
    let (group_id, is_due): (i64, bool) = conn.query_row(
        "SELECT group_id, is_due FROM card WHERE id = ?1",
        [card_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    require_in_plan(group_id, conn)?;

    // The newest mark lands ahead of everything queued, re-stamped even when already due so
    // a trim cuts it last
    let next = match priority_bound(group_id, "MIN", conn)? {
        Some(min) => min - 1,
        None => PRIORITY_ANCHOR,
    };

    if is_due {
        conn.execute(
            "UPDATE card SET sequence = ?1 WHERE id = ?2",
            rusqlite::params![next, card_id],
        )?;
    } else {
        conn.execute(
            "UPDATE card SET sequence = ?1, is_due = TRUE, is_paused = FALSE WHERE id = ?2",
            rusqlite::params![next, card_id],
        )?;
    }

    Ok(())
}

/// Out of a plan nothing is due, so a deck there can't have cards marked due
fn require_in_plan(group_id: i64, conn: &Connection) -> Result<()> {
    if !in_plan(group_id, conn) {
        return Err(rusqlite::Error::InvalidParameterName("this deck isn't in a plan".into()));
    }
    Ok(())
}

fn by_group(ids: &[i64], conn: &Connection) -> Result<Vec<(i64, Vec<(i64, i64, bool)>)>> {
    let mut stmt = conn.prepare_cached("SELECT group_id, sequence, is_due FROM card WHERE id = ?1")?;
    let mut groups: Vec<(i64, Vec<(i64, i64, bool)>)> = Vec::new();
    for &id in ids {
        let (group_id, sequence, is_due): (i64, i64, bool) =
            stmt.query_row([id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        match groups.iter_mut().find(|(g, _)| *g == group_id) {
            Some((_, cards)) => cards.push((id, sequence, is_due)),
            None => groups.push((group_id, vec![(id, sequence, is_due)])),
        }
    }
    Ok(groups)
}

pub fn mark_many_for_review(ids: &[i64], conn: &Connection) -> Result<()> {
    let mut stamp_due = conn.prepare_cached("UPDATE card SET sequence = ?1 WHERE id = ?2")?;
    let mut stamp_new = conn.prepare_cached(
        "UPDATE card SET sequence = ?1, is_due = TRUE, is_paused = FALSE WHERE id = ?2",
    )?;
    let groups = by_group(ids, conn)?;
    for (group_id, _) in &groups {
        require_in_plan(*group_id, conn)?;
    }
    for (group_id, cards) in groups {
        let top = match priority_bound(group_id, "MIN", conn)? {
            Some(min) => min - 1,
            None => PRIORITY_ANCHOR,
        };
        let count = cards.len() as i64;
        for (i, (id, _, is_due)) in cards.into_iter().enumerate() {
            let next = top - (count - 1 - i as i64);
            if is_due {
                stamp_due.execute(rusqlite::params![next, id])?;
            } else {
                stamp_new.execute(rusqlite::params![next, id])?;
            }
        }
    }
    Ok(())
}

pub fn prioritize_many(ids: &[i64], conn: &Connection) -> Result<()> {
    let mut stamp = conn.prepare_cached("UPDATE card SET sequence = ?1 WHERE id = ?2")?;
    for (group_id, cards) in by_group(ids, conn)? {
        let mut next = match priority_bound(group_id, "MAX", conn)? {
            Some(max) => max + 1,
            None => PRIORITY_ANCHOR,
        };
        for (id, sequence, _) in cards {
            if sequence >= PRIORITY_CEIL {
                stamp.execute(rusqlite::params![next, id])?;
                next += 1;
            }
        }
        if in_plan(group_id, conn) {
            fill_group(group_id, conn)?;
        }
    }
    Ok(())
}

pub fn set_many_paused(ids: &[i64], paused: bool, conn: &Connection) -> Result<()> {
    let mut stamp = conn.prepare_cached(if paused {
        "UPDATE card SET is_paused = TRUE, is_due = FALSE WHERE id = ?1 AND is_paused = FALSE"
    } else {
        "UPDATE card SET is_paused = FALSE WHERE id = ?1 AND is_paused = TRUE"
    })?;
    for (group_id, cards) in by_group(ids, conn)? {
        let mut refill = false;
        for (id, _, was_due) in cards {
            let changed = stamp.execute([id])? > 0;
            refill |= changed && (!paused || was_due);
        }
        if refill && in_plan(group_id, conn) {
            fill_group(group_id, conn)?;
        }
    }
    Ok(())
}

pub fn reset_many(ids: &[i64], conn: &Connection) -> Result<()> {
    let mut reset = conn.prepare_cached(
        "UPDATE card SET tier = 1, ease = 0.0, sequence = 0,
            is_due = FALSE, is_cram = FALSE
         WHERE id = ?1",
    )?;
    for (group_id, cards) in by_group(ids, conn)? {
        for (id, _, _) in cards {
            reset.execute([id])?;
        }
        if in_plan(group_id, conn) {
            fill_group(group_id, conn)?;
        }
    }
    // One delete per chunk keeps the IN list under SQLite's limits
    for chunk in ids.chunks(500) {
        let list = chunk.iter().map(i64::to_string).collect::<Vec<_>>().join(",");
        conn.execute(&format!("DELETE FROM card_grade_log WHERE card_id IN ({list})"), [])?;
    }
    Ok(())
}

#[cfg(test)]
mod bulk_tests {
    use super::*;

    fn setup(cards: i64) -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn, &std::path::PathBuf::from("/tmp/toast-bulk-test")).unwrap();
        conn.execute("INSERT INTO plan (id, name) VALUES (1, 'p')", []).unwrap();
        conn.execute("INSERT INTO app_date (id, date) VALUES (0, '2026-07-30')", []).unwrap();
        conn.execute(r#"INSERT INTO "group" (id, plan_id, name, group_type) VALUES (1, 1, 'd', 'deck')"#, []).unwrap();
        conn.execute(
            "INSERT INTO scheduler (group_id, max_new, max_review, can_overflow) VALUES (1, 20, 50, FALSE)",
            [],
        )
        .unwrap();
        for id in 1..=cards {
            let (tier, sequence) = match id % 5 {
                0 => (0, 0),
                1 => (2, 3),
                2 => (1, -1_000_000 + id),
                3 => (3, -1),
                _ => (1, 7),
            };
            conn.execute(
                "INSERT INTO card (id, group_id, front, back, tier, sequence) VALUES (?1, 1, 'f', 'b', ?2, ?3)",
                rusqlite::params![id, tier, sequence],
            )
            .unwrap();
        }
        fill_group(1, &conn).unwrap();
        conn
    }

    fn tracks(conn: &Connection) -> (i64, i64) {
        (due_in(conn, 1, NEW).unwrap(), due_in(conn, 1, REVIEW).unwrap())
    }

    fn settings(max_new: i32, max_review: i32, can_overflow: bool) -> Scheduler {
        Scheduler { group_id: 1, max_new, max_review, can_overflow, is_skipped: false, skip_from: None, skip_until: None }
    }

    #[test]
    fn turning_overflow_off_lands_on_the_max_minus_studied() {
        let mut conn = setup(100);
        conn.execute("UPDATE scheduler SET max_new = 5, max_review = 10, can_overflow = TRUE", []).unwrap();
        conn.execute("UPDATE card SET is_due = TRUE", []).unwrap();
        assert_eq!(tracks(&conn), (20, 80));
        let new_card: i64 = conn.query_row("SELECT id FROM card WHERE tier = 0 LIMIT 1", [], |r| r.get(0)).unwrap();
        grade_item(new_card, 5, &mut conn).unwrap();

        // Saving with overflow still on leaves the extra cards alone
        update_scheduler(settings(5, 10, true), &conn).unwrap();
        assert_eq!(tracks(&conn), (19, 80));

        let preview = preview_scheduler(settings(5, 10, false), &conn).unwrap();
        assert_eq!(preview, ((19, 80), (4, 10)));
        assert_eq!(tracks(&conn), (19, 80), "a preview changes nothing");
        let still_on: bool = conn.query_row("SELECT can_overflow FROM scheduler WHERE group_id = 1", [], |r| r.get(0)).unwrap();
        assert!(still_on);

        update_scheduler(settings(5, 10, false), &conn).unwrap();
        assert_eq!(tracks(&conn), (4, 10));
    }

    #[test]
    fn one_more_time_waits_for_a_real_rating() {
        let mut conn = setup(10);
        let lines = |conn: &Connection| -> Vec<(i64, f64)> {
            conn.prepare("SELECT num_new, time_spent_minutes FROM group_stats").unwrap()
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().map(|r| r.unwrap()).collect()
        };
        add_group_time(1, 3.0, &conn).unwrap();
        grade_item(5, 4, &mut conn).unwrap();
        add_group_time(1, 2.0, &conn).unwrap();
        assert!(lines(&conn).is_empty(), "no Stats line yet");
        assert_eq!(get_plan_streak(1, &conn).unwrap(), (0, false, 0));
        assert_eq!(get_group_time_today(1, &conn).unwrap(), 5.0);

        grade_item(5, 5, &mut conn).unwrap();
        assert_eq!(lines(&conn), [(1, 5.0)], "the first Got It brings the waiting time along");
        assert_eq!(get_plan_streak(1, &conn).unwrap().0, 1);
        assert_eq!(get_group_time_today(1, &conn).unwrap(), 5.0);
    }

    fn snapshot(conn: &Connection) -> Vec<(i64, i64, bool, bool)> {
        conn.prepare("SELECT id, sequence, is_due, is_paused FROM card ORDER BY id")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .unwrap()
            .map(|r| r.unwrap())
            .collect()
    }

    fn picked(cards: i64) -> Vec<i64> {
        (1..=cards).map(|i| (i * 37) % cards + 1).collect()
    }

    #[test]
    fn mark_many_matches_one_at_a_time() {
        let (one, many) = (setup(400), setup(400));
        let ids = picked(400);
        ids.iter().rev().for_each(|&id| mark_for_review(id, &one).unwrap());
        mark_many_for_review(&ids, &many).unwrap();
        assert_eq!(snapshot(&one), snapshot(&many));
    }

    #[test]
    fn prioritize_many_matches_one_at_a_time() {
        let (one, many) = (setup(400), setup(400));
        let ids = picked(400);
        ids.iter().for_each(|&id| prioritize_card(id, &one).unwrap());
        prioritize_many(&ids, &many).unwrap();
        assert_eq!(snapshot(&one), snapshot(&many));
    }

    fn pause_all(conn: &Connection, ids: &[i64], paused: bool) {
        ids.iter().for_each(|&id| crate::crud::update::set_card_paused(id, paused, conn).unwrap());
    }

    #[test]
    fn pause_many_matches_one_at_a_time() {
        let (one, many) = (setup(400), setup(400));
        let ids: Vec<i64> = picked(400).into_iter().take(250).collect();
        pause_all(&one, &ids, true);
        set_many_paused(&ids, true, &many).unwrap();
        assert_eq!(snapshot(&one), snapshot(&many));
    }

    #[test]
    fn unpause_many_matches_one_at_a_time() {
        let (one, many) = (setup(400), setup(400));
        let ids: Vec<i64> = picked(400).into_iter().take(250).collect();
        pause_all(&one, &ids, true);
        pause_all(&many, &ids, true);
        pause_all(&one, &ids, false);
        set_many_paused(&ids, false, &many).unwrap();
        assert_eq!(snapshot(&one), snapshot(&many));
    }

    #[test]
    fn reset_many_matches_one_at_a_time() {
        let (one, many) = (setup(400), setup(400));
        let ids: Vec<i64> = picked(400).into_iter().filter(|id| id % 5 != 0).take(200).collect();
        ids.iter().for_each(|&id| { reset_card(id, &one).unwrap(); });
        reset_many(&ids, &many).unwrap();
        assert_eq!(snapshot(&one), snapshot(&many));
    }

    #[test]
    fn delete_many_matches_one_at_a_time() {
        let (one, many) = (setup(400), setup(400));
        let dir = std::path::PathBuf::from("/tmp/toast-bulk-test");
        let ids: Vec<i64> = picked(400).into_iter().take(250).collect();
        ids.iter().for_each(|&id| crate::crud::delete::delete_card(id, &one, &dir).unwrap());
        crate::crud::delete::delete_cards(&ids, &many).unwrap();
        assert_eq!(snapshot(&one), snapshot(&many));
    }
}

#[cfg(test)]
mod streak_tests {
    use super::*;

    const TODAY: &str = "2026-07-30";

    fn setup() -> Connection {
        let tmp = tempfile::tempdir().unwrap();
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn, tmp.path()).unwrap();
        conn.execute("INSERT INTO plan (id, name) VALUES (1, 'p')", []).unwrap();
        conn.execute(r#"INSERT INTO "group" (id, plan_id, name, group_type) VALUES (1, 1, 'd', 'deck')"#, []).unwrap();
        conn.execute("INSERT INTO app_date (id, date) VALUES (0, ?1)", [TODAY]).unwrap();
        conn
    }

    fn studied(conn: &Connection, date: &str) {
        conn.execute(
            "INSERT INTO group_stats (group_id, plan_id, group_name, date, num_new) VALUES (1, 1, 'd', ?1, 1)",
            [date],
        )
        .unwrap();
    }

    fn unstudy(conn: &Connection, date: &str) {
        conn.execute("DELETE FROM group_stats WHERE date = ?1", [date]).unwrap();
    }

    fn stored_longest(conn: &Connection) -> i64 {
        conn.query_row("SELECT longest_streak FROM plan WHERE id = 1", [], |r| r.get(0)).unwrap()
    }

    // A real earlier run of 3 outlives unstudying today, since its days are still on record
    #[test]
    fn longest_keeps_a_real_earlier_run() {
        let conn = setup();
        studied(&conn, "2026-01-01");
        studied(&conn, "2026-01-02");
        studied(&conn, "2026-01-03");
        studied(&conn, "2026-07-29");
        studied(&conn, TODAY);

        let (streak, today, longest) = get_plan_streak(1, &conn).unwrap();
        assert_eq!((streak, today, longest), (2, true, 3));

        unstudy(&conn, TODAY);
        let (streak, today, longest) = get_plan_streak(1, &conn).unwrap();
        assert_eq!((streak, today, longest), (1, false, 3), "the January run still stands");
    }

    // A 3 that only existed because of today falls back to 2 once today is undone
    #[test]
    fn longest_drops_when_today_made_it() {
        let conn = setup();
        studied(&conn, "2026-07-28");
        studied(&conn, "2026-07-29");
        studied(&conn, TODAY);

        let (streak, _, longest) = get_plan_streak(1, &conn).unwrap();
        assert_eq!((streak, longest), (3, 3));
        assert_eq!(stored_longest(&conn), 3);

        unstudy(&conn, TODAY);
        let (streak, _, longest) = get_plan_streak(1, &conn).unwrap();
        assert_eq!((streak, longest), (2, 2), "the momentary 3 is squashed");
        assert_eq!(stored_longest(&conn), 2, "the cache is reconciled down");
    }

    // The record is the longest run across gaps, not the most recent one
    #[test]
    fn longest_is_the_max_run_across_gaps() {
        let conn = setup();
        studied(&conn, "2026-03-01");
        studied(&conn, "2026-03-02");
        studied(&conn, "2026-03-03");
        studied(&conn, "2026-03-04");
        studied(&conn, "2026-06-10");
        studied(&conn, "2026-06-11");

        let (streak, today, longest) = get_plan_streak(1, &conn).unwrap();
        assert_eq!((streak, today, longest), (0, false, 4));
    }
}

#[cfg(test)]
mod decouple_tests {
    use super::*;
    use crate::crud::create::{add_group_to_plan, create_deck};
    use crate::crud::delete::remove_group_from_plan;
    use crate::crud::models::NewScheduler;

    const D1: &str = "2026-07-30";
    const D2: &str = "2026-07-31";

    fn setup() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn, &std::path::PathBuf::from("/tmp/toast-decouple-test")).unwrap();
        conn.execute("INSERT INTO plan (id, name) VALUES (1, 'p')", []).unwrap();
        conn.execute("INSERT INTO app_date (id, date) VALUES (0, ?1)", [D1]).unwrap();
        conn
    }

    fn sched(group: i64) -> NewScheduler {
        NewScheduler { group_id: group, max_new: 5, max_review: 5, can_overflow: false }
    }

    fn add_card(conn: &Connection, id: i64, group: i64, tier: i32, sequence: i32, is_due: bool) {
        conn.execute(
            "INSERT INTO card (id, group_id, front, back, tier, ease, sequence, is_due)
             VALUES (?1, ?2, 'f', 'b', ?3, 0.0, ?4, ?5)",
            rusqlite::params![id, group, tier, sequence, is_due],
        )
        .unwrap();
    }

    fn studied_new(conn: &Connection, group: i64) -> i64 {
        get_studied(group, conn).unwrap().0
    }
    fn set_studied(conn: &Connection, group: i64, plan: i64, new: i64, review: i64) {
        conn.execute(
            "INSERT INTO group_stats (group_id, origin_group_id, plan_id, group_name, date, num_new, num_demote)
             VALUES (?1, ?1, ?2, 'd', (SELECT date FROM app_date WHERE id = 0), ?3, ?4)
             ON CONFLICT(group_id, plan_id, date) DO UPDATE SET num_new = ?3, num_promote = 0, num_demote = ?4",
            rusqlite::params![group, plan, new, review],
        ).unwrap();
    }
    fn due_ids(conn: &Connection, group: i64) -> Vec<i64> {
        conn.prepare("SELECT id FROM card WHERE group_id = ?1 AND is_due = TRUE ORDER BY id").unwrap()
            .query_map([group], |r| r.get(0)).unwrap().map(|r| r.unwrap()).collect()
    }
    fn reviews(max: i32, can_overflow: bool, group: i64) -> NewScheduler {
        NewScheduler { group_id: group, max_new: 0, max_review: max, can_overflow }
    }
    fn ease(conn: &Connection, card: i64) -> f64 {
        conn.query_row("SELECT ease FROM card WHERE id = ?1", [card], |r| r.get(0)).unwrap()
    }
    fn has_sched(conn: &Connection, group: i64) -> bool {
        conn.query_row("SELECT COUNT(*) FROM scheduler WHERE group_id = ?1", [group], |r| r.get::<_, i64>(0)).unwrap() > 0
    }
    fn seq(conn: &Connection, card: i64) -> i32 {
        conn.query_row("SELECT sequence FROM card WHERE id = ?1", [card], |r| r.get(0)).unwrap()
    }

    #[test]
    fn create_deck_makes_a_scheduler() {
        let conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        assert!(has_sched(&conn, d.id));
    }

    #[test]
    fn the_tick_freezes_a_benched_deck_but_advances_an_in_plan_one() {
        let mut conn = setup();
        let benched = create_deck("benched".into(), &conn).unwrap();
        add_card(&conn, 1, benched.id, 1, 5, false);
        let live = create_deck("live".into(), &conn).unwrap();
        add_card(&conn, 2, live.id, 1, 5, false);
        add_group_to_plan(live.id, 1, sched(live.id), &mut conn).unwrap();

        tick_all("2026-01-01", &conn).unwrap();

        assert_eq!(seq(&conn, 1), 5, "benched deck is frozen");
        assert_eq!(seq(&conn, 2), 4, "in-plan deck advances");
    }

    #[test]
    fn deleting_a_deck_drops_its_scheduler() {
        let conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        assert!(has_sched(&conn, d.id));
        conn.execute(r#"DELETE FROM "group" WHERE id = ?1"#, [d.id]).unwrap();
        assert!(!has_sched(&conn, d.id), "cascade removes the scheduler");
    }

    #[test]
    fn fill_takes_lowest_sequence_then_position_then_id() {
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        for id in 1..=5 { add_card(&conn, id, d.id, 1, 0, false); }
        add_card(&conn, 6, d.id, 1, -3, false);
        // A merged deck's zipper order runs against id order
        conn.execute("UPDATE card SET position = 6 - id WHERE id <= 5", []).unwrap();
        add_group_to_plan(d.id, 1, reviews(3, false, d.id), &mut conn).unwrap();
        assert_eq!(due_ids(&conn, d.id), vec![4, 5, 6], "most due first, then lowest position");
    }

    #[test]
    fn fill_orders_new_cards_by_sequence_then_id() {
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        add_card(&conn, 1, d.id, 0, 0, false);
        add_card(&conn, 2, d.id, 0, -2, false);
        add_card(&conn, 3, d.id, 0, -2, false);
        add_group_to_plan(d.id, 1, NewScheduler { group_id: d.id, max_new: 2, max_review: 0, can_overflow: false }, &mut conn).unwrap();
        assert_eq!(due_ids(&conn, d.id), vec![2, 3]);
    }

    #[test]
    fn overflow_off_tick_keeps_carried_cards_and_tops_up() {
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        for id in 1..=6 { add_card(&conn, id, d.id, 1, 0, false); }
        add_group_to_plan(d.id, 1, reviews(3, false, d.id), &mut conn).unwrap();
        assert_eq!(due_ids(&conn, d.id), vec![1, 2, 3]);
        // Card 1 was studied away, and a more overdue card 7 appears that is not due yet
        conn.execute("UPDATE card SET is_due = FALSE, sequence = 5 WHERE id = 1", []).unwrap();
        add_card(&conn, 7, d.id, 1, -10, false);

        tick_one(d.id, &conn).unwrap();
        assert_eq!(due_ids(&conn, d.id), vec![2, 3, 7], "carried cards stay, one slot tops up");
    }

    #[test]
    fn overflow_off_tick_never_swaps_or_cuts() {
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        for id in 1..=4 { add_card(&conn, id, d.id, 1, 0, false); }
        add_group_to_plan(d.id, 1, reviews(2, false, d.id), &mut conn).unwrap();
        // Over the max, with a more overdue card waiting
        conn.execute("UPDATE card SET is_due = TRUE WHERE id = 3", []).unwrap();
        add_card(&conn, 9, d.id, 1, -10, false);

        tick_one(d.id, &conn).unwrap();
        assert_eq!(due_ids(&conn, d.id), vec![1, 2, 3], "nothing unscheduled, nothing added");
    }

    #[test]
    fn overflow_tick_adds_a_fresh_round_on_top() {
        let conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        conn.execute(r#"UPDATE "group" SET plan_id = 1 WHERE id = ?1"#, [d.id]).unwrap();
        conn.execute("UPDATE scheduler SET max_new = 0, max_review = 2, can_overflow = TRUE WHERE group_id = ?1", [d.id]).unwrap();
        for id in 1..=6 {
            add_card(&conn, id, d.id, 1, 1, false);
        }
        conn.execute("UPDATE card SET is_due = TRUE, sequence = 0 WHERE id IN (1, 2, 3)", []).unwrap();

        tick_one(d.id, &conn).unwrap();

        assert_eq!(count_due_items(&d.id, &conn).unwrap().1, 5, "three carried plus a fresh round of two");
    }

    #[test]
    fn daily_tick_keeps_cram_and_resets_done() {
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        add_card(&conn, 1, d.id, 1, 3, false);
        add_group_to_plan(d.id, 1, sched(d.id), &mut conn).unwrap();
        conn.execute("UPDATE card SET is_cram = TRUE WHERE id = 1", []).unwrap();
        open_stat_line(d.id, &conn).unwrap();

        tick_one(d.id, &conn).unwrap();
        assert_eq!(count_due_items(&d.id, &conn).unwrap().2, 1, "cram carries over");
    }

    #[test]
    fn advance_steps_sequences_and_fills_to_max_leaving_stats_and_cram() {
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        for id in 1..=4 { add_card(&conn, id, d.id, 1, 1, false); }
        add_card(&conn, 5, d.id, 1, 5, false);
        add_card(&conn, 6, d.id, 1, 5, true);
        add_group_to_plan(d.id, 1, reviews(3, false, d.id), &mut conn).unwrap();
        set_studied(&conn, d.id, 1, 0, 2);
        conn.execute("UPDATE card SET is_cram = TRUE WHERE id = 5", []).unwrap();

        advance_group(d.id, &conn).unwrap();
        assert_eq!(seq(&conn, 1), 0);
        assert_eq!(due_ids(&conn, d.id), vec![1, 2, 6], "fills to the max, ignoring studied");
        assert_eq!(get_studied(d.id, &conn).unwrap(), (0, 2), "stats are untouched");
        assert_eq!(count_due_items(&d.id, &conn).unwrap().2, 1, "cram stays");
    }

    #[test]
    fn pausing_keeps_cram_and_clear_cram_drops_it() {
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        add_card(&conn, 1, d.id, 1, 3, false);
        add_card(&conn, 2, d.id, 1, 3, false);
        add_group_to_plan(d.id, 1, sched(d.id), &mut conn).unwrap();
        conn.execute("UPDATE card SET is_cram = TRUE", []).unwrap();
        open_stat_line(d.id, &conn).unwrap();

        on_pause_changed(1, d.id, true, false, &conn).unwrap();
        pause_all(d.id, &conn).unwrap();
        let cram: i64 = conn.query_row("SELECT COUNT(*) FROM card WHERE is_cram", [], |r| r.get(0)).unwrap();
        assert_eq!(cram, 2, "pausing keeps cram");
        unpause_all(d.id, &conn).unwrap();
        assert_eq!(count_due_items(&d.id, &conn).unwrap().2, 2, "cram counts again on unpause");

        clear_cram(d.id, &conn).unwrap();
        assert_eq!(count_due_items(&d.id, &conn).unwrap().2, 0);
    }

    #[test]
    fn locked_cram_counts_nothing_until_a_card_is_due_or_rated() {
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        add_card(&conn, 1, d.id, 1, 3, false);
        add_card(&conn, 2, d.id, 1, 3, false);
        add_group_to_plan(d.id, 1, sched(d.id), &mut conn).unwrap();
        conn.execute("UPDATE card SET is_due = FALSE, is_cram = (id = 1)", []).unwrap();
        assert_eq!(count_due_items(&d.id, &conn).unwrap(), (0, 0, 0), "cram alone is locked");
        assert!(grade_cram(1, false, &conn).is_err(), "locked cram can't be graded");

        mark_for_review(2, &conn).unwrap();
        assert_eq!(count_due_items(&d.id, &conn).unwrap(), (0, 1, 1), "a forced due card unlocks cram");
        conn.execute("UPDATE card SET is_due = FALSE WHERE id = 2", []).unwrap();
        assert_eq!(count_due_items(&d.id, &conn).unwrap(), (0, 0, 0), "and relocks it when it stops being due");

        open_stat_line(d.id, &conn).unwrap();
        assert_eq!(count_due_items(&d.id, &conn).unwrap(), (0, 0, 1), "a rating today opens it");
        grade_cram(1, false, &conn).unwrap();
    }

    #[test]
    fn mark_due_is_refused_outside_a_plan() {
        let conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        add_card(&conn, 1, d.id, 1, 3, false);
        assert!(mark_for_review(1, &conn).is_err());
        assert!(mark_many_for_review(&[1], &conn).is_err());
        assert!(!crate::crud::read::get_card(1, &conn).unwrap().is_due);
    }

    #[test]
    fn tier_ten_easy_holds_again_demotes_and_tier_five_fine_promotes() {
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        add_card(&conn, 1, d.id, 10, 0, false);
        add_card(&conn, 2, d.id, 10, 1, false);
        add_card(&conn, 3, d.id, 5, 2, false);
        add_group_to_plan(d.id, 1, sched(d.id), &mut conn).unwrap();
        let tier = |c: &Connection, id: i64| crate::crud::read::get_card(id, c).unwrap();
        grade_item(1, 3, &mut conn).unwrap();
        let easy = tier(&conn, 1);
        assert_eq!((easy.tier, easy.is_cram), (10, false));
        grade_item(2, 0, &mut conn).unwrap();
        assert!(tier(&conn, 2).tier < 10);
        grade_item(3, 2, &mut conn).unwrap();
        assert_eq!(tier(&conn, 3).tier, 6);
        let (p, dm): (i64, i64) = conn.query_row("SELECT num_promote, num_demote FROM group_stats", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!((p, dm), (2, 1));
    }

    #[test]
    fn tier_ten_pass_is_not_a_demote() {
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        add_card(&conn, 1, d.id, 10, 0, false);
        add_group_to_plan(d.id, 1, sched(d.id), &mut conn).unwrap();
        grade_item(1, 2, &mut conn).unwrap();
        let card = crate::crud::read::get_card(1, &conn).unwrap();
        assert!(!card.is_cram);
        let (p, dm): (i64, i64) = conn.query_row("SELECT num_promote, num_demote FROM group_stats", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!((p, dm), (1, 0));
    }

    #[test]
    fn resolving_cram_counts_done_once() {
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        add_card(&conn, 1, d.id, 1, 0, false);
        add_card(&conn, 2, d.id, 1, 0, false);
        add_group_to_plan(d.id, 1, sched(d.id), &mut conn).unwrap();
        conn.execute("UPDATE card SET is_cram = TRUE", []).unwrap();
        open_stat_line(d.id, &conn).unwrap();

        grade_cram(1, true, &conn).unwrap();
        grade_cram(1, false, &conn).unwrap();
        grade_cram(1, false, &conn).unwrap();
        assert_eq!(count_due_items(&d.id, &conn).unwrap().2, 1);
    }

    #[test]
    fn advance_never_cuts_below_what_is_due() {
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        for id in 1..=4 { add_card(&conn, id, d.id, 1, 0, false); }
        add_group_to_plan(d.id, 1, reviews(2, false, d.id), &mut conn).unwrap();
        conn.execute("UPDATE card SET is_due = TRUE", []).unwrap();

        advance_group(d.id, &conn).unwrap();
        assert_eq!(due_ids(&conn, d.id), vec![1, 2, 3, 4], "over the max, nothing is cut");
    }

    #[test]
    fn grades_count_toward_studied_per_track() {
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        add_card(&conn, 1, d.id, 0, 0, false);
        add_card(&conn, 2, d.id, 2, 0, false);
        add_card(&conn, 3, d.id, 0, 0, false);
        add_group_to_plan(d.id, 1, sched(d.id), &mut conn).unwrap();
        grade_item(1, 5, &mut conn).unwrap();
        grade_item(2, 3, &mut conn).unwrap();
        // One More Time keeps a new card new, so it counts on neither track
        grade_item(3, 4, &mut conn).unwrap();
        assert_eq!(get_studied(d.id, &conn).unwrap(), (1, 1));
    }

    /// Every column a rating can touch, for the whole database
    fn everything(conn: &Connection) -> Vec<String> {
        let mut out = Vec::new();
        for sql in [
            "SELECT id || '|' || tier || '|' || ease || '|' || sequence || '|' || is_due || '|' || is_cram || '|' || is_paused || '|' || COALESCE(last_seen, '-') FROM card ORDER BY id",
            "SELECT card_id || '|' || grade || '|' || graded_at || '|' || old_tier || '|' || new_tier FROM card_grade_log ORDER BY id",
            "SELECT group_id || '|' || plan_id || '|' || date || '|' || num_new || '|' || num_promote || '|' || num_demote || '|' || time_spent_minutes || '|' || retention_rate FROM group_stats ORDER BY id",
            "SELECT group_id || '|' || pending_minutes || '|' || COALESCE(pending_date, '-') || '|' || max_new || '|' || max_review FROM scheduler ORDER BY group_id",
        ] {
            let mut stmt = conn.prepare(sql).unwrap();
            out.extend(stmt.query_map([], |r| r.get::<_, String>(0)).unwrap().map(|r| r.unwrap()));
            out.push("--".into());
        }
        out
    }

    #[test]
    fn undo_takes_back_every_kind_of_rating() {
        for first_of_day in [true, false] {
            for (tier, grades) in [(0, vec![4u8, 5]), (3, vec![0, 1, 2, 3]), (1, vec![0, 3]), (10, vec![3])] {
                for grade in grades {
                    let mut conn = setup();
                    let d = create_deck("d".into(), &conn).unwrap();
                    add_card(&conn, 1, d.id, tier, 0, false);
                    add_card(&conn, 2, d.id, 2, 0, false);
                    add_group_to_plan(d.id, 1, sched(d.id), &mut conn).unwrap();
                    add_group_time(d.id, 1.5, &conn).unwrap();
                    if !first_of_day {
                        grade_item(2, 0, &mut conn).unwrap();
                    }
                    let before = everything(&conn);
                    let undo = grade_item(1, grade, &mut conn).unwrap();
                    assert_ne!(everything(&conn), before);
                    undo_rating(&undo, &mut conn).unwrap();
                    assert_eq!(everything(&conn), before, "tier {tier} grade {grade} first {first_of_day}");
                    assert!(undo_rating(&undo, &mut conn).is_err(), "a rating is taken back once");
                    assert_eq!(everything(&conn), before);
                }
            }
        }
    }

    #[test]
    fn undo_keeps_time_studied_since_the_rating_and_locks_cram_again() {
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        add_card(&conn, 1, d.id, 2, 0, false);
        add_group_to_plan(d.id, 1, sched(d.id), &mut conn).unwrap();
        add_group_time(d.id, 1.0, &conn).unwrap();
        let undo = grade_item(1, 0, &mut conn).unwrap();
        add_group_time(d.id, 0.5, &conn).unwrap();
        assert!(cram_open(d.id, &conn).unwrap());
        undo_rating(&undo, &mut conn).unwrap();
        assert!(!cram_open(d.id, &conn).unwrap());
        assert_eq!(get_group_time_today(d.id, &conn).unwrap(), 1.5);
        grade_item(1, 3, &mut conn).unwrap();
        assert_eq!(get_group_time_today(d.id, &conn).unwrap(), 1.5);
        assert_eq!(get_studied(d.id, &conn).unwrap(), (0, 1));
    }

    #[test]
    fn undo_takes_back_a_swap_and_then_the_rating_before_it() {
        use crate::crud::update::{swap_card, undo_swap};
        for (can_overflow, spare) in [(false, true), (true, true), (false, false)] {
            let mut conn = setup();
            let d = create_deck("d".into(), &conn).unwrap();
            for id in 1..=3 {
                add_card(&conn, id, d.id, 2, 0, false);
            }
            let maxes = NewScheduler { max_review: 3, can_overflow, ..sched(d.id) };
            add_group_to_plan(d.id, 1, maxes, &mut conn).unwrap();
            add_group_time(d.id, 1.0, &conn).unwrap();
            if spare {
                add_card(&conn, 4, d.id, 2, 0, false);
                add_card(&conn, 5, d.id, 2, 0, false);
            }
            let start = everything(&conn);
            let rating = grade_item(1, 3, &mut conn).unwrap();
            let rated = everything(&conn);
            let first = swap_card(2, &mut conn).unwrap();
            // The study screen holds it as JSON until it is sent back
            let json = serde_json::to_value(&first).unwrap();
            assert_eq!(json["pulled"].as_array().unwrap().is_empty(), !spare);
            let first: crate::crud::models::SwapUndo = serde_json::from_value(json).unwrap();
            assert_eq!(first.pulled.is_empty(), !spare, "overflow {can_overflow}");
            let swapped = everything(&conn);
            let second = swap_card(3, &mut conn).unwrap();
            undo_swap(&second, &mut conn).unwrap();
            assert_eq!(everything(&conn), swapped);
            undo_swap(&first, &mut conn).unwrap();
            assert_eq!(everything(&conn), rated, "overflow {can_overflow} spare {spare}");
            assert!(undo_swap(&first, &mut conn).is_err(), "a swap is taken back once");
            undo_rating(&rating, &mut conn).unwrap();
            assert_eq!(everything(&conn), start);

            let late = swap_card(2, &mut conn).unwrap();
            let held = everything(&conn);
            conn.execute("UPDATE app_date SET date = '2099-01-01'", []).unwrap();
            assert!(undo_swap(&late, &mut conn).is_err());
            assert_eq!(everything(&conn), held);
        }
    }

    #[test]
    fn undo_puts_a_cleared_cram_card_back_and_refuses_after_the_day_turns() {
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        add_card(&conn, 1, d.id, 2, 0, false);
        add_group_to_plan(d.id, 1, sched(d.id), &mut conn).unwrap();
        let first = grade_item(1, 0, &mut conn).unwrap();
        let before = everything(&conn);
        for keep in [true, false] {
            let undo = grade_cram(1, keep, &conn).unwrap();
            undo_rating(&undo, &mut conn).unwrap();
            assert_eq!(everything(&conn), before);
        }
        conn.execute("UPDATE app_date SET date = '2099-01-01'", []).unwrap();
        assert!(undo_rating(&first, &mut conn).is_err());
        assert_eq!(everything(&conn), before);
    }

    #[test]
    fn removal_clears_due_but_keeps_cram() {
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        add_card(&conn, 1, d.id, 1, 0, false);
        add_card(&conn, 2, d.id, 1, 0, false);
        add_group_to_plan(d.id, 1, sched(d.id), &mut conn).unwrap();
        conn.execute("UPDATE card SET is_cram = TRUE WHERE id = 2", []).unwrap();
        let before = seq(&conn, 1);

        remove_group_from_plan(d.id, &mut conn).unwrap();

        let due: i64 = conn.query_row(
            "SELECT COUNT(*) FROM card WHERE group_id = ?1 AND is_due", [d.id], |r| r.get(0)).unwrap();
        assert_eq!(due, 0);
        let cram: bool = conn.query_row("SELECT is_cram FROM card WHERE id = 2", [], |r| r.get(0)).unwrap();
        assert!(cram, "removal keeps cram");
        assert_eq!(seq(&conn, 1), before, "sequences freeze");
        assert!(has_sched(&conn, d.id), "the scheduler is kept");
    }

    #[test]
    fn same_day_readd_to_the_same_plan_fills_to_max_minus_studied() {
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        for id in 1..=6 { add_card(&conn, id, d.id, 1, 0, false); }
        add_group_to_plan(d.id, 1, reviews(5, false, d.id), &mut conn).unwrap();
        set_studied(&conn, d.id, 1, 0, 2);
        remove_group_from_plan(d.id, &mut conn).unwrap();

        add_group_to_plan(d.id, 1, reviews(5, false, d.id), &mut conn).unwrap();
        assert_eq!(get_studied(d.id, &conn).unwrap(), (0, 2), "the count is kept");
        assert_eq!(due_ids(&conn, d.id), vec![1, 2, 3]);
    }

    #[test]
    fn studied_is_remembered_per_plan() {
        let mut conn = setup();
        conn.execute("INSERT INTO plan (id, name) VALUES (2, 'q')", []).unwrap();
        let d = create_deck("d".into(), &conn).unwrap();
        for id in 1..=6 { add_card(&conn, id, d.id, 1, 0, false); }
        add_group_to_plan(d.id, 1, reviews(5, false, d.id), &mut conn).unwrap();
        set_studied(&conn, d.id, 1, 0, 2);
        remove_group_from_plan(d.id, &mut conn).unwrap();

        add_group_to_plan(d.id, 2, reviews(5, false, d.id), &mut conn).unwrap();
        assert_eq!(get_studied(d.id, &conn).unwrap(), (0, 0), "a new plan starts at 0");
        assert_eq!(due_ids(&conn, d.id).len(), 5);
        remove_group_from_plan(d.id, &mut conn).unwrap();

        add_group_to_plan(d.id, 1, reviews(5, false, d.id), &mut conn).unwrap();
        assert_eq!(get_studied(d.id, &conn).unwrap(), (0, 2), "the first plan keeps its count");
        assert_eq!(due_ids(&conn, d.id).len(), 3);
    }

    #[test]
    fn later_day_readd_starts_at_zero_without_advancing() {
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        for id in 1..=6 { add_card(&conn, id, d.id, 1, 2, false); }
        add_card(&conn, 7, d.id, 1, 0, false);
        add_group_to_plan(d.id, 1, reviews(5, false, d.id), &mut conn).unwrap();
        set_studied(&conn, d.id, 1, 0, 4);
        remove_group_from_plan(d.id, &mut conn).unwrap();

        conn.execute("UPDATE app_date SET date = ?1 WHERE id = 0", [D2]).unwrap();
        add_group_to_plan(d.id, 1, reviews(5, false, d.id), &mut conn).unwrap();

        assert_eq!(get_studied(d.id, &conn).unwrap(), (0, 0), "yesterday's count is stale");
        assert_eq!(seq(&conn, 1), 2, "no day advances while out of a plan");
        assert_eq!(due_ids(&conn, d.id), vec![7]);
    }

    #[test]
    fn add_ignores_overflow_and_never_trims() {
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        for id in 1..=6 { add_card(&conn, id, d.id, 1, 0, false); }
        add_group_to_plan(d.id, 1, reviews(2, true, d.id), &mut conn).unwrap();
        assert_eq!(due_ids(&conn, d.id), vec![1, 2], "overflow only matters at the next tick");
    }

    #[test]
    fn trim_cuts_the_least_due_first_and_spares_marked_cards() {
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        add_card(&conn, 1, d.id, 1, -1, false);
        add_card(&conn, 2, d.id, 1, 0, false);
        add_card(&conn, 3, d.id, 1, 0, false);
        add_card(&conn, 4, d.id, 1, 3, false);
        add_group_to_plan(d.id, 1, reviews(3, false, d.id), &mut conn).unwrap();
        mark_for_review(4, &conn).unwrap();
        assert_eq!(due_ids(&conn, d.id), vec![1, 2, 3, 4]);
        set_studied(&conn, d.id, 1, 0, 1);

        clamp_group(d.id, &conn).unwrap();
        assert_eq!(due_ids(&conn, d.id), vec![1, 4], "highest sequence then highest id goes, the marked card stays");
    }

    #[test]
    fn trim_tops_up_when_under() {
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        for id in 1..=5 { add_card(&conn, id, d.id, 1, 0, false); }
        add_group_to_plan(d.id, 1, reviews(4, false, d.id), &mut conn).unwrap();
        conn.execute("UPDATE card SET is_due = FALSE WHERE id IN (1, 2, 3)", []).unwrap();
        set_studied(&conn, d.id, 1, 0, 1);

        clamp_group(d.id, &conn).unwrap();
        assert_eq!(due_ids(&conn, d.id).len(), 3);
    }

    #[test]
    fn fill_button_targets_the_raw_max_both_ways() {
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        for id in 1..=6 { add_card(&conn, id, d.id, 1, 0, false); }
        add_group_to_plan(d.id, 1, reviews(4, false, d.id), &mut conn).unwrap();
        set_studied(&conn, d.id, 1, 0, 3);
        conn.execute("UPDATE card SET is_due = FALSE WHERE id IN (3, 4)", []).unwrap();

        max_clamp_group(d.id, &conn).unwrap();
        assert_eq!(due_ids(&conn, d.id).len(), 4, "tops up ignoring studied");

        conn.execute("UPDATE card SET is_due = TRUE", []).unwrap();
        max_clamp_group(d.id, &conn).unwrap();
        assert_eq!(due_ids(&conn, d.id), vec![1, 2, 3, 4], "trims the highest ids");
    }

    #[test]
    fn editing_a_lower_max_trims_to_max_minus_studied() {
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        for id in 1..=6 { add_card(&conn, id, d.id, 1, 0, false); }
        add_group_to_plan(d.id, 1, reviews(5, false, d.id), &mut conn).unwrap();
        assert_eq!(due_ids(&conn, d.id).len(), 5);
        set_studied(&conn, d.id, 1, 0, 1);
        update_scheduler(Scheduler { group_id: d.id, max_new: 0, max_review: 3, can_overflow: false, is_skipped: false, skip_from: None, skip_until: None }, &conn).unwrap();
        assert_eq!(due_ids(&conn, d.id), vec![1, 2], "highest ids go first");

        update_scheduler(Scheduler { group_id: d.id, max_new: 0, max_review: 5, can_overflow: false, is_skipped: false, skip_from: None, skip_until: None }, &conn).unwrap();
        assert_eq!(due_ids(&conn, d.id), vec![1, 2, 3, 4], "raising back refills the same cards");
    }

    #[test]
    fn lowering_below_studied_floors_at_zero() {
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        for id in 1..=5 { add_card(&conn, id, d.id, 1, 0, false); }
        add_group_to_plan(d.id, 1, reviews(5, false, d.id), &mut conn).unwrap();
        set_studied(&conn, d.id, 1, 0, 4);
        update_scheduler(Scheduler { group_id: d.id, max_new: 0, max_review: 2, can_overflow: false, is_skipped: false, skip_from: None, skip_until: None }, &conn).unwrap();
        assert!(due_ids(&conn, d.id).is_empty());
    }

    #[test]
    fn lowering_one_track_leaves_the_other() {
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        for id in 1..=3 { add_card(&conn, id, d.id, 0, 0, false); }
        for id in 4..=6 { add_card(&conn, id, d.id, 1, 0, false); }
        add_group_to_plan(d.id, 1, sched(d.id), &mut conn).unwrap();
        // Review carries one over its max, as overflow would leave it
        conn.execute("UPDATE scheduler SET max_review = 2", []).unwrap();
        update_scheduler(Scheduler { group_id: d.id, max_new: 1, max_review: 2, can_overflow: false, is_skipped: false, skip_from: None, skip_until: None }, &conn).unwrap();
        assert_eq!(due_ids(&conn, d.id), vec![1, 4, 5, 6], "only the lowered new track trims");
    }

    #[test]
    fn same_max_save_keeps_an_overflow_carry() {
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        for id in 1..=6 { add_card(&conn, id, d.id, 1, 0, false); }
        add_group_to_plan(d.id, 1, reviews(2, true, d.id), &mut conn).unwrap();
        conn.execute("UPDATE card SET is_due = TRUE WHERE id <= 5", []).unwrap();
        update_scheduler(Scheduler { group_id: d.id, max_new: 0, max_review: 2, can_overflow: true, is_skipped: false, skip_from: None, skip_until: None }, &conn).unwrap();
        assert_eq!(due_ids(&conn, d.id).len(), 5);
    }

    #[test]
    fn fine_never_raises_a_negative_ease() {
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        add_card(&conn, 1, d.id, 3, 0, false);
        add_group_to_plan(d.id, 1, sched(d.id), &mut conn).unwrap();
        conn.execute("UPDATE card SET ease = -0.2 WHERE id = 1", []).unwrap();
        grade_item(1, 2, &mut conn).unwrap();
        assert!((ease(&conn, 1) + 0.2).abs() < 1e-6, "a negative ease is left untouched");
    }

    #[test]
    fn fine_lowers_a_positive_ease_but_stops_at_zero() {
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        add_card(&conn, 1, d.id, 3, 0, false);
        add_card(&conn, 2, d.id, 3, 0, false);
        add_group_to_plan(d.id, 1, sched(d.id), &mut conn).unwrap();
        conn.execute("UPDATE card SET ease = 0.2 WHERE id = 1", []).unwrap();
        conn.execute("UPDATE card SET ease = 0.05 WHERE id = 2", []).unwrap();
        grade_item(1, 2, &mut conn).unwrap();
        grade_item(2, 2, &mut conn).unwrap();
        assert!((ease(&conn, 1) - 0.12).abs() < 1e-6);
        assert!(ease(&conn, 2).abs() < 1e-9, "floors at 0, never below");
    }

    #[test]
    fn benched_clamps_and_scheduler_edits_never_schedule() {
        let conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        add_card(&conn, 1, d.id, 1, 0, false);

        clamp_group(d.id, &conn).unwrap();
        max_clamp_group(d.id, &conn).unwrap();
        update_scheduler(
            Scheduler { group_id: d.id, max_new: 5, max_review: 5, can_overflow: false, is_skipped: false, skip_from: None, skip_until: None },
            &conn,
        ).unwrap();

        assert_eq!(count_due_items(&d.id, &conn).unwrap().1, 0, "a benched deck stays frozen");
    }

    #[test]
    fn reset_card_soft_resets_wipes_the_log_and_clears_leech() {
        use crate::crud::read::{get_card_grade_log, is_card_leech};
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        add_card(&conn, 1, d.id, 5, 3, false);
        add_group_to_plan(d.id, 1, sched(d.id), &mut conn).unwrap();
        // A run of failures gives it history to wipe and would otherwise trend toward a leech
        grade_item(1, 1, &mut conn).unwrap();
        grade_item(1, 1, &mut conn).unwrap();
        assert!(!get_card_grade_log(1, &conn).unwrap().is_empty());

        let fresh = reset_card(1, &conn).unwrap();
        assert_eq!((fresh.tier, fresh.ease, fresh.sequence), (1, 0.0, 0));
        assert!(!fresh.is_paused);
        assert!(fresh.last_seen.is_some(), "the last seen date survives the reset");
        assert!(get_card_grade_log(1, &conn).unwrap().is_empty(), "the grade log is wiped");
        assert!(!is_card_leech(1, &conn).unwrap(), "a reset card is never a leech");
    }

    #[test]
    fn reset_card_keeps_a_paused_card_paused() {
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        add_card(&conn, 1, d.id, 5, 3, false);
        add_group_to_plan(d.id, 1, sched(d.id), &mut conn).unwrap();
        conn.execute("UPDATE card SET is_paused = TRUE WHERE id = 1", []).unwrap();
        assert!(reset_card(1, &conn).unwrap().is_paused);
    }

    #[test]
    fn a_reset_card_queues_behind_more_overdue_cards() {
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        // One due card holding the only review slot, one more overdue card waiting behind it
        add_card(&conn, 1, d.id, 3, 0, true);
        add_card(&conn, 2, d.id, 3, -2, false);
        add_group_to_plan(d.id, 1, NewScheduler { group_id: d.id, max_new: 0, max_review: 1, can_overflow: false }, &mut conn).unwrap();
        assert_eq!(count_due_items(&d.id, &conn).unwrap().1, 1);

        reset_card(1, &conn).unwrap();
        assert_eq!(seq(&conn, 1), 0, "the reset card is ready right away");
        let due: bool = conn.query_row("SELECT is_due FROM card WHERE id = 2", [], |r| r.get(0)).unwrap();
        assert!(due, "the more overdue card takes the freed slot first");
    }

    #[test]
    fn a_reset_card_fills_an_open_slot_right_away() {
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        add_card(&conn, 1, d.id, 3, 5, false);
        add_group_to_plan(d.id, 1, NewScheduler { group_id: d.id, max_new: 0, max_review: 1, can_overflow: false }, &mut conn).unwrap();
        assert!(reset_card(1, &conn).unwrap().is_due, "an open review slot takes the reset card today");
    }

    /// The app date and how many days it moves, driven without the system clock
    fn on_day(day: &str, conn: &Connection) {
        conn.execute("INSERT INTO app_date (id, date) VALUES (0, ?1) ON CONFLICT(id) DO UPDATE SET date = ?1", [day]).unwrap();
    }
    fn roll_to(day: &str, conn: &Connection) {
        roll_date(conn, chrono::NaiveDate::parse_from_str(day, "%Y-%m-%d").unwrap()).unwrap();
    }

    /// Two due cards and one that is ten days off, so its sequence counts the ticks taken
    fn skippable(conn: &mut Connection) -> i64 {
        on_day("2026-06-01", conn);
        let d = create_deck("d".into(), conn).unwrap();
        add_card(conn, 1, d.id, 1, 0, false);
        add_card(conn, 2, d.id, 1, 0, false);
        add_card(conn, 9, d.id, 1, 10, false);
        add_group_to_plan(d.id, 1, reviews(2, false, d.id), conn).unwrap();
        assert_eq!(due_ids(conn, d.id), vec![1, 2]);
        d.id
    }

    fn skip_state(id: i64, conn: &Connection) -> (bool, Option<String>, Option<String>) {
        let s = crate::crud::read::get_scheduler(id, conn).unwrap();
        (s.is_skipped, s.skip_from, s.skip_until)
    }

    #[test]
    fn a_one_day_skip_blocks_one_tick_and_wakes_as_it_was() {
        let mut conn = setup();
        let d = skippable(&mut conn);
        skip_deck(d, Some(1), &conn).unwrap();
        assert_eq!(skip_state(d, &conn), (true, Some("2026-06-01".into()), Some("2026-06-02".into())));
        roll_to("2026-06-02", &conn);
        assert_eq!((seq(&conn, 9), due_ids(&conn, d)), (10, vec![1, 2]));
        assert_eq!(skip_state(d, &conn), (false, None, None), "a finished skip is cleared");
        roll_to("2026-06-03", &conn);
        assert_eq!(seq(&conn, 9), 9, "the day after it ticks as usual");
    }

    #[test]
    fn coming_back_late_ticks_only_the_days_past_the_skip() {
        for (days, back, left) in [(Some(1), "2026-06-04", 8), (Some(2), "2026-06-04", 9), (Some(3), "2026-06-04", 10), (Some(5), "2026-06-04", 10), (None, "2026-07-01", 10)] {
            let mut conn = setup();
            let d = skippable(&mut conn);
            skip_deck(d, days, &conn).unwrap();
            roll_to(back, &conn);
            assert_eq!(seq(&conn, 9), left, "skip {days:?}, back on {back}");
            assert_eq!(is_skipped(d, &conn), matches!(days, Some(5) | None));
        }
    }

    #[test]
    fn a_skip_counts_every_day_when_the_app_opens_daily() {
        let mut conn = setup();
        let d = skippable(&mut conn);
        skip_deck(d, Some(2), &conn).unwrap();
        roll_to("2026-06-02", &conn);
        assert!(is_skipped(d, &conn));
        roll_to("2026-06-03", &conn);
        assert!(!is_skipped(d, &conn));
        assert_eq!(seq(&conn, 9), 10);
        roll_to("2026-06-04", &conn);
        assert_eq!(seq(&conn, 9), 9);
    }

    #[test]
    fn a_studied_deck_skips_from_tomorrow_the_same_as_skipping_tomorrow() {
        let run = |schedule_today: bool| {
            let mut conn = setup();
            let d = skippable(&mut conn);
            grade_item(1, 5, &mut conn).unwrap();
            if schedule_today {
                skip_deck(d, Some(2), &conn).unwrap();
                assert_eq!(skip_state(d, &conn), (false, Some("2026-06-02".into()), Some("2026-06-04".into())));
                assert!(due_ids(&conn, d).contains(&2), "today's cards stay studyable");
            }
            roll_to("2026-06-02", &conn);
            if !schedule_today {
                skip_deck(d, Some(2), &conn).unwrap();
            }
            assert!(is_skipped(d, &conn));
            assert_eq!(seq(&conn, 9), 9, "tomorrow's tick happens before the skip");
            let held = due_ids(&conn, d);
            fill_group(d, &conn).unwrap();
            assert_eq!(due_ids(&conn, d), held, "a refill during the skip never jumps the count");
            roll_to("2026-06-05", &conn);
            (seq(&conn, 9), due_ids(&conn, d))
        };
        assert_eq!(run(true), run(false));
    }

    #[test]
    fn everything_but_the_tick_still_works_on_a_skipped_deck() {
        let mut conn = setup();
        let d = skippable(&mut conn);
        skip_deck(d, None, &conn).unwrap();
        crate::crud::update::set_card_paused(1, true, &conn).unwrap();
        add_card(&conn, 3, d, 1, 0, false);
        on_item_added(d, &conn).unwrap();
        assert_eq!(due_ids(&conn, d), vec![2, 3], "a new card fills the open slot");
        mark_for_review(9, &conn).unwrap();
        assert_eq!(due_ids(&conn, d), vec![2, 3, 9], "making a card due works past the max");
        roll_to("2026-06-10", &conn);
        assert_eq!(due_ids(&conn, d), vec![2, 3, 9]);
        assert!(is_skipped(d, &conn), "a skip with no end stays until it is unskipped");
        unskip_deck(d, &conn).unwrap();
        assert_eq!((is_skipped(d, &conn), due_ids(&conn, d)), (false, vec![2, 3, 9]), "it comes back as it was");
    }

    #[test]
    fn skips_end_with_the_link_and_refuse_bad_lengths() {
        let mut conn = setup();
        let d = skippable(&mut conn);
        for bad in [0, -1, 366] {
            assert!(skip_deck(d, Some(bad), &conn).is_err());
        }
        skip_deck(d, Some(365), &conn).unwrap();
        remove_group_from_plan(d, &mut conn).unwrap();
        assert_eq!(skip_state(d, &conn), (false, None, None), "unlinking clears the skip");
        assert!(skip_deck(d, Some(1), &conn).is_err(), "only a linked deck can be skipped");
    }

    #[test]
    fn saving_deck_settings_keeps_the_skip() {
        let mut conn = setup();
        let d = skippable(&mut conn);
        skip_deck(d, Some(3), &conn).unwrap();
        let before = skip_state(d, &conn);
        update_scheduler(Scheduler { group_id: d, max_new: 1, max_review: 1, can_overflow: true, is_skipped: false, skip_from: None, skip_until: None }, &conn).unwrap();
        assert_eq!(skip_state(d, &conn), before);
    }

    #[test]
    fn benched_unpause_never_schedules() {
        let conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        add_card(&conn, 1, d.id, 1, 0, false);

        unpause_all(d.id, &conn).unwrap();
        assert_eq!(count_due_items(&d.id, &conn).unwrap().1, 0, "benched unpause does not schedule");
    }

    fn line_count(conn: &Connection, group: i64) -> i64 {
        conn.query_row("SELECT COUNT(*) FROM group_stats WHERE group_id = ?1", [group], |r| r.get(0)).unwrap()
    }

    #[test]
    fn time_waits_until_the_first_rating() {
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        add_card(&conn, 1, d.id, 0, 0, false);
        add_group_to_plan(d.id, 1, sched(d.id), &mut conn).unwrap();

        add_group_time(d.id, 3.0, &conn).unwrap();
        add_group_time(d.id, 2.0, &conn).unwrap();
        assert_eq!(line_count(&conn, d.id), 0, "no stat line before a rating");
        assert_eq!(get_group_time_today(d.id, &conn).unwrap(), 5.0, "the session timer still resumes");

        grade_item(1, 5, &mut conn).unwrap();
        let minutes: f64 = conn.query_row(
            "SELECT time_spent_minutes FROM group_stats WHERE group_id = ?1", [d.id], |r| r.get(0)).unwrap();
        assert_eq!(minutes, 5.0, "the first rating carries the waiting time");
        assert_eq!(get_group_time_today(d.id, &conn).unwrap(), 5.0, "pending time is not counted twice");
    }

    #[test]
    fn deleting_todays_line_refills_the_queue() {
        let mut conn = setup();
        let d = create_deck("d".into(), &conn).unwrap();
        add_card(&conn, 1, d.id, 0, 0, false);
        add_card(&conn, 2, d.id, 0, 0, false);
        add_group_to_plan(d.id, 1, NewScheduler { group_id: d.id, max_new: 1, max_review: 0, can_overflow: false }, &mut conn).unwrap();
        grade_item(1, 5, &mut conn).unwrap();
        assert_eq!(studied_new(&conn, d.id), 1);
        assert!(due_ids(&conn, d.id).is_empty());

        let line: i64 = conn.query_row("SELECT id FROM group_stats WHERE group_id = ?1", [d.id], |r| r.get(0)).unwrap();
        crate::crud::delete::delete_group_stat(line, &conn).unwrap();
        assert_eq!(studied_new(&conn, d.id), 0, "no study data left for the day");
        assert_eq!(due_ids(&conn, d.id), vec![2], "the freed slot fills right away");
    }

    // A clock behind the stored date keeps todos on the stored date's weekday
    #[test]
    fn clock_behind_keeps_stored_weekday() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn, &std::path::PathBuf::from("/tmp/toast-clock-test")).unwrap();
        conn.execute("INSERT INTO plan (id, name) VALUES (1, 'p')", []).unwrap();
        let system = chrono::Local::now().date_naive();
        let stored = system + chrono::Duration::days(3);
        conn.execute("INSERT INTO app_date (id, date) VALUES (0, ?1)", [stored.to_string()]).unwrap();
        let bit = |d: chrono::NaiveDate| 1i64 << d.weekday().num_days_from_sunday();
        conn.execute(
            "INSERT INTO todo (id, plan_id, text, frequency, is_disabled) VALUES (1, 1, 'stored', ?1, TRUE), (2, 1, 'system', ?2, FALSE)",
            [bit(stored), bit(system)],
        )
        .unwrap();

        assert_eq!(pending_rollover_days(&conn, None).unwrap(), 0);
        update_date(&conn).unwrap();
        assert_eq!(get_date(&conn).unwrap(), stored.to_string(), "the stored date stands");
        let disabled = |id: i64| -> bool {
            conn.query_row("SELECT is_disabled FROM todo WHERE id = ?1", [id], |r| r.get(0)).unwrap()
        };
        assert!(!disabled(1), "the stored weekday's todo is on");
        assert!(disabled(2), "the system weekday's todo is off");

        conn.execute("UPDATE app_date SET date = ?1", [(system - chrono::Duration::days(40)).to_string()]).unwrap();
        assert_eq!(pending_rollover_days(&conn, None).unwrap(), 40);
    }

#[cfg(test)]
mod rollover_target_tests {
    use super::*;

    #[test]
    fn rolls_only_to_the_day_asked_and_reports_the_count() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn, std::path::Path::new("/x")).unwrap();
        let today = chrono::Local::now().date_naive();
        let back = |n: i64| (today - chrono::Duration::days(n)).to_string();
        conn.execute("INSERT INTO app_date (id, date) VALUES (0, ?1)", [back(3)]).unwrap();
        let yesterday = today - chrono::Duration::days(1);
        assert_eq!(pending_rollover_days(&conn, Some(yesterday)).unwrap(), 2);
        assert_eq!(update_date_until(&conn, Some(yesterday)).unwrap(), 2);
        assert_eq!(get_date(&conn).unwrap(), back(1));
        assert_eq!(update_date_until(&conn, Some(yesterday)).unwrap(), 0, "nothing left before the hour");
        assert_eq!(update_date_until(&conn, Some(today + chrono::Duration::days(5))).unwrap(), 1, "never past today");
        assert_eq!(update_date_until(&conn, None).unwrap(), 0);
    }
}
}
