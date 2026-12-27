use crate::crud::models::{NewPage, Page};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::path::Path;

const DRAFT_FILE: &str = "page-draft.json";

/// The notebook page being written, kept beside the database until it is saved or cancelled
#[derive(Serialize, Deserialize)]
pub struct PageDraft {
    pub page_id: Option<i64>,
    pub group_id: i64,
    pub title: String,
    pub description: Option<String>,
    pub content: String,
    pub audio_file: Option<String>,
}

pub fn save(draft: &PageDraft, app_dir: &Path) -> std::io::Result<()> {
    let tmp = app_dir.join(format!("{DRAFT_FILE}.tmp"));
    std::fs::write(&tmp, serde_json::to_vec(draft)?)?;
    std::fs::rename(tmp, app_dir.join(DRAFT_FILE))
}

pub fn clear(app_dir: &Path) {
    let _ = std::fs::remove_file(app_dir.join(DRAFT_FILE));
}

/// Saves a page Toast closed on, as an edit or a new page, and drops it when its notebook is gone
pub fn restore(conn: &Connection, app_dir: &Path) {
    let Ok(bytes) = std::fs::read(app_dir.join(DRAFT_FILE)) else { return };
    // Gone before it is applied, so a draft that can't be saved never blocks the next launch
    clear(app_dir);
    let Ok(d) = serde_json::from_slice::<PageDraft>(&bytes) else { return };
    let exists = |sql: &str, id: i64| conn.query_row(sql, [id], |r| r.get::<_, bool>(0)).unwrap_or(false);
    let result = if let Some(id) = d.page_id.filter(|id| exists("SELECT EXISTS(SELECT 1 FROM page WHERE id = ?1)", *id)) {
        crate::crud::read::get_page(id, conn).and_then(|old| {
            let page = Page { title: d.title, description: d.description, content: d.content, audio_file: d.audio_file, ..old };
            crate::crud::update::update_page(page, conn, app_dir).map(|_| ())
        })
    } else if exists(r#"SELECT EXISTS(SELECT 1 FROM "group" WHERE id = ?1 AND group_type = 'notebook')"#, d.group_id) {
        let page = NewPage { group_id: d.group_id, title: d.title, description: d.description, content: d.content, audio_file: d.audio_file };
        crate::crud::create::create_page(page, conn, app_dir).map(|_| ())
    } else {
        Ok(())
    };
    if let Err(e) = result {
        log::error!("Couldn't restore the page draft: {e}");
        let _ = std::fs::write(app_dir.join(DRAFT_FILE), bytes);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> (tempfile::TempDir, Connection) {
        let tmp = tempfile::tempdir().unwrap();
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn, tmp.path()).unwrap();
        conn.execute_batch(
            r#"INSERT INTO app_date (id, date) VALUES (0, '2026-01-05');
               INSERT INTO "group" (id, name, group_type) VALUES (1, 'nb', 'notebook');
               INSERT INTO page (id, group_id, title, content, created_date) VALUES (5, 1, 'old', '{}', '2026-01-01');"#,
        )
        .unwrap();
        (tmp, conn)
    }

    fn draft(page_id: Option<i64>, group_id: i64, title: &str) -> PageDraft {
        PageDraft { page_id, group_id, title: title.into(), description: None, content: "{}".into(), audio_file: None }
    }

    fn titles(conn: &Connection) -> Vec<String> {
        conn.prepare("SELECT title FROM page ORDER BY id").unwrap().query_map([], |r| r.get(0)).unwrap().map(|r| r.unwrap()).collect()
    }

    #[test]
    fn a_draft_left_behind_is_saved_once() {
        let (tmp, conn) = setup();
        restore(&conn, tmp.path());
        assert_eq!(titles(&conn), ["old"]);
        save(&draft(Some(5), 1, "edited"), tmp.path()).unwrap();
        restore(&conn, tmp.path());
        assert_eq!(titles(&conn), ["edited"]);
        save(&draft(None, 1, "new"), tmp.path()).unwrap();
        restore(&conn, tmp.path());
        restore(&conn, tmp.path());
        assert_eq!(titles(&conn), ["edited", "new"]);
    }

    #[test]
    fn a_draft_whose_page_or_notebook_is_gone() {
        let (tmp, conn) = setup();
        save(&draft(Some(99), 1, "its page was deleted"), tmp.path()).unwrap();
        restore(&conn, tmp.path());
        save(&draft(Some(99), 42, "its notebook was deleted"), tmp.path()).unwrap();
        restore(&conn, tmp.path());
        std::fs::write(tmp.path().join(DRAFT_FILE), b"not json").unwrap();
        restore(&conn, tmp.path());
        assert_eq!(titles(&conn), ["old", "its page was deleted"]);
        assert!(!tmp.path().join(DRAFT_FILE).exists());
    }
}
