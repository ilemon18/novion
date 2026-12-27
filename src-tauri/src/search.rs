use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::UNIX_EPOCH;

use futures_util::{stream, StreamExt};
use pinyin::ToPinyin;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager, Runtime};

use crate::atomic::read_json;
use crate::error::AppResult;
use crate::models::{DocFile, NodeKind};
use crate::paths::{workspace_root, Paths};
use crate::workspace;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub id: String,
    pub title: String,
    /// Plain-text excerpt around the first body match (empty when only the
    /// title matched, or when listing recent documents).
    pub snippet: String,
    pub title_match: bool,
    pub updated_at: u64,
}

struct CacheEntry {
    mtime: u64,
    len: u64,
    /// Normalised plain text (original casing) — snippets are cut from this.
    text: Arc<str>,
    /// `text` lowercased once on insert, so a query never builds a second
    /// full copy of every document just to compare it.
    lower: Arc<str>,
}

/// Workspace-qualified file path -> extracted plain text. Keyed by (mtime, size) so edits invalidate
/// themselves without any extra bookkeeping.
///
/// This is a pure cache: it is capped so a large workspace can never pin all
/// of its text in memory, and values are handed out as `Arc<str>` so a lookup
/// is a refcount bump instead of a full copy.
static TEXT_CACHE: OnceLock<Mutex<TextCache>> = OnceLock::new();

/// Upper bound on the cached bytes (text + lowercased copy).
const MAX_CACHE_BYTES: usize = 12 * 1024 * 1024;

#[derive(Default)]
struct TextCache {
    entries: HashMap<String, CacheEntry>,
    /// insertion order, oldest first: eviction walks from the front
    order: VecDeque<String>,
    bytes: usize,
}

fn cache() -> &'static Mutex<TextCache> {
    TEXT_CACHE.get_or_init(|| Mutex::new(TextCache::default()))
}

// ------------------------------------------------------------ persistent index
//
// The in-memory cache above only lives as long as the process. A workspace
// with thousands of notes therefore re-parsed every document on the first
// search after every launch. The disk index keeps the extracted text next to
// the app's config (not inside the workspace, so iCloud never has to merge it)
// and is validated by (mtime, size) on each query — an external edit is picked
// up exactly like before, it just does not cost a full rebuild.

const INDEX_VERSION: u32 = 2;
/// One pathological document must not push the index past a sensible size.
const INDEX_DOC_CHARS: usize = 256 * 1024;
const INDEX_FILE_LIMIT: usize = 64 * 1024 * 1024;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredEntry {
    id: String,
    mtime: u64,
    len: u64,
    text: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredIndex {
    version: u32,
    root: String,
    entries: Vec<StoredEntry>,
}

#[derive(Clone)]
struct MemEntry {
    mtime: u64,
    len: u64,
    text: Arc<str>,
    lower: Arc<str>,
}

struct DiskIndex {
    root: String,
    path: PathBuf,
    entries: HashMap<String, MemEntry>,
}

static DISK_INDEX: OnceLock<Mutex<Option<DiskIndex>>> = OnceLock::new();

fn disk_index() -> &'static Mutex<Option<DiskIndex>> {
    DISK_INDEX.get_or_init(|| Mutex::new(None))
}

/// The file name is derived from the workspace root so switching between
/// local and iCloud storage never reuses another workspace's text.
fn index_file_name(root: &str) -> String {
    let digest = Sha256::digest(root.as_bytes());
    let hex: String = digest
        .iter()
        .take(8)
        .map(|byte| format!("{byte:02x}"))
        .collect();
    format!("{hex}.json")
}

/// Parses an index file, rejecting a version bump or a different workspace.
fn parse_index(bytes: &[u8], root: &str) -> Option<Vec<StoredEntry>> {
    let file: StoredIndex = serde_json::from_slice(bytes).ok()?;
    if file.version != INDEX_VERSION || file.root != root {
        return None;
    }
    Some(file.entries)
}

fn index_path<R: Runtime>(app: &AppHandle<R>, root: &str) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join("search").join(index_file_name(root)))
}

/// The current entries for this workspace, loading the disk file on the first
/// call after launch. Clones are cheap: the text is shared through `Arc`.
async fn ensure_loaded(path: Option<PathBuf>, paths: &Paths) -> HashMap<String, MemEntry> {
    let root = paths.root.to_string_lossy().to_string();
    if let Ok(guard) = disk_index().lock() {
        if let Some(existing) = guard.as_ref() {
            if existing.root == root {
                return existing.entries.clone();
            }
        }
    }

    let stored = match &path {
        Some(file) => tokio::fs::read(file)
            .await
            .ok()
            .and_then(|bytes| parse_index(&bytes, &root))
            .unwrap_or_default(),
        None => Vec::new(),
    };

    let mut entries = HashMap::with_capacity(stored.len());
    for entry in stored {
        let text = Arc::<str>::from(entry.text);
        let lower = Arc::<str>::from(lower(&text));
        entries.insert(
            entry.id,
            MemEntry {
                mtime: entry.mtime,
                len: entry.len,
                text,
                lower,
            },
        );
    }

    if let Ok(mut guard) = disk_index().lock() {
        *guard = Some(DiskIndex {
            root,
            path: path.unwrap_or_default(),
            entries: entries.clone(),
        });
    }
    entries
}

