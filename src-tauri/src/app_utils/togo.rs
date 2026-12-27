use crate::app_utils::paths::MEDIA_SUBDIRS;
use crate::crud::{delete, scheduling};
use crate::db;
use futures_util::{stream, StreamExt, TryStreamExt};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};

pub const MANIFEST_FORMAT: u32 = 2;
/// The largest file the worker takes
const MAX_FILE_BYTES: u64 = 512 * 1024 * 1024;
const MIN_PUSH_SECS: u64 = 60;
// Dev and release sweep the same temp dir, so each only ever matches its own prefix
#[cfg(not(debug_assertions))]
const TEMP_PREFIX: &str = "toast-togo-";
#[cfg(debug_assertions)]
const TEMP_PREFIX: &str = "toast-dev-togo-";
pub const PULL_BACKUP: &str = "Backup Before Last Pull";

// Debug builds talk to the dev Worker so testing never touches real slots
pub fn endpoint() -> &'static str {
    option_env!("TOAST_TOGO_ENDPOINT").unwrap_or(if cfg!(debug_assertions) {
        "https://toast-to-go-dev.njt112233.workers.dev"
    } else {
        "https://toast-to-go.njt112233.workers.dev"
    })
}

// Instance config, which lives beside the database and is never bundled, so a pull replaces
// your data but not your identity

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum CloseBehavior {
    Always,
    Ask,
    Never,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct RecentPull {
    pub id: String,
    pub label: Option<String>,
    pub pulled_at: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct ToGoConfig {
    pub instance_id: String,
    pub close_behavior: CloseBehavior,
    #[serde(default)]
    pub last_push: Option<String>,
    #[serde(default)]
    pub last_pull: Option<String>,
    #[serde(default)]
    pub recent_pulls: Vec<RecentPull>,
    /// When a push on close started, kept until a push lands or the user answers for it
    #[serde(default)]
    pub close_push_failed: Option<String>,
    /// When the data Restore can bring back was replaced, read from disk on every load
    #[serde(default, skip_deserializing)]
    pub last_backup: Option<String>,
}

fn config_path(app_dir: &Path) -> PathBuf {
    app_dir.join("togo.json")
}

pub fn load_config(app_dir: &Path) -> Result<ToGoConfig, String> {
    if let Ok(raw) = fs::read_to_string(config_path(app_dir)) {
        if let Ok(mut cfg) = serde_json::from_str::<ToGoConfig>(&raw) {
            cfg.last_backup = cfg.last_pull.clone().filter(|_| app_dir.join(PULL_BACKUP).join("database.db").is_file());
            return Ok(cfg);
        }
        // instance_id is the slot key, so keep the bytes recoverable
        let bad = config_path(app_dir).with_extension("json.bad");
        let _ = fs::rename(config_path(app_dir), &bad);
        log::error!(
            "togo.json unreadable; regenerating identity (old file kept at {})",
            bad.display()
        );
    }

    let cfg = ToGoConfig {
        instance_id: uuid::Uuid::new_v4().to_string(),
        close_behavior: CloseBehavior::Never,
        last_push: None,
        last_pull: None,
        recent_pulls: Vec::new(),
        close_push_failed: None,
        last_backup: None,
    };
    save_config(app_dir, &cfg)?;
    Ok(cfg)
}

/// Writes to a temp file then renames, so a crash mid-write can't corrupt the identity
pub fn save_config(app_dir: &Path, cfg: &ToGoConfig) -> Result<(), String> {
    let json = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    let tmp = config_path(app_dir).with_extension("json.tmp");
    fs::write(&tmp, json).map_err(|e| e.to_string())?;
    fs::rename(&tmp, config_path(app_dir)).map_err(|e| e.to_string())
}

/// When this run of Toast last pushed, on a clock that changing the date can't move. After a
/// restart the worker's own limit answers instead
static LAST_PUSH: Mutex<Option<std::time::Instant>> = Mutex::new(None);

pub fn mark_pushed() {
    *LAST_PUSH.lock().unwrap_or_else(|e| e.into_inner()) = Some(std::time::Instant::now());
}

/// Seconds until this instance may push again, or 0 if it can push now
pub fn push_cooldown() -> u64 {
    let last = *LAST_PUSH.lock().unwrap_or_else(|e| e.into_inner());
    last.map_or(0, |t| MIN_PUSH_SECS.saturating_sub(t.elapsed().as_secs()))
}

/// Most recent first, deduped by id so a re-pull keeps its label
pub fn record_pull(cfg: &mut ToGoConfig, id: &str) {
    let now = chrono::Local::now().to_rfc3339();
    let label = cfg
        .recent_pulls
        .iter()
        .find(|r| r.id == id)
        .and_then(|r| r.label.clone());

    cfg.recent_pulls.retain(|r| r.id != id);
    cfg.recent_pulls.insert(
        0,
        RecentPull {
            id: id.to_string(),
            label,
            pulled_at: now.clone(),
        },
    );
    cfg.last_pull = Some(now);
}

/// Scratch space for a push or pull, prefixed so sweep_stale_temp can find dirs whose
/// cleanup never ran
fn togo_tempdir() -> Result<tempfile::TempDir, String> {
    tempfile::Builder::new()
        .prefix(TEMP_PREFIX)
        .tempdir()
        .map_err(|e| e.to_string())
}

/// Startup guard, since a killed transfer strands a large scratch dir, age-gated so a second
/// running instance mid-transfer keeps its files
pub fn sweep_stale_temp() {
    let Ok(entries) = fs::read_dir(std::env::temp_dir()) else {
        return;
    };
    for e in entries.flatten() {
        if !e.file_name().to_string_lossy().starts_with(TEMP_PREFIX) {
            continue;
        }
        let stale = e
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age.as_secs() > 24 * 60 * 60);
        if stale {
            let _ = fs::remove_dir_all(e.path());
        }
    }
}

// Transport

const SIGN_BATCH: usize = 100;
const TRANSFERS_PER_BATCH: usize = 8;
const BATCHES_IN_FLIGHT: usize = 3;
const DAMAGED: &str = "That data is damaged and can't be pulled. Push it again from the other device.";
const NEWER: &str = "That data was pushed from a newer version of Toast. Update Toast before pulling it.";
const DEVICE: &str = if cfg!(mobile) { "phone" } else { "computer" };
const MAX_UNPACKED_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const INDEX_HEADER: &str = "toast-index\t1";

fn http() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .pool_max_idle_per_host(BATCHES_IN_FLIGHT * TRANSFERS_PER_BATCH)
            .build()
            .expect("http client")
    })
}

const THROTTLED: &str = "Too many requests. Wait a minute and try again.";

/// A rate-limit body says how long to wait, anything from a minute to a day, so pass it on
async fn throttle_msg(res: reqwest::Response) -> String {
    error_body(res).await.unwrap_or_else(|| THROTTLED.into())
}

async fn error_body(res: reqwest::Response) -> Option<String> {
    #[derive(Deserialize)]
    struct Body {
        error: String,
    }
    res.json::<Body>().await.ok().map(|b| b.error)
}

fn network_err(e: reqwest::Error) -> String {
    log::error!("togo network error: {e}");
    "Couldn't reach Toast to Go. Check your connection.".into()
}

/// A failed storage request, and whether trying it again could work
struct Failed {
    msg: String,
    again: bool,
}

impl Failed {
    fn network(e: reqwest::Error) -> Self {
        Self { msg: network_err(e), again: true }
    }

    fn local(msg: impl ToString) -> Self {
        Self { msg: msg.to_string(), again: false }
    }

    fn storage(status: reqwest::StatusCode) -> Self {
        log::error!("togo storage refused a transfer: {status}");
        Self {
            msg: format!("Toast to Go storage refused a transfer ({status}). Try again."),
            again: status.is_server_error() || matches!(status.as_u16(), 408 | 429),
        }
    }
}

const RETRY_WAITS_MS: [u64; 4] = [500, 1000, 2000, 4000];

