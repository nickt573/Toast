use crate::app_utils::delete_img::delete_media_file;
use crate::app_utils::import_anki::media_spans;
use crate::app_utils::paths::to_relative;
use crate::app_utils::{save_audio::save_card_audio_file, save_img::save_card_image};
use rusqlite::Result;
use serde::{Deserialize, Serialize};
use std::path::Path;

pub const SIDES: [&str; 3] = ["front", "back", "support"];

/// One image or audio clip on a card side, kept in display order
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CardMedia {
    pub side: String,
    pub kind: String,
    pub path: String,
}

/// A card needs text or a media file on its front or its back, support alone isn't enough
pub fn require_a_side(front: &str, back: &str, media: &[CardMedia]) -> rusqlite::Result<()> {
    let filled = |text: &str, side: &str| !text.trim().is_empty() || media.iter().any(|m| m.side == side);
    if filled(front, "front") || filled(back, "back") {
        Ok(())
    } else {
        Err(rusqlite::Error::InvalidParameterName("a card needs a front or a back".into()))
    }
}

impl CardMedia {
    pub fn new(side: &str, kind: &str, path: &str) -> Self {
        CardMedia { side: side.into(), kind: kind.into(), path: path.into() }
    }
}

pub fn parse_media(raw: &str) -> Vec<CardMedia> {
    serde_json::from_str(raw).unwrap_or_default()
}

pub fn media_json(media: &[CardMedia]) -> String {
    serde_json::to_string(media).unwrap_or_else(|_| "[]".into())
}

/// Copies picked files into the card media dirs, while stored paths pass through normalized
pub fn store_media(media: &[CardMedia], app_dir: &Path) -> Result<Vec<CardMedia>> {
    let mut out = Vec::with_capacity(media.len());
    for m in media {
        if !SIDES.contains(&m.side.as_str()) {
            return Err(rusqlite::Error::InvalidParameterName(format!("unknown side {}", m.side)));
        }
        if m.path.starts_with("http") {
            out.push(m.clone());
            continue;
        }
        let stored = match m.kind.as_str() {
            "image" => save_card_image(Some(m.path.clone()), app_dir)?,
            "audio" => save_card_audio_file(Some(m.path.clone()), app_dir)?,
            other => return Err(rusqlite::Error::InvalidParameterName(format!("unknown media kind {other}"))),
        };
        if let Some(path) = stored {
            out.push(CardMedia { path, ..m.clone() });
        }
    }
    Ok(out)
}

/// Only files inside the card media dirs are ever removed, never a url
pub fn delete_card_media_file(app_dir: &Path, path: &str) {
    if to_relative(path, app_dir).starts_with("cards/") {
        delete_media_file(app_dir, Some(path.to_string()));
    }
}

fn details_spans(lower: &str) -> Vec<(usize, usize)> {
    let mut spans = Vec::new();
    let mut pos = 0;
    while let Some(rel) = lower[pos..].find("<details") {
        let start = pos + rel;
        let end = lower[start..].find("</details>").map_or(lower.len(), |i| start + i + 10);
        spans.push((start, end));
        pos = end;
    }
    spans
}

fn attr_src(tag: &str) -> Option<String> {
    let lower = tag.to_ascii_lowercase();
    for open in ["src=\"", "src='"] {
        if let Some(i) = lower.find(open) {
            let rest = &tag[i + open.len()..];
            let close = &open[4..];
            return rest.find(close).map(|j| rest[..j].to_string());
        }
    }
    None
}

/// Lifts every image and audio tag out of an imported field, in order, leaving images inside
/// a details dropdown where they are since they belong to its hidden text
pub fn split_html_media(html: &str) -> (String, Vec<(String, String)>) {
    let lower = html.to_ascii_lowercase();
    let details = details_spans(&lower);
    let mut out = String::with_capacity(html.len());
    let mut found = Vec::new();
    let mut last = 0;
    for (start, end) in media_spans(html) {
        if details.iter().any(|&(s, e)| start >= s && start < e) {
            continue;
        }
        let tag = &html[start..end];
        let kind = if lower[start..].starts_with("<img") { "image" } else { "audio" };
        out.push_str(&html[last..start]);
        last = end;
        if let Some(src) = attr_src(tag).filter(|s| !s.is_empty()) {
            found.push((kind.to_string(), src));
        }
    }
    out.push_str(&html[last..]);
    (out, found)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lifts_loose_media_in_order_and_keeps_dropdown_images() {
        let html = r#"<img src="cards/images/a.png">hi<audio controls src="cards/audio/b.mp3"></audio><details><summary>s</summary><img src="cards/images/c.png"></details><img src='cards/images/d.png'>"#;
        let (text, media) = split_html_media(html);
        assert_eq!(text, r#"hi<details><summary>s</summary><img src="cards/images/c.png"></details>"#);
        assert_eq!(
            media,
            vec![
                ("image".to_string(), "cards/images/a.png".to_string()),
                ("audio".to_string(), "cards/audio/b.mp3".to_string()),
                ("image".to_string(), "cards/images/d.png".to_string()),
            ]
        );
    }

    #[test]
    fn plain_text_passes_through() {
        assert_eq!(split_html_media("a &lt; b<br>c"), ("a &lt; b<br>c".to_string(), vec![]));
    }

    #[test]
    fn stored_paths_are_kept_and_unknown_kinds_refused() {
        let app = tempfile::tempdir().unwrap();
        let kept = store_media(&[CardMedia::new("front", "image", "cards/images/x.png")], app.path()).unwrap();
        assert_eq!(kept[0].path, "cards/images/x.png");
        assert!(store_media(&[CardMedia::new("front", "video", "a.mp4")], app.path()).is_err());
        assert!(store_media(&[CardMedia::new("side", "image", "a.png")], app.path()).is_err());
    }
}

#[cfg(test)]
mod side_tests {
    use super::*;

    #[test]
    fn one_side_needs_text_or_media() {
        let img = |side: &str| CardMedia::new(side, "image", "cards/images/a.png");
        assert!(require_a_side("f", "b", &[]).is_ok());
        assert!(require_a_side("", "", &[img("front")]).is_ok());
        assert!(require_a_side("  ", "b", &[]).is_ok());
        assert!(require_a_side("f", "", &[]).is_ok());
        assert!(require_a_side(" ", "", &[img("support")]).is_err());
        assert!(require_a_side("", "", &[]).is_err());
    }
}