/// Applies freshly extracted documents, drops deleted ones and rewrites the
/// index in the background. Callers pass the ids still present in the tree, so
/// a purge cannot leave stale text behind.
fn apply_updates(
    root: &str,
    updates: Vec<(String, u64, u64, Arc<str>, Arc<str>)>,
    live: &HashSet<String>,
) {
    let mut guard = match disk_index().lock() {
        Ok(guard) => guard,
        Err(_) => return,
    };
    let Some(index) = guard.as_mut() else {
        return;
    };
    if index.root != root {
        return;
    }
    for (id, mtime, len, text, lower) in updates {
        index.entries.insert(
            id,
            MemEntry {
                mtime,
                len,
                text,
                lower,
            },
        );
    }
    index.entries.retain(|id, _| live.contains(id));

    let path = index.path.clone();
    if path.as_os_str().is_empty() {
        return;
    }
    // Coalesce bursts. Copy Arc handles under the lock, serialize off the query path.
    static GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    use std::sync::atomic::Ordering;
    let generation = GENERATION.fetch_add(1, Ordering::Relaxed) + 1;
    drop(guard);
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(350)).await;
        static WRITER: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        let _writer = WRITER.lock().await;
        if GENERATION.load(Ordering::Relaxed) != generation {
            return;
        }
        let Some((root, snapshot)) = disk_index().lock().ok().and_then(|g| {
            g.as_ref()
                .filter(|i| i.path == path)
                .map(|i| (i.root.clone(), i.entries.clone()))
        }) else {
            return;
        };
        let Ok(Ok(bytes)) = tokio::task::spawn_blocking(move || {
            let entries = snapshot
                .into_iter()
                .map(|(id, e)| StoredEntry {
                    id,
                    mtime: e.mtime,
                    len: e.len,
                    text: e.text.to_string(),
                })
                .collect();
            serde_json::to_vec(&StoredIndex {
                version: INDEX_VERSION,
                root,
                entries,
            })
        })
        .await
        else {
            return;
        };
        if bytes.len() <= INDEX_FILE_LIMIT {
            let _ = crate::atomic::write_atomic(&path, &bytes).await;
        }
    });
}

impl TextCache {
    /// Returns the cached text for `id` when the file has not changed since it
    /// was indexed. Cloning the two `Arc<str>` is O(1).
    fn get(&self, id: &str, mtime: u64, len: u64) -> Option<(Arc<str>, Arc<str>)> {
        let entry = self.entries.get(id)?;
        if entry.mtime == mtime && entry.len == len {
            Some((entry.text.clone(), entry.lower.clone()))
        } else {
            None
        }
    }

    fn insert(&mut self, id: String, mtime: u64, len: u64, text: Arc<str>, lower: Arc<str>) {
        let size = text.len() + lower.len();
        // one oversized document is cheaper to re-read than to pin forever
        if size > MAX_CACHE_BYTES {
            return;
        }
        if let Some(old) = self.entries.remove(&id) {
            self.bytes = self.bytes.saturating_sub(old.text.len() + old.lower.len());
        }
        self.bytes += size;
        self.entries.insert(
            id.clone(),
            CacheEntry {
                mtime,
                len,
                text,
                lower,
            },
        );
        self.order.push_back(id);
        self.evict();
    }

    fn evict(&mut self) {
        while self.bytes > MAX_CACHE_BYTES {
            let Some(id) = self.order.pop_front() else {
                break;
            };
            if let Some(entry) = self.entries.remove(&id) {
                self.bytes = self
                    .bytes
                    .saturating_sub(entry.text.len() + entry.lower.len());
            }
        }
    }
}

fn break_after(kind: &str) -> bool {
    matches!(
        kind,
        "paragraph"
            | "heading"
            | "listItem"
            | "taskItem"
            | "blockquote"
            | "codeBlock"
            | "tableRow"
            | "horizontalRule"
            | "hardBreak"
    )
}

/// Walks TipTap JSON collecting every `text` leaf, one block per line.
///
/// Whitespace runs are collapsed while writing, so indexing a document builds
/// one buffer instead of `raw` + `normalize(raw)` + a lowercased copy of both.
fn collect_text(value: &Value, out: &mut String) {
    match value {
        Value::Array(items) => {
            for item in items {
                collect_text(item, out);
            }
        }
        Value::Object(map) => {
            let kind = map.get("type").and_then(Value::as_str).unwrap_or("");
            if kind == "image" {
                push_normalized(out, " [图片] ");
            }
            if let Some(text) = map.get("text").and_then(Value::as_str) {
                push_normalized(out, text);
            }
            if let Some(content) = map.get("content") {
                collect_text(content, out);
            }
            if break_after(kind) {
                push_normalized(out, " ");
            }
        }
        _ => {}
    }
}

/// Appends `text` with every whitespace run collapsed to a single space.
fn push_normalized(out: &mut String, text: &str) {
    for ch in text.chars() {
        if ch.is_whitespace() {
            if !out.ends_with(' ') {
                out.push(' ');
            }
        } else {
            out.push(ch);
        }
    }
}

