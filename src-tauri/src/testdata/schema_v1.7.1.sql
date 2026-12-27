            PRAGMA foreign_keys = ON;

            -- AUTOINCREMENT not plain rowid, group_stats still has plan_id after the plan is deleted,
            -- so a reused id would attach that history to the next plan
            CREATE TABLE IF NOT EXISTS plan (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                longest_streak INTEGER NOT NULL DEFAULT 0, -- cache of the longest active-day run, recomputed by get_plan_streak
                is_disabled BOOLEAN NOT NULL DEFAULT FALSE -- hidden from the homepage, greyed on the plan list
            );

            CREATE TABLE IF NOT EXISTS todo (
                id INTEGER PRIMARY KEY,
                plan_id INTEGER NOT NULL,

                text TEXT NOT NULL,
                frequency INTEGER DEFAULT 127, -- 0b1111111 (every day)
                category INTEGER DEFAULT 64, -- 0b1000000 (other)

                is_done BOOLEAN NOT NULL DEFAULT FALSE,
                is_disabled BOOLEAN NOT NULL DEFAULT FALSE, -- disabled by frequency or skip
                is_skipped BOOLEAN NOT NULL DEFAULT FALSE, -- skipped for today, resets on rollover

                position INTEGER DEFAULT NULL, -- manual order, contiguous 1..N per plan, NULL sorts last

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

                FOREIGN KEY(plan_id)
                    REFERENCES plan(id)
                    ON DELETE SET NULL
            );

            CREATE TABLE IF NOT EXISTS scheduler (
                group_id INTEGER PRIMARY KEY,

                studied_new INTEGER NOT NULL DEFAULT 0, -- *only counts non overflow cards
                max_new INTEGER NOT NULL,

                studied_review INTEGER NOT NULL DEFAULT 0, -- *only counts non overflow cards
                max_review INTEGER NOT NULL,

                can_overflow BOOLEAN NOT NULL DEFAULT FALSE, -- ex) 10/20 --> 20/20 (F) or 30/20 (T)

                last_synced_date TEXT, -- last day this deck's schedule advanced, drives freeze catch-up on re-add

                FOREIGN KEY(group_id)
                    REFERENCES "group"(id)
                    ON DELETE CASCADE
            );


            CREATE TABLE IF NOT EXISTS card (
                id INTEGER PRIMARY KEY,
                group_id INTEGER NOT NULL,

                front TEXT NOT NULL,
                back TEXT NOT NULL,

                support TEXT,
                -- imported_x is read-only Anki HTML from import, x is the user's own text
                imported_front TEXT,
                imported_back TEXT,
                imported_support TEXT,
                front_image TEXT,
                back_image TEXT,
                front_audio TEXT,
                back_audio TEXT,

                tier INTEGER NOT NULL DEFAULT 0,
                ease FLOAT NOT NULL DEFAULT 0, -- (-.12 -.05 +.02 +.06)
                sequence INTEGER NOT NULL DEFAULT 0, -- set to tier's value, decrements 1 per day, and due when <= 0

                is_searchable BOOLEAN NOT NULL DEFAULT FALSE,
                is_uploaded BOOLEAN NOT NULL DEFAULT FALSE, --custom Anki

                is_overdue BOOLEAN DEFAULT NULL, -- true if overdue, false if newly scheduled, null if is_due == false
                is_due BOOLEAN NOT NULL DEFAULT FALSE, -- flagged to TRUE by scheduler
                is_paused BOOLEAN NOT NULL DEFAULT FALSE, -- ignored by scheduler, does not progress sequence
                is_cram BOOLEAN NOT NULL DEFAULT FALSE, -- set when a review card is demoted, cleared by day tick or Got It

                position INTEGER DEFAULT NULL, -- zipper order set on deck merge, tiebreaker in fill_track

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

            CREATE TABLE IF NOT EXISTS resource (
                id INTEGER PRIMARY KEY,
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
            -- AUTOINCREMENT, deck_reset marks a reset by the highest line id, a reused id would misplace a post-reset line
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

                is_merged BOOLEAN NOT NULL DEFAULT FALSE, -- this deck was merged into another one
                is_archived BOOLEAN NOT NULL DEFAULT FALSE, -- copied into a merge or archived by a reset, doesn't count

                FOREIGN KEY(group_id)
                    REFERENCES "group"(id)
                    ON DELETE SET NULL
            );

            -- One reset row per deck, keyed by origin_group_id (still set after the deck is deleted)
            -- Cleaned up by sweep_orphan_resets once the deck's stat lines are gone
            CREATE TABLE IF NOT EXISTS deck_reset (
                id INTEGER PRIMARY KEY,
                origin_group_id INTEGER NOT NULL,
                date DATE NOT NULL,

                -- Highest group_stats id at the reset, splits a shared date into before and after
                -- Ordering mark only, never read, so the row at that id can be deleted freely
                after_stat_id INTEGER NOT NULL
            );

            -- A custom unit a logged todo counts in (lessons, posts, pages), stored as its spellings
            -- Variants sharing a group_id are one unit, position orders them (lowest is "main"), global across plans
            CREATE TABLE IF NOT EXISTS unit_variant (
                id INTEGER PRIMARY KEY,
                group_id INTEGER NOT NULL,
                name TEXT NOT NULL,
                position INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS todo_stats (
                id INTEGER PRIMARY KEY,
                todo_id INTEGER , -- for data and sorting, null if free
                plan_id INTEGER NOT NULL, -- no FK, value persists after plan deletion
                plan_name TEXT NOT NULL DEFAULT '', -- kept for display after plan deletion, synced on rename

                date DATE NOT NULL,

                text TEXT NOT NULL, -- pulled from the todo's name, locked in
                category TEXT NOT NULL, -- pulled from the todo's category

                details TEXT,

                time_spent_minutes FLOAT NOT NULL DEFAULT 0,
                -- How much got done and its unit variant, both filled or both empty
                -- No FK on variant_id so the delete guard stays in one place, live name comes via a join
                num_value FLOAT,
                variant_id INTEGER,
                num_unit TEXT -- retired free-text units, kept only so older databases can migrate
            );

            -- todo_stat + group join table
            CREATE TABLE IF NOT EXISTS todo_stat_group (
                stat_id INTEGER NOT NULL,
                group_id INTEGER,
                group_name TEXT NOT NULL, -- flexible until id null
                group_type TEXT,          -- snapshot, kept after group deletion
                page_id INTEGER,          -- optional page in a notebook link, nulled if the page goes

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
