use crate::app_utils::card_media::{require_a_side, split_html_media, CardMedia};
use crate::crud::create::{create_card_imported, create_deck};
use crate::crud::models::*;
use rusqlite::{Connection, Result};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

const FIELD_SEP: char = '\x1f';

/// Strip inline event-handler attributes from imported Anki HTML so it can't run scripts,
/// scanning bytes and jumping past each attribute name and its quoted value
fn strip_event_handlers(html: &str) -> String {
    let b = html.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let is_ws = matches!(b[i], b' ' | b'\t' | b'\n' | b'\r' | b'/');
        if is_ws
            && i + 3 < b.len()
            && b[i + 1].to_ascii_lowercase() == b'o'
            && b[i + 2].to_ascii_lowercase() == b'n'
            && b[i + 3].is_ascii_alphabetic()
        {
            let mut j = i + 3;
            while j < b.len() && b[j].is_ascii_alphabetic() {
                j += 1;
            }
            let mut k = j;
            while k < b.len() && matches!(b[k], b' ' | b'\t') {
                k += 1;
            }
            if k < b.len() && b[k] == b'=' {
                k += 1;
                while k < b.len() && matches!(b[k], b' ' | b'\t') {
                    k += 1;
                }
                if k < b.len() && (b[k] == b'"' || b[k] == b'\'') {
                    let q = b[k];
                    k += 1;
                    while k < b.len() && b[k] != q {
                        k += 1;
                    }
                    if k < b.len() {
                        k += 1;
                    }
                } else {
                    while k < b.len() && !matches!(b[k], b' ' | b'\t' | b'\n' | b'\r' | b'>') {
                        k += 1;
                    }
                }
                out.push(b[i]); // keep the leading whitespace
                i = k;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| html.to_string())
}

/// Elements whose content a browser reads by other rules, so a tag scan can't be trusted near them
const RAW_CONTENT: [&str; 10] =
    ["<!", "<style", "<textarea", "<title", "<xmp", "<noscript", "<iframe", "<svg", "<math", "<plaintext"];

/// Drops event handlers from inside tags only, following the browser's own attribute rules, and
/// writes every src in the one form rewrite_media looks for
fn clean_tags(html: &str) -> String {
    let lower = html.to_ascii_lowercase();
    if RAW_CONTENT.iter().any(|t| lower.contains(t)) {
        return strip_event_handlers(html);
    }
    let b = html.as_bytes();
    let space = |c: u8| matches!(c, b' ' | b'\t' | b'\n' | b'\r' | b'\x0c');
    let mut out = String::with_capacity(html.len());
    let mut i = 0;
    while let Some(lt) = html[i..].find('<').map(|n| i + n) {
        out.push_str(&html[i..lt]);
        let name_at = lt + 1 + usize::from(b.get(lt + 1) == Some(&b'/'));
        if !b.get(name_at).is_some_and(|c| c.is_ascii_alphabetic()) {
            out.push('<');
            i = lt + 1;
            continue;
        }
        let mut p = name_at;
        while p < b.len() && !space(b[p]) && b[p] != b'/' && b[p] != b'>' {
            p += 1;
        }
        out.push_str(&html[lt..p]);
        loop {
            let gap = p;
            while p < b.len() && (space(b[p]) || b[p] == b'/') {
                p += 1;
            }
            if p >= b.len() || b[p] == b'>' {
                out.push_str(&html[gap..p]);
                break;
            }
            let start = p;
            p += 1;
            while p < b.len() && !space(b[p]) && !matches!(b[p], b'/' | b'>' | b'=') {
                p += 1;
            }
            let name = &html[start..p];
            let mut end = p;
            let mut value = None;
            while p < b.len() && space(b[p]) {
                p += 1;
            }
            if b.get(p) == Some(&b'=') {
                p += 1;
                while p < b.len() && space(b[p]) {
                    p += 1;
                }
                match b.get(p) {
                    Some(q @ (b'"' | b'\'')) => {
                        let from = p + 1;
                        let to = html[from..].find(*q as char).map_or(b.len(), |n| from + n);
                        value = Some(&html[from..to]);
                        p = (to + 1).min(b.len());
                    }
                    _ => {
                        let from = p;
                        while p < b.len() && !space(b[p]) && b[p] != b'>' {
                            p += 1;
                        }
                        value = Some(&html[from..p]);
                    }
                }
                end = p;
            } else {
                p = end;
            }
            let handler = name.len() > 2 && name.as_bytes()[..2].eq_ignore_ascii_case(b"on");
            if handler {
                out.push(' ');
                continue;
            }
            out.push_str(&html[gap..start]);
            match value {
                Some(v) if name.eq_ignore_ascii_case("src") && !v.contains('"') => {
                    out.push_str(&format!("src=\"{v}\""));
                }
                _ => out.push_str(&html[start..end]),
            }
        }
        i = p;
    }
    out.push_str(&html[i..]);
    out
}

fn percent_decode(text: &str) -> String {
    let b = text.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let hex = (b[i] == b'%').then(|| text.get(i + 1..i + 3)).flatten();
        match hex.and_then(|h| u8::from_str_radix(h, 16).ok()) {
            Some(byte) => {
                out.push(byte);
                i += 3;
            }
            None => {
                out.push(b[i]);
                i += 1;
            }
        }
    }
    String::from_utf8(out).unwrap_or_else(|_| text.to_string())
}

/// The name a file carries in the package, since a card writes it escaped, percent-encoded or both
fn bundled_name<'a>(name: &str, sources: &'a HashMap<String, PathBuf>) -> Option<(&'a String, &'a PathBuf)> {
    let unescaped = name
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&nbsp;", "\u{a0}")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&");
    [name.to_string(), percent_decode(name), percent_decode(&unescaped), unescaped]
        .iter()
        .find_map(|n| sources.get_key_value(n))
}

fn strip_scripts(html: &str) -> String {
    let mut result = String::new();
    let mut rest = html;
    loop {
        let lower = rest.to_ascii_lowercase();
        match lower.find("<script") {
            None => {
                result.push_str(rest);
                break;
            }
            Some(start) => {
                result.push_str(&rest[..start]);
                match lower[start..].find("</script>") {
                    None => {
                        break;
                    }
                    Some(end) => {
                        rest = &rest[start + end + 9..];
                    }
                }
            }
        }
    }
    result
}

/// Splits fill in the blank text into the question, blanks shown as ___ with any hint, and its answers in order
fn split_cloze(html: &str) -> (String, Vec<String>) {
    let mut answers = Vec::new();
    let question = blank_out(html, &mut answers);
    (question, answers)
}

/// The text after a blank's opening {{c1:: when one starts here
fn cloze_start(text: &str) -> Option<&str> {
    let rest = text.strip_prefix("{{c")?;
    let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
    rest[digits..].strip_prefix("::").filter(|_| digits > 0)
}

