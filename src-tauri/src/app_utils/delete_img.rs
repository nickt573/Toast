use std::{fs, path::Path};

/// Deletes a stored media file, resolving relative paths against the app data dir.
pub fn delete_media_file(app_dir: &Path, stored_path: Option<String>) {
    let Some(path) = stored_path else {
        return;
    };
    if path.is_empty() {
        return;
    }
    // Only ever inside the media dirs, whatever path a pulled or imported database holds
    if let Some(target) = crate::app_utils::paths::stored_media_file(app_dir, &path) {
        let _ = fs::remove_file(target);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_files_in_the_media_dirs_are_deleted() {
        let tmp = tempfile::tempdir().unwrap();
        let app = tmp.path().join("app");
        fs::create_dir_all(app.join("pages/images")).unwrap();
        fs::write(app.join("pages/images/a.png"), b"a").unwrap();
        fs::write(app.join("database.db"), b"db").unwrap();
        let outside = tmp.path().join("mine.txt");
        fs::write(&outside, b"x").unwrap();
        for path in [outside.to_str().unwrap(), "database.db", "pages/images/../../database.db", "../mine.txt"] {
            delete_media_file(&app, Some(path.to_string()));
        }
        assert!(outside.exists() && app.join("database.db").exists());
        delete_media_file(&app, Some("pages/images/a.png".into()));
        assert!(!app.join("pages/images/a.png").exists());
    }
}
