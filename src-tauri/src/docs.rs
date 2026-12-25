use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};

use sha2::{Digest, Sha256};
use tauri::{AppHandle, Runtime};
use tokio::sync::{Mutex as TokioMutex, OwnedMutexGuard};

use crate::assets;
use crate::atomic::{write_atomic, write_json_atomic};
use crate::error::{AppError, AppResult};
use crate::models::{empty_doc, now_ms, DocFile};
use crate::paths::{workspace_root, Paths};
use crate::workspace;

/// What the save path needs to know about the file it is about to overwrite.
///
/// Reading and parsing the previous body on every autosave used to cost a full
/// JSON decode per keystroke burst. The values below are stable across saves
/// (`created_at` never changes, the asset refs only change when the body does),
/// so they are cached and validated against the file's size and mtime.
struct DocMeta {
    created_at: u64,
    /// assets referenced by the body that is currently on disk
    asset_refs: Vec<String>,
    /// SHA-256 of the canonical body, used to tell a real body edit apart from
    /// an mtime-only touch (iCloud, rename, restore tooling)
    digest: String,
    len: u64,
    mtime_ms: u64,
}

static META_CACHE: OnceLock<Mutex<MetaCache>> = OnceLock::new();

/// Upper bound on remembered documents. Each entry is a `created_at` plus the
/// asset refs of one file, so the cap is about keeping a long-running app from
/// accumulating an entry per document ever opened.
const MAX_META_ENTRIES: usize = 512;

#[derive(Default)]
struct MetaCache {
    entries: HashMap<String, DocMeta>,
    /// insertion order, oldest first
    order: std::collections::VecDeque<String>,
}

impl MetaCache {
    fn insert(&mut self, key: String, meta: DocMeta) {
        if self.entries.insert(key.clone(), meta).is_none() {
            self.order.push_back(key);
        }
        while self.entries.len() > MAX_META_ENTRIES {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            self.entries.remove(&oldest);
        }
        // drop stale keys that were replaced before they reached the front
        self.order.retain(|key| self.entries.contains_key(key));
    }
}

fn meta_cache() -> &'static Mutex<MetaCache> {
    META_CACHE.get_or_init(|| Mutex::new(MetaCache::default()))
}

/// Ids are unique per workspace but repeat across the local and the iCloud
/// root, so the cache key has to carry the root as well.
fn cache_key(paths: &Paths, id: &str) -> String {
    format!("{}/{id}", paths.root.display())
}

fn file_stamp(meta: &std::fs::Metadata) -> (u64, u64) {
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    (mtime, meta.len())
}

/// Cached metadata for `id`, but only when the file on disk still matches what
/// was recorded. Returns `None` when the file changed behind our back (iCloud
/// sync, hand edit, restore) so the caller re-reads it.
#[derive(Clone)]
struct CachedMeta {
    created_at: u64,
    asset_refs: Vec<String>,
    digest: String,
}

fn cached_meta(paths: &Paths, id: &str, len: u64, mtime_ms: u64) -> Option<CachedMeta> {
    let map = meta_cache().lock().ok()?;
    let entry = map.entries.get(&cache_key(paths, id))?;
    if entry.len == len && entry.mtime_ms == mtime_ms {
        Some(CachedMeta {
            created_at: entry.created_at,
            asset_refs: entry.asset_refs.clone(),
            digest: entry.digest.clone(),
        })
    } else {
        None
    }
}

fn remember_meta(paths: &Paths, id: &str, meta: DocMeta) {
    if let Ok(mut map) = meta_cache().lock() {
        map.insert(cache_key(paths, id), meta);
    }
}

/// SHA-256 over the canonical JSON form of a TipTap body. `serde_json::Value`
/// serialises object keys in a stable order here, so formatting-only rewrites
/// produce the same digest while a real body edit does not.
fn content_digest(content: &serde_json::Value) -> String {
    let bytes = serde_json::to_vec(content).unwrap_or_else(|_| content.to_string().into_bytes());
    let digest = Sha256::digest(bytes);
    let mut hex = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}

/// One lock per document file, so autosave, title mirroring and history
/// restores cannot read-modify-write the same body at the same time.
static DOC_LOCKS: OnceLock<Mutex<HashMap<String, Arc<TokioMutex<()>>>>> = OnceLock::new();

fn doc_locks() -> &'static Mutex<HashMap<String, Arc<TokioMutex<()>>>> {
    DOC_LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) async fn lock_doc(paths: &Paths, id: &str) -> OwnedMutexGuard<()> {
    let lock = {
        let mut map = doc_locks()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        // Drop entries nobody is using. They carry no document state, so
        // recreating one later is harmless.
        map.retain(|_, lock| Arc::strong_count(lock) > 1);
        map.entry(cache_key(paths, id))
            .or_insert_with(|| Arc::new(TokioMutex::new(())))
            .clone()
    };
    lock.lock_owned().await
}

