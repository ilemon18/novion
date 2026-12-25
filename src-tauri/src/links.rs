//! Backlinks: which documents link to this one.
//!
//! Links are stored as a `link` mark with `href = novion://doc/<id>` (inserted by
//! the `[[` picker or resolved during a Markdown import), so the index only has
//! to look for that prefix. The scan runs over the raw file bytes instead of the
//! parsed body: a note is a single JSON line, the marker is ASCII, and skipping
//! the JSON decode keeps a whole-workspace pass in the low milliseconds.
//!
//! Results are cached per document and invalidated by (mtime, size), the same
//! trick the search index uses.

use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, OnceLock};

use futures_util::{stream, StreamExt};
use serde::Serialize;
use tauri::{AppHandle, Runtime};

use crate::error::AppResult;
use crate::markdown::DOC_PREFIX;
use crate::models::NodeKind;
use crate::paths::{workspace_root, Paths};

/// Bytes of context kept on each side of a match, for the panel preview.
const CONTEXT_CHARS: usize = 90;
const MAX_CACHE_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Backlink {
    pub id: String,
    pub title: String,
    /// plain text around the first link to this document
    pub context: String,
}

struct CacheEntry {
    mtime: u64,
    len: u64,
    /// document ids this document links to (deduplicated)
    targets: Vec<String>,
    /// the text around each target, keyed by target id
    snippets: HashMap<String, String>,
}

#[derive(Default)]
struct Cache {
    entries: HashMap<String, CacheEntry>,
    order: VecDeque<String>,
    bytes: usize,
}

static CACHE: OnceLock<Mutex<Cache>> = OnceLock::new();

fn cache() -> &'static Mutex<Cache> {
    CACHE.get_or_init(|| Mutex::new(Cache::default()))
}

impl Cache {
    /// Cached lookup that answers "does this document link to `target`, and
    /// with which snippet".
    ///
    /// `get` used to clone the target list and the whole snippet map on every
    /// hit; a workspace-wide backlink scan therefore allocated (and freed) one
    /// map per document just to throw it away.
    ///
    /// `None` = not cached, `Some(None)` = cached but no link to `target`.
    fn probe(&self, id: &str, mtime: u64, len: u64, target: &str) -> Option<Option<String>> {
        let entry = self.entries.get(id)?;
        if entry.mtime != mtime || entry.len != len {
            return None;
        }
        Some(entry.snippets.get(target).cloned())
    }

    fn insert(
        &mut self,
        id: String,
        mtime: u64,
        len: u64,
        targets: Vec<String>,
        snippets: HashMap<String, String>,
    ) {
        let size = targets.iter().map(String::len).sum::<usize>()
            + snippets.values().map(String::len).sum::<usize>()
            + id.len();
        if size > MAX_CACHE_BYTES {
            return;
        }
        if let Some(old) = self.entries.remove(&id) {
            self.bytes = self.bytes.saturating_sub(entry_size(&old));
        }
        self.bytes += size;
        self.entries.insert(
            id.clone(),
            CacheEntry {
                mtime,
                len,
                targets,
                snippets,
            },
        );
        self.order.push_back(id);
        while self.bytes > MAX_CACHE_BYTES {
            let Some(evicted) = self.order.pop_front() else {
                break;
            };
            if let Some(old) = self.entries.remove(&evicted) {
                self.bytes = self.bytes.saturating_sub(entry_size(&old));
            }
        }
    }
}

fn entry_size(entry: &CacheEntry) -> usize {
    entry.targets.iter().map(String::len).sum::<usize>()
        + entry.snippets.values().map(String::len).sum::<usize>()
        + 8
}

/// Reads the doc ids a body links to, plus a readable snippet per target.
fn scan_links(raw: &str) -> (Vec<String>, HashMap<String, String>) {
    let mut targets: Vec<String> = Vec::new();
    let mut snippets: HashMap<String, String> = HashMap::new();
    let bytes = raw.as_bytes();
    let needle = DOC_PREFIX.as_bytes();
    let mut from = 0usize;

    while let Some(at) = find_bytes(bytes, needle, from) {
        let start = at + needle.len();
        let mut end = start;
        while end < bytes.len() && is_id_byte(bytes[end]) {
            end += 1;
        }
        if end > start {
            let id = String::from_utf8_lossy(&bytes[start..end]).to_string();
            if !targets.contains(&id) {
                targets.push(id.clone());
                snippets.insert(id, readable_context(raw, at));
            }
        }
        from = end.max(at + 1);
    }
    (targets, snippets)
}

fn is_id_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-'
}

fn find_bytes(haystack: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    let mut i = from;
    while i + needle.len() <= haystack.len() {
        if &haystack[i..i + needle.len()] == needle {
            return Some(i);
        }
        i += 1;
    }
    None
}