fn blank_out(html: &str, answers: &mut Vec<String>) -> String {
    let mut out = String::new();
    let mut rest = html;
    while let Some(at) = rest.find("{{c") {
        out.push_str(&rest[..at]);
        let Some(body) = cloze_start(&rest[at..]) else {
            out.push_str("{{c");
            rest = &rest[at + 3..];
            continue;
        };
        // Blanks can hold blanks, so the end is the first }} that closes this one
        let (mut depth, mut pos, mut hint, mut end) = (0, 0, None, None);
        while pos < body.len() {
            let here = &body[pos..];
            if cloze_start(here).is_some() {
                depth += 1;
                pos += 3;
            } else if here.starts_with("}}") {
                if depth == 0 {
                    end = Some(pos);
                    break;
                }
                depth -= 1;
                pos += 2;
            } else if depth == 0 && hint.is_none() && here.starts_with("::") {
                hint = Some(pos);
                pos += 2;
            } else {
                pos += here.chars().next().map_or(1, char::len_utf8);
            }
        }
        let Some(end) = end else {
            out.push_str(&rest[at..]);
            return out;
        };
        let answer = &body[..hint.unwrap_or(end)];
        // The outer blank hides the inner ones, so its answer reads as whole text
        let mut inner = Vec::new();
        answers.push(if answer.contains("{{c") { reveal(answer, &mut inner) } else { answer.to_string() });
        out.push_str("___");
        if let Some(hint) = hint.map(|h| body[h + 2..end].trim()).filter(|h| !h.is_empty()) {
            out.push_str(&format!(" ({hint})"));
        }
        rest = &body[end + 2..];
    }
    out.push_str(rest);
    out
}

/// Text with its blanks filled in
fn reveal(html: &str, found: &mut Vec<String>) -> String {
    let blanked = blank_out(html, found);
    let mut out = String::new();
    let mut rest = blanked.as_str();
    for answer in found.iter() {
        let Some(at) = rest.find("___") else { break };
        out.push_str(&rest[..at]);
        out.push_str(answer);
        rest = &rest[at + 3..];
    }
    out.push_str(rest);
    out
}

const QUESTION: &str = " (question)";
const ANSWER: &str = " (answer)";

/// What a picked field name stands for in one note type: its field, and whether only the blanks' answers
fn resolve_field(name: &str, layout: &[String]) -> Option<(usize, bool)> {
    let at = |n: &str| layout.iter().position(|f| f == n);
    at(name)
        .map(|ord| (ord, false))
        .or_else(|| name.strip_suffix(QUESTION).and_then(at).map(|ord| (ord, false)))
        .or_else(|| name.strip_suffix(ANSWER).and_then(at).map(|ord| (ord, true)))
}

pub fn media_spans(html: &str) -> Vec<(usize, usize)> {
    let lower = html.to_ascii_lowercase();
    let mut spans = Vec::new();
    let mut pos = 0;
    while let Some(rel) = lower[pos..].find('<') {
        let start = pos + rel;
        let rest = &lower[start + 1..];
        let name_len = rest.bytes().take_while(|c| c.is_ascii_alphanumeric()).count();
        let name = &rest[..name_len];
        let Some(close) = lower[start..].find('>').map(|i| start + i + 1) else { break };
        let end = match name {
            "img" => close,
            "audio" if lower[..close].ends_with("/>") => close,
            "audio" => lower[close..].find("</audio>").map_or(close, |i| close + i + 8),
            _ => {
                pos = start + 1;
                continue;
            }
        };
        spans.push((start, end));
        pos = end;
    }
    spans
}

fn has_visible_text(html: &str) -> bool {
    let mut in_tag = false;
    let text: String = html
        .chars()
        .filter(|&c| match c {
            '<' => { in_tag = true; false }
            '>' => { in_tag = false; false }
            _ => !in_tag,
        })
        .collect();
    !text.replace("&nbsp;", "").trim().is_empty()
}

const DROP_WITH_CONTENT: [&str; 14] = [
    "script", "style", "iframe", "object", "audio", "video", "svg", "math", "template",
    "noscript", "form", "textarea", "select", "title",
];
const DROP_TAG: [&str; 8] = ["img", "embed", "link", "meta", "base", "source", "track", "input"];

// Text is left alone so typed characters stay literal, only tags are cleaned
fn sanitize_edited_html(edited: &str) -> String {
    let mut out = String::with_capacity(edited.len());
    let mut rest = edited;
    while let Some(lt) = rest.find('<') {
        out.push_str(&rest[..lt]);
        let after = &rest[lt..];
        let Some(gt) = after.find('>') else {
            out.push_str("&lt;");
            rest = &after[1..];
            continue;
        };
        let tag = &after[..=gt];
        rest = &after[gt + 1..];
        let name = tag[1..]
            .trim_start_matches('/')
            .bytes()
            .take_while(|c| c.is_ascii_alphanumeric())
            .map(|c| c.to_ascii_lowercase() as char)
            .collect::<String>();
        if DROP_WITH_CONTENT.contains(&name.as_str()) {
            if !tag.starts_with("</") {
                let close = format!("</{name}");
                rest = match rest.to_ascii_lowercase().find(&close) {
                    Some(i) => rest[i..].find('>').map_or("", |j| &rest[i + j + 1..]),
                    None => "",
                };
            }
            continue;
        }
        if DROP_TAG.contains(&name.as_str()) {
            continue;
        }
        let mut cleaned = strip_event_handlers(tag);
        for scheme in ["javascript:", "vbscript:"] {
            while let Some(i) = cleaned.to_ascii_lowercase().find(scheme) {
                cleaned.replace_range(i..i + scheme.len(), "");
            }
        }
        out.push_str(&cleaned);
    }
    out.push_str(rest);
    out
}

pub fn strip_template_tokens(html: &str) -> String {
    let mut out = String::new();
    let mut rest = html;
    while let Some(start) = rest.find("{{") {
        let Some(end) = rest[start..].find("}}") else { break };
        out.push_str(&rest[..start]);
        rest = &rest[start + end + 2..];
    }
    out.push_str(rest);
    out
}

pub fn merge_edited_html(stored: &str, edited: &str) -> String {
    let mut leading = String::new();
    let mut trailing = String::new();
    for (start, end) in media_spans(stored) {
        let tag = &stored[start..end];
        if has_visible_text(&stored[..start]) {
            trailing.push_str(tag);
        } else {
            leading.push_str(tag);
        }
    }
    format!("{leading}{}{trailing}", sanitize_edited_html(edited))
}

/// Copies one extracted media file into the cards dir under a fresh UUID name
fn copy_media_file(src: &Path, filename: &str, app_dir: &Path) -> Option<String> {
    let ext = Path::new(filename)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();
    let is_audio = matches!(ext.as_str(), "mp3" | "wav" | "ogg" | "opus" | "m4a" | "mp4" | "flac" | "webm");

    let subdir = if is_audio { "cards/audio" } else { "cards/images" };
    let dest_dir = app_dir.join(subdir);
    if std::fs::create_dir_all(&dest_dir).is_err() {
        return None;
    }

    let safe_name = crate::app_utils::paths::uuid_media_name(&ext);
    let dest = dest_dir.join(&safe_name);
    if std::fs::copy(src, &dest).is_ok() {
        Some(format!("{subdir}/{safe_name}"))
    } else {
        None
    }
}