/// What the client needs to notice that a file changed behind its back.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocStamp {
    /// file mtime in ms; `0` when the file does not exist yet
    pub mtime_ms: u64,
    /// file size; a same-mtime rewrite with a different size is still a change
    pub len: u64,
    pub exists: bool,
    /// SHA-256 of the body currently on disk; `None` when the file could not
    /// be read or parsed (the caller then falls back to mtime/len).
    pub digest: Option<String>,
}

/// Result of a successful save, so the client can keep its stamp in sync.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedDoc {
    pub updated_at: u64,
    pub mtime_ms: u64,
    pub len: u64,
    /// SHA-256 of the body that was just written.
    pub digest: String,
}

async fn stamp_of(file: &std::path::Path) -> DocStamp {
    let Ok(meta) = tokio::fs::metadata(file).await else {
        return DocStamp {
            mtime_ms: 0,
            len: 0,
            exists: false,
            digest: None,
        };
    };
    let (mtime_ms, len) = file_stamp(&meta);
    // mtime/len only: the poll runs every few seconds and must never decode a body
    DocStamp {
        mtime_ms,
        len,
        exists: true,
        digest: None,
    }
}

/// Reads the current body digest together with the stamp of the exact bytes
/// that were read. A file replaced between the read and the final stat is
/// retried once; a persistently racing file returns `None` so the caller can
/// fall back to the mtime/len stamp instead of trusting a mismatched pair.
async fn digest_current(paths: &Paths, id: &str, file: &Path) -> Option<(u64, u64, String)> {
    for _ in 0..2 {
        let before = tokio::fs::metadata(file).await.ok()?;
        let before_stamp = file_stamp(&before);
        let bytes = tokio::fs::read(file).await.ok()?;
        let after = tokio::fs::metadata(file).await.ok()?;
        let after_stamp = file_stamp(&after);
        if before_stamp != after_stamp {
            continue;
        }
        let doc = serde_json::from_slice::<DocFile>(&bytes).ok()?;
        let digest = content_digest(&doc.content);
        remember_meta(
            paths,
            id,
            DocMeta {
                created_at: doc.created_at,
                asset_refs: assets::collect_asset_refs(&doc.content),
                digest: digest.clone(),
                len: after_stamp.1,
                mtime_ms: after_stamp.0,
            },
        );
        return Some((after_stamp.0, after_stamp.1, digest));
    }
    None
}

pub(crate) async fn doc_stamp_at(paths: &Paths, id: &str) -> AppResult<DocStamp> {
    let file = paths.doc_file(id)?;
    let Ok(meta) = tokio::fs::metadata(&file).await else {
        return Ok(DocStamp {
            mtime_ms: 0,
            len: 0,
            exists: false,
            digest: None,
        });
    };
    let (mtime_ms, len) = file_stamp(&meta);
    if let Some(cached) = cached_meta(paths, id, len, mtime_ms) {
        return Ok(DocStamp {
            mtime_ms,
            len,
            exists: true,
            digest: Some(cached.digest),
        });
    }
    if let Some((mtime_ms, len, digest)) = digest_current(paths, id, &file).await {
        return Ok(DocStamp {
            mtime_ms,
            len,
            exists: true,
            digest: Some(digest),
        });
    }
    Ok(DocStamp {
        mtime_ms,
        len,
        exists: true,
        digest: None,
    })
}

/// Cheap "did this file change?" probe, polled by the UI for the open document.
/// The digest is cached against the stamp, so an unchanged file costs one stat
/// and no body decode.
#[tauri::command]
pub async fn doc_stamp<R: Runtime>(app: AppHandle<R>, id: String) -> AppResult<DocStamp> {
    let paths = Paths::new(workspace_root(&app)?);
    doc_stamp_at(&paths, &id).await
}

/// mtime of `workspace.json`: when another device added or removed a note, the
/// tree in the sidebar has to be refreshed without restarting the app.
#[tauri::command]
pub async fn workspace_stamp<R: Runtime>(app: AppHandle<R>) -> AppResult<u64> {
    let paths = Paths::new(workspace_root(&app)?);
    Ok(stamp_of(&paths.workspace_file()).await.mtime_ms)
}

fn doc_corrupt(id: &str, err: impl std::fmt::Display) -> AppError {
    AppError::new(
        "doc_corrupt",
        format!("文档 {id} 的文件无法解析，已停止自动保存以避免覆盖：{err}"),
    )
}