fn lower(s: &str) -> String {
    s.to_lowercase()
}

/// Byte range of characters `[start, end)` in `text`, without building a
/// `Vec<char>` of the whole document (4 bytes per character, per search hit).
fn char_window(text: &str, start: usize, end: usize) -> (usize, usize) {
    let mut from = text.len();
    let mut to = text.len();
    for (count, (byte, _)) in text.char_indices().enumerate() {
        if count == start {
            from = byte;
        }
        if count == end {
            to = byte;
            break;
        }
    }
    if start == 0 {
        from = 0;
    }
    (from, to)
}

fn snippet_around(text: &str, text_lower: &str, terms: &[String]) -> String {
    let mut at: Option<(usize, usize)> = None;
    for term in terms {
        if let Some(pos) = text_lower.find(term.as_str()) {
            at = Some(match at {
                Some(best) if best.0 <= pos => best,
                _ => (pos, term.len()),
            });
        }
    }
    let Some((pos, len)) = at else {
        return String::new();
    };

    // `pos` is a byte offset in the lowercased copy; lowercasing can change
    // byte lengths, so the window is expressed in character counts instead.
    let char_start = text_lower[..pos].chars().count();
    let total = text.chars().count();
    let end_of_match = (char_start + text_lower[pos..pos + len].chars().count()).min(total);
    let start = char_start.saturating_sub(48);
    let end = (end_of_match + 88).min(total);

    let (from, to) = char_window(text, start, end);
    let mut out = String::with_capacity(to.saturating_sub(from) + 8);
    if start > 0 {
        out.push('…');
    }
    out.push_str(&text[from..to]);
    if end < total {
        out.push('…');
    }
    out
}

/// Filters parsed out of the raw query string.
///
/// Supported, in any order:
/// `path:项目`, `title:周报`,
/// `updated:>7d` / `updated:<30d` / `updated:7d` (within the last week),
/// `updated:2025-01-01`, and `"quoted phrase"` for a term with spaces.
#[derive(Debug, Default, Clone)]
struct Query {
    terms: Vec<String>,
    title_terms: Vec<String>,
    path: Option<String>,
    updated_after: Option<u64>,
    updated_before: Option<u64>,
}

impl Query {
    fn is_empty(&self) -> bool {
        self.terms.is_empty()
            && self.title_terms.is_empty()
            && self.path.is_none()
            && self.updated_after.is_none()
            && self.updated_before.is_none()
    }