/// Cuts `CONTEXT_CHARS` around the match out of the raw JSON and strips the
/// markup so the panel shows prose instead of escaped JSON.
///
/// The window is found by walking outwards from the byte offset, so the only
/// allocation is the snippet itself. Collecting `raw.chars()` into a vector
/// first (as this used to) cost 4 bytes per character *per link* — tens of
/// megabytes of transient memory for a large document with many links.
fn readable_context(raw: &str, at: usize) -> String {
    let at = at.min(raw.len());
    let start = raw[..at]
        .char_indices()
        .rev()
        .nth(CONTEXT_CHARS)
        .map(|(index, _)| index)
        .unwrap_or(0);
    let end = raw[at..]
        .char_indices()
        .nth(CONTEXT_CHARS)
        .map(|(index, _)| at + index)
        .unwrap_or(raw.len());
    let window = &raw[start..end];

    let mut out = String::with_capacity(window.len());
    let mut chars = window.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '\\' => {
                if let Some(next) = chars.next() {
                    match next {
                        'n' => out.push(' '),
                        't' => out.push(' '),
                        '"' => out.push('"'),
                        other => out.push(other),
                    }
                }
            }
            '"' | '{' | '}' | '[' | ']' => out.push(' '),
            ':' => out.push(' '),
            ch if ch.is_control() => out.push(' '),
            ch => out.push(ch),
        }
    }
    let collapsed = out.split_whitespace().collect::<Vec<_>>().join(" ");
    // drop the JSON key fragments that survive the strip
    collapsed
        .replace("type link attrs href novion //doc ", "")
        .replace("marks novion //doc ", "")
        .trim()
        .chars()
        .take(CONTEXT_CHARS * 2)
        .collect()
}

/// Documents that link to `id`, ordered by title.
#[tauri::command]
pub async fn backlinks_doc<R: Runtime>(app: AppHandle<R>, id: String) -> AppResult<Vec<Backlink>> {
    let paths = Paths::new(workspace_root(&app)?);
    let ws = crate::workspace::load_shared(&paths).await?;

    let nodes: HashMap<_, _> = ws.nodes.iter().map(|n| (n.id.as_str(), n)).collect();
    let candidates = ws
        .nodes
        .iter()
        .filter(|n| {
            if n.kind != NodeKind::Doc || n.id == id {
                return false;
            }
            let mut cursor = Some(*n);
            for _ in 0..=128 {
                let Some(node) = cursor else {
                    return true;
                };
                if node.trashed_at.is_some() || node.builtin == Some(crate::models::Builtin::Trash)
                {
                    return false;
                }
                cursor = node
                    .parent_id
                    .as_deref()
                    .and_then(|p| nodes.get(p).copied());
            }
            false
        })
        .filter_map(|n| Some((paths.doc_file(&n.id).ok()?, n.id.clone(), n.name.clone())))
        .collect::<Vec<_>>();

    let mut out: Vec<_> = stream::iter(candidates)
        .map(|(file, doc_id, title)| {
            let id = &id;
            async move {
                let key = file.to_string_lossy();
                let meta = tokio::fs::metadata(&file).await.ok()?;
                let mtime = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0);
                let len = meta.len();

                let snippet = match cache()
                    .lock()
                    .ok()
                    .and_then(|c| c.probe(&key, mtime, len, id))
                {
                    Some(found) => found,
                    None => {
                        let raw = tokio::fs::read_to_string(&file).await.ok()?;
                        let (targets, snippets) = scan_links(&raw);
                        if let Ok(mut guard) = cache().lock() {
                            guard.insert(key.into_owned(), mtime, len, targets, snippets.clone());
                        }
                        snippets.get(id).cloned()
                    }
                };

                snippet.map(|context| Backlink {
                    id: doc_id,
                    title,
                    context,
                })
            }
        })
        .buffer_unordered(8)
        .filter_map(|item| async move { item })
        .collect()
        .await;
    out.sort_by_key(|a| a.title.to_lowercase());
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn body(links: &[(&str, &str)]) -> String {
        let mut content = String::from(r#"{"type":"doc","content":["#);
        for (i, (id, text)) in links.iter().enumerate() {
            if i > 0 {
                content.push(',');
            }
            content.push_str(&format!(
                r#"{{"type":"paragraph","content":[{{"type":"text","text":"{text}"}},{{"type":"text","marks":[{{"type":"link","attrs":{{"href":"novion://doc/{id}"}}}}],"text":"链接"}}]}}"#
            ));
        }
        content.push_str("]}");
        content
    }

    #[test]
    fn finds_every_linked_document_once() {
        let raw = body(&[("d_a", "前面的话"), ("d_b", "另一段"), ("d_a", "再来一次")]);
        let (targets, snippets) = scan_links(&raw);
        assert_eq!(targets, vec!["d_a", "d_b"]);
        assert!(snippets.contains_key("d_a"));
    }

    #[test]
    fn documents_without_links_yield_nothing() {
        let (targets, _) = scan_links(r#"{"type":"doc","content":[{"type":"paragraph"}]}"#);
        assert!(targets.is_empty());
    }

    #[test]
    fn context_strips_markup() {
        let raw = body(&[("d_a", "一段正文")]);
        let (_, snippets) = scan_links(&raw);
        let context = snippets.get("d_a").unwrap();
        assert!(!context.contains("novion:"), "{context}");
        assert!(!context.contains('{'), "{context}");
    }

    #[test]
    fn cache_evicts_when_over_budget() {
        let mut cache = Cache::default();
        let big = "x".repeat(1024 * 1024);
        for i in 0..16 {
            let mut snippets = HashMap::new();
            snippets.insert("d_a".to_string(), big.clone());
            cache.insert(format!("d_{i}"), 1, 10, vec!["d_a".to_string()], snippets);
        }
        assert!(cache.bytes <= MAX_CACHE_BYTES);
        assert!(cache.entries.len() < 16);
    }
    #[test]
    fn an_embedded_note_counts_as_a_backlink() {
        let raw = r#"{"type":"doc","content":[{"type":"docEmbed","attrs":{"docId":"d_embed","href":"novion://doc/d_embed","title":"嵌入的笔记"}}]}"#;
        let (targets, snippets) = scan_links(raw);
        assert_eq!(targets, vec!["d_embed"]);
        assert!(snippets.contains_key("d_embed"));
    }
}