fn doc_deleted(id: &str) -> AppError {
    AppError::new(
        "doc_deleted",
        format!("文档 {id} 已从磁盘删除（可能来自另一台设备）。"),
    )
}

fn doc_conflict() -> AppError {
    AppError::new(
        "doc_conflict",
        "这篇文档的正文在磁盘上已被修改（可能来自其他程序或另一台设备）。为避免覆盖，保存已暂停。",
    )
}

async fn empty_for(paths: &Paths, id: &str) -> DocFile {
    let node = workspace::load_shared(paths)
        .await
        .ok()
        .and_then(|ws| ws.nodes.iter().find(|n| n.id == id).cloned());
    let now = now_ms();
    DocFile {
        id: id.to_string(),
        title: node.as_ref().map(|n| n.name.clone()).unwrap_or_default(),
        created_at: node.map(|n| n.created_at).unwrap_or(now),
        updated_at: now,
        schema_version: 1,
        content: empty_doc(),
    }
}

/// Reads one document without an app handle, so the recovery paths are unit
/// testable. A missing file still materialises an empty document (the app can
/// recover from a partially copied workspace); an existing file that does not
/// parse is a hard error, never an empty editable body.
pub(crate) async fn read_doc_at(paths: &Paths, id: &str) -> AppResult<DocFile> {
    Ok(snapshot_at(paths, id).await?.doc)
}

#[derive(serde::Serialize)]
pub struct DocumentSnapshot {
    doc: DocFile,
    stamp: DocStamp,
}

async fn snapshot_at(paths: &Paths, id: &str) -> AppResult<DocumentSnapshot> {
    let file = paths.doc_file(id)?;
    for _ in 0..3 {
        let before = match tokio::fs::metadata(&file).await {
            Ok(meta) => file_stamp(&meta),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(DocumentSnapshot {
                    doc: empty_for(paths, id).await,
                    stamp: DocStamp {
                        exists: false,
                        mtime_ms: 0,
                        len: 0,
                        digest: None,
                    },
                })
            }
            Err(e) => return Err(AppError::io("读取文档信息失败", e)),
        };
        let bytes = tokio::fs::read(&file)
            .await
            .map_err(|e| AppError::io("读取文档失败", e))?;
        let meta = tokio::fs::metadata(&file)
            .await
            .map_err(|e| AppError::io("读取文档信息失败", e))?;
        let (mtime_ms, len) = file_stamp(&meta);
        if before != (mtime_ms, len) || len != bytes.len() as u64 {
            continue;
        }
        let doc: DocFile = serde_json::from_slice(&bytes).map_err(|e| doc_corrupt(id, e))?;
        let digest = content_digest(&doc.content);
        remember_meta(
            paths,
            id,
            DocMeta {
                created_at: doc.created_at,
                asset_refs: assets::collect_asset_refs(&doc.content),
                digest: digest.clone(),
                len,
                mtime_ms,
            },
        );
        return Ok(DocumentSnapshot {
            doc,
            stamp: DocStamp {
                exists: true,
                mtime_ms,
                len,
                digest: Some(digest),
            },
        });
    }
    Err(doc_conflict())
}

#[tauri::command]
pub async fn read_doc_snapshot<R: Runtime>(
    app: AppHandle<R>,
    id: String,
) -> AppResult<DocumentSnapshot> {
    let paths = Paths::new(workspace_root(&app)?);
    let _guard = lock_doc(&paths, &id).await;
    snapshot_at(&paths, &id).await
}

#[tauri::command]
pub async fn read_doc<R: Runtime>(app: AppHandle<R>, id: String) -> AppResult<DocFile> {
    let paths = Paths::new(workspace_root(&app)?);
    paths.ensure_dirs().await?;
    read_doc_at(&paths, &id).await
}

/// True when the stamp on disk cannot be the file the client saw.
fn stamp_conflict(base_mtime_ms: u64, base_len: Option<u64>, (mtime_ms, len): (u64, u64)) -> bool {
    base_mtime_ms != 0
        && (base_mtime_ms.abs_diff(mtime_ms) > 1
            || base_len.is_some_and(|base_len| base_len != len))
}

pub(crate) struct SaveRequest<'a> {
    pub id: &'a str,
    pub title: String,
    pub content: serde_json::Value,
    pub base_mtime_ms: Option<u64>,
    pub base_len: Option<u64>,
    /// SHA-256 of the body the editor loaded. When the stamp moved but this is
    /// unchanged, the save is safe: only metadata, a title or an identical
    /// rewrite touched the file.
    pub base_digest: Option<String>,
    pub force: bool,
    pub history_enabled: bool,
    pub history_limit: usize,
}

