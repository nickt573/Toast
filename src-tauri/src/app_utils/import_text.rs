use crate::app_utils::import_anki::{AnkiField, AnkiSample, FieldScan, Rng, SAMPLE_MAX_CHARS};
use crate::crud::create::{create_card_imported, create_deck};
use crate::crud::models::NewCard;
use rusqlite::Connection;
use serde::de::{Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};
use std::collections::HashSet;
use std::path::Path;

const MAX_FILE_BYTES: u64 = 50 * 1024 * 1024;
const MAX_COLUMNS: usize = 100;
const DETECT_BYTES: usize = 256 * 1024;

/// Words that mark a first row as column names
const HEADER_WORDS: [&str; 46] = [
    "front", "back", "question", "answer", "term", "definition", "word", "words", "meaning",
    "meanings", "translation", "reading", "pronunciation", "romaji", "pinyin", "kana", "kanji",
    "hanzi", "hiragana", "katakana", "furigana", "expression", "vocabulary", "vocab", "phrase",
    "sentence", "example", "examples", "notes", "note", "support", "hint", "tags", "id", "english",
    "japanese", "chinese", "korean", "spanish", "french", "german", "italian", "russian", "native",
    "target", "source",
];

/// Keys that usually hold the card list in a JSON file
const LIST_KEYS: [&str; 8] = ["cards", "notes", "items", "words", "terms", "entries", "data", "rows"];

/// A parsed file before its first row is judged, where names are set only when the file states them
struct Table {
    deck_name: Option<String>,
    names: Option<Vec<String>>,
    rows: Vec<Vec<String>>,
}

struct Sheet {
    deck_name: Option<String>,
    fields: Vec<String>,
    rows: Vec<Vec<String>>,
    has_header: bool,
    can_toggle_header: bool,
}

#[derive(serde::Serialize)]
pub struct TextPeek {
    pub deck_name: String,
    pub total_notes: i64,
    pub fields: Vec<AnkiField>,
    pub has_header: bool,
    pub can_toggle_header: bool,
}

#[derive(serde::Serialize)]
pub struct TextImportResult {
    pub deck_id: i64,
    pub card_count: usize,
    pub skipped: usize,
}

fn decode(bytes: &[u8]) -> Result<String, String> {
    let utf16 = |b: &[u8], read: fn([u8; 2]) -> u16| {
        let units: Vec<u16> = b.chunks_exact(2).map(|c| read([c[0], c[1]])).collect();
        String::from_utf16(&units).ok()
    };
    let text = match bytes {
        [0xEF, 0xBB, 0xBF, rest @ ..] => String::from_utf8(rest.to_vec()).ok(),
        [0xFF, 0xFE, rest @ ..] => utf16(rest, u16::from_le_bytes),
        [0xFE, 0xFF, rest @ ..] => utf16(rest, u16::from_be_bytes),
        _ => String::from_utf8(bytes.to_vec()).ok(),
    };
    text.filter(|t| !t.contains('\0'))
        .ok_or_else(|| "This file's text encoding isn't supported. Save it as UTF-8 and try again.".to_string())
}

/// Reads a quoted field starting at `start`, or None when the quote is just part of the text
fn read_quoted(text: &str, start: usize, delim: u8) -> Option<(String, usize)> {
    let b = text.as_bytes();
    let mut value = String::new();
    let mut i = start + 1;
    loop {
        let quote = i + text[i..].find('"')?;
        value.push_str(&text[i..quote]);
        if b.get(quote + 1) == Some(&b'"') {
            value.push('"');
            i = quote + 2;
            continue;
        }
        let mut end = quote + 1;
        while delim != b' ' && b.get(end) == Some(&b' ') {
            end += 1;
        }
        return match b.get(end) {
            None | Some(b'\n' | b'\r') => Some((value, end)),
            Some(c) if *c == delim => Some((value, end)),
            _ => None,
        };
    }
}

