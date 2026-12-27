use crate::app_utils::paths::{is_stored_media, to_relative};
use rusqlite::{Error, Result};
use std::{fs, path::Path, path::PathBuf};

pub fn save_card_image(src_path: Option<String>, app_dir: &Path) -> Result<Option<String>> {
    let src = match src_path {
        None => return Ok(None),
        Some(p) if p.is_empty() => return Ok(None),
        Some(p) => p,
    };

    let dest_dir = app_dir.join("cards").join("images");
    std::fs::create_dir_all(&dest_dir)
        .map_err(|e| rusqlite::Error::InvalidParameterName(e.to_string()))?;

    // Already stored, either relative or a legacy absolute form, so keep it normalized
    if is_stored_media(&src, app_dir, "cards/images") {
        return Ok(Some(to_relative(&src, app_dir)));
    }

    let src_path = PathBuf::from(&src);
    let ext = src_path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("jpg")
        .to_lowercase();
    let uuid_name = crate::app_utils::paths::uuid_media_name(&ext);
    let dest = dest_dir.join(&uuid_name);
    std::fs::copy(&src_path, &dest)
        .map_err(|e| rusqlite::Error::InvalidParameterName(e.to_string()))?;

    Ok(Some(format!("cards/images/{uuid_name}")))
}

pub fn save_page_image(image_path: Option<String>, app_dir: &Path) -> Result<Option<String>> {
    let Some(image_path) = image_path else {
        return Ok(None);
    };

    // Already stored, either relative or a legacy absolute form, so keep it normalized
    if is_stored_media(&image_path, app_dir, "pages/images") {
        return Ok(Some(to_relative(&image_path, app_dir)));
    }

    let src = Path::new(&image_path);

    let ext = src.extension().and_then(|e| e.to_str()).unwrap_or("png").to_lowercase();

    let images_dir = app_dir.join("pages").join("images");

    fs::create_dir_all(&images_dir).map_err(|e| Error::InvalidParameterName(e.to_string()))?;

    let filename = crate::app_utils::paths::uuid_media_name(&ext);
    let dest = images_dir.join(&filename);

    fs::copy(src, &dest).map_err(|e| Error::InvalidParameterName(e.to_string()))?;

    Ok(Some(format!("pages/images/{filename}")))
}

#[cfg(test)]
mod tests {
    #[test]
    fn page_images_lowercase_their_extension() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("Photo.PNG");
        std::fs::write(&src, b"img").unwrap();
        let app = tmp.path().join("app");
        let page = super::save_page_image(Some(src.to_string_lossy().into()), &app).unwrap().unwrap();
        assert!(page.starts_with("pages/images/") && page.ends_with(".png"), "{page}");
        assert!(app.join(&page).is_file());
    }
}