/// Writes one document without an app handle.
///
/// A missing file with a nonzero base is a deletion from another device, not a
/// request to recreate it. A file that exists but cannot be parsed is refused
/// unless the user explicitly chose `force`.
pub(crate) async fn save_doc_at(paths: &Paths, req: SaveRequest<'_>) -> AppResult<SavedDoc> {
    let _doc_guard = lock_doc(paths, req.id).await;
    let file = paths.doc_file(req.id)?;
    let now = now_ms();

    let stamp = match tokio::fs::metadata(&file).await {
        Ok(meta) => Some(file_stamp(&meta)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(AppError::io(&format!("读取文档 {} 失败", req.id), e)),
    };
    let known = stamp.and_then(|(mtime_ms, len)| cached_meta(paths, req.id, len, mtime_ms));

    // Read once at most while checking the conflict; if the digest proves the
    // body is unchanged we still keep this parse for the backup/history path.
    let mut current_doc: Option<(DocFile, Vec<u8>)> = None;

    if !req.force && req.base_mtime_ms == Some(0) && req.base_len == Some(0) && stamp.is_some() {
        return Err(doc_conflict());
    }
    if !req.force && (req.base_mtime_ms.unwrap_or(0) != 0 || req.base_digest.is_some()) {
        match stamp {
            None => return Err(doc_deleted(req.id)),
            Some(current) => {
                let stamp_changed =
                    stamp_conflict(req.base_mtime_ms.unwrap_or(0), req.base_len, current);
                // External writes can preserve both length and mtime.
                if stamp_changed || req.base_digest.is_some() {
                    // A stamp change is benign when the disk body still hashes
                    // to what the editor loaded: iCloud touch, title mirror,
                    // backup tool, identical rewrite, or our own previous save
                    // finishing after this save was queued.
                    let same_body = match req.base_digest.as_deref() {
                        Some(base) => match tokio::fs::read(&file).await {
                            Ok(bytes) => match serde_json::from_slice::<DocFile>(&bytes) {
                                Ok(doc) if content_digest(&doc.content) == base => {
                                    current_doc = Some((doc, bytes));
                                    true
                                }
                                _ => false,
                            },
                            Err(_) => false,
                        },
                        None => false,
                    };
                    if !same_body {
                        return Err(doc_conflict());
                    }
                }
            }
        }
    }

    let has_file = stamp.is_some();
    // The outgoing body only has to be parsed when we cannot describe it from
    // the cache, or when a version snapshot of it is actually due.
    let want_previous = has_file
        && (known.is_none()
            || (req.history_enabled && crate::history::snapshot_due(paths, req.id).await));
    let (previous, previous_bytes) = if let Some((doc, bytes)) = current_doc {
        (Some(doc), Some(bytes))
    } else if want_previous {
        match tokio::fs::read(&file).await {
            Ok(bytes) => match serde_json::from_slice::<DocFile>(&bytes) {
                Ok(doc) => (Some(doc), Some(bytes)),
                Err(_) if req.force => (None, None),
                Err(e) => return Err(doc_corrupt(req.id, e)),
            },
            Err(e) => return Err(AppError::io(&format!("读取文档 {} 失败", req.id), e)),
        }
    } else {
        (None, None)
    };

    // Keep the last good body before replacing it; a corrupt current file is
    // never copied over a good backup.
    if let Some(bytes) = previous_bytes.as_ref() {
        let _ = write_atomic(&paths.doc_backup_file(req.id)?, bytes).await;
    } else if known.is_some() && has_file && !req.history_enabled {
        // With history off the previous body is not parsed on every save, but
        // the backup should still move forward: the cached stamp proves this
        // file is the same good body we read earlier.
        if let Ok(bytes) = tokio::fs::read(&file).await {
            let _ = write_atomic(&paths.doc_backup_file(req.id)?, &bytes).await;
        }
    }

    let created_at = previous
        .as_ref()
        .map(|d| d.created_at)
        .or_else(|| known.as_ref().map(|meta| meta.created_at))
        .unwrap_or(now);

    // keep a rolling history of what is about to be overwritten; a failure here
    // must never block the actual save
    if req.history_enabled {
        if let Some(previous) = &previous {
            if let Err(err) =
                crate::history::snapshot(paths, previous, false, req.history_limit).await
            {
                eprintln!("[novion] history snapshot failed for {}: {err}", req.id);
            }
        }
    }

    let doc = DocFile {
        id: req.id.to_string(),
        title: req.title,
        created_at,
        updated_at: now,
        schema_version: 1,
        content: req.content,
    };
    let digest = content_digest(&doc.content);
    write_json_atomic(&file, &doc).await?;

    let doc_refs = assets::collect_asset_refs(&doc.content);

    // Assets (images and attachments) dropped from the body are moved aside,
    // not deleted: undo and version-history restore may still point at them.
    let previous_refs = previous
        .as_ref()
        .map(|d| assets::collect_asset_refs(&d.content))
        .or_else(|| known.map(|meta| meta.asset_refs));
    if let Some(previous_refs) = previous_refs {
        if !previous_refs.is_empty() {
            let removed: Vec<String> = previous_refs
                .into_iter()
                .filter(|rel| !doc_refs.contains(rel))
                .collect();
            if !removed.is_empty() {
                let still_used = assets::refs_used_elsewhere(paths, &doc.id).await;
                let retired: Vec<String> = removed
                    .into_iter()
                    .filter(|rel| !still_used.contains(rel))
                    .collect();
                assets::retire_assets(paths, &retired).await;
            }
        }
    }

    if let Ok(meta) = tokio::fs::metadata(&file).await {
        let (mtime_ms, len) = file_stamp(&meta);
        remember_meta(
            paths,
            &doc.id,
            DocMeta {
                created_at,
                asset_refs: doc_refs,
                digest: digest.clone(),
                len,
                mtime_ms,
            },
        );
    }

    let (mtime_ms, len) = tokio::fs::metadata(&file)
        .await
        .map(|meta| file_stamp(&meta))
        .unwrap_or((0, 0));
    Ok(SavedDoc {
        updated_at: now,
        mtime_ms,
        len,
        digest,
    })
}

/// Mirrors a workspace rename into the document file. Runs under the same lock
/// as autosave, re-reads the latest body, and does nothing when the title is
/// already current, so it cannot clobber a concurrent body write.
pub(crate) async fn sync_doc_title(paths: &Paths, id: &str, title: &str) -> AppResult<()> {
    let _doc_guard = lock_doc(paths, id).await;
    let file = paths.doc_file(id)?;
    let bytes = match tokio::fs::read(&file).await {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(AppError::io(&format!("读取文档 {id} 失败"), e)),
    };
    let Ok(mut doc) = serde_json::from_slice::<DocFile>(&bytes) else {
        // A corrupt file stays untouched; recovery and autosave own that path.
        return Ok(());
    };
    if doc.title == title {
        return Ok(());
    }
    doc.title = title.to_string();
    write_json_atomic(&file, &doc).await?;
    if let Ok(meta) = tokio::fs::metadata(&file).await {
        let (mtime_ms, len) = file_stamp(&meta);
        remember_meta(
            paths,
            id,
            DocMeta {
                created_at: doc.created_at,
                asset_refs: assets::collect_asset_refs(&doc.content),
                digest: content_digest(&doc.content),
                len,
                mtime_ms,
            },
        );
    }
    Ok(())
}

/// Restores `docs/<id>.json.bak` over a corrupt main file. The corrupt file is
/// parked next to the original so it can still be inspected.
pub(crate) async fn restore_doc_backup_at(paths: &Paths, id: &str) -> AppResult<DocFile> {
    let _doc_guard = lock_doc(paths, id).await;
    let backup = paths.doc_backup_file(id)?;
    let bytes = match tokio::fs::read(&backup).await {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(AppError::not_found("没有可用的文档备份"));
        }
        Err(e) => return Err(AppError::io("读取文档备份失败", e)),
    };
    let doc = serde_json::from_slice::<DocFile>(&bytes).map_err(|e| doc_corrupt(id, e))?;
    let file = paths.doc_file(id)?;
    if tokio::fs::try_exists(&file).await.unwrap_or(false) {
        let parked = paths.corrupt_path(&file);
        if let Err(err) = tokio::fs::rename(&file, &parked).await {
            eprintln!(
                "[novion] could not park corrupt document at {}: {err}",
                parked.display()
            );
        }
    }
    write_atomic(&file, &bytes).await?;
    let refs = assets::collect_asset_refs(&doc.content);
    if !refs.is_empty() {
        let restored = assets::restore_assets(paths, &refs).await;
        if restored < refs.len() {
            eprintln!(
                "[novion] restored {restored}/{} assets for document {id}",
                refs.len()
            );
        }
    }
    if let Ok(meta) = tokio::fs::metadata(&file).await {
        let (mtime_ms, len) = file_stamp(&meta);
        remember_meta(
            paths,
            id,
            DocMeta {
                created_at: doc.created_at,
                asset_refs: refs,
                digest: content_digest(&doc.content),
                len,
                mtime_ms,
            },
        );
    }
    Ok(doc)
}