fn parse_delimited(text: &str, delim: u8) -> Vec<Vec<String>> {
    let b = text.as_bytes();
    let mut rows = Vec::new();
    let mut row = Vec::new();
    let mut i = 0;
    while i < b.len() || !row.is_empty() {
        let mut start = i;
        while delim != b' ' && b.get(start) == Some(&b' ') {
            start += 1;
        }
        let quoted = (b.get(start) == Some(&b'"')).then(|| read_quoted(text, start, delim)).flatten();
        let (value, end) = quoted.unwrap_or_else(|| {
            let end = b[i..]
                .iter()
                .position(|c| *c == delim || matches!(c, b'\n' | b'\r'))
                .map_or(b.len(), |n| i + n);
            (text[i..end].to_string(), end)
        });
        row.push(value);
        match b.get(end) {
            Some(c) if *c == delim => i = end + 1,
            next => {
                rows.push(std::mem::take(&mut row));
                i = match next {
                    None => break,
                    Some(b'\r') if b.get(end + 1) == Some(&b'\n') => end + 2,
                    _ => end + 1,
                };
            }
        }
    }
    rows
}

/// The separator that splits the first row and gives the most rows the same number of columns
fn detect_delimiter(text: &str, is_tsv: bool) -> u8 {
    // The top of a large file is enough, cut at a line end
    let cut = text.len().min(DETECT_BYTES);
    let text = match text.as_bytes()[..cut].iter().rposition(|b| *b == b'\n') {
        Some(end) if cut < text.len() => &text[..end],
        _ => text,
    };
    let order = if is_tsv { [b'\t', b',', b';', b'|'] } else { [b',', b'\t', b';', b'|'] };
    let scored: Vec<(u8, bool, f64)> = order
        .iter()
        .map(|&delim| {
            let rows: Vec<usize> = parse_delimited(text, delim)
                .iter()
                .filter(|r| r.iter().any(|v| !v.trim().is_empty()))
                .take(500)
                .map(Vec::len)
                .collect();
            let first = rows.first().copied().unwrap_or(0);
            let same = rows.iter().filter(|n| **n == first && first > 1).count();
            (delim, first > 1, same as f64 / rows.len().max(1) as f64)
        })
        .collect();
    let mut best = scored[0];
    for s in &scored[1..] {
        if (s.1, s.2) > (best.1, best.2) {
            best = *s;
        }
    }
    best.0
}

/// Reads the "#key:value" lines Anki's plain text export starts with
fn take_directives(text: &str) -> (Option<u8>, Option<String>, &str) {
    let mut delim = None;
    let mut columns = None;
    let mut rest = text;
    while let Some(line) = rest.strip_prefix('#').and_then(|_| rest.lines().next()) {
        let Some((key, value)) = line[1..].split_once(':') else { break };
        match key.to_ascii_lowercase().as_str() {
            "separator" => {
                delim = match value.trim().to_ascii_lowercase().as_str() {
                    "tab" | "\\t" => Some(b'\t'),
                    "comma" | "," => Some(b','),
                    "semicolon" | ";" => Some(b';'),
                    "pipe" | "|" => Some(b'|'),
                    "colon" | ":" => Some(b':'),
                    "space" => Some(b' '),
                    _ if value == "\t" => Some(b'\t'),
                    _ => None,
                }
            }
            "columns" => columns = Some(value.to_string()),
            "html" | "tags" | "deck" | "notetype" | "if matches" | "guid column" | "tags column"
            | "deck column" | "notetype column" => {}
            _ => break,
        }
        rest = &rest[line.len()..];
        rest = rest.strip_prefix("\r\n").or_else(|| rest.strip_prefix('\n')).unwrap_or(rest);
    }
    (delim, columns, rest)
}

fn read_delimited(text: &str, is_tsv: bool) -> Table {
    let (stated, columns, body) = take_directives(text);
    let delim = stated.unwrap_or_else(|| detect_delimiter(body, is_tsv));
    Table {
        deck_name: None,
        names: columns.and_then(|c| parse_delimited(&c, delim).into_iter().next()),
        rows: parse_delimited(body, delim),
    }
}

/// JSON that keeps its keys in file order, so fields list the way the file wrote them
enum Json {
    Null,
    Text(String),
    List(Vec<Json>),
    Map(Vec<(String, Json)>),
}