/// Storage fails a request now and then, so one bad answer doesn't end a push or pull of many files
async fn retrying<T, F: std::future::Future<Output = Result<T, Failed>>>(attempt: impl Fn() -> F) -> Result<T, String> {
    for wait in RETRY_WAITS_MS {
        match attempt().await {
            Err(e) if e.again => tokio::time::sleep(std::time::Duration::from_millis(wait)).await,
            done => return done.map_err(|e| e.msg),
        }
    }
    attempt().await.map_err(|e| e.msg)
}

async fn worker_post<T: serde::de::DeserializeOwned>(
    path: &str,
    body: serde_json::Value,
) -> Result<T, String> {
    let res = http()
        .post(format!("{}/p/{path}", endpoint()))
        .json(&body)
        .send()
        .await
        .map_err(network_err)?;
    let status = res.status();
    if status.is_success() {
        return res.json::<T>().await.map_err(network_err);
    }
    if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err(throttle_msg(res).await);
    }
    Err(error_body(res)
        .await
        .unwrap_or_else(|| format!("Toast to Go refused the request ({status}).")))
}

#[derive(Clone, Copy, Serialize)]
pub struct Progress {
    pub phase: &'static str,
    pub done: usize,
    pub total: usize,
    pub removed: usize,
}

impl Progress {
    fn stage(phase: &'static str) -> Self {
        Progress { phase, done: 0, total: 0, removed: 0 }
    }
}

#[derive(Serialize, Debug)]
pub struct SlotInfo {
    pub size: u64,
    pub uploaded: Option<String>,
    pub date: Option<String>,
    pub version: Option<String>,
}

/// The slot at that id, or None if it has never been pushed
pub async fn slot_info(id: &str) -> Result<Option<SlotInfo>, String> {
    let res = http()
        .head(format!("{}/p/{id}", endpoint()))
        .send()
        .await
        .map_err(network_err)?;

    if res.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if res.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err(THROTTLED.into());
    }
    if !res.status().is_success() {
        return Err(format!("Couldn't check that ID ({}).", res.status()));
    }

    let header = |name: &str| {
        res.headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string)
    };
    Ok(Some(SlotInfo {
        size: header("x-package-size").and_then(|v| v.parse().ok()).unwrap_or(0),
        uploaded: header("x-package-uploaded"),
        date: header("x-package-date"),
        version: header("x-package-version"),
    }))
}

async fn put_bytes(url: &str, bytes: Vec<u8>) -> Result<(), String> {
    let request = http().put(url).body(bytes);
    retrying(|| async {
        let request = request.try_clone().ok_or_else(|| Failed::local("Couldn't read the database to send."))?;
        let res = request.send().await.map_err(Failed::network)?;
        if !res.status().is_success() {
            return Err(Failed::storage(res.status()));
        }
        Ok(())
    })
    .await
}

async fn put_file(url: &str, path: &Path, size: u64) -> Result<(), String> {
    retrying(|| async {
        let file = tokio::fs::File::open(path)
            .await
            .map_err(|e| Failed::local(format!("Couldn't read {}: {e}", path.display())))?;
        let body = reqwest::Body::wrap_stream(tokio_util::io::ReaderStream::new(file));
        let res = http()
            .put(url)
            .header(reqwest::header::CONTENT_LENGTH, size)
            .body(body)
            .send()
            .await
            .map_err(Failed::network)?;
        if !res.status().is_success() {
            return Err(Failed::storage(res.status()));
        }
        Ok(())
    })
    .await
}

/// Streams a download to disk, refusing anything past the expected size
async fn get_file(url: &str, dest: &Path, expected: Option<u64>) -> Result<reqwest::header::HeaderMap, String> {
    retrying(|| async {
        let mut res = http().get(url).send().await.map_err(Failed::network)?;
        if !res.status().is_success() {
            return Err(Failed::storage(res.status()));
        }
        let headers = res.headers().clone();
        let cap = expected.unwrap_or(MAX_UNPACKED_BYTES);
        let mut file = tokio::fs::File::create(dest).await.map_err(Failed::local)?;
        let mut written: u64 = 0;
        while let Some(chunk) = res.chunk().await.map_err(Failed::network)? {
            written += chunk.len() as u64;
            if written > cap {
                return Err(Failed::local("A downloaded file was larger than expected."));
            }
            tokio::io::AsyncWriteExt::write_all(&mut file, &chunk).await.map_err(Failed::local)?;
        }
        tokio::io::AsyncWriteExt::flush(&mut file).await.map_err(Failed::local)?;
        if expected.is_some_and(|n| n != written) {
            return Err(Failed::local("A downloaded file was smaller than expected."));
        }
        Ok(headers)
    })
    .await
}

async fn get_index(url: &str) -> Result<Option<(String, MediaSet)>, String> {
    let text = retrying(|| async {
        let res = http().get(url).send().await.map_err(Failed::network)?;
        if res.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if !res.status().is_success() {
            return Err(Failed::storage(res.status()));
        }
        res.text().await.map(Some).map_err(Failed::network)
    })
    .await?;
    let Some(text) = text else { return Ok(None) };
    parse_index(&text).map(Some)
}

#[derive(Deserialize)]
struct Signed {
    urls: Vec<String>,
}

// Media index

pub type MediaSet = BTreeMap<String, u64>;

/// A media path is one of the media dirs plus a plain file name, which is all the app ever
/// writes and all the Worker will sign
pub fn valid_media_path(path: &str) -> bool {
    let Some((dir, name)) = path.rsplit_once('/') else {
        return false;
    };
    MEDIA_SUBDIRS.contains(&dir)
        && (1..=128).contains(&name.len())
        && name.as_bytes()[0].is_ascii_alphanumeric()
        && name.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
}

/// Names and sizes only, since names are UUIDs handed out once and never reused
pub fn local_media(app_dir: &Path) -> MediaSet {
    let mut set = MediaSet::new();
    for subdir in MEDIA_SUBDIRS {
        let Ok(entries) = fs::read_dir(app_dir.join(subdir)) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(meta) = entry.metadata() else { continue };
            if !meta.is_file() {
                continue;
            }
            let path = format!("{subdir}/{}", entry.file_name().to_string_lossy());
            if valid_media_path(&path) {
                set.insert(path, meta.len());
            } else {
                log::warn!("togo skipping media with an unexpected name: {path}");
            }
        }
    }
    set
}

pub fn render_index(token: &str, files: &MediaSet) -> String {
    let mut out = format!("{INDEX_HEADER}\t{token}\n");
    for (path, size) in files {
        out.push_str(&format!("{path}\t{size}\n"));
    }
    out
}

pub fn parse_index(text: &str) -> Result<(String, MediaSet), String> {
    let bad = || DAMAGED.to_string();
    let mut lines = text.lines();
    let token = lines
        .next()
        .and_then(|l| l.strip_prefix(INDEX_HEADER))
        .and_then(|l| l.strip_prefix('\t'))
        .ok_or_else(bad)?
        .to_string();
    let mut files = MediaSet::new();
    for line in lines.filter(|l| !l.is_empty()) {
        let (path, size) = line.split_once('\t').ok_or_else(bad)?;
        if !valid_media_path(path) {
            return Err(bad());
        }
        files.insert(path.to_string(), size.parse().map_err(|_| bad())?);
    }
    Ok((token, files))
}

/// Entries of `want` that `have` lacks or holds at a different size
pub fn missing(have: &MediaSet, want: &MediaSet) -> Vec<(String, u64)> {
    want.iter()
        .filter(|(path, size)| have.get(*path) != Some(size))
        .map(|(path, size)| (path.clone(), *size))
        .collect()
}

// Database package

#[derive(Serialize, Deserialize, Debug)]
pub struct Manifest {
    pub format: u32,
    pub app_version: String,
    pub schema_version: u32,
    pub instance_id: String,
    pub app_date: String,
    pub created_at: String,
}

