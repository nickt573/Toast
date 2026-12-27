use crate::app_utils::paths::{is_stored_media, to_relative};
use crate::app_utils::save_img::save_page_image;
use rusqlite::{Connection, Result};
use serde_json::Value;
use std::path::Path;

/// Image and video nodes both carry a stored file in src and rawPath
pub fn is_page_media_node(obj: &serde_json::Map<String, Value>) -> bool {
    matches!(obj.get("type").and_then(|t| t.as_str()), Some("image") | Some("video"))
}

pub fn rewrite_images_in_content(content: &str, app_dir: &Path) -> Result<String> {
    let mut json: Value =
        serde_json::from_str(content).unwrap_or(Value::Object(serde_json::Map::new()));

    rewrite_image_nodes(&mut json, app_dir)?;

    Ok(json.to_string())
}

pub fn rewrite_image_nodes(node: &mut Value, app_dir: &Path) -> Result<()> {
    if let Some(obj) = node.as_object_mut() {
        if is_page_media_node(obj) {
            if let Some(attrs) = obj.get_mut("attrs") {
                if let Some(src) = attrs
                    .get("src")
                    .and_then(|s| s.as_str())
                    .map(|s| s.to_string())
                {
                    if src.starts_with("http") || src.starts_with("asset:") || src.starts_with("data:") {
                        // Not a local file, leave alone
                    } else if is_stored_media(&src, app_dir, "pages/images") {
                        // Already stored, so normalize to relative in place
                        let rel = to_relative(&src, app_dir);
                        attrs["src"] = Value::String(rel.clone());
                        attrs["rawPath"] = Value::String(rel);
                    } else if let Some(new_path) = save_page_image(Some(src), app_dir)? {
                        // rawPath must track the stored copy too, or display keeps pointing
                        // at the picked file
                        attrs["src"] = Value::String(new_path.clone());
                        attrs["rawPath"] = Value::String(new_path);
                    }
                }
            }
        }

        if let Some(children) = obj.get_mut("content") {
            if let Some(arr) = children.as_array_mut() {
                for child in arr.iter_mut() {
                    rewrite_image_nodes(child, app_dir)?;
                }
            }
        }
    }

    Ok(())
}

pub fn extract_image_paths(content: &str) -> Vec<String> {
    let mut paths = Vec::new();
    if let Ok(json) = serde_json::from_str::<Value>(content) {
        collect_image_paths(&json, &mut paths);
    }
    paths
}

pub fn collect_image_paths(node: &Value, paths: &mut Vec<String>) {
    if let Some(obj) = node.as_object() {
        if is_page_media_node(obj) {
            if let Some(src) = obj
                .get("attrs")
                .and_then(|a| a.get("src"))
                .and_then(|s| s.as_str())
            {
                paths.push(src.to_string());
            }
        }
        if let Some(content) = obj.get("content").and_then(|c| c.as_array()) {
            for child in content {
                collect_image_paths(child, paths);
            }
        }
    }
}

/// Paths present in the old content but not the new, compared in relative form so a legacy
/// absolute path never diffs against its own relative equivalent
/// True while any page still shows this stored file, and an unreadable answer counts as in use so nothing is lost
pub fn page_media_in_use(conn: &Connection, rel: &str) -> bool {
    conn.query_row("SELECT EXISTS(SELECT 1 FROM page WHERE instr(content, ?1) > 0)", [format!("\"{rel}\"")], |r| r.get(0))
        .unwrap_or(true)
}

/// Images pasted in from another page still point at that page's file, so each new one gets a copy of its own
pub fn own_pasted_media(content: &str, old_content: &str, page_id: Option<i64>, conn: &Connection, app_dir: &Path) -> Result<String> {
    let old: Vec<String> = extract_image_paths(old_content).iter().map(|p| to_relative(p, app_dir)).collect();
    let mut out = content.to_string();
    let mut cache = std::collections::HashMap::new();
    for rel in extract_image_paths(content).iter().map(|p| to_relative(p, app_dir)) {
        if old.contains(&rel) || !is_stored_media(&rel, app_dir, "pages/images") {
            continue;
        }
        let shared: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM page WHERE id IS NOT ?1 AND instr(content, ?2) > 0)",
            rusqlite::params![page_id, format!("\"{rel}\"")],
            |r| r.get(0),
        )?;
        if shared {
            let copy = crate::app_utils::duplicate_media::copy_media_file(&rel, app_dir, &mut cache)?;
            out = out.replace(&format!("\"{rel}\""), &format!("\"{copy}\""));
        }
    }
    Ok(out)
}