/// Distinct media filenames a deck referenced but did not bundle, so import can tell the
/// user rather than leave broken tags on the card
#[derive(Default)]
struct MissingMedia {
    audio: HashSet<String>,
    images: HashSet<String>,
}

/// Rewrite src values in place and turn Anki sound tags into audio tags, copying files on
/// first reference, and every branch must advance the cursor or it loops forever
fn rewrite_media(
    html: &str,
    sources: &HashMap<String, PathBuf>,
    app_dir: &Path,
    copies: &mut HashMap<String, String>,
    missing: &mut MissingMedia,
) -> String {
    let mut result = html.to_string();
    let mut pos = 0;

    while pos < result.len() {
        let src_dq = result[pos..]
            .find("src=\"")
            .map(|i| (i + pos, 5usize, '"', false));
        let src_sq = result[pos..]
            .find("src='")
            .map(|i| (i + pos, 5usize, '\'', false));
        let sound = result[pos..]
            .find("[sound:")
            .map(|i| (i + pos, 7usize, ']', true));

        let next = [src_dq, src_sq, sound]
            .into_iter()
            .flatten()
            .min_by_key(|(i, _, _, _)| *i);

        match next {
            None => break,
            Some((start, prefix_len, end_char, is_sound)) => {
                let after = &result[start + prefix_len..];
                if let Some(end) = after.find(end_char) {
                    let filename = after[..end].to_string();
                    let dest = match copies.get(&filename) {
                        Some(d) => Some(d.clone()),
                        None => bundled_name(&filename, sources).and_then(|(real, src)| {
                            let copied = copy_media_file(src, real, app_dir);
                            if let Some(ref d) = copied {
                                copies.insert(filename.clone(), d.clone());
                            }
                            copied
                        }),
                    };
                    if let Some(dest) = dest {
                        if is_sound {
                            let audio_tag = format!("<audio controls src=\"{}\"></audio>", dest);
                            let tag_end = start + prefix_len + end + 1;
                            result.replace_range(start..tag_end, &audio_tag);
                            pos = start + audio_tag.len();
                        } else {
                            let from = start + prefix_len;
                            let to = from + end;
                            result.replace_range(from..to, &dest);
                            pos = from + dest.len();
                        }
                    } else if is_sound {
                        // The file was not bundled, so drop the tag rather than leave raw text
                        missing.audio.insert(filename);
                        let tag_end = start + prefix_len + end + 1;
                        result.replace_range(start..tag_end, "");
                        pos = start;
                    } else {
                        // Drop the whole <img> so it can't render a broken-image box
                        missing.images.insert(filename);
                        let tag_open = result[..start].rfind('<');
                        let is_img = tag_open
                            .and_then(|o| result.get(o..o + 4))
                            .map(|s| s.eq_ignore_ascii_case("<img"))
                            .unwrap_or(false);
                        let tag_close = result[start..].find('>').map(|i| start + i);
                        match (tag_open, tag_close) {
                            (Some(o), Some(c)) if is_img => {
                                result.replace_range(o..c + 1, "");
                                pos = o;
                            }
                            _ => {
                                let from = start + prefix_len;
                                let to = from + end;
                                result.replace_range(from..to, "");
                                pos = from;
                            }
                        }
                    }
                } else {
                    pos = start + prefix_len;
                }
            }
        }
    }

    result
}

fn open_anki_db(tmp_dir: &tempfile::TempDir) -> Result<Connection> {
    let p21b = tmp_dir.path().join("collection.anki21b");
    let p21 = tmp_dir.path().join("collection.anki21");
    let p2 = tmp_dir.path().join("collection.anki2");
    // Checked before anki2, since newer exports also ship a stub anki2 telling old clients to update
    let path = if p21.exists() {
        p21
    } else if p21b.exists() {
        // Anki's newer export compresses the collection, which SQLite cannot open
        return Err(rusqlite::Error::InvalidParameterName(
            "This deck uses Anki's newer format. In Anki, re-export it with \"Support older Anki versions\" checked, then try again.".to_string(),
        ));
    } else {
        p2
    };
    Connection::open(&path).map_err(|e| rusqlite::Error::InvalidParameterName(e.to_string()))
}

const MAX_ZIP_ENTRIES: usize = 10_000;
const MAX_ZIP_FILE_BYTES: u64 = 100 * 1024 * 1024; // 100 MB per file
const MAX_ZIP_TOTAL_BYTES: u64 = 500 * 1024 * 1024; // 500 MB total

fn extract_zip(apkg_path: &str) -> Result<tempfile::TempDir> {
    let tmp_dir =
        tempfile::tempdir().map_err(|e| rusqlite::Error::InvalidParameterName(e.to_string()))?;
    let apkg_file = std::fs::File::open(apkg_path)
        .map_err(|e| rusqlite::Error::InvalidParameterName(e.to_string()))?;
    let mut archive = zip::ZipArchive::new(apkg_file)
        .map_err(|e| rusqlite::Error::InvalidParameterName(e.to_string()))?;

    if archive.len() > MAX_ZIP_ENTRIES {
        return Err(rusqlite::Error::InvalidParameterName(format!(
            "Archive has too many entries ({}); maximum is {}.",
            archive.len(),
            MAX_ZIP_ENTRIES
        )));
    }

    let mut total_bytes: u64 = 0;

    for i in 0..archive.len() {
        let mut file = archive
            .by_index(i)
            .map_err(|e| rusqlite::Error::InvalidParameterName(e.to_string()))?;

        // Reject path traversal attempts
        let Some(name) = file.enclosed_name() else { continue };
        let out_path = tmp_dir.path().join(name);

        if file.is_dir() {
            std::fs::create_dir_all(&out_path)
                .map_err(|e| rusqlite::Error::InvalidParameterName(e.to_string()))?;
        } else {
            if file.size() > MAX_ZIP_FILE_BYTES {
                continue; // Skip individual files that are too large
            }
            let mut out = std::fs::File::create(&out_path)
                .map_err(|e| rusqlite::Error::InvalidParameterName(e.to_string()))?;
            let written = std::io::copy(&mut file, &mut out)
                .map_err(|e| rusqlite::Error::InvalidParameterName(e.to_string()))?;
            total_bytes += written;
            if total_bytes > MAX_ZIP_TOTAL_BYTES {
                return Err(rusqlite::Error::InvalidParameterName(
                    "Archive total extraction size exceeds 500 MB limit.".to_string(),
                ));
            }
        }
    }
    Ok(tmp_dir)
}

fn read_deck_name(anki_conn: &Connection) -> String {
    let decks_json: String = anki_conn
        .query_row("SELECT decks FROM col LIMIT 1", [], |row| row.get(0))
        .unwrap_or_else(|_| "{}".to_string());

    let decks_val: Value =
        serde_json::from_str(&decks_json).unwrap_or(Value::Object(Default::default()));

    // id 1 is Anki's built-in Default deck, so the imported deck is any other
    decks_val
        .as_object()
        .and_then(|m| m.values().find(|d| d["id"].as_i64().unwrap_or(0) != 1))
        .and_then(|d| d["name"].as_str())
        .unwrap_or("Imported Anki Deck")
        .to_string()
}