#[tauri::command]
pub async fn restore_doc_backup<R: Runtime>(app: AppHandle<R>, id: String) -> AppResult<DocFile> {
    let paths = Paths::new(workspace_root(&app)?);
    paths.ensure_dirs().await?;
    restore_doc_backup_at(&paths, &id).await
}

/// Writes one document.
///
/// `base_mtime_ms`/`base_len` are the stamp the client last saw for this file,
/// and `base_digest` is the SHA-256 of the body it loaded. A moved stamp is
/// accepted when the body digest is unchanged (title mirror, iCloud touch,
/// identical rewrite); only a genuinely different body returns `doc_conflict`.
/// A missing file is `doc_deleted`. `force` is what the user picks in that
/// dialog ("keep mine").
#[tauri::command]
pub async fn save_doc<R: Runtime>(
    app: AppHandle<R>,
    id: String,
    title: String,
    content: serde_json::Value,
    base_mtime_ms: Option<u64>,
    base_len: Option<u64>,
    base_digest: Option<String>,
    force: Option<bool>,
) -> AppResult<SavedDoc> {
    let paths = Paths::new(workspace_root(&app)?);
    save_doc_at(
        &paths,
        SaveRequest {
            id: &id,
            title,
            content,
            base_mtime_ms,
            base_len,
            base_digest,
            force: force.unwrap_or(false),
            history_enabled: crate::config::history_enabled(&app),
            history_limit: crate::config::history_limit(&app),
        },
    )
    .await
}