/// A zipped database snapshot and its manifest, the temp dir owning the path
pub fn snapshot_db(conn: &Connection, instance_id: &str) -> Result<(tempfile::TempDir, PathBuf), String> {
    let tmp = togo_tempdir()?;

    // VACUUM INTO rather than a byte copy, since the live connection may be mid-write
    let snapshot = tmp.path().join("database.db");
    conn.execute("VACUUM INTO ?1", [snapshot.to_string_lossy().as_ref()])
        .map_err(|e| format!("Could not snapshot the database: {e}"))?;

    let manifest = Manifest {
        format: MANIFEST_FORMAT,
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        schema_version: db::SCHEMA_VERSION,
        instance_id: instance_id.to_string(),
        app_date: scheduling::get_date(conn).map_err(|e| e.to_string())?,
        created_at: chrono::Local::now().to_rfc3339(),
    };

    let zip_path = tmp.path().join("database.zip");
    let file = fs::File::create(&zip_path).map_err(|e| e.to_string())?;
    let mut zip = zip::ZipWriter::new(file);
    let opts: zip::write::SimpleFileOptions = Default::default();

    zip.start_file::<_, ()>("manifest.json", opts)
        .map_err(|e| e.to_string())?;
    zip.write_all(
        serde_json::to_string_pretty(&manifest)
            .map_err(|e| e.to_string())?
            .as_bytes(),
    )
    .map_err(|e| e.to_string())?;

    zip.start_file::<_, ()>("database.db", opts)
        .map_err(|e| e.to_string())?;
    zip.write_all(&fs::read(&snapshot).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;

    zip.finish().map_err(|e| e.to_string())?;
    Ok((tmp, zip_path))
}

/// Parses a version string into comparable major, minor, patch and beta numbers, a full release after its betas
fn parse_version(v: &str) -> Option<(u64, u64, u64, u64)> {
    let (release, beta) = match v.trim().split_once("-beta.") {
        Some((release, beta)) => (release, beta.parse().ok()?),
        None => (v.trim(), u64::MAX),
    };
    let mut parts = release.split('.').map(|p| p.parse::<u64>().ok());
    let version = (parts.next()??, parts.next()??, parts.next()??, beta);
    parts.next().is_none().then_some(version)
}

/// Unpacks the database zip into the staging dir, which only ever holds the manifest and
/// the database
fn read_manifest(zip_path: &Path, stage: &Path) -> Result<Manifest, String> {
    let file = fs::File::open(zip_path).map_err(|e| e.to_string())?;
    let mut archive = zip::ZipArchive::new(file).map_err(|_| DAMAGED.to_string())?;
    let mut budget = MAX_UNPACKED_BYTES;

    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
        let name = entry.name().to_string();
        if name != "manifest.json" && name != "database.db" {
            return Err(DAMAGED.into());
        }
        // Cap what a zip can expand to, and don't trust its declared sizes
        let mut buf = Vec::new();
        (&mut entry)
            .take(budget + 1)
            .read_to_end(&mut buf)
            .map_err(|e| e.to_string())?;
        if buf.len() as u64 > budget {
            return Err(DAMAGED.into());
        }
        budget -= buf.len() as u64;
        fs::write(stage.join(&name), buf).map_err(|e| e.to_string())?;
    }

    let raw = fs::read_to_string(stage.join("manifest.json"))
        .map_err(|_| DAMAGED.to_string())?;
    let manifest: Manifest =
        serde_json::from_str(&raw).map_err(|_| DAMAGED.to_string())?;

    if !stage.join("database.db").exists() {
        return Err(DAMAGED.into());
    }
    Ok(manifest)
}

/// Every reason a pull can be refused, checked before any media is downloaded
fn validate_manifest(manifest: &Manifest, conn: &Connection) -> Result<(), String> {
    if manifest.format != MANIFEST_FORMAT {
        return Err(if manifest.format > MANIFEST_FORMAT {
            NEWER
        } else {
            "That data was pushed from an older version of Toast. Update Toast on that device and push again before pulling it here."
        }
        .into());
    }
    let ours = env!("CARGO_PKG_VERSION");
    match (parse_version(&manifest.app_version), parse_version(ours)) {
        (Some(theirs), Some(mine)) if theirs > mine => {
            return Err(format!(
                "That data was pushed from Toast {}, but this {DEVICE} is on {}. Update Toast before pulling it.",
                manifest.app_version, ours
            ));
        }
        (None, _) | (_, None) => {
            return Err(DAMAGED.into());
        }
        _ => {}
    }
    if manifest.schema_version > db::SCHEMA_VERSION {
        return Err(NEWER.into());
    }

    // Reject a package dated ahead of local, since pulling it would import stats and SRS
    // state dated past today and update_date only ticks forward
    let local_date = scheduling::get_date(conn).map_err(|e| e.to_string())?;
    if local_date < manifest.app_date {
        return Err(format!(
            "That data is from {}, but this {DEVICE} is still on {}. {} on Home before pulling it.",
            manifest.app_date,
            local_date,
            if cfg!(mobile) { "Tap the refresh arrow" } else { "Use Refresh Date" }
        ));
    }
    Ok(())
}