    /// Every free-text term, used for the "match whole phrase" bonus.
    fn phrase(&self) -> Option<String> {
        if self.terms.is_empty() {
            return None;
        }
        Some(self.terms.join(" "))
    }
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn parse_relative_days(value: &str) -> Option<u64> {
    let text = value.trim().to_ascii_lowercase();
    let (digits, unit) = text.split_at(text.len().checked_sub(1)?);
    let amount: u64 = digits.parse().ok()?;
    let ms = match unit {
        "m" => 60 * 1000,
        "h" => 60 * 60 * 1000,
        "d" => 24 * 60 * 60 * 1000,
        "w" => 7 * 24 * 60 * 60 * 1000,
        "y" => 365 * 24 * 60 * 60 * 1000,
        _ => return None,
    };
    Some(amount * ms)
}

/// `>7d`, `<2025-01-01`, `7d` → (after, before)
fn parse_updated(value: &str) -> Option<(Option<u64>, Option<u64>)> {
    let now = crate::models::now_ms();
    let text = value.trim();
    let (op, rest) = if let Some(rest) = text.strip_prefix(">=") {
        (">=", rest)
    } else if let Some(rest) = text.strip_prefix('>') {
        (">", rest)
    } else if let Some(rest) = text.strip_prefix("<=") {
        ("<=", rest)
    } else if let Some(rest) = text.strip_prefix('<') {
        ("<", rest)
    } else {
        ("=", text)
    };

    // a calendar date (local midnight is close enough for a filter)
    if let Some((y, rest)) = rest.split_once('-') {
        if let Some((m, d)) = rest.split_once('-') {
            if let (Ok(y), Ok(m), Ok(d)) = (y.parse::<i64>(), m.parse::<i64>(), d.parse::<i64>()) {
                if (1900..=3000).contains(&y) {
                    let ms = (days_from_civil(y, m, d) * 86_400) * 1000;
                    let ms = ms.max(0) as u64;
                    return Some(match op {
                        ">" => (Some(ms), None),
                        ">=" | "=" => (Some(ms), None),
                        "<" => (None, Some(ms)),
                        "<=" => (None, Some(ms)),
                        _ => (None, None),
                    });
                }
            }
        }
    }

    let span = parse_relative_days(rest)?;
    Some(match op {
        ">" => (Some(now.saturating_sub(span)), None),
        ">=" => (Some(now.saturating_sub(span)), None),
        "<" => (None, Some(now.saturating_sub(span))),
        "<=" => (None, Some(now.saturating_sub(span))),
        // bare `7d` means "within the last 7 days"
        _ => (Some(now.saturating_sub(span)), None),
    })
}

fn parse_query(raw: &str) -> Query {
    let mut q = Query::default();
    let mut words: Vec<String> = Vec::new();
    let chars: Vec<char> = raw.chars().collect();
    let mut i = 0usize;
    let mut buf = String::new();
    let flush = |buf: &mut String, words: &mut Vec<String>| {
        if !buf.is_empty() {
            words.push(std::mem::take(buf));
        }
    };

    while i < chars.len() {
        let c = chars[i];
        if c == '"' {
            flush(&mut buf, &mut words);
            let mut j = i + 1;
            let mut phrase = String::new();
            while j < chars.len() && chars[j] != '"' {
                phrase.push(chars[j]);
                j += 1;
            }
            if !phrase.trim().is_empty() {
                words.push(phrase.trim().to_string());
            }
            i = j + 1;
            continue;
        }
        if c.is_whitespace() {
            flush(&mut buf, &mut words);
            i += 1;
            continue;
        }
        buf.push(c);
        i += 1;
    }
    flush(&mut buf, &mut words);

    for word in words {
        let (key, value) = match word.split_once(':') {
            Some((k, v)) => (k.to_ascii_lowercase(), v.to_string()),
            None => (String::new(), word.clone()),
        };
        match key.as_str() {
            "path" | "in" | "folder" => {
                let path = value.trim().to_lowercase();
                if !path.is_empty() {
                    q.path = Some(path);
                }
            }
            "title" => {
                let term = value.trim().to_lowercase();
                if !term.is_empty() {
                    q.title_terms.push(term);
                }
            }
            "updated" | "before" | "after" => {
                if let Some((after, before)) = parse_updated(&value) {
                    if after.is_some() {
                        q.updated_after = after;
                    }
                    if before.is_some() {
                        q.updated_before = before;
                    }
                }
            }
            _ => {
                let term = word.trim().to_lowercase();
                if !term.is_empty() {
                    q.terms.push(term);
                }
            }
        }
    }
    q
}

/// `A / B` chain of folder names, lowercased, for `path:` filters.
///
/// `index` is built once per search; the previous version walked the node list
/// with `find()` for every ancestor of every document (quadratic, with a fresh
/// string vector per document).
fn breadcrumb(index: &HashMap<&str, &crate::models::Node>, id: &str) -> String {
    let mut names: Vec<&str> = Vec::new();
    let mut cursor = index.get(id).copied();
    let mut guard = 0;
    while let Some(node) = cursor {
        if node.builtin.is_none() {
            names.push(node.name.as_str());
        }
        cursor = node
            .parent_id
            .as_deref()
            .and_then(|pid| index.get(pid).copied());
        guard += 1;
        if guard > 64 {
            break;
        }
    }
    names.reverse();
    names.join(" / ").to_lowercase()
}

fn within_folder<'a>(
    mut parent: Option<&'a str>,
    folder: &str,
    lookup: impl Fn(&str) -> Option<&'a str>,
) -> bool {
    for _ in 0..128 {
        let Some(id) = parent else { break };
        if id == folder {
            return true;
        }
        parent = lookup(id);
    }
    false
}

#[test]
fn scope_before_limit_uses_ids_even_for_identically_named_folders() {
    let hits: Vec<_> = (0..50)
        .filter(|i| {
            let parent = if *i < 48 { "other" } else { "child" };
            within_folder(Some(parent), "target", |id| {
                (id == "child").then_some("target")
            })
        })
        .take(40)
        .collect();
    assert_eq!(hits, vec![48, 49]);
}

/// Subsequence match with a gap penalty: `nvn` matches `novion`.
///
/// Only titles go through this — over a whole document almost any short
/// sequence of characters would hit, and the result would stop meaning
/// anything.
fn fuzzy_score(haystack: &str, needle: &str) -> Option<usize> {
    if needle.is_empty() {
        return None;
    }
    let mut iter = haystack.chars().enumerate();
    let mut last: Option<usize> = None;
    let mut gaps = 0usize;
    for target in needle.chars() {
        let mut found = false;
        for (index, candidate) in iter.by_ref() {
            if candidate == target {
                if let Some(previous) = last {
                    gaps += index.saturating_sub(previous + 1);
                }
                last = Some(index);
                found = true;
                break;
            }
        }
        if !found {
            return None;
        }
    }
    Some(gaps)
}

fn title_score(title: &str, term: &str) -> Option<i64> {
    if title.contains(term) {
        Some(120)
    } else if phonetic_match(title, term) {
        Some(75)
    } else {
        fuzzy_score(title, term).map(|gaps| (80 - gaps as i64).max(20))
    }
}

fn phonetic_match(title: &str, term: &str) -> bool {
    if title.is_ascii() || term.len() < 2 || !term.bytes().all(|b| b.is_ascii_alphabetic()) {
        return false;
    }
    let mut full = String::new();
    let mut initials = String::new();
    for c in title.chars() {
        if let Some(py) = c.to_pinyin() {
            full.push_str(py.plain());
            if let Some(first) = py.plain().chars().next() {
                initials.push(first)
            }
        } else if !c.is_whitespace() {
            full.push(c);
            initials.push(c);
        }
    }
    full.contains(term) || initials.contains(term)
}

fn fits_index(text: &str) -> bool {
    text.len() <= INDEX_DOC_CHARS || text.chars().nth(INDEX_DOC_CHARS).is_none()
}