/// Maps Anki media filenames to their extracted temp-file paths
fn media_sources(tmp_dir: &tempfile::TempDir) -> Result<HashMap<String, PathBuf>> {
    let media_manifest_path = tmp_dir.path().join("media");
    let media_json: HashMap<String, String> = if media_manifest_path.exists() {
        let content = std::fs::read_to_string(&media_manifest_path)
            .map_err(|e| rusqlite::Error::InvalidParameterName(e.to_string()))?;
        serde_json::from_str(&content)
            .map_err(|e| rusqlite::Error::InvalidParameterName(e.to_string()))?
    } else {
        HashMap::new()
    };

    let mut sources: HashMap<String, PathBuf> = HashMap::new();
    for (num_key, filename) in &media_json {
        // Anki numbers its files, and any other key could point outside the package
        if filename.starts_with('_') || num_key.is_empty() || !num_key.bytes().all(|c| c.is_ascii_digit()) {
            continue;
        }
        let src = tmp_dir.path().join(num_key);
        if !src.exists() {
            continue;
        }
        sources.insert(filename.clone(), src);
    }
    Ok(sources)
}

/// A selectable field on the mapping screen, where samples are what you map against since
/// names misdescribe, and note_count is how many notes actually fill it
#[derive(serde::Serialize)]
pub struct AnkiField {
    pub name: String,
    pub note_count: i64,
    pub samples: Vec<AnkiSample>,
}

/// One note's value for a field, where media names the kinds it carries so the UI can
/// describe them rather than print them, since the field holds a file and not a word
#[derive(serde::Serialize, PartialEq, Clone, Debug)]
pub struct AnkiSample {
    pub text: String,
    pub media: Vec<String>,
}

impl AnkiSample {
    fn is_empty(&self) -> bool {
        self.text.is_empty() && self.media.is_empty()
    }
}

pub const SAMPLES_PER_FIELD: usize = 8;
pub const SAMPLE_MAX_CHARS: usize = 90;

/// Flattens a raw Anki field to a short line of plain text plus the media it holds
fn preview_sample(raw: &str) -> AnkiSample {
    let mut media: Vec<String> = Vec::new();

    let mut text = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(start) = rest.find("[sound:") {
        text.push_str(&rest[..start]);
        match rest[start..].find(']') {
            Some(end) => {
                if !media.iter().any(|m| m == "audio") {
                    media.push("audio".to_string());
                }
                rest = &rest[start + end + 1..];
            }
            None => break,
        }
    }
    text.push_str(rest);

    let mut out = String::with_capacity(text.len());
    let mut depth = 0usize;
    let mut tag = String::new();
    for c in text.chars() {
        match c {
            '<' => {
                depth += 1;
                tag.clear();
            }
            '>' if depth > 0 => {
                depth -= 1;
                if tag.starts_with("img") && !media.iter().any(|m| m == "image") {
                    media.push("image".to_string());
                }
            }
            _ if depth > 0 => tag.push(c.to_ascii_lowercase()),
            _ => out.push(c),
        }
    }

    let out = out.replace("&nbsp;", " ").replace("&amp;", "&");
    let mut text = out.split_whitespace().collect::<Vec<_>>().join(" ");

    if text.chars().count() > SAMPLE_MAX_CHARS {
        text = text.chars().take(SAMPLE_MAX_CHARS).collect::<String>() + "…";
    }

    AnkiSample { text, media }
}

/// One field's tally and the few different values it previews
#[derive(Default)]
pub struct FieldScan {
    pub filled: i64,
    samples: Vec<AnkiSample>,
}

impl FieldScan {
    /// Counts a note's value and may keep it to preview, so every part of the deck has a chance of showing
    pub fn add(&mut self, sample: AnkiSample, rng: &mut Rng) {
        if sample.is_empty() {
            return;
        }
        self.filled += 1;
        if self.samples.contains(&sample) {
            return;
        }
        if self.samples.len() < SAMPLES_PER_FIELD {
            self.samples.push(sample);
        } else if let Some(slot) = self.samples.get_mut((rng.next() % self.filled as u64) as usize) {
            *slot = sample;
        }
    }

    pub fn into_field(self, name: String) -> AnkiField {
        AnkiField { name, note_count: self.filled, samples: self.samples }
    }
}

/// Deterministic xorshift, enough to spread samples across the deck without an RNG crate
pub struct Rng(u64);

impl Default for Rng {
    fn default() -> Self {
        Rng(0x9E3779B97F4A7C15)
    }
}

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
}

type Models = HashMap<i64, Vec<String>>;

fn each_note(conn: &Connection, mut each: impl FnMut(i64, &str)) -> std::result::Result<(), String> {
    let mut stmt = conn.prepare("SELECT mid, flds FROM notes").map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)))
        .map_err(|e| e.to_string())?;
    rows.filter_map(|r| r.ok()).for_each(|(mid, flds)| each(mid, &flds));
    Ok(())
}

/// Every field to map, in order, with how many notes fill it and what a few of them hold
fn scan_fields(conn: &Connection, models: &Models, order: &[String]) -> std::result::Result<Vec<AnkiField>, String> {
    // Each field counts twice, as its question and as the answers its blanks hide
    let mut scans: Vec<(FieldScan, FieldScan)> = order.iter().map(|_| Default::default()).collect();
    let place: HashMap<&str, usize> = order.iter().enumerate().map(|(i, n)| (n.as_str(), i)).collect();
    let mut rng = Rng::default();
    each_note(conn, |mid, flds| {
        let Some(layout) = models.get(&mid) else { return };
        for (name, value) in layout.iter().zip(flds.split(FIELD_SEP)) {
            let Some(&at) = place.get(name.as_str()) else { continue };
            let (question, answers) = split_cloze(value);
            scans[at].0.add(preview_sample(&question), &mut rng);
            if !answers.is_empty() {
                scans[at].1.add(preview_sample(&answers.join(", ")), &mut rng);
            }
        }
    })?;

    let mut fields = Vec::new();
    for (name, (whole, hidden)) in order.iter().zip(scans) {
        let (question, answer) = (format!("{name}{QUESTION}"), format!("{name}{ANSWER}"));
        if hidden.filled > 0 && !order.contains(&question) && !order.contains(&answer) {
            fields.push(whole.into_field(question));
            fields.push(hidden.into_field(answer));
        } else {
            fields.push(whole.into_field(name.clone()));
        }
    }
    Ok(fields)
}

#[derive(serde::Serialize)]
pub struct AnkiPeek {
    pub deck_name: String,
    pub total_notes: i64,
    pub fields: Vec<AnkiField>,
}