/// Validates and migrates the staged database, so a failure can't strand a half-migrated
/// live one
pub fn stage_db(app_dir: &Path, zip_path: &Path, staged: &Path, conn: &Connection) -> Result<(), String> {
    let manifest = read_manifest(zip_path, staged)?;
    validate_manifest(&manifest, conn)?;

    let probe = Connection::open(staged.join("database.db"))
        .map_err(|_| DAMAGED.to_string())?;
    let ok: String = probe
        .query_row("PRAGMA integrity_check", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    if ok != "ok" {
        return Err(DAMAGED.into());
    }
    db::init_schema(&probe, app_dir).map_err(|e| e.to_string())
}

/// Fills the staged media trees with every file the index lists, linking files already
/// here rather than copying them
pub fn assemble_media(app_dir: &Path, staged: &Path, index: &MediaSet) -> Result<(), String> {
    for subdir in MEDIA_SUBDIRS {
        fs::create_dir_all(staged.join(subdir)).map_err(|e| e.to_string())?;
    }
    for path in index.keys() {
        let dest = staged.join(path);
        if dest.exists() {
            continue;
        }
        let src = app_dir.join(path);
        if fs::hard_link(&src, &dest).is_err() {
            fs::copy(&src, &dest).map_err(|e| format!("Couldn't stage {path}: {e}"))?;
        }
    }
    Ok(())
}

/// Returns a half swapped in tree to where it came from, so a failed restore keeps its backup
fn put_back(app_dir: &Path, name: &str, from: &Path) {
    let (live, home) = (app_dir.join(name), from.join(name));
    if from.is_dir() && !home.exists() && fs::rename(&live, &home).is_ok() {
        return;
    }
    let _ = fs::remove_dir_all(&live);
}

/// Brings back the data the last pull replaced, then drops the backup since nothing is left to undo
pub fn restore_backup(app_dir: &Path, conn: &mut Connection) -> Result<(), String> {
    let backup = app_dir.join(PULL_BACKUP);
    let saved = backup.join("database.db");
    if !saved.is_file() {
        return Err("There is nothing to restore.".into());
    }

    // Checked and upgraded on a copy, so a failure leaves both sets of data as they were
    let ready = backup.join("database.tmp");
    let _ = fs::remove_file(&ready);
    fs::copy(&saved, &ready).map_err(|e| format!("Restore failed; your data was left untouched ({e})."))?;
    let check = || -> Result<(), String> {
        let db = Connection::open(&ready).map_err(|e| e.to_string())?;
        let version: u32 = db.query_row("PRAGMA user_version", [], |r| r.get(0)).map_err(|e| e.to_string())?;
        if version > db::SCHEMA_VERSION {
            return Err("it was saved by a newer version of Toast".into());
        }
        let ok: String = db.query_row("PRAGMA integrity_check", [], |r| r.get(0)).map_err(|e| e.to_string())?;
        if ok != "ok" {
            return Err("the saved data is damaged".into());
        }
        db::init_schema(&db, app_dir).map_err(|e| e.to_string())
    };
    if let Err(e) = check() {
        let _ = fs::remove_file(&ready);
        return Err(format!("Restore failed; your data was left untouched ({e})."));
    }
    // Backups made before media was kept on Android have none, so they use what is still here
    for subdir in MEDIA_SUBDIRS {
        let (dest, live) = (backup.join(subdir), app_dir.join(subdir));
        if dest.is_dir() {
            continue;
        }
        fs::create_dir_all(&dest).map_err(|e| e.to_string())?;
        for file in fs::read_dir(&live).into_iter().flatten().flatten() {
            let _ = fs::copy(file.path(), dest.join(file.file_name()));
        }
    }
    fs::rename(&ready, &saved).map_err(|e| format!("Restore failed; your data was left untouched ({e})."))?;

    swap_in(app_dir, &backup, conn).map_err(|e| e.replacen("Pull", "Restore", 1))?;
    let _ = fs::remove_dir_all(&backup);
    Ok(())
}

/// Swaps the staged database and media trees in and reopens the connection, rolling back
/// on failure. The db moves aside first and back last, so a missing live db brackets the
/// whole swap, which is what recover_interrupted_swap keys on
pub fn swap_in(app_dir: &Path, staged: &Path, conn: &mut Connection) -> Result<(), String> {
    // Close the live connection first, Windows won't rename a file with an open handle
    let rollback = app_dir.join(".togo-rollback");
    let _ = fs::remove_dir_all(&rollback);
    fs::create_dir_all(&rollback).map_err(|e| format!("Pull failed; your data was left untouched ({e})."))?;
    let old = std::mem::replace(
        conn,
        Connection::open_in_memory().map_err(|e| e.to_string())?,
    );
    drop(old);

    let swap = || -> std::io::Result<()> {
        for name in ["database.db", "cards", "pages"] {
            let live = app_dir.join(name);
            if live.exists() {
                fs::rename(&live, rollback.join(name))?;
            }
        }
        for name in ["cards", "pages", "database.db"] {
            fs::rename(staged.join(name), app_dir.join(name))?;
        }
        Ok(())
    };

    if let Err(e) = swap() {
        log::error!("togo restore failed mid-swap: {e}");
        for name in ["database.db", "cards", "pages"] {
            let saved = rollback.join(name);
            if saved.exists() {
                put_back(app_dir, name, staged);
                let _ = fs::rename(&saved, app_dir.join(name));
            }
        }
        *conn = Connection::open(app_dir.join("database.db")).map_err(|e| e.to_string())?;
        return Err("Couldn't finish the pull, so your data was left as it was.".into());
    }

    // The replaced data stays as a backup until the next pull, costing little since kept media is hard linked
    let backup = app_dir.join(PULL_BACKUP);
    let _ = fs::remove_dir_all(&backup);
    if fs::rename(&rollback, &backup).is_err() {
        let _ = fs::remove_dir_all(&rollback);
    }
    *conn = Connection::open(app_dir.join("database.db"))
        .map_err(|e| format!("Pull succeeded, but the database couldn't be reopened ({e}). Restart Toast."))?;
    Ok(())
}

// Push and pull

#[derive(Deserialize)]
struct PushBegin {
    token: String,
    db_url: String,
    index_url: Option<String>,
}

#[derive(Deserialize)]
struct SignedDb {
    url: String,
}

#[derive(Deserialize)]
struct PullBegin {
    db_url: String,
    index_url: String,
}

/// Sends only the media the slot lacks, straight to storage, then commits the database and
/// media list together. The local snapshot runs while the slot's list is still downloading.
pub async fn push(
    app_dir: &Path,
    conn: &Mutex<Connection>,
    id: &str,
    progress: &(dyn Fn(Progress) + Sync),
) -> Result<(), String> {
    progress(Progress::stage("check"));
    let remote = async {
        let begin: PushBegin = worker_post(&format!("{id}/push"), serde_json::json!({})).await?;
        let (base, files) = match &begin.index_url {
            Some(url) => get_index(url).await?.map(|(token, files)| (Some(token), files)).unwrap_or_default(),
            None => (None, MediaSet::new()),
        };
        Ok::<_, String>((begin, base, files))
    };
    let local = async {
        let conn = crate::lock_db(conn);
        // Cleanup first so the list describes the media the database actually references
        let _ = delete::cleanup_orphaned_media(&conn, app_dir);
        let date = scheduling::get_date(&conn).map_err(|e| e.to_string())?;
        let media = local_media(app_dir);
        if let Some(path) = media.iter().find(|(_, size)| **size > MAX_FILE_BYTES).map(|(p, _)| p) {
            return Err(too_big(path, &conn));
        }
        Ok::<_, String>((media, snapshot_db(&conn, id)?, date))
    };
    let (remote, local) = futures_util::future::join(remote, local).await;
    let ((begin, base, remote), (local, (_tmp, db_zip), app_date)) = (remote?, local?);

    let uploads = missing(&remote, &local);
    let mut unfinished = unfinished_uploads(app_dir);
    let deleted = stale_files(&remote, &unfinished, &local);
    unfinished.extend(uploads.iter().map(|(path, _)| path.clone()));
    let list = serde_json::to_vec(&unfinished).map_err(|e| e.to_string())?;
    fs::write(unfinished_path(app_dir), list).map_err(|e| e.to_string())?;
    let db_bytes = fs::read(&db_zip).map_err(|e| e.to_string())?;
    let total = local.values().sum::<u64>() + db_bytes.len() as u64;
    // A link signed with the size caps the upload, and a worker too old to sign one keeps the plain link
    let db_url = match worker_post::<SignedDb>(
        &format!("{id}/sign"),
        serde_json::json!({ "op": "db", "token": begin.token, "size": db_bytes.len() }),
    )
    .await
    {
        Ok(signed) => signed.url,
        Err(e) if e == "Malformed sign request" => begin.db_url.clone(),
        Err(e) => return Err(e),
    };

    let (db, media) = futures_util::future::join(
        put_bytes(&db_url, db_bytes),
        upload_media(app_dir, id, &begin.token, uploads, deleted.len(), progress),
    )
    .await;
    db?;
    media?;

    progress(Progress::stage("commit"));
    worker_post::<serde_json::Value>(
        &format!("{id}/commit"),
        serde_json::json!({
            "token": begin.token,
            "index": render_index(&begin.token, &local),
            "deleted": deleted,
            "total": total,
            "base": base,
            "date": app_date,
            "version": env!("CARGO_PKG_VERSION"),
        }),
    )
    .await?;
    let _ = fs::remove_file(unfinished_path(app_dir));
    Ok(())
}

fn unfinished_path(app_dir: &Path) -> PathBuf {
    app_dir.join("togo-unfinished.json")
}

/// Files earlier pushes may have sent without committing, which the slot's list doesn't know about
fn unfinished_uploads(app_dir: &Path) -> std::collections::BTreeSet<String> {
    fs::read(unfinished_path(app_dir))
        .ok()
        .and_then(|raw| serde_json::from_slice(&raw).ok())
        .unwrap_or_default()
}

/// What a commit deletes: files the slot lists or an unfinished push left, that are gone here
fn stale_files(remote: &MediaSet, unfinished: &std::collections::BTreeSet<String>, local: &MediaSet) -> Vec<String> {
    let known: std::collections::BTreeSet<&String> = remote.keys().chain(unfinished).collect();
    known.into_iter().filter(|p| !local.contains_key(*p) && valid_media_path(p)).cloned().collect()
}

/// Names where an oversized file is used, since its stored name means nothing to the user
fn too_big(path: &str, conn: &Connection) -> String {
    let find = |sql: &str| conn.query_row(sql, [path], |r| r.get::<_, String>(0)).ok();
    let place = find("SELECT title FROM page WHERE instr(content, ?1) > 0 OR audio_file = ?1 LIMIT 1")
        .map(|t| format!("the page \"{t}\""))
        .or_else(|| {
            find(r#"SELECT g.name FROM card c JOIN "group" g ON g.id = c.group_id
                    WHERE instr(c.media, ?1) > 0 OR instr(c.front || c.back || COALESCE(c.support, ''), ?1) > 0 LIMIT 1"#)
                .map(|n| format!("the deck \"{n}\""))
        })
        .unwrap_or_else(|| "your data".into());
    format!("A file in {place} is over 512 MB, the most Toast to Go can send. Remove it, then push again.")
}

struct Transfer<'a> {
    id: &'a str,
    root: &'a Path,
    phase: &'static str,
    total: usize,
    removed: usize,
    done: AtomicUsize,
    progress: &'a (dyn Fn(Progress) + Sync),
}

impl Transfer<'_> {
    fn tick(&self) {
        let done = self.done.fetch_add(1, Ordering::Relaxed) + 1;
        (self.progress)(Progress { phase: self.phase, done, total: self.total, removed: self.removed });
    }
}