impl<'de> Deserialize<'de> for Json {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = Json;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("JSON")
            }
            fn visit_unit<E>(self) -> Result<Json, E> {
                Ok(Json::Null)
            }
            fn visit_bool<E>(self, v: bool) -> Result<Json, E> {
                Ok(Json::Text(v.to_string()))
            }
            fn visit_i64<E>(self, v: i64) -> Result<Json, E> {
                Ok(Json::Text(v.to_string()))
            }
            fn visit_u64<E>(self, v: u64) -> Result<Json, E> {
                Ok(Json::Text(v.to_string()))
            }
            fn visit_f64<E>(self, v: f64) -> Result<Json, E> {
                Ok(Json::Text(v.to_string()))
            }
            fn visit_str<E>(self, v: &str) -> Result<Json, E> {
                Ok(Json::Text(v.to_string()))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut a: A) -> Result<Json, A::Error> {
                let mut out = Vec::new();
                while let Some(v) = a.next_element()? {
                    out.push(v);
                }
                Ok(Json::List(out))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut a: A) -> Result<Json, A::Error> {
                let mut out = Vec::new();
                while let Some(v) = a.next_entry()? {
                    out.push(v);
                }
                Ok(Json::Map(out))
            }
        }
        d.deserialize_any(V)
    }
}

impl Json {
    fn is_nested(&self) -> bool {
        matches!(self, Json::List(_) | Json::Map(_))
    }

    /// Lists read as one comma separated value
    fn text(&self) -> String {
        let join = |parts: Vec<String>| {
            parts.into_iter().filter(|p| !p.trim().is_empty()).collect::<Vec<_>>().join(", ")
        };
        match self {
            Json::Null => String::new(),
            Json::Text(t) => t.clone(),
            Json::List(l) => join(l.iter().map(Json::text).collect()),
            Json::Map(m) => join(m.iter().map(|(_, v)| v.text()).collect()),
        }
    }
}

/// The list of cards, at the top level or under a key
fn find_list(json: &Json, depth: usize) -> Option<&Vec<Json>> {
    match json {
        Json::List(l) => l.iter().any(Json::is_nested).then_some(l),
        Json::Map(m) if depth < 4 => {
            let named = LIST_KEYS.iter().find_map(|key| {
                let (_, v) = m.iter().find(|(k, _)| k.eq_ignore_ascii_case(key))?;
                find_list(v, depth + 1)
            });
            named.or_else(|| m.iter().filter_map(|(_, v)| find_list(v, depth + 1)).max_by_key(|l| l.len()))
        }
        _ => None,
    }
}

/// Nested objects become fields of their own, named "outer.inner"
fn flatten(prefix: &str, map: &[(String, Json)], out: &mut Vec<(String, String)>) {
    for (key, value) in map {
        let name = if prefix.is_empty() { key.clone() } else { format!("{prefix}.{key}") };
        match value {
            Json::Map(inner) => flatten(&name, inner, out),
            v => out.push((name, v.text())),
        }
    }
}

fn read_json(text: &str) -> Result<Table, String> {
    let json: Json = serde_json::from_str(text).map_err(|e| format!("This isn't valid JSON ({e})."))?;

    let deck_name = match &json {
        Json::Map(m) => ["name", "deck_name", "deckname", "deck", "title"].iter().find_map(|key| {
            m.iter().find_map(|(k, v)| match v {
                Json::Text(t) if k.eq_ignore_ascii_case(key) && !t.trim().is_empty() => Some(t.trim().to_string()),
                _ => None,
            })
        }),
        _ => None,
    };

    let Some(list) = find_list(&json, 0) else {
        return match json {
            // A plain dictionary of words to meanings
            Json::Map(m) if !m.iter().any(|(_, v)| matches!(v, Json::Map(_))) => Ok(Table {
                deck_name: None,
                names: Some(vec!["Term".to_string(), "Definition".to_string()]),
                rows: m.into_iter().map(|(k, v)| { let t = v.text(); vec![k, t] }).collect(),
            }),
            _ => Err("No list of cards was found in this file.".to_string()),
        };
    };

    if list.iter().find(|v| v.is_nested()).is_some_and(|v| matches!(v, Json::List(_))) {
        let rows = list
            .iter()
            .map(|v| match v {
                Json::List(l) => l.iter().map(Json::text).collect(),
                _ => Vec::new(),
            })
            .collect();
        return Ok(Table { deck_name, names: None, rows });
    }

    let mut names: Vec<String> = Vec::new();
    let mut rows = Vec::new();
    for item in list {
        let mut pairs = Vec::new();
        if let Json::Map(m) = item {
            flatten("", m, &mut pairs);
        }
        let mut row = vec![String::new(); names.len()];
        for (name, value) in pairs {
            let at = names.iter().position(|n| *n == name).unwrap_or_else(|| {
                names.push(name);
                row.push(String::new());
                names.len() - 1
            });
            row[at] = value;
        }
        if names.len() > MAX_COLUMNS {
            break;
        }
        rows.push(row);
    }
    Ok(Table { deck_name, names: Some(names), rows })
}