/// Copies a document into a brand new one (used by "keep both versions" when a
/// save conflicts with an edit from another device).
#[tauri::command]
pub async fn duplicate_doc<R: Runtime>(
    app: AppHandle<R>,
    source_id: String,
    title: String,
    content: serde_json::Value,
) -> AppResult<crate::models::CreatedDoc> {
    let paths = Paths::new(workspace_root(&app)?);
    let _guard = crate::workspace::write_guard(&paths).await;
    let mut ws = crate::workspace::load(&paths).await?;

    let parent_id = ws
        .nodes
        .iter()
        .find(|n| n.id == source_id)
        .and_then(|n| n.parent_id.clone());
    let order = ws
        .nodes
        .iter()
        .filter(|n| n.parent_id == parent_id)
        .map(|n| n.order)
        .max()
        .map(|o| o + 1)
        .unwrap_or(0);

    let now = now_ms();
    let id = format!("d_{}", crate::paths::short_id());
    let name = if title.trim().is_empty() {
        "Untitled".to_string()
    } else {
        title.trim().chars().take(160).collect()
    };
    let node = crate::models::Node::new(
        id.clone(),
        crate::models::NodeKind::Doc,
        name.clone(),
        parent_id.clone(),
        order,
    );
    ws.nodes.push(node);
    ws.updated_at = now;
    crate::workspace::save(&paths, &mut ws).await?;

    let doc = DocFile {
        id: id.clone(),
        title: name,
        created_at: now,
        updated_at: now,
        schema_version: 1,
        content,
    };
    write_json_atomic(&paths.doc_file(&id)?, &doc).await?;

    Ok(crate::models::CreatedDoc {
        workspace: ws,
        doc_id: id,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::time::Duration;

    fn temp_paths() -> Paths {
        Paths::new(std::env::temp_dir().join(format!(
            "novion-docs-test-{}",
            uuid::Uuid::new_v4().simple()
        )))
    }

    fn body(text: &str) -> serde_json::Value {
        json!({
            "type": "doc",
            "content": [{ "type": "paragraph", "content": [{ "type": "text", "text": text }] }]
        })
    }

    fn request<'a>(id: &'a str, title: &str, content: serde_json::Value) -> SaveRequest<'a> {
        SaveRequest {
            id,
            title: title.to_string(),
            content,
            base_mtime_ms: None,
            base_len: None,
            base_digest: None,
            force: false,
            history_enabled: false,
            history_limit: 10,
        }
    }

    #[tokio::test]
    async fn missing_document_still_materialises_an_empty_body() {
        let paths = temp_paths();
        paths.ensure_dirs().await.unwrap();
        let doc = read_doc_at(&paths, "d_missing").await.unwrap();
        assert_eq!(doc.content, empty_doc());
        let _ = tokio::fs::remove_dir_all(&paths.root).await;
    }

    #[tokio::test]
    async fn corrupt_document_is_an_error_not_an_empty_document() {
        let paths = temp_paths();
        paths.ensure_dirs().await.unwrap();
        tokio::fs::write(paths.doc_file("d_bad").unwrap(), b"{not json")
            .await
            .unwrap();
        let err = read_doc_at(&paths, "d_bad").await.unwrap_err();
        assert_eq!(err.code, "doc_corrupt");
        let _ = tokio::fs::remove_dir_all(&paths.root).await;
    }

    #[tokio::test]
    async fn saving_over_a_corrupt_file_is_refused_without_force() {
        let paths = temp_paths();
        paths.ensure_dirs().await.unwrap();
        tokio::fs::write(paths.doc_file("d_bad").unwrap(), b"{broken")
            .await
            .unwrap();
        let err = save_doc_at(&paths, request("d_bad", "Bad", body("new")))
            .await
            .unwrap_err();
        assert_eq!(err.code, "doc_corrupt");
        let _ = tokio::fs::remove_dir_all(&paths.root).await;
    }

    #[tokio::test]
    async fn a_file_deleted_after_opening_is_not_recreated() {
        let paths = temp_paths();
        paths.ensure_dirs().await.unwrap();
        let saved = save_doc_at(&paths, request("d_a", "A", body("one")))
            .await
            .unwrap();
        tokio::fs::remove_file(paths.doc_file("d_a").unwrap())
            .await
            .unwrap();

        let mut req = request("d_a", "A", body("two"));
        req.base_mtime_ms = Some(saved.mtime_ms);
        req.base_len = Some(saved.len);
        let err = save_doc_at(&paths, req).await.unwrap_err();
        assert_eq!(err.code, "doc_deleted");
        assert!(!paths.doc_file("d_a").unwrap().exists());
        let _ = tokio::fs::remove_dir_all(&paths.root).await;
    }

    #[tokio::test]
    async fn same_mtime_with_a_different_length_is_a_conflict() {
        assert!(stamp_conflict(100, Some(10), (100, 11)));
        assert!(!stamp_conflict(100, Some(10), (100, 10)));
        assert!(!stamp_conflict(100, None, (100, 11)));
        assert!(stamp_conflict(100, Some(10), (102, 10)));
    }

    /// Use a different title length so the stamp changes even on coarse filesystems.
    async fn rewrite_title(paths: &Paths, id: &str, title: &str) {
        let file = paths.doc_file(id).unwrap();
        let mut doc: DocFile =
            serde_json::from_slice(&tokio::fs::read(&file).await.unwrap()).unwrap();
        doc.title = title.to_string();
        write_json_atomic(&file, &doc).await.unwrap();
    }

    #[tokio::test]
    async fn a_stamp_change_with_the_same_body_is_not_a_conflict() {
        let paths = temp_paths();
        paths.ensure_dirs().await.unwrap();
        let first = save_doc_at(&paths, request("d_a", "A", body("one")))
            .await
            .unwrap();

        // A rename mirrors the new title into the document file and moves the
        // stamp, while the body the editor loaded is still the same.
        rewrite_title(&paths, "d_a", "A much longer title").await;

        let mut next = request("d_a", "Mine", body("one plus"));
        next.base_mtime_ms = Some(first.mtime_ms);
        next.base_len = Some(first.len);
        next.base_digest = Some(first.digest.clone());
        let saved = save_doc_at(&paths, next).await.unwrap();
        assert_ne!(saved.digest, first.digest, "the new body should be written");
    }

    #[tokio::test]
    async fn snapshot_rejects_equal_stamp_external_edit() {
        let paths = temp_paths();
        paths.ensure_dirs().await.unwrap();
        save_doc_at(&paths, request("d_a", "A", body("one")))
            .await
            .unwrap();
        let file = paths.doc_file("d_a").unwrap();
        let time = std::fs::metadata(&file).unwrap().modified().unwrap();
        let DocumentSnapshot { mut doc, stamp } = snapshot_at(&paths, "d_a").await.unwrap();
        assert_eq!(stamp.digest, Some(content_digest(&doc.content)));
        doc.content = body("two");
        write_json_atomic(&file, &doc).await.unwrap();
        std::fs::File::options()
            .write(true)
            .open(&file)
            .unwrap()
            .set_modified(time)
            .unwrap();
        assert_eq!(
            file_stamp(&std::fs::metadata(&file).unwrap()),
            (stamp.mtime_ms, stamp.len)
        );
        let mut next = request("d_a", "A", body("mine"));
        next.base_mtime_ms = Some(stamp.mtime_ms);
        next.base_len = Some(stamp.len);
        next.base_digest = stamp.digest;
        assert_eq!(
            save_doc_at(&paths, next).await.unwrap_err().code,
            "doc_conflict"
        );
        assert_eq!(
            read_doc_at(&paths, "d_a").await.unwrap().content,
            body("two")
        );
    }

    #[tokio::test]
    async fn doc_stamp_reports_the_body_digest() {
        let paths = temp_paths();
        paths.ensure_dirs().await.unwrap();
        let saved = save_doc_at(&paths, request("d_a", "A", body("one")))
            .await
            .unwrap();
        let stamp = doc_stamp_at(&paths, "d_a").await.unwrap();
        assert_eq!(stamp.digest.as_deref(), Some(saved.digest.as_str()));

        rewrite_title(&paths, "d_a", "Renamed").await;
        let stamp = doc_stamp_at(&paths, "d_a").await.unwrap();
        assert_eq!(
            stamp.digest.as_deref(),
            Some(saved.digest.as_str()),
            "a title rewrite must not change the body digest"
        );
    }

    #[tokio::test]
    async fn a_stamp_change_with_a_different_body_is_a_conflict() {
        let paths = temp_paths();
        paths.ensure_dirs().await.unwrap();
        let first = save_doc_at(&paths, request("d_a", "A", body("one")))
            .await
            .unwrap();

        let file = paths.doc_file("d_a").unwrap();
        let mut external: DocFile =
            serde_json::from_slice(&tokio::fs::read(&file).await.unwrap()).unwrap();
        external.content = body("written elsewhere");
        write_json_atomic(&file, &external).await.unwrap();

        let mut next = request("d_a", "Mine", body("my newer body"));
        next.base_mtime_ms = Some(first.mtime_ms);
        next.base_len = Some(first.len);
        next.base_digest = Some(first.digest);
        let err = save_doc_at(&paths, next).await.unwrap_err();
        assert_eq!(err.code, "doc_conflict");
    }

    #[tokio::test]
    async fn a_stamp_change_without_a_digest_still_conflicts() {
        let paths = temp_paths();
        paths.ensure_dirs().await.unwrap();
        let first = save_doc_at(&paths, request("d_a", "A", body("one")))
            .await
            .unwrap();
        rewrite_title(&paths, "d_a", "Renamed").await;

        let mut next = request("d_a", "Mine", body("two"));
        next.base_mtime_ms = Some(first.mtime_ms);
        next.base_len = Some(first.len);
        let err = save_doc_at(&paths, next).await.unwrap_err();
        assert_eq!(err.code, "doc_conflict");
    }

    #[tokio::test]
    async fn syncing_a_title_keeps_the_body_and_skips_a_noop_write() {
        let paths = temp_paths();
        paths.ensure_dirs().await.unwrap();
        save_doc_at(&paths, request("d_a", "Old", body("keep me")))
            .await
            .unwrap();

        sync_doc_title(&paths, "d_a", "New").await.unwrap();
        let file = paths.doc_file("d_a").unwrap();
        let doc: DocFile = serde_json::from_slice(&tokio::fs::read(&file).await.unwrap()).unwrap();
        assert_eq!(doc.title, "New");
        assert!(serde_json::to_string(&doc.content)
            .unwrap()
            .contains("keep me"));

        let before = file_stamp(&tokio::fs::metadata(&file).await.unwrap());
        sync_doc_title(&paths, "d_a", "New").await.unwrap();
        let after = file_stamp(&tokio::fs::metadata(&file).await.unwrap());
        assert_eq!(
            before, after,
            "a no-op title sync must not rewrite the file"
        );
    }

    #[tokio::test]
    async fn document_locks_serialise_writers_for_the_same_id() {
        let paths = temp_paths();
        let guard = lock_doc(&paths, "d_a").await;
        let other = Paths::new(paths.root.clone());
        let mut waiter = std::pin::pin!(lock_doc(&other, "d_a"));
        assert!(futures_util::poll!(waiter.as_mut()).is_pending());

        drop(guard);
        let _next = tokio::time::timeout(Duration::from_secs(2), waiter)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn backup_restores_the_previous_body_and_parks_the_corrupt_file() {
        let paths = temp_paths();
        paths.ensure_dirs().await.unwrap();
        let first = save_doc_at(&paths, request("d_a", "A", body("one")))
            .await
            .unwrap();

        let mut second = request("d_a", "A", body("two"));
        second.base_mtime_ms = Some(first.mtime_ms);
        second.base_len = Some(first.len);
        second.history_enabled = true;
        save_doc_at(&paths, second).await.unwrap();

        let backup = paths.doc_backup_file("d_a").unwrap();
        assert!(backup.exists(), "the previous good body was not saved");
        let backup_text = tokio::fs::read_to_string(&backup).await.unwrap();
        assert!(backup_text.contains("one"), "{backup_text}");

        tokio::fs::write(paths.doc_file("d_a").unwrap(), b"{broken")
            .await
            .unwrap();
        let restored = restore_doc_backup_at(&paths, "d_a").await.unwrap();
        assert!(serde_json::to_string(&restored.content)
            .unwrap()
            .contains("one"));
        let parked = std::fs::read_dir(paths.docs_dir())
            .unwrap()
            .filter_map(Result::ok)
            .any(|entry| entry.file_name().to_string_lossy().contains(".corrupt-"));
        assert!(parked, "the corrupt file was not parked");
        let _ = tokio::fs::remove_dir_all(&paths.root).await;
    }
}