/// Signs one batch, then moves its files a few at a time, with several batches in flight
async fn run_transfers(t: &Transfer<'_>, files: &[(String, u64)], token: Option<&str>) -> Result<(), String> {
    (t.progress)(Progress { phase: t.phase, done: 0, total: t.total, removed: t.removed });
    let batches: Vec<_> = files.chunks(SIGN_BATCH).map(|chunk| run_batch(t, chunk, token)).collect();
    stream::iter(batches)
        .buffer_unordered(BATCHES_IN_FLIGHT)
        .try_collect::<()>()
        .await
}

async fn run_batch(t: &Transfer<'_>, chunk: &[(String, u64)], token: Option<&str>) -> Result<(), String> {
    let body = match token {
        Some(token) => serde_json::json!({
            "op": "put",
            "token": token,
            "files": chunk.iter().map(|(p, s)| serde_json::json!({ "p": p, "s": s })).collect::<Vec<_>>(),
        }),
        None => serde_json::json!({
            "op": "get",
            "files": chunk.iter().map(|(p, _)| p).collect::<Vec<_>>(),
        }),
    };
    let signed: Signed = worker_post(&format!("{}/sign", t.id), body).await?;
    if signed.urls.len() != chunk.len() {
        return Err("Toast to Go returned the wrong number of links.".into());
    }
    let moves: Vec<_> = chunk
        .iter()
        .zip(signed.urls)
        .map(|((path, size), url)| move_one(t, path, *size, url, token.is_some()))
        .collect();
    stream::iter(moves)
        .buffer_unordered(TRANSFERS_PER_BATCH)
        .try_collect::<()>()
        .await
}

async fn move_one(t: &Transfer<'_>, path: &str, size: u64, url: String, upload: bool) -> Result<(), String> {
    let local = t.root.join(path);
    if upload {
        put_file(&url, &local, size).await?;
    } else {
        get_file(&url, &local, Some(size)).await?;
    }
    t.tick();
    Ok(())
}

async fn upload_media(
    app_dir: &Path,
    id: &str,
    token: &str,
    files: Vec<(String, u64)>,
    removed: usize,
    progress: &(dyn Fn(Progress) + Sync),
) -> Result<(), String> {
    let t = Transfer { id, root: app_dir, phase: "upload", total: files.len(), removed, done: AtomicUsize::new(0), progress };
    run_transfers(&t, &files, Some(token)).await
}

async fn download_media(
    staged: &Path,
    id: &str,
    files: Vec<(String, u64)>,
    removed: usize,
    progress: &(dyn Fn(Progress) + Sync),
) -> Result<(), String> {
    for subdir in MEDIA_SUBDIRS {
        fs::create_dir_all(staged.join(subdir)).map_err(|e| e.to_string())?;
    }
    let t = Transfer { id, root: staged, phase: "download", total: files.len(), removed, done: AtomicUsize::new(0), progress };
    run_transfers(&t, &files, None).await
}

/// Replaces local data with the slot's, destructively. The manifest is checked before any
/// media downloads, and only media this machine lacks is fetched.
pub async fn pull(
    app_dir: &Path,
    conn: &Mutex<Connection>,
    id: &str,
    progress: &(dyn Fn(Progress) + Sync),
) -> Result<(), String> {
    // A push committing mid-pull leaves the database and list from different pushes, and a
    // second try lands after it
    for _ in 0..3 {
        if pull_once(app_dir, conn, id, progress).await? {
            return Ok(());
        }
    }
    Err("That data was pushed again while you were pulling it. Try again.".into())
}

async fn pull_once(
    app_dir: &Path,
    conn: &Mutex<Connection>,
    id: &str,
    progress: &(dyn Fn(Progress) + Sync),
) -> Result<bool, String> {
    progress(Progress::stage("check"));
    let begin: PullBegin = worker_post(&format!("{id}/pull"), serde_json::json!({})).await?;

    // Staged inside app_dir, since the swap renames can't cross filesystems
    let staged = tempfile::Builder::new()
        .prefix(".togo-staging")
        .tempdir_in(app_dir)
        .map_err(|e| e.to_string())?;
    let db_zip = staged.path().join("incoming.zip");

    let (db, index) =
        futures_util::future::join(get_file(&begin.db_url, &db_zip, None), get_index(&begin.index_url)).await;
    let db_token = db?
        .get("x-amz-meta-token")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let Some((index_token, index)) = index? else {
        return Err("No data was found at that ID.".into());
    };
    if db_token.as_deref() != Some(index_token.as_str()) {
        return Ok(false);
    }

    {
        let conn = crate::lock_db(conn);
        stage_db(app_dir, &db_zip, staged.path(), &conn)?;
    }

    let local = local_media(app_dir);
    let needed = missing(&local, &index);
    let removed = local.keys().filter(|p| !index.contains_key(*p)).count();
    if let Err(e) = download_media(staged.path(), id, needed, removed, progress).await {
        // A push committing meanwhile deletes files the older list named, so start over from the new list
        let now: PullBegin = worker_post(&format!("{id}/pull"), serde_json::json!({})).await?;
        let changed = get_index(&now.index_url).await?.map(|(token, _)| token) != Some(index_token);
        return if changed { Ok(false) } else { Err(e) };
    }

    progress(Progress::stage("swap"));
    assemble_media(app_dir, staged.path(), &index)?;

    let mut conn = crate::lock_db(conn);
    swap_in(app_dir, staged.path(), &mut conn)?;
    Ok(true)
}

/// Startup guard, since a crash mid-swap leaves the live db in the rollback dir
pub fn recover_interrupted_swap(app_dir: &Path) {
    if let Ok(entries) = fs::read_dir(app_dir) {
        for e in entries.flatten() {
            if e.file_name().to_string_lossy().starts_with(".togo-staging") {
                let _ = fs::remove_dir_all(e.path());
            }
        }
    }
    let rollback = app_dir.join(".togo-rollback");
    if !rollback.exists() {
        return;
    }
    if rollback.join("database.db").exists() && !app_dir.join("database.db").exists() {
        log::error!("interrupted togo pull detected; rolling back");
        for name in ["database.db", "cards", "pages"] {
            let saved = rollback.join(name);
            if saved.exists() {
                put_back(app_dir, name, &app_dir.join(PULL_BACKUP));
                let _ = fs::rename(&saved, app_dir.join(name));
            }
        }
    }
    let _ = fs::remove_dir_all(&rollback);
}


#[cfg(test)]
mod tests {
    use super::*;

    /// An app dir with a schema'd db, one card, and one media file
    fn make_app(date: &str) -> (tempfile::TempDir, Connection) {
        let dir = tempfile::tempdir().unwrap();
        let app_dir = dir.path();
        for sub in MEDIA_SUBDIRS {
            fs::create_dir_all(app_dir.join(sub)).unwrap();
        }
        fs::write(app_dir.join("cards/images/a.png"), b"PNGDATA").unwrap();

        let conn = Connection::open(app_dir.join("database.db")).unwrap();
        db::init_schema(&conn, app_dir).unwrap();
        conn.execute("INSERT INTO app_date (id, date) VALUES (0, ?1)", [date])
            .unwrap();
        conn.execute(
            "INSERT INTO \"group\" (id, name, group_type) VALUES (1, 'D', 'deck')",
            [],
        )
        .unwrap();
        conn.execute(
            r#"INSERT INTO card (id, group_id, front, back, media)
             VALUES (1, 1, 'f', 'b', '[{"side":"front","kind":"image","path":"cards/images/a.png"}]')"#,
            [],
        )
        .unwrap();
        (dir, conn)
    }