/// Field names of every note type, keyed by note-type id and kept in Anki's own order
fn read_models(anki_conn: &Connection) -> std::result::Result<HashMap<i64, Vec<String>>, String> {
    let col_models_json: String = anki_conn
        .query_row("SELECT models FROM col LIMIT 1", [], |row| row.get(0))
        .or_else(|_| {
            anki_conn.query_row(
                "SELECT json_extract(json, '$.models') FROM col LIMIT 1",
                [],
                |row| row.get(0),
            )
        })
        .map_err(|e| e.to_string())?;

    let models: Value = serde_json::from_str(&col_models_json).map_err(|e| e.to_string())?;

    let mut out: HashMap<i64, Vec<String>> = HashMap::new();
    if let Value::Object(ref m) = models {
        for (mid, model) in m {
            let Ok(mid) = mid.parse::<i64>() else { continue };
            let Some(arr) = model["flds"].as_array() else { continue };
            let mut flds: Vec<(i64, String)> = arr
                .iter()
                .filter_map(|f| {
                    let name = f["name"].as_str()?.to_string();
                    Some((f["ord"].as_i64().unwrap_or(0), name))
                })
                .collect();
            flds.sort_by_key(|(ord, _)| *ord);
            out.insert(mid, flds.into_iter().map(|(_, name)| name).collect());
        }
    }
    Ok(out)
}

/// Union of field names across every note type with notes, ordered by heaviest use, and
/// mapping by name rather than position keeps a multi-note-type deck from scrambling
pub fn peek_anki_fields(apkg_path: &str) -> std::result::Result<AnkiPeek, String> {
    let tmp_dir = extract_zip(apkg_path).map_err(|e| e.to_string())?;
    let anki_conn = open_anki_db(&tmp_dir).map_err(|e| e.to_string())?;

    let deck_name = read_deck_name(&anki_conn);
    let models = read_models(&anki_conn)?;
    let mut total_notes: i64 = 0;
    let mut per_model: HashMap<i64, i64> = HashMap::new();
    each_note(&anki_conn, |mid, _| {
        total_notes += 1;
        *per_model.entry(mid).or_insert(0) += 1;
    })?;

    // Biggest note type first so its fields lead the list
    let mut used: Vec<(&i64, &i64)> = per_model.iter().filter(|(_, &c)| c > 0).collect();
    used.sort_by(|a, b| b.1.cmp(a.1));

    let mut order: Vec<String> = Vec::new();
    for (mid, _) in used {
        let Some(fields) = models.get(mid) else { continue };
        for name in fields {
            if !order.contains(name) {
                order.push(name.clone());
            }
        }
    }

    if order.is_empty() {
        return Ok(AnkiPeek {
            deck_name,
            total_notes,
            fields: vec![
                AnkiField { name: "Field 1".to_string(), note_count: 0, samples: vec![] },
                AnkiField { name: "Field 2".to_string(), note_count: 0, samples: vec![] },
            ],
        });
    }

    let fields = scan_fields(&anki_conn, &models, &order)?;
    Ok(AnkiPeek { deck_name, total_notes, fields })
}

/// Join the selected field names for one note, resolving each against the note's own type,
/// and missing names and empty values are skipped so they don't leave stray dividers
fn collect_fields(selected: &[String], layout: &[String], values: &[&str]) -> String {
    selected
        .iter()
        .filter_map(|name| {
            let (ord, answer) = resolve_field(name, layout)?;
            let (question, answers) = split_cloze(values.get(ord)?);
            let stripped = strip_template_tokens(&if answer { answers.join(", ") } else { question });
            (!stripped.trim().is_empty()).then_some(stripped)
        })
        .collect::<Vec<_>>()
        .join("<hr/>")
}

/// Moves a field's images and audio into the card's media list, the same one hand-made cards use
/// Markup that would show nothing comes back empty, so a side counts as filled only when it is
fn lift_media(html: String, side: &str, media: &mut Vec<CardMedia>) -> String {
    let (text, found) = split_html_media(&html);
    media.extend(found.iter().map(|(kind, path)| CardMedia::new(side, kind, path)));
    if has_visible_text(&text) || !media_spans(&text).is_empty() { text } else { String::new() }
}

fn lift_support(html: Option<String>, media: &mut Vec<CardMedia>) -> Option<String> {
    html.map(|h| lift_media(h, "support", media)).filter(|t| !t.trim().is_empty())
}

/// Import outcome, including how many distinct media files the deck referenced but never
/// bundled so the caller can surface it
#[derive(Debug, serde::Serialize)]
pub struct ImportResult {
    pub deck_id: i64,
    pub card_count: usize,
    /// Notes left out because both their front and their back would be blank
    pub skipped: usize,
    pub missing_audio: usize,
    pub missing_images: usize,
}