pub fn removed_image_paths(old_content: &str, new_content: &str, app_dir: &Path) -> Vec<String> {
    let old_paths: Vec<String> = extract_image_paths(old_content)
        .iter()
        .map(|p| to_relative(p, app_dir))
        .collect();
    let new_paths: Vec<String> = extract_image_paths(new_content)
        .iter()
        .map(|p| to_relative(p, app_dir))
        .collect();
    old_paths
        .into_iter()
        .filter(|p| !new_paths.contains(p))
        .collect()
}

/// Collects local src values from card HTML for file cleanup, matching every tag so audio
/// sources come along too, which is harmless since callers only delete by these paths
pub fn extract_image_paths_from_html(html: &str) -> Vec<String> {
    let mut paths = Vec::new();
    let mut rest = html;
    loop {
        let dq = rest.find("src=\"").map(|i| (i, 5usize, '"'));
        let sq = rest.find("src='").map(|i| (i, 5usize, '\''));
        let next = match (dq, sq) {
            (Some(a), Some(b)) => Some(if a.0 < b.0 { a } else { b }),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        };
        match next {
            None => break,
            Some((start, prefix_len, end_char)) => {
                let after = &rest[start + prefix_len..];
                if let Some(end) = after.find(end_char) {
                    let src = &after[..end];
                    if !src.starts_with("http") && !src.starts_with("asset://") && !src.is_empty() {
                        paths.push(src.to_string());
                    }
                    rest = &after[end + 1..];
                } else {
                    break;
                }
            }
        }
    }
    paths
}

#[cfg(test)]
mod paste_tests {
    use super::extract_image_paths;
    use crate::crud::models::{NewPage, Page};

    fn img(path: &str) -> String {
        format!(r#"{{"type":"doc","content":[{{"type":"image","attrs":{{"src":"{path}","rawPath":"{path}"}}}}]}}"#)
    }

    #[test]
    fn a_pasted_image_gets_its_own_file_and_shared_ones_survive_a_delete() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        std::fs::create_dir_all(dir.join("pages/images")).unwrap();
        std::fs::write(dir.join("pages/images/a.png"), b"a").unwrap();
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn, dir).unwrap();
        conn.execute_batch(r#"INSERT INTO app_date (id, date) VALUES (0, '2026-01-05');
            INSERT INTO "group" (id, plan_id, name, group_type) VALUES (1, NULL, 'n', 'notebook');"#).unwrap();
        let new = |content: String| NewPage { group_id: 1, title: "t".into(), description: None, content, audio_file: None };
        let a = crate::crud::create::create_page(new(img("pages/images/a.png")), &conn, dir).unwrap();
        let b = crate::crud::create::create_page(new(img("pages/images/a.png")), &conn, dir).unwrap();
        let b_content: String = conn.query_row("SELECT content FROM page WHERE id = ?1", [b.id], |r| r.get(0)).unwrap();
        assert!(!b_content.contains("pages/images/a.png"), "the paste got its own copy");
        let copy = extract_image_paths(&b_content).pop().unwrap();
        assert_eq!(std::fs::read(dir.join(&copy)).unwrap(), b"a");

        // A share made before the fix keeps its file until the last page lets go
        conn.execute("UPDATE page SET content = ?1 WHERE id = ?2", rusqlite::params![img("pages/images/a.png"), b.id]).unwrap();
        crate::crud::delete::delete_page(a.id, &conn, dir).unwrap();
        assert!(dir.join("pages/images/a.png").is_file());
        // Editing a page that already held the image keeps it in place rather than copying
        let page = Page { id: b.id, group_id: 1, title: "t".into(), description: None, content: img("pages/images/a.png"), audio_file: None, created_date: String::new() };
        crate::crud::update::update_page(page, &conn, dir).unwrap();
        let b_content: String = conn.query_row("SELECT content FROM page WHERE id = ?1", [b.id], |r| r.get(0)).unwrap();
        assert!(b_content.contains("pages/images/a.png"));
        crate::crud::delete::delete_page(b.id, &conn, dir).unwrap();
        assert!(!dir.join("pages/images/a.png").is_file());
    }
}