    #[test]
    fn a_file_too_big_is_named_by_where_it_is() {
        let (_dir, conn) = make_app("2026-01-01");
        conn.execute_batch(
            r#"INSERT INTO "group" (id, name, group_type) VALUES (2, 'N', 'notebook');
               INSERT INTO page (id, group_id, title, content, audio_file, created_date)
               VALUES (1, 2, 'My page', '{"src":"notebooks/videos/v.mp4"}', 'notebooks/audio/r.wav', '2026-01-01');"#,
        )
        .unwrap();
        assert!(too_big("cards/images/a.png", &conn).contains("the deck \"D\""));
        assert!(too_big("notebooks/videos/v.mp4", &conn).contains("the page \"My page\""));
        assert!(too_big("notebooks/audio/r.wav", &conn).contains("the page \"My page\""));
        assert!(too_big("cards/images/gone.png", &conn).contains("your data"));
    }

    /// Runs the local half of a pull: stage the database, place downloaded files, link the
    /// rest, swap
    fn local_pull(dst: &Path, dconn: &mut Connection, zip: &Path, index: &MediaSet, downloaded: &[(&str, &[u8])]) -> Result<(), String> {
        let staged = tempfile::Builder::new().prefix(".togo-staging").tempdir_in(dst).unwrap();
        stage_db(dst, zip, staged.path(), dconn)?;
        for sub in MEDIA_SUBDIRS {
            fs::create_dir_all(staged.path().join(sub)).unwrap();
        }
        for (path, bytes) in downloaded {
            fs::write(staged.path().join(path), bytes).unwrap();
        }
        assemble_media(dst, staged.path(), index)?;
        swap_in(dst, staged.path(), dconn)
    }

    /// Rewrites a field in the zip's manifest, repacking it
    fn tamper(zip_path: &Path, edit: impl Fn(&mut Manifest)) -> PathBuf {
        let staged = tempfile::tempdir().unwrap();
        let mut manifest = read_manifest(zip_path, staged.path()).unwrap();
        edit(&mut manifest);
        fs::write(
            staged.path().join("manifest.json"),
            serde_json::to_string(&manifest).unwrap(),
        )
        .unwrap();

        let out = zip_path.with_extension("tampered.zip");
        let mut zip = zip::ZipWriter::new(fs::File::create(&out).unwrap());
        let opts: zip::write::SimpleFileOptions = Default::default();
        for name in ["manifest.json", "database.db"] {
            zip.start_file::<_, ()>(name, opts).unwrap();
            zip.write_all(&fs::read(staged.path().join(name)).unwrap())
                .unwrap();
        }
        zip.finish().unwrap();
        out
    }

    fn stage_err(zip: &Path) -> String {
        let (dst, dconn) = make_app("2026-07-14");
        let staged = tempfile::tempdir_in(dst.path()).unwrap();
        stage_db(dst.path(), zip, staged.path(), &dconn).unwrap_err()
    }

    #[test]
    fn media_paths_are_a_media_dir_and_a_plain_name() {
        assert!(valid_media_path("cards/images/0ece08e8-b340.webp"));
        assert!(valid_media_path("pages/audio/a_b-c.mp4"));
        assert!(!valid_media_path("cards/a.png"));
        assert!(!valid_media_path("cards/images/../../x"));
        assert!(!valid_media_path("cards/images/.hidden"));
        assert!(!valid_media_path("cards/images/has space.png"));
        assert!(!valid_media_path("cards/images/"));
        assert!(!valid_media_path(&format!("cards/images/{}", "a".repeat(129))));
    }

    #[test]
    fn index_round_trips_and_rejects_bad_paths() {
        let files = MediaSet::from([("cards/images/a.png".into(), 7), ("pages/audio/b.mp4".into(), 0)]);
        let (token, parsed) = parse_index(&render_index("tok", &files)).unwrap();
        assert_eq!(token, "tok");
        assert_eq!(parsed, files);

        assert!(parse_index("toast-index\t1\ttok\n../evil\t3\n").is_err());
        assert!(parse_index("something else\n").is_err());
        assert!(parse_index("toast-index\t1\ttok\ncards/images/a.png\tbig\n").is_err());
    }

    #[test]
    fn missing_finds_absent_and_resized_files() {
        let have = MediaSet::from([("cards/images/a.png".into(), 7), ("cards/images/b.png".into(), 3)]);
        let want = MediaSet::from([
            ("cards/images/a.png".into(), 7),
            ("cards/images/b.png".into(), 4),
            ("cards/audio/c.mp3".into(), 9),
        ]);
        assert_eq!(
            missing(&have, &want),
            vec![("cards/audio/c.mp3".to_string(), 9), ("cards/images/b.png".to_string(), 4)]
        );
        assert!(missing(&want, &want).is_empty());
    }

    #[test]
    fn local_media_lists_names_and_sizes() {
        let (dir, _conn) = make_app("2026-07-14");
        fs::write(dir.path().join("pages/audio/rec.mp4"), vec![0u8; 42]).unwrap();
        fs::write(dir.path().join("cards/images/odd name.png"), b"x").unwrap();
        let set = local_media(dir.path());
        assert_eq!(
            set,
            MediaSet::from([("cards/images/a.png".into(), 7), ("pages/audio/rec.mp4".into(), 42)])
        );
    }

    #[test]
    fn pull_downloads_only_the_gap_and_links_the_rest() {
        let (src, conn) = make_app("2026-07-14");
        fs::write(src.path().join("cards/audio/new.mp3"), b"NEWAUDIO").unwrap();
        let (_tmp, zip) = snapshot_db(&conn, "a").unwrap();
        let index = local_media(src.path());

        let (dst, mut dconn) = make_app("2026-07-14");
        dconn.execute("DELETE FROM card", []).unwrap();
        fs::write(dst.path().join("cards/images/stale.png"), b"OLD").unwrap();
        let needed = missing(&local_media(dst.path()), &index);
        assert_eq!(needed, vec![("cards/audio/new.mp3".to_string(), 8)]);

        local_pull(dst.path(), &mut dconn, &zip, &index, &[("cards/audio/new.mp3", b"NEWAUDIO")]).unwrap();

        let front: String = dconn
            .query_row("SELECT front FROM card WHERE id = 1", [], |r| r.get(0))
            .unwrap();
        assert_eq!(front, "f");
        assert_eq!(fs::read(dst.path().join("cards/images/a.png")).unwrap(), b"PNGDATA");
        assert_eq!(fs::read(dst.path().join("cards/audio/new.mp3")).unwrap(), b"NEWAUDIO");
        assert!(!dst.path().join("cards/images/stale.png").exists(), "files off the list go");
        assert_eq!(local_media(dst.path()), index);
        assert!(!dst.path().join(".togo-rollback").exists());
    }

    #[test]
    fn pull_leaves_app_date_alone() {
        // The pulled date must survive, since update_date ticks the SRS forward by the gap
        // to today and overwriting it here would skip the rollover
        let (src, conn) = make_app("2026-07-10");
        let (_tmp, zip) = snapshot_db(&conn, "a").unwrap();
        let (dst, mut dconn) = make_app("2026-07-14");
        local_pull(dst.path(), &mut dconn, &zip, &local_media(src.path()), &[]).unwrap();
        assert_eq!(scheduling::get_date(&dconn).unwrap(), "2026-07-10");
    }

    #[test]
    fn accepts_older_and_equal_dates() {
        for date in ["2026-07-10", "2026-07-14"] {
            let (_src, conn) = make_app(date);
            let (_tmp, zip) = snapshot_db(&conn, "a").unwrap();
            let (dst, dconn) = make_app("2026-07-14");
            let staged = tempfile::tempdir_in(dst.path()).unwrap();
            assert!(stage_db(dst.path(), &zip, staged.path(), &dconn).is_ok(), "{date}");
        }
    }

    #[test]
    fn rejects_future_dated_package() {
        let (_src, conn) = make_app("2026-07-20");
        let (_tmp, zip) = snapshot_db(&conn, "a").unwrap();
        assert!(stage_err(&zip).contains("is still on"));
    }

    #[test]
    fn rejects_newer_app_version_schema_and_other_formats() {
        let (_src, conn) = make_app("2026-07-14");
        let (_tmp, zip) = snapshot_db(&conn, "a").unwrap();
        assert!(stage_err(&tamper(&zip, |m| m.app_version = "9.9.9".into())).contains("9.9.9"));
        assert!(stage_err(&tamper(&zip, |m| m.schema_version = db::SCHEMA_VERSION + 1)).contains("newer"));
        assert!(stage_err(&tamper(&zip, |m| m.format = MANIFEST_FORMAT + 1)).contains("newer version"));
        assert!(stage_err(&tamper(&zip, |m| m.format = MANIFEST_FORMAT - 1)).contains("older version"));
        assert!(stage_err(&tamper(&zip, |m| m.app_version = "garbage".into())).contains("damaged"));
    }