#[test]
fn complete_index_and_chinese_titles() {
    assert!(phonetic_match("项目计划", "xmjh"));
    assert!(phonetic_match("项目计划", "xiangmu"));
    assert!(!phonetic_match("项目计划", "xyz"));
    let prefix = "文".repeat(INDEX_DOC_CHARS);
    assert!(fits_index(&prefix));
    assert!(!fits_index(&(prefix + "尾")));
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    id: String,
    updated_at: u64,
    text: String,
}

#[tauri::command]
pub async fn doc_summaries<R: Runtime>(
    app: AppHandle<R>,
    ids: Vec<String>,
    preview: bool,
) -> AppResult<Vec<Summary>> {
    let paths = Paths::new(workspace_root(&app)?);
    summaries_at(&paths, ids, preview).await
}

async fn summaries_at(paths: &Paths, ids: Vec<String>, preview: bool) -> AppResult<Vec<Summary>> {
    let root = paths.root.to_string_lossy();
    let files = ids
        .into_iter()
        .take(128)
        .filter_map(|id| Some((paths.doc_file(&id).ok()?, id)));
    let rows = stream::iter(files)
        .map(|(file, id)| {
            let root = &root;
            async move {
                let meta = tokio::fs::metadata(&file).await.ok()?;
                let updated_at = meta
                    .modified()
                    .ok()?
                    .duration_since(UNIX_EPOCH)
                    .ok()?
                    .as_millis() as u64;
                let mut text = String::new();
                if preview {
                    let cached = disk_index().lock().ok().and_then(|g| {
                        let entry = g
                            .as_ref()
                            .filter(|i| i.root == root.as_ref())?
                            .entries
                            .get(&id)?;
                        (entry.mtime == updated_at && entry.len == meta.len())
                            .then(|| entry.text.clone())
                    });
                    if let Some(body) = cached {
                        text = body.chars().take(180).collect()
                    } else {
                        let doc = read_json::<DocFile>(&file).await.ok()?;
                        collect_text(&doc.content, &mut text);
                        text = text.trim().chars().take(180).collect();
                    }
                }
                Some(Summary {
                    id,
                    updated_at,
                    text,
                })
            }
        })
        .buffer_unordered(6)
        .filter_map(|row| async move { row })
        .collect()
        .await;
    Ok(rows)
}

#[tauri::command]
pub async fn search_docs<R: Runtime>(
    app: AppHandle<R>,
    query: String,
    folder_id: Option<String>,
    titles_only: Option<bool>,
) -> AppResult<Vec<SearchHit>> {
    let paths = Paths::new(workspace_root(&app)?);
    let location = index_path(&app, &paths.root.to_string_lossy());
    search(&paths, location, query, folder_id, titles_only, None).await
}

#[tauri::command]
pub async fn unlinked_mentions<R: Runtime>(
    app: AppHandle<R>,
    id: String,
) -> AppResult<Vec<SearchHit>> {
    let paths = Paths::new(workspace_root(&app)?);
    let ws = workspace::load_shared(&paths).await?;
    let Some(target) = ws
        .nodes
        .iter()
        .find(|n| n.id == id && n.kind == NodeKind::Doc)
    else {
        return Ok(vec![]);
    };
    let title = target.name.trim().to_string();
    if title.is_empty() {
        return Ok(vec![]);
    }
    let mut excluded: HashSet<_> = crate::links::backlinks_doc(app.clone(), id.clone())
        .await?
        .into_iter()
        .map(|l| l.id)
        .collect();
    excluded.insert(id);
    let location = index_path(&app, &paths.root.to_string_lossy());
    search(&paths, location, title, None, None, Some(excluded)).await
}