fn looks_like_header(row: &[String]) -> bool {
    let cells: Vec<String> = row.iter().map(|c| c.trim().to_lowercase()).filter(|c| !c.is_empty()).collect();
    let known = cells.iter().filter(|c| HEADER_WORDS.contains(&c.as_str())).count();
    known >= 2 && known * 2 >= cells.len()
}

/// Gives every column a name of its own, since the mapping screen picks fields by name
fn unique_names(raw: &[String], count: usize) -> Vec<String> {
    let mut used: HashSet<String> = HashSet::new();
    (0..count)
        .map(|i| {
            let base = raw
                .get(i)
                .map(|n| n.split_whitespace().collect::<Vec<_>>().join(" "))
                .filter(|n| !n.is_empty())
                .unwrap_or_else(|| format!("Column {}", i + 1));
            let mut name = base.clone();
            let mut n = 2;
            while !used.insert(name.clone()) {
                name = format!("{base} ({n})");
                n += 1;
            }
            name
        })
        .collect()
}

/// The file's type in lowercase, with anything unknown read as plain text
fn file_kind(path: &str) -> &'static str {
    let ext = Path::new(path).extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
    ["csv", "json", "tsv"].into_iter().find(|k| *k == ext).unwrap_or("txt")
}

fn read_sheet(path: &str, has_header: Option<bool>) -> Result<Sheet, String> {
    let size = std::fs::metadata(path).map_err(|e| e.to_string())?.len();
    if size > MAX_FILE_BYTES {
        return Err("This file is larger than 50 MB.".to_string());
    }
    let text = decode(&std::fs::read(path).map_err(|e| e.to_string())?)?;
    let kind = file_kind(path);
    let table = if kind == "json" { read_json(&text)? } else { read_delimited(&text, kind == "tsv") };

    let mut rows: Vec<Vec<String>> = table
        .rows
        .into_iter()
        .map(|r| r.iter().map(|v| v.trim().replace("\r\n", "\n").replace('\r', "\n")).collect())
        .collect();
    // Blank lines are not rows, but an empty JSON card still counts as one that was skipped
    if kind != "json" {
        rows.retain(|r: &Vec<String>| r.iter().any(|v| !v.is_empty()));
    }
    if rows.is_empty() {
        return Err("This file has no cards in it.".to_string());
    }

    let width = rows.iter().map(Vec::len).max().unwrap_or(0).max(table.names.as_ref().map_or(0, Vec::len));
    if width > MAX_COLUMNS {
        return Err(format!("This file has more than {MAX_COLUMNS} columns."));
    }

    let can_toggle_header = table.names.is_none() && rows.len() > 1;
    let has_header = can_toggle_header && has_header.unwrap_or_else(|| looks_like_header(&rows[0]));
    let raw_names = table.names.unwrap_or_else(|| if has_header { rows.remove(0) } else { Vec::new() });

    // A trailing separator on every line makes a column with no name and nothing in it
    let keep: Vec<usize> = (0..width)
        .filter(|&i| {
            raw_names.get(i).is_some_and(|n| !n.trim().is_empty())
                || rows.iter().any(|r| r.get(i).is_some_and(|v| !v.is_empty()))
        })
        .collect();
    if keep.len() < 2 {
        return Err("This file needs at least two columns, one for the front and one for the back.".to_string());
    }
    let names = unique_names(&raw_names, width);

    Ok(Sheet {
        deck_name: table.deck_name,
        fields: keep.iter().map(|&i| names[i].clone()).collect(),
        rows: rows
            .into_iter()
            .map(|mut r| keep.iter().map(|&i| r.get_mut(i).map(std::mem::take).unwrap_or_default()).collect())
            .collect(),
        has_header,
        can_toggle_header,
    })
}