pub fn import_anki_deck(
    apkg_path: &str,
    app_dir: &Path,
    conn: &mut Connection,
    deck_name: String,
    front_fields: Vec<String>,
    back_fields: Vec<String>,
    support_fields: Vec<String>,
    create_flipped: bool,
    show_similar: bool,
) -> Result<ImportResult> {
    let tmp_dir = extract_zip(apkg_path)?;
    let anki_conn = open_anki_db(&tmp_dir)?;
    let sources = media_sources(&tmp_dir)?;
    let models = read_models(&anki_conn)
        .map_err(rusqlite::Error::InvalidParameterName)?;

    struct NoteRow {
        mid: i64,
        flds: String,
    }

    let notes: Vec<NoteRow> = {
        let mut stmt = anki_conn.prepare("SELECT mid, flds FROM notes")?;
        let rows = stmt
            .query_map([], |row| {
                Ok(NoteRow {
                    mid: row.get(0)?,
                    flds: row.get(1)?,
                })
            })?
            .filter_map(|r| r.ok())
            .collect();
        rows
    };

    let tx = conn.transaction()?;
    let new_deck = create_deck(deck_name, &*tx)?;

    let mut card_count = 0;
    let mut skipped = 0;
    let mut missing = MissingMedia::default();

    for note in notes {
        let raw_fields: Vec<&str> = note.flds.split(FIELD_SEP).collect();
        // Field order is per note type and one file can hold several layouts, so resolve
        // the selected names per note type rather than by ordinal
        let Some(layout) = models.get(&note.mid) else {
            skipped += 1;
            continue;
        };

        let front_cloze = collect_fields(&front_fields, layout, &raw_fields);
        let back_cloze = collect_fields(&back_fields, layout, &raw_fields);
        let support_cloze = collect_fields(&support_fields, layout, &raw_fields);

        let front_html = clean_tags(&strip_scripts(&front_cloze));
        let back_html = clean_tags(&strip_scripts(&back_cloze));
        let support_html = clean_tags(&strip_scripts(&support_cloze));

        let mut card_media: HashMap<String, String> = HashMap::new();
        let front_clean = rewrite_media(&front_html, &sources, app_dir, &mut card_media, &mut missing);
        let back_clean = rewrite_media(&back_html, &sources, app_dir, &mut card_media, &mut missing);
        let support_clean = if support_html.trim().is_empty() {
            None
        } else {
            Some(rewrite_media(&support_html, &sources, app_dir, &mut card_media, &mut missing))
        };

        let mut media = Vec::new();
        let new_card = NewCard {
            group_id: new_deck.id,
            front: lift_media(front_clean, "front", &mut media),
            back: lift_media(back_clean, "back", &mut media),
            show_similar: show_similar,
            is_uploaded: true,
            import_source: Some("anki".to_string()),
            support: lift_support(support_clean, &mut media),
            media,
        };

        // Checked last, once files missing from the package are gone from both sides
        if require_a_side(&new_card.front, &new_card.back, &new_card.media).is_err() {
            skipped += 1;
            continue;
        }
        create_card_imported(new_card, &tx)?;
        card_count += 1;

        if create_flipped {
            // A fresh media map, so the flipped copy gets its own file copies
            let mut flipped_copies: HashMap<String, String> = HashMap::new();
            let flipped_front = rewrite_media(&back_html, &sources, app_dir, &mut flipped_copies, &mut missing);
            let flipped_back = rewrite_media(&front_html, &sources, app_dir, &mut flipped_copies, &mut missing);
            let flipped_support = if support_html.trim().is_empty() {
                None
            } else {
                Some(rewrite_media(&support_html, &sources, app_dir, &mut flipped_copies, &mut missing))
            };

            let mut flipped_media = Vec::new();
            let flipped = NewCard {
                group_id: new_deck.id,
                front: lift_media(flipped_front, "front", &mut flipped_media),
                back: lift_media(flipped_back, "back", &mut flipped_media),
                show_similar: show_similar,
                is_uploaded: true,
                import_source: Some("anki".to_string()),
                support: lift_support(flipped_support, &mut flipped_media),
                media: flipped_media,
            };
            create_card_imported(flipped, &tx)?;
            card_count += 1;
        }
    }

    if card_count == 0 {
        return Err(rusqlite::Error::InvalidParameterName(
            "Every card would be blank with these fields.".into(),
        ));
    }
    tx.commit()?;

    Ok(ImportResult {
        deck_id: new_deck.id,
        card_count,
        skipped,
        missing_audio: missing.audio.len(),
        missing_images: missing.images.len(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    /// Two note types whose fields sit at different ordinals, which a positional mapping
    /// would scramble
    fn write_apkg(dir: &Path) -> String {
        let col_path = dir.join("collection.anki2");
        let conn = Connection::open(&col_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE col (id INTEGER PRIMARY KEY, models TEXT, decks TEXT);
             CREATE TABLE notes (id INTEGER PRIMARY KEY, mid INTEGER, flds TEXT);",
        )
        .unwrap();

        let models = serde_json::json!({
            "100": { "id": 100, "name": "Basic", "flds": [
                { "ord": 0, "name": "Number Hint" }, { "ord": 1, "name": "Romaji" },
                { "ord": 2, "name": "Kanji" }, { "ord": 3, "name": "Late" },
                { "ord": 4, "name": "Unused" },
            ]},
            "200": { "id": 200, "name": "Basique+", "flds": [
                { "ord": 0, "name": "Expression" }, { "ord": 1, "name": "Number" },
                { "ord": 2, "name": "Sound" }, { "ord": 3, "name": "Romaji" },
            ]},
        });
        let decks = serde_json::json!({
            "1": { "id": 1, "name": "Default" },
            "5": { "id": 5, "name": "Japanese numbers" },
        });
        conn.execute(
            "INSERT INTO col (id, models, decks) VALUES (1, ?1, ?2)",
            [models.to_string(), decks.to_string()],
        )
        .unwrap();

        conn.execute(
            "INSERT INTO notes (id, mid, flds) VALUES (1, 100, ?1)",
            ["1 year old\x1fissai\x1f一歳\x1f\x1f"],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO notes (id, mid, flds) VALUES (2, 200, ?1)",
            ["ゼロ\x1f0\x1f[sound:zero.mp3]\x1fzero"],
        )
        .unwrap();
        // Late is empty until here, so a fixed-size sample window would miss it
        conn.execute(
            "INSERT INTO notes (id, mid, flds) VALUES (3, 100, ?1)",
            ["2 years old\x1fni sai\x1f二歳\x1fshows up late\x1f"],
        )
        .unwrap();
        drop(conn);

        let apkg_path = dir.join("test.apkg");
        let file = std::fs::File::create(&apkg_path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        zip.start_file::<_, ()>("collection.anki2", Default::default())
            .unwrap();
        zip.write_all(&std::fs::read(&col_path).unwrap()).unwrap();
        zip.start_file::<_, ()>("media", Default::default()).unwrap();
        zip.write_all(b"{}").unwrap();
        zip.finish().unwrap();

        apkg_path.to_str().unwrap().to_string()
    }

    #[test]
    fn peek_unions_field_names_across_note_types() {
        let tmp = tempfile::tempdir().unwrap();
        let apkg = write_apkg(tmp.path());

        let peek = peek_anki_fields(&apkg).unwrap();
        let names: Vec<&str> = peek.fields.iter().map(|f| f.name.as_str()).collect();

        let field = |name: &str| peek.fields.iter().find(|f| f.name == name).unwrap();
        let texts = |name: &str| {
            field(name)
                .samples
                .iter()
                .map(|s| s.text.as_str())
                .collect::<Vec<_>>()
        };

        assert_eq!(peek.total_notes, 3);
        assert!(names.contains(&"Kanji"));
        assert!(names.contains(&"Expression"));

        // Shared by both note types at different ordinals, so every note fills it
        assert_eq!(field("Romaji").note_count, 3);
        assert_eq!(texts("Romaji"), vec!["issai", "zero", "ni sai"]);

        // Content that only appears in a later note still gets found
        assert_eq!(field("Late").note_count, 1);
        assert_eq!(texts("Late"), vec!["shows up late"]);

        // Declared by the note type but never filled, so the count has to say so rather
        // than claiming all of the note type's notes
        assert_eq!(field("Unused").note_count, 0);
        assert!(field("Unused").samples.is_empty());

        // Media carries no text of its own, so the UI describes it instead of printing it
        let sound = &field("Sound").samples[0];
        assert!(sound.text.is_empty());
        assert_eq!(sound.media, vec!["audio"]);
    }

    #[test]
    fn blanks_split_into_question_and_answers() {
        let split = |t: &str| {
            let (q, a) = split_cloze(t);
            (q, a.join(", "))
        };
        assert_eq!(split("{{c1::Paris}} is in {{c2::France::country}}"), ("___ is in ___ (country)".into(), "Paris, France".into()));
        assert_eq!(split("{{c1::a {{c2::b}} c::hint}} d"), ("___ (hint) d".into(), "a b c".into()));
        assert_eq!(split("no blanks, {{contact}} {{c1:x}}"), ("no blanks, {{contact}} {{c1:x}}".into(), "".into()));
        assert_eq!(split("open {{c1::never closed"), ("open {{c1::never closed".into(), "".into()));
        assert_eq!(split("{{c1::日本}}の{{c10::首都::しゅと}}"), ("___の___ (しゅと)".into(), "日本, 首都".into()));
        assert_eq!(split("{{c1::}}"), ("___".into(), "".into()));
    }

    fn write_deck(dir: &Path, names: &[&str], notes: &[String]) -> String {
        let col_path = dir.join("collection.anki2");
        let conn = Connection::open(&col_path).unwrap();
        conn.execute_batch("CREATE TABLE col (id INTEGER PRIMARY KEY, models TEXT, decks TEXT); CREATE TABLE notes (id INTEGER PRIMARY KEY, mid INTEGER, flds TEXT);").unwrap();
        let flds: Vec<_> = names.iter().enumerate().map(|(i, n)| serde_json::json!({ "ord": i, "name": n })).collect();
        conn.execute("INSERT INTO col (id, models, decks) VALUES (1, ?1, '{}')", [serde_json::json!({ "1": { "flds": flds } }).to_string()]).unwrap();
        for n in notes {
            conn.execute("INSERT INTO notes (mid, flds) VALUES (1, ?1)", [n]).unwrap();
        }
        drop(conn);
        let path = dir.join("test.apkg");
        let mut zip = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
        zip.start_file::<_, ()>("collection.anki2", Default::default()).unwrap();
        zip.write_all(&std::fs::read(&col_path).unwrap()).unwrap();
        zip.start_file::<_, ()>("media", Default::default()).unwrap();
        zip.write_all(b"{}").unwrap();
        zip.finish().unwrap();
        path.to_str().unwrap().to_string()
    }

    #[test]
    fn each_field_previews_its_own_different_values() {
        let tmp = tempfile::tempdir().unwrap();
        // Rare sits on one note in fifty, Level holds three values and Same only one
        let notes: Vec<String> = (0..1000)
            .map(|i| format!("w{i}\x1f{}\x1fN{}\x1fsame", if i % 50 == 7 { format!("r{i}") } else { String::new() }, i % 3))
            .collect();
        let peek = peek_anki_fields(&write_deck(tmp.path(), &["Word", "Rare", "Level", "Same"], &notes)).unwrap();
        let shown = |i: usize| {
            let f = &peek.fields[i];
            let different: HashSet<_> = f.samples.iter().map(|s| s.text.as_str()).collect();
            assert_eq!(different.len(), f.samples.len());
            (f.note_count, f.samples.len())
        };
        assert_eq!(shown(0), (1000, SAMPLES_PER_FIELD));
        assert_eq!(shown(1), (20, SAMPLES_PER_FIELD));
        assert_eq!(shown(2), (1000, 3));
        assert_eq!(shown(3), (1000, 1));
    }

    #[test]
    fn blanks_import_to_the_sides_picked() {
        let tmp = tempfile::tempdir().unwrap();
        let notes = vec!["{{c1::Paris}} is the capital of {{c2::France::country}}\x1fOn the Seine".to_string(), "Plain note\x1f".to_string()];
        let apkg = write_deck(tmp.path(), &["Text", "Extra"], &notes);
        let peek = peek_anki_fields(&apkg).unwrap();
        let shown: Vec<_> = peek.fields.iter().map(|f| (f.name.as_str(), f.note_count)).collect();
        assert_eq!(shown, vec![("Text (question)", 2), ("Text (answer)", 1), ("Extra", 1)]);

        let mut conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn, tmp.path()).unwrap();
        let result = import_anki_deck(&apkg, tmp.path(), &mut conn, "Geo".into(), vec!["Text (question)".into()], vec!["Text (answer)".into()], vec!["Extra".into()], false, false).unwrap();
        assert_eq!((result.card_count, result.skipped), (2, 0));
        let cards: Vec<(String, String)> = conn.prepare("SELECT front, back FROM card ORDER BY id").unwrap().query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().map(|r| r.unwrap()).collect();
        assert_eq!(cards[0], ("___ is the capital of ___ (country)".into(), "Paris, France".into()));
        assert_eq!(cards[1], ("Plain note".into(), "".into()));
    }

    #[test]
    fn samples_truncate_and_report_mixed_media() {
        let long = "ながい".repeat(80);
        let sample = preview_sample(&format!(
            "<div>{long}</div>[sound:x.mp3]<img src=\"y.jpg\">"
        ));

        assert_eq!(sample.media, vec!["audio", "image"]);
        assert!(sample.text.ends_with('…'));
        assert_eq!(sample.text.chars().count(), SAMPLE_MAX_CHARS + 1);
    }

    #[test]
    fn import_resolves_fields_per_note_type() {
        let tmp = tempfile::tempdir().unwrap();
        let apkg = write_apkg(tmp.path());
        let app_dir = tmp.path();

        let mut conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn, app_dir).unwrap();

        let result = import_anki_deck(
            &apkg,
            app_dir,
            &mut conn,
            "Imported".to_string(),
            vec!["Romaji".to_string()],
            vec!["Kanji".to_string(), "Expression".to_string()],
            vec![],
            false,
            false,
        )
        .unwrap();
        assert_eq!(result.card_count, 3);

        let mut stmt = conn
            .prepare("SELECT front, back FROM card WHERE group_id = ?1 ORDER BY id")
            .unwrap();
        let cards: Vec<(String, String)> = stmt
            .query_map([result.deck_id], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();

        // Romaji sits at a different ordinal on each note type and all land on the front,
        // while the back takes whichever of the two other names the note type has
        assert_eq!(cards[0], ("issai".to_string(), "一歳".to_string()));
        assert_eq!(cards[1], ("zero".to_string(), "ゼロ".to_string()));
        assert_eq!(cards[2], ("ni sai".to_string(), "二歳".to_string()));
    }

    fn import_pair(apkg: &str, dir: &Path, front: &str, back: &str) -> (Result<ImportResult>, Vec<(String, String, String)>) {
        let mut conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn, dir).unwrap();
        let result = import_anki_deck(apkg, dir, &mut conn, "Imported".into(), vec![front.into()], vec![back.into()], vec![], false, false);
        let cards = conn
            .prepare("SELECT front, back, media FROM card ORDER BY id")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        let decks: i64 = conn.query_row(r#"SELECT COUNT(*) FROM "group""#, [], |r| r.get(0)).unwrap();
        assert_eq!(decks, i64::from(result.is_ok()), "a failed import leaves no deck behind");
        (result, cards)
    }

    fn write_notes(dir: &Path, notes: &[&str], files: &[(&str, &str)]) -> String {
        let col = dir.join("collection.anki2");
        let _ = std::fs::remove_file(&col);
        let conn = Connection::open(&col).unwrap();
        conn.execute_batch(
            r#"CREATE TABLE col (id INTEGER PRIMARY KEY, models TEXT, decks TEXT);
               CREATE TABLE notes (id INTEGER PRIMARY KEY, mid INTEGER, flds TEXT);
               INSERT INTO col VALUES (1, '{"1":{"id":1,"name":"B","flds":[{"ord":0,"name":"F"},{"ord":1,"name":"B"}]}}', '{}');"#,
        )
        .unwrap();
        for n in notes {
            conn.execute("INSERT INTO notes (mid, flds) VALUES (1, ?1)", [n]).unwrap();
        }
        drop(conn);
        let path = dir.join("n.apkg");
        let mut zip = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
        zip.start_file::<_, ()>("collection.anki2", Default::default()).unwrap();
        zip.write_all(&std::fs::read(&col).unwrap()).unwrap();
        let manifest: HashMap<&str, &str> = files.iter().copied().collect();
        zip.start_file::<_, ()>("media", Default::default()).unwrap();
        zip.write_all(serde_json::to_string(&manifest).unwrap().as_bytes()).unwrap();
        for (key, _) in files.iter().filter(|(k, _)| !k.contains('/')) {
            zip.start_file::<_, ()>(*key, Default::default()).unwrap();
            zip.write_all(b"file").unwrap();
        }
        zip.finish().unwrap();
        path.to_str().unwrap().to_string()
    }

    #[test]
    fn a_note_may_miss_one_side_but_not_both() {
        let tmp = tempfile::tempdir().unwrap();
        let apkg = write_apkg(tmp.path());
        // Only the third note fills Late, and only the second has a Sound, whose file isn't bundled
        let (result, cards) = import_pair(&apkg, tmp.path(), "Late", "Romaji");
        let result = result.unwrap();
        assert_eq!((result.card_count, result.skipped), (3, 0));
        assert_eq!((cards[0].0.as_str(), cards[0].1.as_str()), ("", "issai"));
        assert_eq!((cards[2].0.as_str(), cards[2].1.as_str()), ("shows up late", "ni sai"));

        let (result, cards) = import_pair(&apkg, tmp.path(), "Late", "Sound");
        let result = result.unwrap();
        assert_eq!((result.card_count, result.skipped, result.missing_audio), (1, 2, 1));
        assert_eq!(cards[0].0, "shows up late");

        let (result, cards) = import_pair(&apkg, tmp.path(), "Unused", "Sound");
        assert!(result.unwrap_err().to_string().contains("blank"));
        assert!(cards.is_empty());
    }

    #[test]
    fn markup_that_shows_nothing_counts_as_blank() {
        let tmp = tempfile::tempdir().unwrap();
        let apkg = write_notes(tmp.path(), &["<br>\x1fback", "&nbsp;\x1f<div></div>", "[sound:gone.mp3]\x1f<br>"], &[]);
        let (result, cards) = import_pair(&apkg, tmp.path(), "F", "B");
        let result = result.unwrap();
        assert_eq!((result.card_count, result.skipped), (1, 2));
        assert_eq!((cards[0].0.as_str(), cards[0].1.as_str()), ("", "back"));
    }

    #[test]
    fn only_tags_lose_event_handlers() {
        for (html, want) in [
            ("the onion = la cebolla", "the onion = la cebolla"),
            ("x one=uno <b>y</b>", "x one=uno <b>y</b>"),
            ("a < b on=c", "a < b on=c"),
            ("<b ONCLICK='go()' class=\"k\">t</b>", "<b  class=\"k\">t</b>"),
            ("<img src=a.png onerror=x()>", "<img src=\"a.png\" >"),
            ("<img SRC = 'a.png'/>", "<img src=\"a.png\"/>"),
            ("<img alt=\">\" onerror=x()>", "<img alt=\">\" >"),
            ("<img x'y=\"'>\" onerror=x()>", "<img x'y=\"'>\" >"),
            ("<img =\"> <img alt=\" > \" onerror=x()>", "<img =\"> <img alt=\" > \" >"),
            ("<b title=\"あẞ\" onclick=x", "<b title=\"あẞ\" "),
        ] {
            assert_eq!(clean_tags(html), want, "{html}");
        }
        // Near raw content the whole text is still stripped the old way
        assert!(!clean_tags("<style><img alt=\"</style><img onerror=x()>\">").contains("onerror"));
    }

    #[test]
    fn media_names_are_found_however_the_card_writes_them() {
        let tmp = tempfile::tempdir().unwrap();
        let files = [("0", "a&b.png"), ("1", "my cat é.jpg"), ("2", "100%.png"), ("3", "a%20b.mp3"), ("4", "it's.png")];
        let apkg = write_notes(
            tmp.path(),
            &[
                "<img src=\"a&amp;b.png\">\x1f<img src=\"a&b.png\">",
                "<img src=\"my%20cat%20%C3%A9.jpg\">\x1f<img src='my cat é.jpg'>",
                "<img src=\"100%.png\">\x1f<img src=100%.png>",
                "[sound:a%20b.mp3]\x1f<img src=\"it&#39;s.png\">",
            ],
            &files,
        );
        let (result, cards) = import_pair(&apkg, tmp.path(), "F", "B");
        let result = result.unwrap();
        assert_eq!((result.card_count, result.missing_images, result.missing_audio), (4, 0, 0));
        for (front, back, media) in cards {
            assert_eq!((front.as_str(), back.as_str()), ("", ""));
            assert_eq!(media.matches("cards/").count(), 2, "{media}");
        }
    }

    #[test]
    fn a_package_cant_name_a_file_outside_itself() {
        let tmp = tempfile::tempdir().unwrap();
        let secret = tmp.path().join("secret.txt");
        std::fs::write(&secret, b"SECRET").unwrap();
        let apkg = write_notes(tmp.path(), &["<img src=\"x.png\">hi\x1fback"], &[(secret.to_str().unwrap(), "x.png")]);
        let (result, cards) = import_pair(&apkg, tmp.path(), "F", "B");
        assert_eq!(result.unwrap().missing_images, 1);
        assert_eq!(cards[0].2, "[]");
    }

    #[test]
    fn edits_keep_media_and_formatting_and_typed_text_stays_literal() {
        let stored = r#"<img src="cards/images/a.png"><ruby>字<rt>じ</rt></ruby><hr/><audio controls src="cards/audio/b.mp3"></audio>"#;
        let edited = r#"<ruby>字<rt>じ</rt></ruby> &lt;b&gt;hi&lt;/b&gt; {{c1::x}} onx=1 javascript: <br><span style="color: red" onclick="z">red</span><script>x()</script><img src=x onerror=y><a href="JavaScript:q">l</a>"#;
        assert_eq!(
            merge_edited_html(stored, edited),
            r#"<img src="cards/images/a.png"><ruby>字<rt>じ</rt></ruby> &lt;b&gt;hi&lt;/b&gt; {{c1::x}} onx=1 javascript: <br><span style="color: red" >red</span><a href="q">l</a><audio controls src="cards/audio/b.mp3"></audio>"#
        );
    }

    #[test]
    fn rewrite_media_strips_references_the_deck_never_bundled() {
        let tmp = tempfile::tempdir().unwrap();
        let app_dir = tmp.path();

        // One file the deck actually bundled, so the happy path still turns into an audio tag
        let src = app_dir.join("srcfile");
        std::fs::write(&src, b"audio-bytes").unwrap();
        let mut sources: HashMap<String, PathBuf> = HashMap::new();
        sources.insert("have.mp3".to_string(), src);

        let mut copies = HashMap::new();
        let mut missing = MissingMedia::default();
        let html = "a[sound:have.mp3]b[sound:gone.mp3]c<img src=\"gone.jpg\" alt=\"x\">d";
        let out = rewrite_media(html, &sources, app_dir, &mut copies, &mut missing);

        // Bundled audio becomes a playable tag
        assert!(out.contains("<audio controls src=\"cards/audio/"));
        // Nothing bundled is left as a raw filename or a broken-image box
        assert!(!out.contains("[sound:"));
        assert!(!out.contains("gone.mp3"));
        assert!(!out.contains("<img"));
        assert!(!out.contains("gone.jpg"));
        // Surrounding text survives
        assert!(out.starts_with('a') && out.contains("bcd"));

        assert_eq!(missing.audio.len(), 1);
        assert!(missing.audio.contains("gone.mp3"));
        assert_eq!(missing.images.len(), 1);
        assert!(missing.images.contains("gone.jpg"));
    }
}