    /// An older release's database is migrated on the staged copy before the swap
    #[test]
    fn accepts_older_app_version() {
        let (src, conn) = make_app("2026-07-14");
        let (_tmp, zip) = snapshot_db(&conn, "a").unwrap();
        let old = tamper(&zip, |m| {
            m.app_version = "0.9.0".into();
            m.schema_version = 1;
        });
        let (dst, mut dconn) = make_app("2026-07-14");
        local_pull(dst.path(), &mut dconn, &old, &local_media(src.path()), &[]).unwrap();
    }

    /// Answers each connection with the next status, and counts the requests it got
    fn storage_that_answers(statuses: &'static [&'static str]) -> (String, std::sync::Arc<AtomicUsize>) {
        use std::io::{Read, Write};
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/f", server.local_addr().unwrap());
        let hits = std::sync::Arc::new(AtomicUsize::new(0));
        let seen = hits.clone();
        std::thread::spawn(move || {
            for status in statuses {
                let (mut conn, _) = server.accept().unwrap();
                let mut got = Vec::new();
                let mut buf = [0u8; 1024];
                while !got.windows(4).any(|w| w == b"\r\n\r\n") || (got.starts_with(b"PUT") && !got.ends_with(b"hello")) {
                    let n = conn.read(&mut buf).unwrap();
                    if n == 0 {
                        break;
                    }
                    got.extend_from_slice(&buf[..n]);
                }
                seen.fetch_add(1, Ordering::SeqCst);
                write!(conn, "HTTP/1.1 {status}\r\ncontent-length: 5\r\nconnection: close\r\n\r\nhello").unwrap();
            }
        });
        (url, hits)
    }

    #[tokio::test]
    async fn a_busy_storage_answer_is_tried_again_and_a_refusal_is_not() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("a.png");
        fs::write(&file, b"hello").unwrap();

        let (url, hits) = storage_that_answers(&["500 Internal Server Error", "503 Service Unavailable", "200 OK"]);
        put_file(&url, &file, 5).await.unwrap();
        assert_eq!(hits.load(Ordering::SeqCst), 3);

        let (url, hits) = storage_that_answers(&["500 Internal Server Error", "200 OK"]);
        put_bytes(&url, b"hello".to_vec()).await.unwrap();
        assert_eq!(hits.load(Ordering::SeqCst), 2);

        let (url, _) = storage_that_answers(&["500 Internal Server Error", "200 OK"]);
        let dest = dir.path().join("b.png");
        get_file(&url, &dest, Some(5)).await.unwrap();
        assert_eq!(fs::read(&dest).unwrap(), b"hello");

        let (url, hits) = storage_that_answers(&["403 Forbidden", "200 OK"]);
        assert!(put_file(&url, &file, 5).await.unwrap_err().contains("403"));
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn parses_versions_in_order() {
        assert!(parse_version("2.0.0") > parse_version("1.9.9"));
        assert!(parse_version("1.10.0") > parse_version("1.9.0"));
        assert_eq!(parse_version("1.5.0"), Some((1, 5, 0, u64::MAX)));
        assert!(parse_version("2.0.0-beta.1") > parse_version("1.8.0"));
        assert!(parse_version("2.0.0-beta.10") > parse_version("2.0.0-beta.2"));
        assert!(parse_version("2.0.0") > parse_version("2.0.0-beta.10"));
        assert_eq!(parse_version("2.0.0-beta.x"), None);
        assert!(parse_version(env!("CARGO_PKG_VERSION")).is_some());
        assert_eq!(parse_version("1.5"), None);
        assert_eq!(parse_version("1.5.0.1"), None);
        assert_eq!(parse_version("abc"), None);
    }

    #[test]
    fn rejects_unexpected_zip_entries() {
        let dir = tempfile::tempdir().unwrap();
        let zip_path = dir.path().join("evil.zip");
        let mut zip = zip::ZipWriter::new(fs::File::create(&zip_path).unwrap());
        let opts: zip::write::SimpleFileOptions = Default::default();
        zip.start_file::<_, ()>("../../escaped.txt", opts).unwrap();
        zip.write_all(b"pwned").unwrap();
        zip.finish().unwrap();

        let stage = tempfile::tempdir().unwrap();
        assert!(read_manifest(&zip_path, stage.path()).is_err());
        assert!(!dir.path().parent().unwrap().join("escaped.txt").exists());
    }

    #[test]
    fn a_pull_keeps_the_replaced_data_as_a_backup() {
        let (dir, mut conn) = make_app("2026-07-14");
        conn.execute("UPDATE card SET front = 'mine' WHERE id = 1", []).unwrap();
        let (staged, staged_conn) = make_app("2026-07-20");
        staged_conn.execute("UPDATE card SET front = 'pulled' WHERE id = 1", []).unwrap();
        drop(staged_conn);

        swap_in(dir.path(), staged.path(), &mut conn).unwrap();

        let live: String = conn.query_row("SELECT front FROM card WHERE id = 1", [], |r| r.get(0)).unwrap();
        assert_eq!(live, "pulled");
        let backup = dir.path().join(PULL_BACKUP);
        let old = Connection::open(backup.join("database.db")).unwrap();
        let kept: String = old.query_row("SELECT front FROM card WHERE id = 1", [], |r| r.get(0)).unwrap();
        assert_eq!(kept, "mine");
        assert!(backup.join("cards/images/a.png").is_file());
        assert!(!dir.path().join(".togo-rollback").exists());
    }

    fn front(conn: &Connection) -> String {
        conn.query_row("SELECT front FROM card WHERE id = 1", [], |r| r.get(0)).unwrap()
    }

    /// An app that studied, pulled other data, then deleted a file the old data used
    fn pulled_app() -> (tempfile::TempDir, Connection) {
        let (dir, mut conn) = make_app("2026-07-14");
        conn.execute("UPDATE card SET front = 'mine' WHERE id = 1", []).unwrap();
        fs::write(dir.path().join("pages/audio/old.mp3"), b"OLD").unwrap();
        let (staged, staged_conn) = make_app("2026-07-20");
        staged_conn.execute("UPDATE card SET front = 'pulled' WHERE id = 1", []).unwrap();
        drop(staged_conn);
        swap_in(dir.path(), staged.path(), &mut conn).unwrap();
        (dir, conn)
    }

    #[test]
    fn restore_brings_back_the_data_before_the_pull_once() {
        let (dir, mut conn) = pulled_app();
        assert!(!dir.path().join("pages/audio/old.mp3").exists());

        restore_backup(dir.path(), &mut conn).unwrap();

        assert_eq!(front(&conn), "mine");
        assert!(dir.path().join("pages/audio/old.mp3").is_file());
        assert!(dir.path().join("cards/images/a.png").is_file());
        assert!(!dir.path().join(PULL_BACKUP).exists());
        assert!(!dir.path().join(".togo-rollback").exists());
        assert!(restore_backup(dir.path(), &mut conn).is_err());
        assert_eq!(front(&conn), "mine");
    }

    #[test]
    fn a_damaged_or_newer_backup_changes_nothing() {
        let (dir, mut conn) = pulled_app();
        let saved = dir.path().join(PULL_BACKUP).join("database.db");
        let good = fs::read(&saved).unwrap();

        fs::write(&saved, b"not a database, just some text that is long enough to be read").unwrap();
        assert!(restore_backup(dir.path(), &mut conn).is_err());
        assert_eq!(front(&conn), "pulled");

        fs::write(&saved, &good).unwrap();
        Connection::open(&saved).unwrap().pragma_update(None, "user_version", db::SCHEMA_VERSION + 1).unwrap();
        assert!(restore_backup(dir.path(), &mut conn).unwrap_err().contains("newer version"));
        assert_eq!(front(&conn), "pulled");
        assert!(saved.is_file());
        assert!(!saved.with_extension("tmp").exists());
    }

    #[test]
    fn a_backup_without_media_uses_the_files_still_here() {
        let (dir, mut conn) = pulled_app();
        for name in ["cards", "pages"] {
            fs::remove_dir_all(dir.path().join(PULL_BACKUP).join(name)).unwrap();
        }
        restore_backup(dir.path(), &mut conn).unwrap();
        assert_eq!(front(&conn), "mine");
        assert!(dir.path().join("cards/images/a.png").is_file());
        assert!(dir.path().join("pages/audio").is_dir());
    }

    #[test]
    fn a_restore_cut_off_midway_keeps_both_sets_of_data() {
        let (dir, mut conn) = pulled_app();
        conn = { drop(conn); Connection::open_in_memory().unwrap() };
        let (app, backup, rollback) = (dir.path(), dir.path().join(PULL_BACKUP), dir.path().join(".togo-rollback"));

        // The live data moved aside and one saved tree moved in, then the power went
        fs::create_dir_all(&rollback).unwrap();
        for name in ["database.db", "cards", "pages"] {
            fs::rename(app.join(name), rollback.join(name)).unwrap();
        }
        fs::rename(backup.join("pages"), app.join("pages")).unwrap();

        recover_interrupted_swap(app);

        assert_eq!(front(&Connection::open(app.join("database.db")).unwrap()), "pulled");
        assert!(backup.join("pages/audio/old.mp3").is_file());
        restore_backup(app, &mut conn).unwrap();
        assert_eq!(front(&conn), "mine");
        assert!(app.join("pages/audio/old.mp3").is_file());
    }

    #[test]
    fn restore_is_offered_only_while_there_is_a_backup() {
        let (dir, mut conn) = make_app("2026-07-14");
        let mut cfg = load_config(dir.path()).unwrap();
        record_pull(&mut cfg, "a");
        save_config(dir.path(), &cfg).unwrap();
        assert!(load_config(dir.path()).unwrap().last_backup.is_none());

        let (staged, staged_conn) = make_app("2026-07-20");
        drop(staged_conn);
        swap_in(dir.path(), staged.path(), &mut conn).unwrap();
        let cfg = load_config(dir.path()).unwrap();
        assert!(cfg.last_backup.is_some() && cfg.last_backup == cfg.last_pull);

        restore_backup(dir.path(), &mut conn).unwrap();
        assert!(load_config(dir.path()).unwrap().last_backup.is_none());
    }

    #[test]
    fn recovers_interrupted_swap() {
        let (dir, conn) = make_app("2026-07-14");
        drop(conn);

        // Simulate a crash after the live tree moved aside
        let rollback = dir.path().join(".togo-rollback");
        fs::create_dir_all(&rollback).unwrap();
        for name in ["database.db", "cards", "pages"] {
            fs::rename(dir.path().join(name), rollback.join(name)).unwrap();
        }
        fs::create_dir_all(dir.path().join(".togo-staging-abc")).unwrap();

        recover_interrupted_swap(dir.path());

        assert!(dir.path().join("database.db").exists());
        assert!(dir.path().join("cards/images/a.png").exists());
        assert!(!rollback.exists());
        assert!(!dir.path().join(".togo-staging-abc").exists());
    }

    /// Hits a real Worker, so it only runs when asked for by name with the ignored flag, and
    /// against the dev Worker by building with TOAST_TOGO_ENDPOINT
    #[ignore]
    #[tokio::test]
    async fn live_round_trip() {
        // One fixed slot reused every run, so test slots never pile up on the dev Worker
        let id = "7e570000-0000-4000-8000-000000000001".to_string();
        let count = |phase: &'static str| {
            let seen = std::sync::Arc::new(AtomicUsize::new(0));
            let s = seen.clone();
            (seen, move |p: Progress| {
                if p.phase == phase {
                    s.store(p.total, Ordering::Relaxed);
                }
            })
        };

        let (src, conn) = make_app("2026-07-14");
        fs::write(src.path().join("cards/audio/big.wav"), vec![7u8; 3 * 1024 * 1024]).unwrap();
        conn.execute(
            r#"INSERT INTO card (id, group_id, front, back, media) VALUES (2, 1, 'g', 'h', '[{"side":"front","kind":"audio","path":"cards/audio/big.wav"}]')"#,
            [],
        )
        .unwrap();
        let conn = Mutex::new(conn);

        // A push with no media files clears whatever an earlier run left in the slot
        let (blank, bconn) = make_app("2026-07-14");
        fs::remove_file(blank.path().join("cards/images/a.png")).unwrap();
        push(blank.path(), &Mutex::new(bconn), &id, &|_| {}).await.expect("reset push");

        let (sent, cb) = count("upload");
        push(src.path(), &conn, &id, &cb).await.expect("cold push");
        assert_eq!(sent.load(Ordering::Relaxed), 2, "both files go up on a cold push");
        println!("pushed {} bytes to {id}", slot_info(&id).await.unwrap().unwrap().size);

        let (sent, cb) = count("upload");
        push(src.path(), &conn, &id, &cb).await.expect("warm push");
        assert_eq!(sent.load(Ordering::Relaxed), 0, "nothing changed, nothing sent");

        let (dst, dconn) = make_app("2026-07-14");
        dconn.execute("DELETE FROM card", []).unwrap();
        let dconn = Mutex::new(dconn);
        let (got, cb) = count("download");
        pull(dst.path(), &dconn, &id, &cb).await.expect("pull");
        assert_eq!(got.load(Ordering::Relaxed), 1, "a.png was already here");
        assert_eq!(local_media(dst.path()), local_media(src.path()));
        let front: String = dconn
            .lock()
            .unwrap()
            .query_row("SELECT front FROM card WHERE id = 1", [], |r| r.get(0))
            .unwrap();
        assert_eq!(front, "f");

        fs::remove_file(src.path().join("cards/audio/big.wav")).unwrap();
        fs::write(src.path().join("cards/images/new.png"), b"NEW").unwrap();
        conn.lock()
            .unwrap()
            .execute_batch(r#"UPDATE card SET media = '[{"side":"back","kind":"image","path":"cards/images/new.png"}]' WHERE id = 2"#)
            .unwrap();
        let (sent, cb) = count("upload");
        push(src.path(), &conn, &id, &cb).await.expect("delta push");
        assert_eq!(sent.load(Ordering::Relaxed), 1, "only the new file goes up");

        let (got, cb) = count("download");
        pull(dst.path(), &dconn, &id, &cb).await.expect("delta pull");
        assert_eq!(got.load(Ordering::Relaxed), 1, "only the new file comes down");
        assert_eq!(local_media(dst.path()), local_media(src.path()));
        println!("round trip ok against {}", endpoint());
    }

    #[test]
    fn a_commit_clears_what_an_unfinished_push_left() {
        let set = |names: &[&str]| -> MediaSet { names.iter().map(|n| (format!("cards/images/{n}.png"), 1)).collect() };
        let unfinished = ["cards/images/kept.png", "cards/images/orphan.png", "../bad"].map(String::from).into();
        assert_eq!(
            stale_files(&set(&["listed", "kept"]), &unfinished, &set(&["kept"])),
            ["cards/images/listed.png", "cards/images/orphan.png"]
        );
    }

    #[test]
    fn record_pull_dedupes_and_keeps_every_id_and_label() {
        let mut cfg = ToGoConfig {
            instance_id: "me".into(),
            close_behavior: CloseBehavior::Ask,
            last_push: None,
            last_pull: None,
            close_push_failed: None,
            last_backup: None,
            recent_pulls: Vec::new(),
        };

        for id in ["a", "b", "c", "d"] {
            record_pull(&mut cfg, id);
        }
        let ids: Vec<_> = cfg.recent_pulls.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(ids, ["d", "c", "b", "a"]);

        cfg.recent_pulls[2].label = Some("Laptop".into());
        record_pull(&mut cfg, "b"); // re-pull moves it up, keeps its label
        assert_eq!(cfg.recent_pulls[0].id, "b");
        assert_eq!(cfg.recent_pulls[0].label.as_deref(), Some("Laptop"));
        assert_eq!(cfg.recent_pulls.len(), 4);
    }
}