fn sample(value: &str) -> AnkiSample {
    let mut text = value.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.chars().count() > SAMPLE_MAX_CHARS {
        text = text.chars().take(SAMPLE_MAX_CHARS).collect::<String>() + "…";
    }
    AnkiSample { text, media: vec![] }
}

pub fn peek_text_fields(path: &str, has_header: Option<bool>) -> Result<TextPeek, String> {
    let sheet = read_sheet(path, has_header)?;
    let mut rng = Rng::default();
    let mut scans: Vec<FieldScan> = sheet.fields.iter().map(|_| Default::default()).collect();
    for row in &sheet.rows {
        for (scan, value) in scans.iter_mut().zip(row) {
            scan.add(sample(value), &mut rng);
        }
    }
    let fields = sheet.fields.iter().zip(scans).map(|(name, scan)| scan.into_field(name.clone())).collect();
    let stem = Path::new(path).file_stem().and_then(|s| s.to_str()).unwrap_or("Imported deck");
    Ok(TextPeek {
        deck_name: sheet.deck_name.unwrap_or_else(|| stem.to_string()),
        total_notes: sheet.rows.len() as i64,
        fields,
        has_header: sheet.has_header,
        can_toggle_header: sheet.can_toggle_header,
    })
}

pub fn import_text_deck(
    path: &str,
    conn: &mut Connection,
    deck_name: String,
    front_fields: Vec<String>,
    back_fields: Vec<String>,
    support_fields: Vec<String>,
    has_header: bool,
    create_flipped: bool,
    show_similar: bool,
) -> Result<TextImportResult, String> {
    let sheet = read_sheet(path, Some(has_header))?;
    let side = |row: &[String], picked: &[String]| {
        picked
            .iter()
            .filter_map(|name| sheet.fields.iter().position(|f| f == name))
            .map(|i| row[i].as_str())
            .filter(|v| !v.is_empty())
            .collect::<Vec<_>>()
            .join("\n")
    };

    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let deck = create_deck(deck_name, &tx).map_err(|e| e.to_string())?;
    let mut card_count = 0;
    let mut skipped = 0;
    for row in &sheet.rows {
        let (front, back) = (side(row, &front_fields), side(row, &back_fields));
        // A card needs a front or a back
        if front.is_empty() && back.is_empty() {
            skipped += 1;
            continue;
        }
        let support = Some(side(row, &support_fields)).filter(|s| !s.is_empty());
        let mut add = |front: String, back: String| {
            let card = NewCard {
                group_id: deck.id,
                front,
                back,
                show_similar,
                is_uploaded: false,
                import_source: Some(file_kind(path).to_string()),
                support: support.clone(),
                media: vec![],
            };
            card_count += 1;
            create_card_imported(card, &tx).map_err(|e| e.to_string())
        };
        if create_flipped {
            add(front.clone(), back.clone())?;
            add(back, front)?;
        } else {
            add(front, back)?;
        }
    }
    if card_count == 0 {
        return Err("Every card would be blank with these fields.".to_string());
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(TextImportResult { deck_id: deck.id, card_count, skipped })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(name: &str, bytes: &[u8]) -> (tempfile::TempDir, String) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(name);
        std::fs::write(&path, bytes).unwrap();
        let path = path.to_str().unwrap().to_string();
        (dir, path)
    }

    fn sheet(name: &str, text: &str) -> Sheet {
        try_sheet(name, text.as_bytes(), None).unwrap()
    }

    fn try_sheet(name: &str, bytes: &[u8], header: Option<bool>) -> Result<Sheet, String> {
        let (_dir, path) = file(name, bytes);
        read_sheet(&path, header)
    }

    fn rows(s: &Sheet) -> Vec<Vec<&str>> {
        s.rows.iter().map(|r| r.iter().map(String::as_str).collect()).collect()
    }

    fn import(name: &str, text: &str, pick: [&[&str]; 3], header: bool, flipped: bool) -> Result<(TextImportResult, Vec<(String, String, Option<String>, bool, i64)>), String> {
        let (dir, path) = file(name, text.as_bytes());
        let mut conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn, dir.path()).unwrap();
        let names = |p: &[&str]| p.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let result = import_text_deck(&path, &mut conn, "Deck".into(), names(pick[0]), names(pick[1]), names(pick[2]), header, flipped, true);
        let decks: i64 = conn.query_row("SELECT COUNT(*) FROM scheduler", [], |r| r.get(0)).unwrap();
        let result = result.inspect_err(|_| assert!(decks == 0, "a failed import must not leave a deck behind"))?;
        let mut stmt = conn.prepare("SELECT front, back, support, is_uploaded, tier FROM card WHERE group_id = ?1 ORDER BY id").unwrap();
        let cards = stmt
            .query_map([result.deck_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        Ok((result, cards))
    }

    #[test]
    fn csv_quotes_commas_and_line_breaks() {
        let s = sheet("a.csv", "Front,Back\r\n\"a, b\",\"say \"\"hi\"\"\"\r\n\"two\r\nlines\",c\r\n");
        assert!(s.has_header && s.can_toggle_header);
        assert_eq!(s.fields, ["Front", "Back"]);
        assert_eq!(rows(&s), [vec!["a, b", "say \"hi\""], vec!["two\nlines", "c"]]);
    }

    #[test]
    fn stray_quotes_stay_text_and_never_swallow_rows() {
        let s = sheet("a.tsv", "\"hello\" she said\tone\n\"open\ttwo\n5\" tall\tthree\n \"spaced\" \tfour");
        assert_eq!(rows(&s), [vec!["\"hello\" she said", "one"], vec!["\"open", "two"], vec!["5\" tall", "three"], vec!["spaced", "four"]]);
    }

    #[test]
    fn separators_are_detected() {
        for (name, text) in [
            ("a.csv", "der Hund;the dog, hound\ndie Katze;the cat"),
            ("a.txt", "der Hund\tthe dog, hound\ndie Katze\tthe cat"),
            ("a.tsv", "der Hund\tthe dog, hound\ndie Katze\tthe cat"),
            ("a.csv", "der Hund|the dog, hound\ndie Katze|the cat"),
            ("a.csv", "der Hund,\"the dog, hound\"\ndie Katze,the cat"),
        ] {
            assert_eq!(rows(&sheet(name, text)), [vec!["der Hund", "the dog, hound"], vec!["die Katze", "the cat"]], "{text}");
        }
    }

    #[test]
    fn every_line_ending_and_blank_line_works() {
        for end in ["\n", "\r\n", "\r"] {
            let s = sheet("a.csv", &["a,b", "", ",", "c,d", ""].join(end));
            assert_eq!(rows(&s), [vec!["a", "b"], vec!["c", "d"]], "{end:?}");
        }
    }

    #[test]
    fn headers_are_guessed_and_can_be_overruled() {
        assert!(sheet("a.csv", "Kanji, Meaning ,JLPT\n猫,cat,5").has_header);
        assert!(!sheet("a.csv", "猫,cat\n犬,dog").has_header);
        assert!(!sheet("a.csv", "word,単語\nsentence,文").has_header);

        let off = try_sheet("a.csv", b"Front,Back\na,b", Some(false)).unwrap();
        assert_eq!(off.fields, ["Column 1", "Column 2"]);
        assert_eq!(off.rows.len(), 2);
        let on = try_sheet("a.csv", b"x,y\na,b", Some(true)).unwrap();
        assert_eq!(on.fields, ["x", "y"]);
        assert_eq!(on.rows.len(), 1);

        // A lone row is a card, never only a header
        let one = try_sheet("a.csv", b"Front,Back", Some(true)).unwrap();
        assert!(!one.has_header && !one.can_toggle_header);
    }

    #[test]
    fn uneven_rows_and_awkward_names() {
        let s = sheet("a.csv", "Front,Front,,Back,\na,b,c,d,\ne\nf,g,h,i,\n");
        assert_eq!(s.fields, ["Front", "Front (2)", "Column 3", "Back"]);
        assert_eq!(rows(&s)[1], ["e", "", "", ""]);
        // The same columns survive with the header off, so picks can follow their column
        let off = try_sheet("a.csv", b"Front,Front,,Back,\na,b,c,d,\n", Some(false)).unwrap();
        assert_eq!(off.fields.len(), 4);
    }

    #[test]
    fn encodings() {
        let text = "Front,Back\n猫,cat";
        let mut bom = vec![0xEF, 0xBB, 0xBF];
        bom.extend(text.as_bytes());
        let le: Vec<u8> = [0xFF, 0xFE].into_iter().chain(text.encode_utf16().flat_map(u16::to_le_bytes)).collect();
        let be: Vec<u8> = [0xFE, 0xFF].into_iter().chain(text.encode_utf16().flat_map(u16::to_be_bytes)).collect();
        for bytes in [text.as_bytes().to_vec(), bom, le, be] {
            let s = try_sheet("a.csv", &bytes, None).unwrap();
            assert_eq!(s.fields, ["Front", "Back"]);
            assert_eq!(rows(&s), [["猫", "cat"]]);
        }
        // Shift JIS, and UTF-16 without its marker
        assert!(try_sheet("a.csv", &[0x94, 0x4C, b',', b'c'], None).err().unwrap().contains("UTF-8"));
        assert!(try_sheet("a.csv", b"a\0,\0b\0", None).err().unwrap().contains("UTF-8"));
    }

    #[test]
    fn anki_plain_text_export() {
        let s = sheet("a.txt", "#separator:tab\n#html:true\n#tags column:3\n猫\tcat, kitty\tn5\n犬\tdog\t\n");
        assert_eq!(s.fields.len(), 3);
        assert_eq!(rows(&s)[0], ["猫", "cat, kitty", "n5"]);
        let named = sheet("a.txt", "#separator:Semicolon\n#columns:Word;Meaning\n猫;cat\n");
        assert_eq!(named.fields, ["Word", "Meaning"]);
        assert!(!named.can_toggle_header);
        // Only known keys are settings, so a card may start with #
        assert_eq!(rows(&sheet("a.csv", "#1: first,one\n#2: second,two"))[0], ["#1: first", "one"]);
    }

    #[test]
    fn json_objects_keep_key_order_and_fill_gaps() {
        let s = sheet("a.json", r#"[{"word":"猫","meaning":["cat","kitty"],"info":{"level":5,"common":true}},{"word":"犬","extra":1.5,"meaning":null},{}]"#);
        assert_eq!(s.fields, ["word", "meaning", "info.level", "info.common", "extra"]);
        assert_eq!(rows(&s), [vec!["猫", "cat, kitty", "5", "true", ""], vec!["犬", "", "", "", "1.5"], vec![""; 5]]);
        assert!(!s.can_toggle_header);
    }

    #[test]
    fn json_shapes() {
        let wrapped = sheet("a.json", r#"{"name":"My Deck","tags":[{"a":1},{"a":2},{"a":3}],"cards":[{"front":"a","back":"b"}]}"#);
        assert_eq!(wrapped.deck_name.as_deref(), Some("My Deck"));
        assert_eq!(wrapped.fields, ["front", "back"]);

        let arrays = sheet("a.json", r#"[["Front","Back"],["a","b"]]"#);
        assert!(arrays.has_header);
        assert_eq!(rows(&arrays), [["a", "b"]]);

        let pairs = sheet("a.json", r#"{"猫":"cat","犬":["dog","hound"]}"#);
        assert_eq!(pairs.fields, ["Term", "Definition"]);
        assert_eq!(rows(&pairs), [["猫", "cat"], ["犬", "dog, hound"]]);
    }

    #[test]
    fn unusable_files_explain_themselves() {
        for (name, text, says) in [
            ("a.csv", "", "no cards"),
            ("a.csv", "\n\n , \n", "no cards"),
            ("a.txt", "one\ntwo", "two columns"),
            ("a.json", "{not json", "valid JSON"),
            ("a.json", "[]", "No list of cards"),
            ("a.json", r#"["a","b"]"#, "No list of cards"),
            ("a.json", r#"[{"front":"a"}]"#, "two columns"),
        ] {
            let err = try_sheet(name, text.as_bytes(), None).err().unwrap();
            assert!(err.contains(says), "{text:?} said {err}");
        }
        let wide = vec!["x"; MAX_COLUMNS + 1].join(",");
        assert!(try_sheet("a.csv", wide.as_bytes(), None).err().unwrap().contains("columns"));
        let deep = "[".repeat(5000) + &"]".repeat(5000);
        assert!(try_sheet("a.json", deep.as_bytes(), None).is_err());
    }

    #[test]
    fn peek_counts_and_samples() {
        let body: String = (0..1000).map(|i| format!("w{i},{}\n", if i % 2 == 0 { "same" } else { "" })).collect();
        let (_dir, path) = file("Core 2k.csv", format!("Word,Meaning\n{body}").as_bytes());
        let peek = peek_text_fields(&path, None).unwrap();
        assert_eq!((peek.deck_name.as_str(), peek.total_notes, peek.has_header), ("Core 2k", 1000, true));
        assert_eq!(peek.fields[0].samples.len(), 8);
        assert_eq!((peek.fields[1].note_count, peek.fields[1].samples.len()), (500, 1));
    }

    #[test]
    fn import_makes_plain_editable_cards() {
        let text = "Word,Reading,Meaning,Example\n猫,ねこ,<b>cat</b>,\"one\ntwo\"\n犬,,dog,\n,x,y,z\nw,r,,e\n,,,only support\n";
        let (result, cards) = import("a.csv", text, [&["Word", "Reading"], &["Meaning"], &["Example"]], true, false).unwrap();
        assert_eq!((result.card_count, result.skipped), (4, 1));
        assert_eq!(cards[0], ("猫\nねこ".into(), "<b>cat</b>".into(), Some("one\ntwo".into()), false, 0));
        assert_eq!(cards[1], ("犬".into(), "dog".into(), None, false, 0));
        assert_eq!(cards[2], ("x".into(), "y".into(), Some("z".into()), false, 0));
        assert_eq!(cards[3], ("w\nr".into(), "".into(), Some("e".into()), false, 0));
    }

    #[test]
    fn cards_remember_their_file_type_through_copies_and_edits() {
        for (name, text, source) in [
            ("a.csv", "a,b", "csv"),
            ("a.JSON", r#"[["a","b"]]"#, "json"),
            ("a.tsv", "a\tb", "tsv"),
            ("a.txt", "a\tb", "txt"),
        ] {
            let (dir, path) = file(name, text.as_bytes());
            let mut conn = Connection::open_in_memory().unwrap();
            crate::db::init_schema(&conn, dir.path()).unwrap();
            let pick = |n: &str| vec![n.to_string()];
            let deck = import_text_deck(&path, &mut conn, "Deck".into(), pick("Column 1"), pick("Column 2"), vec![], false, false, false).unwrap().deck_id;
            let copy = crate::crud::create::duplicate_deck(deck, "Copy".into(), true, &mut conn, dir.path()).unwrap().id;
            let ids: Vec<i64> = conn.prepare("SELECT id FROM card ORDER BY id").unwrap().query_map([], |r| r.get(0)).unwrap().map(|r| r.unwrap()).collect();
            assert_eq!(ids.len(), 2);
            for id in ids {
                let mut card = crate::crud::read::get_card(id, &conn).unwrap();
                assert!(card.group_id == deck || card.group_id == copy);
                card.front = "edited".into();
                card.import_source = None;
                crate::crud::update::update_card(card, &conn, dir.path()).unwrap();
                let after = crate::crud::read::get_card(id, &conn).unwrap();
                assert_eq!((after.front.as_str(), after.import_source.as_deref(), after.is_uploaded), ("edited", Some(source), false));
            }
        }
    }

    #[test]
    fn flipped_copies_follow_their_card() {
        let (result, cards) = import("a.json", r#"[{"f":"a","b":"1","s":"note"},{"f":"c","b":"2"}]"#, [&["f"], &["b"], &["s"]], false, true).unwrap();
        assert_eq!(result.card_count, 4);
        let sides: Vec<(&str, &str)> = cards.iter().map(|c| (c.0.as_str(), c.1.as_str())).collect();
        assert_eq!(sides, [("a", "1"), ("1", "a"), ("c", "2"), ("2", "c")]);
        assert_eq!(cards[1].2.as_deref(), Some("note"));
    }

    #[test]
    fn nothing_importable_is_an_error_and_leaves_no_deck() {
        let err = import("a.csv", "a,,x\nb,,y\n", [&["Column 2"], &["Column 2"], &["Column 1"]], false, false).err().unwrap();
        assert!(err.contains("blank"));
    }
}