async fn search(
    paths: &Paths,
    location: Option<PathBuf>,
    query: String,
    folder_id: Option<String>,
    titles_only: Option<bool>,
    excluded: Option<HashSet<String>>,
) -> AppResult<Vec<SearchHit>> {
    let ws = workspace::load_shared(paths).await?;
    let mut q = if excluded.is_some() {
        Query {
            terms: vec![lower(&query)],
            ..Default::default()
        }
    } else {
        parse_query(query.trim())
    };
    if titles_only.unwrap_or(false) {
        q.title_terms.append(&mut q.terms);
    }
    let query_lower = query.trim().to_lowercase();

    // one parent index for the whole query: folder filters no longer scan the
    // node list once per ancestor, and breadcrumbs are only built when a
    // `path:` filter actually asks for one
    let index: HashMap<&str, &crate::models::Node> =
        ws.nodes.iter().map(|n| (n.id.as_str(), n)).collect();

    // trash (and everything below it) is not searchable
    let docs: Vec<&crate::models::Node> = ws
        .nodes
        .iter()
        .filter(|n| {
            n.kind == NodeKind::Doc && {
                let mut cursor = Some(*n);
                for _ in 0..=128 {
                    let Some(node) = cursor else { return true };
                    if node.trashed_at.is_some()
                        || node.builtin == Some(crate::models::Builtin::Trash)
                    {
                        return false;
                    }
                    cursor = node
                        .parent_id
                        .as_deref()
                        .and_then(|p| index.get(p).copied());
                }
                false
            }
        })
        .collect();

    // (id, title, text, lowercased text, updatedAt)
    type BodyRow = (String, String, Arc<str>, Arc<str>, u64);
    let mut bodies: Vec<BodyRow> = Vec::with_capacity(docs.len());

    // Seed from the persisted index; entries whose stamp still matches are
    // handed out without touching the document file at all.
    let root_key = paths.root.to_string_lossy().to_string();
    let metadata_only = q.terms.is_empty();
    let persisted = if metadata_only {
        HashMap::new()
    } else {
        ensure_loaded(location, paths).await
    };
    let live: HashSet<String> = docs.iter().map(|node| node.id.clone()).collect();
    let mut updates: Vec<(String, u64, u64, Arc<str>, Arc<str>)> = Vec::new();
    let candidates = docs
        .into_iter()
        .filter_map(|node| {
            if let Some(folder) = &folder_id {
                if !within_folder(node.parent_id.as_deref(), folder, |id| {
                    index.get(id).and_then(|n| n.parent_id.as_deref())
                }) {
                    return None;
                }
            }
            if !q.title_terms.is_empty() {
                let title = lower(&node.name);
                if q.title_terms
                    .iter()
                    .any(|term| title_score(&title, term).is_none())
                {
                    return None;
                }
            }
            // folder filters are answered from the tree alone: no need to read the
            // body of a document that is not in the requested folder
            if let Some(path) = &q.path {
                if !breadcrumb(&index, &node.id).contains(path.as_str()) {
                    return None;
                }
            }
            Some((
                node.id.clone(),
                node.name.clone(),
                node.updated_at,
                paths.doc_file(&node.id).ok()?,
            ))
        })
        .collect::<Vec<_>>();
    let mut files = stream::iter(candidates)
        .map(|(id, name, tree_time, file)| async move {
            let meta = tokio::fs::metadata(&file).await.ok()?;
            Some((id, name, tree_time, file, meta))
        })
        .buffered(12);
    while let Some(row) = files.next().await {
        let Some((id, name, tree_time, file, meta)) = row else {
            continue;
        };

        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(tree_time);
        let len = meta.len();

        let updated_at = mtime.max(tree_time);
        if q.updated_after.is_some_and(|a| updated_at < a)
            || q.updated_before.is_some_and(|b| updated_at > b)
        {
            continue;
        }
        if metadata_only {
            bodies.push((id, name, Arc::from(""), Arc::from(""), updated_at));
            continue;
        }
        let key = file.to_string_lossy().into_owned();
        let cached = persisted
            .get(&id)
            .filter(|entry| entry.mtime == mtime && entry.len == len)
            .map(|entry| (entry.text.clone(), entry.lower.clone()))
            .or_else(|| match cache().lock() {
                Ok(map) => map.get(&key, mtime, len),
                Err(_) => None,
            });

        let (text, text_lower) = match cached {
            Some(pair) => pair,
            None => {
                let (text, text_lower) = match read_json::<DocFile>(&file).await {
                    Ok(doc) => {
                        let mut raw = String::new();
                        collect_text(&doc.content, &mut raw);
                        let text = Arc::<str>::from(raw.trim());
                        let text_lower = Arc::<str>::from(lower(&text));
                        (text, text_lower)
                    }
                    Err(_) => {
                        // Temporary read failures must not poison either cache.
                        bodies.push((id, name, Arc::from(""), Arc::from(""), updated_at));
                        continue;
                    }
                };
                if let Ok(mut map) = cache().lock() {
                    map.insert(key, mtime, len, text.clone(), text_lower.clone());
                }
                // Oversize documents only use the bounded full-text cache.
                if fits_index(&text) {
                    updates.push((id.clone(), mtime, len, text.clone(), text_lower.clone()));
                }
                (text, text_lower)
            }
        };

        bodies.push((id, name, text, text_lower, updated_at));
    }

    let stale = persisted.keys().any(|id| !live.contains(id));
    if !updates.is_empty() || stale {
        apply_updates(&root_key, updates, &live);
    }

    // nothing but filters (or nothing at all) -> recent documents
    if q.is_empty() || (q.terms.is_empty() && q.title_terms.is_empty()) {
        let mut recent = bodies;
        recent.sort_by_key(|row| std::cmp::Reverse(row.4));
        recent.truncate(24);
        let mut previews: HashMap<_, _> = summaries_at(
            paths,
            recent.iter().map(|row| row.0.clone()).collect(),
            true,
        )
        .await?
        .into_iter()
        .map(|s| (s.id, s.text))
        .collect();
        return Ok(recent
            .into_iter()
            .map(|(id, title, _, _, updated_at)| SearchHit {
                snippet: previews
                    .remove(&id)
                    .unwrap_or_default()
                    .chars()
                    .take(96)
                    .collect(),
                id,
                title,
                title_match: false,
                updated_at,
            })
            .collect());
    }

    let mut hits = Vec::new();
    let phrase = q.phrase();
    for (id, title, text, text_lower, updated_at) in bodies {
        if let Some(skip) = &excluded {
            if skip.contains(&id) || !text_lower.contains(&query_lower) {
                continue;
            }
        }
        let title_lower = lower(&title);

        let mut score = 0i64;
        let mut title_match = false;
        let mut all_terms = true;

        for term in &q.title_terms {
            if let Some(points) = title_score(&title_lower, term) {
                title_match = true;
                score += points;
            } else {
                all_terms = false;
                break;
            }
        }
        if !all_terms {
            continue;
        }

        for term in &q.terms {
            let in_title = title_lower.contains(term.as_str());
            let in_text = text_lower.contains(term.as_str());
            if in_title {
                title_match = true;
                score += if title_lower == *term { 400 } else { 120 };
            }
            if in_text {
                score += 40;
            }
            if !in_title && !in_text {
                // a title may be abbreviated while typing; body text may not,
                // otherwise a short subsequence would match almost every note
                if let Some(points) = title_score(&title_lower, term) {
                    title_match = true;
                    score += points;
                } else {
                    all_terms = false;
                    break;
                }
            }
        }
        if !all_terms {
            continue;
        }

        if let Some(phrase) = phrase.as_ref() {
            if q.terms.len() > 1 && title_lower.contains(phrase.as_str()) {
                score += 260;
            }
            if text_lower.contains(phrase.as_str()) {
                score += 80;
            }
        }
        if !query_lower.is_empty() && text_lower.contains(&query_lower) {
            score += 60;
        }
        // mild recency tie-breaker (newer first, ~1 point per day)
        score += (updated_at / 86_400_000).min(20_000) as i64;

        hits.push((score, id, title, text, text_lower, title_match, updated_at));
    }
    hits.sort_by_key(|hit| std::cmp::Reverse(hit.0));
    Ok(hits
        .into_iter()
        .take(40)
        .map(
            |(_, id, title, text, lower, title_match, updated_at)| SearchHit {
                id,
                title,
                snippet: snippet_around(&text, &lower, &q.terms),
                title_match,
                updated_at,
            },
        )
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn long_tail_is_searchable_on_repeat_and_mentions_are_literal() {
        use crate::models::{Node, Workspace};
        let paths = Paths::new(
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("target")
                .join(uuid::Uuid::new_v4().to_string()),
        );
        paths.ensure_dirs().await.unwrap();
        let mut ws = Workspace::default();
        for id in ["d_one", "d_two"] {
            ws.nodes.push(Node::new(
                id.into(),
                NodeKind::Doc,
                "项目计划".into(),
                None,
                0,
            ));
            let doc = DocFile {
                id: id.into(),
                title: "项目计划".into(),
                created_at: 1,
                updated_at: 1,
                schema_version: 1,
                content: json!({"type":"doc","content":[{"type":"text","text":format!("{} title:尾部","文".repeat(INDEX_DOC_CHARS))}]}),
            };
            crate::atomic::write_json_atomic(&paths.doc_file(id).unwrap(), &doc)
                .await
                .unwrap();
        }
        workspace::save(&paths, &mut ws).await.unwrap();
        for _ in 0..2 {
            let hits = search(&paths, None, "尾部".into(), None, None, None)
                .await
                .unwrap();
            assert_eq!(hits.len(), 2);
            assert!(hits[0].snippet.contains("尾部"));
        }
        let hits = search(
            &paths,
            None,
            "title:尾部".into(),
            None,
            None,
            Some(HashSet::from(["d_one".into()])),
        )
        .await
        .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "d_two");
        let titles = search(&paths, None, "xmjh".into(), None, Some(true), None)
            .await
            .unwrap();
        assert_eq!(titles.len(), 2);
        assert!(titles.iter().all(|h| h.snippet.is_empty() && h.title_match));
        let rows = summaries_at(&paths, vec!["d_one".into(), "d_missing".into()], true)
            .await
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].text.chars().count(), 180);
        tokio::fs::remove_dir_all(&paths.root).await.unwrap();
    }

    fn entry(cache: &TextCache, id: &str, text: &str) -> Option<(Arc<str>, Arc<str>)> {
        cache.get(id, 1, text.len() as u64)
    }

    #[test]
    fn cached_text_is_reused_only_while_the_file_is_unchanged() {
        let mut cache = TextCache::default();
        cache.insert(
            "d_a".to_string(),
            1,
            10,
            Arc::from("Hello"),
            Arc::from("hello"),
        );
        assert!(cache.get("d_a", 1, 10).is_some());
        // a newer mtime or a different size invalidates the entry
        assert!(cache.get("d_a", 2, 10).is_none());
        assert!(cache.get("d_a", 1, 11).is_none());
        assert!(entry(&cache, "d_missing", "x").is_none());
    }

    #[test]
    fn cache_stays_within_its_byte_budget() {
        let mut cache = TextCache::default();
        let chunk = 256 * 1024;
        let text: Arc<str> = Arc::from("a".repeat(chunk).as_str());
        let lower = text.clone();
        for i in 0..64 {
            cache.insert(
                format!("d_{i}"),
                1,
                chunk as u64,
                text.clone(),
                lower.clone(),
            );
        }
        assert!(
            cache.bytes <= MAX_CACHE_BYTES,
            "cache grew to {} bytes",
            cache.bytes
        );
        assert!(cache.entries.len() < 64, "nothing was evicted");
        // the newest entries are the ones that survive
        assert!(cache.get("d_63", 1, chunk as u64).is_some());
    }

    #[test]
    fn an_oversized_document_is_never_pinned() {
        let mut cache = TextCache::default();
        let big: Arc<str> = Arc::from("x".repeat(MAX_CACHE_BYTES).as_str());
        cache.insert("d_big".to_string(), 1, 1, big.clone(), big);
        assert!(cache.entries.is_empty());
        assert_eq!(cache.bytes, 0);
    }

    #[test]
    fn query_parses_filters_out_of_the_text() {
        let q = parse_query(r#"报告 path:项目 title:周报 updated:>7d"#);
        assert_eq!(q.terms, vec!["报告"]);
        assert_eq!(q.path.as_deref(), Some("项目"));
        assert_eq!(q.title_terms, vec!["周报"]);
        assert!(q.updated_after.is_some());
        assert!(q.updated_before.is_none());
    }

    #[test]
    fn quoted_phrases_stay_one_term() {
        let q = parse_query(r#""季度 总结" 附注"#);
        assert_eq!(q.terms, vec!["季度 总结", "附注"]);
    }

    #[test]
    fn updated_filters_accept_spans_and_dates() {
        let (after, before) = parse_updated(">7d").unwrap();
        assert!(after.is_some() && before.is_none());
        let (after, before) = parse_updated("<30d").unwrap();
        assert!(after.is_none() && before.is_some());
        // a bare span means "within"
        let (after, before) = parse_updated("3d").unwrap();
        assert!(after.is_some() && before.is_none());
        let (after, _) = parse_updated("2025-01-01").unwrap();
        assert_eq!(after, Some(1_735_689_600_000));
    }

    #[test]
    fn a_query_of_only_filters_is_not_empty() {
        assert!(!parse_query("path:项目").is_empty());
        assert!(parse_query("   ").is_empty());
    }

    #[test]
    fn plain_text_is_collected_per_block() {
        let content = json!({
            "type": "doc",
            "content": [
                { "type": "heading", "attrs": { "level": 1 }, "content": [
                    { "type": "text", "text": "标题" } ] },
                { "type": "image", "attrs": { "src": "assets/a.png" } },
                { "type": "paragraph", "content": [
                    { "type": "text", "text": "正文  " } ] }
            ]
        });
        let mut raw = String::new();
        collect_text(&content, &mut raw);
        let text = raw.trim();
        assert!(text.contains("标题"), "{text}");
        assert!(text.contains("[图片]"), "{text}");
        assert!(text.contains("正文"), "{text}");
        assert!(!text.contains("  "), "{text}");
    }

    #[test]
    fn snippets_are_cut_on_character_boundaries() {
        // CJK text: every character is three bytes, so a byte-offset window
        // would panic on a non-boundary slice
        let text = format!("{}关键词{}", "前".repeat(200), "后".repeat(400));
        let lower = text.to_lowercase();
        let snippet = snippet_around(&text, &lower, &["关键词".to_string()]);
        assert!(snippet.contains("关键词"), "{snippet}");
        assert!(
            snippet.starts_with('…') && snippet.ends_with('…'),
            "{snippet}"
        );
        // 48 chars before + match + 88 after, plus two ellipses
        assert!(snippet.chars().count() <= 48 + 3 + 88 + 2, "{snippet}");
    }

    #[test]
    fn a_match_at_the_start_has_no_leading_ellipsis() {
        let text = "关键词就在开头";
        let snippet = snippet_around(text, &text.to_lowercase(), &["关键词".to_string()]);
        assert_eq!(snippet, text);
    }

    #[test]
    fn char_window_clamps_to_the_end_of_the_text() {
        let text = "abc";
        assert_eq!(char_window(text, 0, 3), (0, text.len()));
        assert_eq!(char_window(text, 0, 99), (0, text.len()));
        assert_eq!(char_window(text, 1, 2), (1, 2));
    }
    #[test]
    fn index_file_names_are_derived_from_the_root() {
        assert_eq!(index_file_name("/a/Novion"), index_file_name("/a/Novion"));
        assert_ne!(index_file_name("/a/Novion"), index_file_name("/a/Other"));
        assert!(index_file_name("/a/Novion").ends_with(".json"));
    }

    #[test]
    fn a_persisted_index_is_rejected_for_another_root_or_version() {
        let file = StoredIndex {
            version: INDEX_VERSION,
            root: "/a/Novion".to_string(),
            entries: vec![StoredEntry {
                id: "d_a".to_string(),
                mtime: 1,
                len: 2,
                text: "hello".to_string(),
            }],
        };
        let bytes = serde_json::to_vec(&file).unwrap();
        let parsed = parse_index(&bytes, "/a/Novion").expect("same root parses");
        assert_eq!(parsed.len(), 1);
        assert!(parse_index(&bytes, "/a/Other").is_none());
        assert!(parse_index(b"{not json", "/a/Novion").is_none());

        let mut newer = file;
        newer.version = INDEX_VERSION + 1;
        let bytes = serde_json::to_vec(&newer).unwrap();
        assert!(parse_index(&bytes, "/a/Novion").is_none());
    }
}
