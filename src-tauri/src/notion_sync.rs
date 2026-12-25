//! One-way, incremental Notion mirror.
//!
//! The local workspace is authoritative: folders and documents are pushed to
//! Notion, while edits made only in Notion are deliberately ignored. The run is
//! sequential (Notion allows roughly three requests per second), reports
//! progress through `notion:progress`, and keeps going when one node fails.
//!
//! The remote tree mirrors the local one: nodes that go to 回收站 are moved to
//! the Notion trash (and kept mapped so a later restore reuses the same page),
//! pages found in the Notion trash are restored instead of duplicated, and the
//! 已归档 subtree is always synced into its own folder page.

use std::collections::{HashMap, HashSet};
use std::ops::Range;

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Runtime};

use crate::atomic::read_json;
use crate::error::{AppError, AppResult};
use crate::models::{now_ms, DocFile, Node, NodeKind, Workspace};
use crate::notion::{self, FolderLink, NotionClient, PageLink};
use crate::notion_blocks::{self, BlockNode, ASSET_MARKER};
use crate::paths::{workspace_root, Paths};
use crate::workspace::{self, COMPLETED_ID, TRASH_ID};

/// Notion accepts at most 100 children per request.
const MAX_BLOCKS: usize = 100;
/// Notion requires a table to be created with at least one `table_row`.
/// Inline this many rows in the create request; append the rest afterwards.
const TABLE_ROWS_INLINE: usize = MAX_BLOCKS - 1;
/// Single-part upload limit; anything bigger degrades to a text placeholder.
const MAX_IMAGE_BYTES: u64 = 20 * 1024 * 1024;

/// One run at a time: the Settings page and the MCP `sync_notion` tool drive
/// the same mapping file, so two concurrent pushes would create duplicate
/// pages and overwrite each other's ids.
static SYNC_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn acquire_sync() -> AppResult<tokio::sync::MutexGuard<'static, ()>> {
    SYNC_LOCK.try_lock().map_err(|_| {
        AppError::new(
            "notion_sync_busy",
            "正在同步到 Notion：请等这次同步结束后再试一次",
        )
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncFailure {
    pub doc_id: String,
    pub title: String,
    pub message: String,
}

#[derive(Debug, Default, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SyncStats {
    pub folders_created: usize,
    pub pages_created: usize,
    pub pages_updated: usize,
    /// pages that were verified as already up to date
    pub pages_verified: usize,
    pub pages_restored: usize,
    pub pages_trashed: usize,
    pub folders_restored: usize,
    pub folders_trashed: usize,
    pub images_uploaded: usize,
    pub images_failed: usize,
    pub failures: Vec<SyncFailure>,
    pub last_sync_at: u64,
    pub parent_url: String,
    /// the configured target was restored from the Notion trash this run
    pub root_restored: bool,
    /// the target was missing/unrestorable and a replacement was created
    pub root_recreated: bool,
    /// title of the replacement target page, for the completion notice
    pub root_title: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    phase: &'static str,
    done: usize,
    total: usize,
    current: String,
}

fn emit<R: Runtime>(
    app: &AppHandle<R>,
    phase: &'static str,
    done: usize,
    total: usize,
    current: &str,
) {
    let _ = app.emit(
        "notion:progress",
        Progress {
            phase,
            done,
            total,
            current: current.to_string(),
        },
    );
}

// ------------------------------------------------------------------ hashing

/// Stable 128-bit fingerprint of a document body.
///
/// Not cryptographic: it only answers "did this body change since the last
/// sync?", and two independently seeded FNV variants make an accidental
/// collision far less likely than a timestamp comparison alone.
pub fn content_hash(content: &Value) -> String {
    let text = serde_json::to_string(content).unwrap_or_default();
    let mut a: u64 = 0xcbf2_9ce4_8422_2325;
    let mut b: u64 = 0x8422_2325_cbf2_9ce4;
    for byte in text.as_bytes() {
        a ^= u64::from(*byte);
        a = a.wrapping_mul(0x0000_0100_0000_01b3);
        b ^= u64::from(*byte).wrapping_add(0x9e37_79b9_7f4a_7c15);
        b = b.rotate_left(9).wrapping_mul(0x94d0_49bb_1331_11eb);
    }
    format!("{a:016x}{b:016x}")
}

// --------------------------------------------------------------- traversal

/// Same ordering as the sidebar: pinned first (newest pin first), then `order`.
/// Built-in folders are never returned; `已归档` is appended explicitly.
fn ordered_children(ws: &Workspace, parent: Option<&str>) -> Vec<Node> {
    let mut list: Vec<&Node> = ws
        .nodes
        .iter()
        .filter(|n| n.parent_id.as_deref() == parent && n.builtin.is_none())
        .collect();
    list.sort_by(|a, b| {
        let a_pinned = a.pinned_at.is_some();
        let b_pinned = b.pinned_at.is_some();
        b_pinned
            .cmp(&a_pinned)
            .then(b.pinned_at.unwrap_or(0).cmp(&a.pinned_at.unwrap_or(0)))
            .then(a.order.cmp(&b.order))
            .then(a.created_at.cmp(&b.created_at))
    });
    list.into_iter().cloned().collect()
}

fn walk_scope(ws: &Workspace, parent: Option<&str>, out: &mut Vec<Node>) {
    for node in ordered_children(ws, parent) {
        if node.id == TRASH_ID {
            continue;
        }
        out.push(node.clone());
        if node.kind == NodeKind::Folder {
            walk_scope(ws, Some(&node.id), out);
        }
    }

    if parent.is_none() {
        // `已归档` always mirrors into its own folder page; 回收站 never does.
        if let Some(completed) = ws.nodes.iter().find(|node| node.id == COMPLETED_ID) {
            out.push(completed.clone());
            walk_scope(ws, Some(COMPLETED_ID), out);
        }
    }
}

/// Every node a run keeps in sync, in stable tree order. The trash root and all
/// of its descendants are excluded; the archived root is always included.
fn scope_nodes(ws: &Workspace) -> Vec<Node> {
    let mut out = Vec::new();
    walk_scope(ws, None, &mut out);
    out
}

// ------------------------------------------------------------------ images

fn mime_for(name: &str) -> &'static str {
    match name
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "heic" => "image/heic",
        _ => "image/png",
    }
}

fn image_block(upload_id: &str) -> Value {
    json!({
        "object": "block",
        "type": "image",
        "image": { "type": "file_upload", "file_upload": { "id": upload_id } }
    })
}

struct ImageUploads {
    /// workspace-relative path → uploaded file id (None once it failed)
    done: HashMap<String, Option<String>>,
    uploaded: usize,
    failed: usize,
}

impl ImageUploads {
    fn new() -> Self {
        Self {
            done: HashMap::new(),
            uploaded: 0,
            failed: 0,
        }
    }

    /// Uploads every referenced image once; failures are remembered, not fatal.
    async fn upload_all(&mut self, client: &NotionClient, paths: &Paths, refs: &[String]) {
        for rel in refs {
            if self.done.contains_key(rel) {
                continue;
            }
            match self.upload_one(client, paths, rel).await {
                Ok(id) => {
                    self.uploaded += 1;
                    self.done.insert(rel.clone(), Some(id));
                }
                Err(_) => {
                    self.failed += 1;
                    self.done.insert(rel.clone(), None);
                }
            }
        }
    }

    async fn upload_one(
        &mut self,
        client: &NotionClient,
        paths: &Paths,
        rel: &str,
    ) -> Result<String, String> {
        let file = paths.asset_file(rel).map_err(|err| err.message)?;
        let meta = tokio::fs::metadata(&file)
            .await
            .map_err(|_| "Local file is gone".to_string())?;
        if meta.len() > MAX_IMAGE_BYTES {
            return Err("Larger than the 20 MB per-image limit".to_string());
        }
        let bytes = tokio::fs::read(&file)
            .await
            .map_err(|err| format!("Read failed: {err}"))?;
        let filename = rel.rsplit('/').next().unwrap_or(rel).to_string();
        let mime = mime_for(&filename);

        let created = client
            .post(
                "/file_uploads",
                json!({ "filename": filename, "content_type": mime }),
            )
            .await
            .map_err(|err| err.message)?;
        let upload_url = created
            .get("upload_url")
            .and_then(Value::as_str)
            .ok_or_else(|| "Notion did not return an upload URL".to_string())?
            .to_string();
        let id = created
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| "Notion did not return an upload id".to_string())?
            .to_string();

        client
            .upload_bytes(&upload_url, &filename, mime, bytes)
            .await
            .map_err(|err| err.message)?;
        Ok(id)
    }
}

fn collect_asset_refs(nodes: &[BlockNode], out: &mut Vec<String>) {
    for node in nodes {
        if node.block.get("type").and_then(Value::as_str) == Some("image") {
            if let Some(rel) = node
                .block
                .pointer(&format!("/image/{ASSET_MARKER}"))
                .and_then(Value::as_str)
            {
                if !out.iter().any(|existing| existing == rel) {
                    out.push(rel.to_string());
                }
            }
        }
        collect_asset_refs(&node.children, out);
    }
}

fn apply_asset_results(nodes: &mut [BlockNode], uploads: &ImageUploads) {
    for node in nodes.iter_mut() {
        if node.block.get("type").and_then(Value::as_str) == Some("image") {
            if let Some(rel) = node
                .block
                .pointer(&format!("/image/{ASSET_MARKER}"))
                .and_then(Value::as_str)
                .map(str::to_string)
            {
                let name = rel.rsplit('/').next().unwrap_or(&rel).to_string();
                match uploads.done.get(&rel) {
                    Some(Some(id)) => node.block = image_block(id),
                    _ => {
                        node.block =
                            notion_blocks::placeholder(&format!("Image not synced: {name}"));
                    }
                }
            }
        }
        apply_asset_results(&mut node.children, uploads);
    }
}

// ------------------------------------------------------------------ writing

fn is_table(node: &BlockNode) -> bool {
    node.block.get("type").and_then(Value::as_str) == Some("table")
}

fn inline_child_count(node: &BlockNode) -> usize {
    if is_table(node) {
        node.children.len().min(TABLE_ROWS_INLINE)
    } else {
        0
    }
}

fn request_cost(node: &BlockNode) -> usize {
    1 + inline_child_count(node)
}

/// Notion cannot create a table before its rows exist: the API requires
/// `table.children` in the table block itself. Inline the leading rows and let
/// `append_tree` queue the remainder under the new table id.
fn request_block(node: &BlockNode) -> Value {
    let mut value = node.block.clone();
    if is_table(node) {
        let rows: Vec<Value> = node
            .children
            .iter()
            .take(TABLE_ROWS_INLINE)
            .map(|row| row.block.clone())
            .collect();
        if let Some(table) = value.get_mut("table").and_then(Value::as_object_mut) {
            table.insert("children".to_string(), Value::Array(rows));
        }
    }
    value
}

/// Splits one level into requests that stay inside Notion's block limit,
/// counting table rows inlined into the table payload.
fn chunk_ranges(level: &[BlockNode], max: usize) -> Vec<Range<usize>> {
    let mut ranges = Vec::new();
    let mut start = 0;
    let mut cost = 0;
    for (index, node) in level.iter().enumerate() {
        let node_cost = request_cost(node);
        if index > start && cost + node_cost > max {
            ranges.push(start..index);
            start = index;
            cost = 0;
        }
        cost += node_cost;
    }
    if start < level.len() {
        ranges.push(start..level.len());
    }
    ranges
}

/// Appends blocks to a page/block, walking children level by level because
/// Notion nests at most two levels per request.
async fn append_tree(
    client: &NotionClient,
    parent_id: &str,
    blocks: &[BlockNode],
) -> AppResult<()> {
    let mut queue: Vec<(String, &[BlockNode])> = vec![(parent_id.to_string(), blocks)];
    while let Some((parent, level)) = queue.pop() {
        if level.is_empty() {
            continue;
        }
        for range in chunk_ranges(level, MAX_BLOCKS) {
            let chunk = &level[range];
            let values: Vec<Value> = chunk.iter().map(request_block).collect();
            let response = client
                .patch(
                    &format!("/blocks/{parent}/children"),
                    json!({ "children": values }),
                )
                .await?;
            let results = response
                .get("results")
                .and_then(Value::as_array)
                .ok_or_else(|| {
                    AppError::new(
                        "notion_append_failed",
                        "Notion returned no block results; the content may be incomplete",
                    )
                })?;
            if results.len() != chunk.len() {
                return Err(AppError::new(
                    "notion_append_failed",
                    "Notion returned a different number of blocks than were sent; the content may be incomplete",
                ));
            }
            for (node, result) in chunk.iter().zip(results) {
                let id = result.get("id").and_then(Value::as_str).ok_or_else(|| {
                    AppError::new(
                        "notion_append_failed",
                        "Notion did not return ids for every appended block",
                    )
                })?;
                let inlined = inline_child_count(node);
                if node.children.len() > inlined {
                    queue.push((id.to_string(), &node.children[inlined..]));
                }
            }
        }
    }
    Ok(())
}

/// Deletes every direct child of a page before a body rewrite.
async fn clear_children(client: &NotionClient, page_id: &str) -> AppResult<usize> {
    let mut removed = 0;
    for _ in 0..64 {
        let response = client
            .get(&format!("/blocks/{page_id}/children?page_size=100"))
            .await?;
        let ids: Vec<String> = response
            .get("results")
            .and_then(Value::as_array)
            .map(|list| {
                list.iter()
                    .filter_map(|item| item.get("id").and_then(Value::as_str))
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        if ids.is_empty() {
            break;
        }
        for id in ids {
            client.delete(&format!("/blocks/{id}")).await?;
            removed += 1;
        }
    }
    Ok(removed)
}

async fn create_page(client: &NotionClient, parent_page: &str, title: &str) -> AppResult<String> {
    client
        .create_page_in(json!({ "type": "page_id", "page_id": parent_page }), title)
        .await
}

async fn rename_page(client: &NotionClient, page_id: &str, title: &str) -> AppResult<()> {
    client
        .patch(
            &format!("/pages/{page_id}"),
            json!({ "properties": { "title": notion::title_property(title) } }),
        )
        .await?;
    Ok(())
}

/// Three-way remote state: a trashed page is not a missing page — restoring it
/// keeps its URL and children instead of creating a duplicate.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RemotePage {
    Active,
    Trashed,
    Missing,
}

async fn remote_page_state(client: &NotionClient, page_id: &str) -> AppResult<RemotePage> {
    match client.get(&format!("/pages/{page_id}")).await {
        Ok(page) => Ok(if notion::page_is_archived(&page) {
            RemotePage::Trashed
        } else {
            RemotePage::Active
        }),
        Err(err) if err.code == "notion_not_found" => Ok(RemotePage::Missing),
        Err(err) => Err(err),
    }
}

/// Like [`remote_page_state`], but treats a page inside a trashed ancestor as
/// trashed too. Only folders pay for the extra ancestor walk: docs inherit the
/// state of the folder they are about to be written into.
async fn remote_page_state_deep(client: &NotionClient, page_id: &str) -> AppResult<RemotePage> {
    match client.get(&format!("/pages/{page_id}")).await {
        Ok(page) => match client.archived_location(&page).await? {
            None => Ok(RemotePage::Active),
            Some(_) => Ok(RemotePage::Trashed),
        },
        Err(err) if err.code == "notion_not_found" => Ok(RemotePage::Missing),
        Err(err) => Err(err),
    }
}

fn sync_target_title(cfg: &notion::NotionConfig) -> String {
    let title = cfg.parent_page_title.trim();
    if title.is_empty() {
        cfg.parent_page_id.clone()
    } else {
        title.to_string()
    }
}

fn target_locked_error(cfg: &notion::NotionConfig) -> AppError {
    AppError::new(
        "notion_target_locked",
        format!(
            "Notion 同步目标页「{}」在运行中被移入回收站，且无法自动恢复。请在 Notion 里恢复它，或重新选择同步页面。",
            sync_target_title(cfg)
        ),
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RootOutcome {
    Existing,
    Restored,
    Recreated,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RootRecoveryPlan {
    UseExisting,
    Restore,
    Recreate,
}

/// Pure decision for the sync root. `restored` means the restore attempt
/// succeeded; it is only meaningful for a trashed page.
fn plan_root_recovery(remote: RemotePage, restored: bool) -> RootRecoveryPlan {
    match remote {
        RemotePage::Active => RootRecoveryPlan::UseExisting,
        RemotePage::Trashed if restored => RootRecoveryPlan::Restore,
        RemotePage::Trashed | RemotePage::Missing => RootRecoveryPlan::Recreate,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum RecoveryParent {
    Page(String),
    Workspace,
}

/// Parent pages to try when the target has to be rebuilt. The stored parent
/// comes first (the original location), then the nearest live parent, and the
/// workspace as the last resort. Duplicates are removed.
fn recovery_parents(cached: Option<&str>, live: Option<&str>) -> Vec<RecoveryParent> {
    let mut out: Vec<RecoveryParent> = Vec::new();
    for id in [cached, live].into_iter().flatten() {
        let id = id.trim();
        if id.is_empty() {
            continue;
        }
        if !out
            .iter()
            .any(|parent| matches!(parent, RecoveryParent::Page(existing) if existing == id))
        {
            out.push(RecoveryParent::Page(id.to_string()));
        }
    }
    out.push(RecoveryParent::Workspace);
    out
}

/// The closest page that can receive a new child page. Walks up past trashed
/// ancestors and stops at the first page whose accessible chain is clean.
async fn nearest_writable_parent(client: &NotionClient, page: &Value) -> AppResult<Option<String>> {
    let mut current = page.clone();
    let mut seen: HashSet<String> = HashSet::new();
    for _ in 0..64 {
        let parent = &current["parent"];
        if parent.get("type").and_then(Value::as_str) != Some("page_id") {
            return Ok(None);
        }
        let Some(id) = parent
            .get("page_id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
        else {
            return Ok(None);
        };
        let id = id.to_string();
        if !seen.insert(id.clone()) {
            return Ok(None);
        }
        let parent_page = match client.get(&format!("/pages/{id}")).await {
            Ok(page) => page,
            Err(err) if err.code == "notion_not_found" || err.code == "notion_forbidden" => {
                return Ok(None);
            }
            Err(err) => return Err(err),
        };
        match client.archived_location(&parent_page).await {
            Ok(None) => return Ok(Some(id)),
            Ok(Some(_)) => current = parent_page,
            Err(err) if err.code == "notion_invalid_parent_chain" => return Ok(None),
            Err(err) => return Err(err),
        }
    }
    Ok(None)
}

/// Makes the configured target usable before anything is written.
///
/// A target (or one of its ancestors) in the Notion trash is restored first.
/// When that is impossible — the integration may only have Insert permission,
/// the page may be gone, or a database/block ancestor may be trashed — a
/// replacement page is created and the page mapping is reset so this run is a
/// full, local-authoritative push.
async fn prepare_sync_root<R: Runtime>(ctx: &mut Ctx<'_, R>) -> AppResult<RootOutcome> {
    let origin = ctx.cfg.parent_page_id.clone();
    if origin.is_empty() {
        return Err(AppError::new(
            "notion_no_parent",
            "No sync target yet: paste a Notion page link and press “Check page”",
        ));
    }

    let page = match ctx.client.get(&format!("/pages/{origin}")).await {
        Ok(page) => Some(page),
        Err(err) if err.code == "notion_not_found" => None,
        Err(err) => return Err(err),
    };

    let (remote, location) = match &page {
        None => (RemotePage::Missing, None),
        Some(page) => match ctx.client.archived_location(page).await {
            Ok(None) => (RemotePage::Active, None),
            Ok(Some(location)) => (RemotePage::Trashed, Some(location)),
            Err(err) if err.code == "notion_invalid_parent_chain" => (RemotePage::Trashed, None),
            Err(err) => return Err(err),
        },
    };

    let mut restored = false;
    if let Some(location) = &location {
        let is_page = location.get("object").and_then(Value::as_str) == Some("page");
        if is_page {
            let id = location
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or(origin.as_str());
            match ctx.client.restore_page(id).await {
                Ok(()) => restored = true,
                Err(err) if err.code == "notion_restore_failed" => {}
                Err(err) => return Err(err),
            }
        }
    }

    match plan_root_recovery(remote, restored) {
        RootRecoveryPlan::UseExisting => return Ok(RootOutcome::Existing),
        RootRecoveryPlan::Restore => return Ok(RootOutcome::Restored),
        RootRecoveryPlan::Recreate => {}
    }

    let title = {
        let cached = ctx.cfg.parent_page_title.trim();
        if cached.is_empty() {
            "Novion".to_string()
        } else {
            cached.to_string()
        }
    };
    let cached_parent = ctx.cfg.parent_page_parent_id.as_str();
    let live_parent = match &page {
        Some(page) => nearest_writable_parent(ctx.client, page).await?,
        None => None,
    };
    let parents = recovery_parents(Some(cached_parent), live_parent.as_deref());

    let mut last_error: Option<AppError> = None;
    for parent in parents {
        let (payload, stored_parent) = match &parent {
            RecoveryParent::Page(id) => {
                // The remembered parent may itself be in the trash; heal it
                // before giving up on this location.
                match ctx.client.heal_page_chain(id).await {
                    Ok(notion::HealOutcome::Healthy | notion::HealOutcome::Restored) => {}
                    Ok(notion::HealOutcome::Unrecoverable(_)) => continue,
                    Err(err) => {
                        last_error = Some(err);
                        continue;
                    }
                }
                (json!({ "type": "page_id", "page_id": id }), id.clone())
            }
            RecoveryParent::Workspace => (
                json!({ "type": "workspace", "workspace": true }),
                String::new(),
            ),
        };
        match ctx.client.create_page_in(payload, &title).await {
            Ok(new_id) => {
                ctx.cfg.parent_page_id = new_id;
                ctx.cfg.parent_page_title = title;
                ctx.cfg.parent_page_parent_id = stored_parent;
                // The old pages belong to a dead tree; rebuild from local.
                ctx.cfg.pages.clear();
                ctx.cfg.folders.clear();
                return Ok(RootOutcome::Recreated);
            }
            Err(err) => last_error = Some(err),
        }
    }

    let detail = match last_error {
        // A network/server/token failure says nothing about the target's
        // recoverability; surface it unchanged instead of masking it.
        Some(err)
            if matches!(
                err.code.as_str(),
                "notion_network" | "notion_server" | "notion_rate_limited" | "notion_unauthorized"
            ) =>
        {
            return Err(err);
        }
        Some(err) => format!("（{}）", err.message),
        None => String::new(),
    };
    Err(AppError::new(
        "notion_target_unrecoverable",
        format!(
            "Notion 同步目标页「{}」在回收站里，且无法自动恢复或重建。请在 Notion 里恢复它及父级、给集成 Update 和 Insert 权限，或在设置里重新选择同步页面。{}",
            title, detail
        ),
    ))
}

// -------------------------------------------------------------- decisions

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct FolderPlan {
    create: bool,
    restore: bool,
    rename: bool,
    move_page: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct DocPlan {
    create: bool,
    restore: bool,
    rename: bool,
    move_page: bool,
    rewrite_body: bool,
    /// A legacy link has no body fingerprint. Record the current body without
    /// rewriting Notion unless the local document was modified after the last
    /// known push.
    baseline: bool,
}

fn plan_folder(
    link: Option<&FolderLink>,
    remote: RemotePage,
    title: &str,
    parent_page_id: &str,
    force: bool,
) -> FolderPlan {
    let Some(link) = link else {
        return FolderPlan {
            create: true,
            ..FolderPlan::default()
        };
    };
    if remote == RemotePage::Missing {
        return FolderPlan {
            create: true,
            ..FolderPlan::default()
        };
    }
    FolderPlan {
        create: false,
        restore: remote == RemotePage::Trashed,
        rename: force || (!link.title.is_empty() && link.title != title),
        move_page: force
            || (!link.parent_page_id.is_empty() && link.parent_page_id != parent_page_id),
    }
}

fn plan_doc(
    link: Option<&PageLink>,
    remote: RemotePage,
    title: &str,
    parent_page_id: &str,
    local_hash: &str,
    doc_updated_at: u64,
    force: bool,
) -> DocPlan {
    let Some(link) = link else {
        return DocPlan {
            create: true,
            ..DocPlan::default()
        };
    };
    if remote == RemotePage::Missing {
        return DocPlan {
            create: true,
            ..DocPlan::default()
        };
    }

    let legacy = link.local_hash.is_empty();
    let legacy_changed = legacy && doc_updated_at > link.doc_updated_at;
    DocPlan {
        create: false,
        restore: remote == RemotePage::Trashed,
        rename: force || (!link.title.is_empty() && link.title != title),
        move_page: force
            || (!link.parent_page_id.is_empty() && link.parent_page_id != parent_page_id),
        // An incomplete write is repaired on the same page instead of being
        // replaced by a duplicate. A forced push always rewrites the body.
        rewrite_body: force
            || !link.ok
            || (!legacy && link.local_hash != local_hash)
            || legacy_changed,
        baseline: !force && link.ok && legacy && !legacy_changed,
    }
}

// --------------------------------------------------------------------- run

struct Ctx<'a, R: Runtime> {
    app: &'a AppHandle<R>,
    client: &'a NotionClient,
    paths: &'a Paths,
    ws: Workspace,
    cfg: notion::NotionConfig,
    /// Target selected when this run started. Used to avoid publishing stale
    /// mappings if the user retargeted Notion while the network run was active.
    expected_parent_page_id: String,
    stats: SyncStats,
    uploads: ImageUploads,
    force: bool,
    done: usize,
    total: usize,
}

impl<'a, R: Runtime> Ctx<'a, R> {
    fn tick(&mut self, phase: &'static str, current: &str) {
        self.done += 1;
        emit(self.app, phase, self.done, self.total, current);
    }

    fn fail(&mut self, id: &str, title: &str, message: impl Into<String>) {
        self.stats.failures.push(SyncFailure {
            doc_id: id.to_string(),
            title: title.to_string(),
            message: message.into(),
        });
    }

    /// A locked root blocks every new top-level node. Other failures are
    /// recorded against the node and the run keeps going.
    fn fail_creation(
        &mut self,
        id: &str,
        title: &str,
        parent: &str,
        err: AppError,
    ) -> AppResult<()> {
        let root_blocked = parent == self.cfg.parent_page_id
            && matches!(
                err.code.as_str(),
                "notion_archived" | "notion_restore_failed" | "notion_target_locked"
            );
        if root_blocked {
            return Err(target_locked_error(&self.cfg));
        }
        self.fail(id, title, err.message);
        Ok(())
    }
}

/// Creates a child page, healing a parent that was trashed after its own check
/// (a user can empty the Notion trash while a sync is running).
async fn create_page_healing(
    client: &NotionClient,
    parent_page_id: &str,
    title: &str,
) -> AppResult<String> {
    match create_page(client, parent_page_id, title).await {
        Ok(id) => Ok(id),
        Err(err) if err.code == "notion_archived" => {
            match client.heal_page_chain(parent_page_id).await? {
                notion::HealOutcome::Healthy | notion::HealOutcome::Restored => {
                    create_page(client, parent_page_id, title).await
                }
                notion::HealOutcome::Unrecoverable(_) => Err(err),
            }
        }
        Err(err) => Err(err),
    }
}

/// Every node below `folder_id` (excluding the folder itself).
fn subtree_ids(ws: &Workspace, folder_id: &str) -> HashSet<String> {
    let mut out = HashSet::new();
    let mut queue = vec![folder_id.to_string()];
    while let Some(id) = queue.pop() {
        for node in &ws.nodes {
            if node.parent_id.as_deref() == Some(id.as_str()) && out.insert(node.id.clone()) {
                queue.push(node.id.clone());
            }
        }
    }
    out
}

async fn create_folder_page<R: Runtime>(
    ctx: &mut Ctx<'_, R>,
    folder: &Node,
    notion_parent: &str,
) -> AppResult<Option<String>> {
    // A stale mapping must never make a later run skip the replacement. Pages
    // below a re-created folder live in the dead tree, so their mappings are
    // dropped too and the whole subtree is rebuilt from local.
    ctx.cfg.folders.remove(&folder.id);
    for id in subtree_ids(&ctx.ws, &folder.id) {
        ctx.cfg.pages.remove(&id);
        ctx.cfg.folders.remove(&id);
    }
    let page_id = match create_page_healing(ctx.client, notion_parent, &folder.name).await {
        Ok(id) => id,
        Err(err) => {
            ctx.fail_creation(&folder.id, &folder.name, notion_parent, err)?;
            return Ok(None);
        }
    };
    ctx.cfg.folders.insert(
        folder.id.clone(),
        FolderLink {
            page_id: page_id.clone(),
            parent_page_id: notion_parent.to_string(),
            title: folder.name.clone(),
            in_trash: false,
        },
    );
    ctx.stats.folders_created += 1;
    Ok(Some(page_id))
}

async fn sync_folder<R: Runtime>(
    ctx: &mut Ctx<'_, R>,
    folder: &Node,
    notion_parent: &str,
) -> AppResult<Option<String>> {
    let existing = ctx.cfg.folders.get(&folder.id).cloned();
    let remote = match &existing {
        Some(link) => match remote_page_state_deep(ctx.client, &link.page_id).await {
            Ok(state) => state,
            Err(err) => {
                ctx.fail(&folder.id, &folder.name, err.message);
                return Ok(None);
            }
        },
        None => RemotePage::Missing,
    };
    let plan = plan_folder(
        existing.as_ref(),
        remote,
        &folder.name,
        notion_parent,
        ctx.force,
    );

    if plan.create {
        return create_folder_page(ctx, folder, notion_parent).await;
    }

    let mut link = existing.expect("non-create folder plan has a link");
    let page_id = link.page_id.clone();

    if plan.restore {
        match ctx.client.heal_page_chain(&page_id).await {
            Ok(notion::HealOutcome::Healthy | notion::HealOutcome::Restored) => {
                link.in_trash = false;
                ctx.stats.folders_restored += 1;
            }
            Ok(notion::HealOutcome::Unrecoverable(_)) => {
                // The old page cannot be brought back; recreate the folder so
                // its subtree still mirrors locally.
                return create_folder_page(ctx, folder, notion_parent).await;
            }
            Err(err) => {
                ctx.fail(&folder.id, &folder.name, err.message);
                return Ok(None);
            }
        }
    }

    let mut rebuild = false;
    if plan.rename {
        match rename_page(ctx.client, &page_id, &folder.name).await {
            Ok(()) => link.title = folder.name.clone(),
            Err(err) if err.code == "notion_archived" => rebuild = true,
            Err(err) => ctx.fail(&folder.id, &folder.name, err.message),
        }
    }
    if !rebuild && plan.move_page {
        match ctx.client.move_page(&page_id, notion_parent).await {
            Ok(_) => link.parent_page_id = notion_parent.to_string(),
            Err(err) if err.code == "notion_archived" => rebuild = true,
            Err(err) => ctx.fail(&folder.id, &folder.name, err.message),
        }
    }
    if rebuild {
        // The page is inside an unusable tree: rebuild the folder and every
        // mapped descendant from local instead of trying to patch it.
        return create_folder_page(ctx, folder, notion_parent).await;
    }

    // Legacy folder mappings were just a page id. Establish the title/parent
    // baseline once so later local changes can be detected without a remote read.
    if link.title.is_empty() {
        link.title = folder.name.clone();
    }
    if link.parent_page_id.is_empty() {
        link.parent_page_id = notion_parent.to_string();
    }
    // The page was either already active or was just restored/re-created.
    link.in_trash = false;
    ctx.cfg.folders.insert(folder.id.clone(), link);
    Ok(Some(page_id))
}

async fn prepare_blocks<R: Runtime>(
    ctx: &mut Ctx<'_, R>,
    content: &Value,
) -> (Vec<BlockNode>, bool) {
    let mut blocks = notion_blocks::convert_doc(content);
    let mut refs = Vec::new();
    collect_asset_refs(&blocks, &mut refs);
    ctx.uploads.upload_all(ctx.client, ctx.paths, &refs).await;
    apply_asset_results(&mut blocks, &ctx.uploads);
    let complete = refs
        .iter()
        .all(|r| matches!(ctx.uploads.done.get(r), Some(Some(_))));
    (blocks, complete)
}

async fn create_doc_page<R: Runtime>(
    ctx: &mut Ctx<'_, R>,
    node: &Node,
    title: &str,
    notion_parent: &str,
    content: &Value,
    local_hash: &str,
    doc_updated_at: u64,
) -> AppResult<()> {
    // Drop a stale or incomplete mapping before creating its replacement.
    ctx.cfg.pages.remove(&node.id);
    let (blocks, complete) = prepare_blocks(ctx, content).await;
    let page_id = match create_page_healing(ctx.client, notion_parent, title).await {
        Ok(id) => id,
        Err(err) => {
            ctx.fail_creation(&node.id, title, notion_parent, err)?;
            return Ok(());
        }
    };
    if let Err(err) = append_tree(ctx.client, &page_id, &blocks).await {
        ctx.cfg.pages.insert(
            node.id.clone(),
            PageLink {
                page_id,
                parent_page_id: notion_parent.to_string(),
                title: title.to_string(),
                doc_updated_at: 0,
                synced_at: now_ms(),
                ok: false,
                local_hash: String::new(),
                in_trash: false,
            },
        );
        ctx.fail(&node.id, title, err.message);
        return Ok(());
    }
    ctx.cfg.pages.insert(
        node.id.clone(),
        PageLink {
            page_id,
            parent_page_id: notion_parent.to_string(),
            title: title.to_string(),
            doc_updated_at,
            synced_at: now_ms(),
            ok: complete,
            local_hash: local_hash.to_string(),
            in_trash: false,
        },
    );
    ctx.stats.pages_created += 1;
    Ok(())
}

async fn sync_doc<R: Runtime>(
    ctx: &mut Ctx<'_, R>,
    node: &Node,
    notion_parent: &str,
) -> AppResult<()> {
    let title = node.name.clone();
    let file = match ctx.paths.doc_file(&node.id) {
        Ok(file) => file,
        Err(err) => {
            ctx.fail(&node.id, &title, err.message);
            return Ok(());
        }
    };
    let doc = match read_json::<DocFile>(&file).await {
        Ok(doc) => doc,
        Err(err) => {
            ctx.fail(&node.id, &title, err.message);
            return Ok(());
        }
    };
    let effective_title = if title.trim().is_empty() {
        doc.title.clone()
    } else {
        title
    };
    let local_hash = content_hash(&doc.content);
    let existing = ctx.cfg.pages.get(&node.id).cloned();
    let remote = match &existing {
        Some(link) => match remote_page_state(ctx.client, &link.page_id).await {
            Ok(state) => state,
            Err(err) => {
                ctx.fail(&node.id, &effective_title, err.message);
                return Ok(());
            }
        },
        None => RemotePage::Missing,
    };
    let plan = plan_doc(
        existing.as_ref(),
        remote,
        &effective_title,
        notion_parent,
        &local_hash,
        doc.updated_at,
        ctx.force,
    );

    if plan.create {
        return create_doc_page(
            ctx,
            node,
            &effective_title,
            notion_parent,
            &doc.content,
            &local_hash,
            doc.updated_at,
        )
        .await;
    }

    let mut link = existing.expect("non-create document plan has a link");
    let page_id = link.page_id.clone();
    let mut changed = false;
    let mut restored = false;

    // A page sitting in the Notion trash is restored in place so its URL and
    // children survive; only an unrestorable page is replaced.
    if plan.restore {
        match ctx.client.heal_page_chain(&page_id).await {
            Ok(notion::HealOutcome::Healthy | notion::HealOutcome::Restored) => {
                link.in_trash = false;
                restored = true;
            }
            Ok(notion::HealOutcome::Unrecoverable(_)) => {
                return create_doc_page(
                    ctx,
                    node,
                    &effective_title,
                    notion_parent,
                    &doc.content,
                    &local_hash,
                    doc.updated_at,
                )
                .await;
            }
            Err(err) => {
                ctx.fail(&node.id, &effective_title, err.message);
                return Ok(());
            }
        }
    }

    let mut rebuild = false;
    if plan.rename {
        match rename_page(ctx.client, &page_id, &effective_title).await {
            Ok(()) => {
                link.title = effective_title.clone();
                changed = true;
            }
            Err(err) if err.code == "notion_archived" => rebuild = true,
            Err(err) => ctx.fail(&node.id, &effective_title, err.message),
        }
    }

    if !rebuild && plan.move_page {
        match ctx.client.move_page(&page_id, notion_parent).await {
            Ok(_) => {
                link.parent_page_id = notion_parent.to_string();
                changed = true;
            }
            Err(err) if err.code == "notion_archived" => rebuild = true,
            Err(err) => ctx.fail(&node.id, &effective_title, err.message),
        }
    }

    if !rebuild && plan.rewrite_body {
        let (blocks, complete) = prepare_blocks(ctx, &doc.content).await;
        if !complete {
            link.ok = false;
            ctx.cfg.pages.insert(node.id.clone(), link);
            ctx.fail(
                &node.id,
                &effective_title,
                "图片上传失败，已保留远端正文，下次同步重试",
            );
            return Ok(());
        }
        let outcome = async {
            clear_children(ctx.client, &page_id).await?;
            append_tree(ctx.client, &page_id, &blocks).await
        }
        .await;
        match outcome {
            Ok(()) => {
                link.local_hash = local_hash.clone();
                link.doc_updated_at = doc.updated_at;
                link.ok = true;
                link.in_trash = false;
                changed = true;
            }
            Err(err) if err.code == "notion_archived" => rebuild = true,
            Err(err) => {
                link.ok = false;
                ctx.fail(&node.id, &effective_title, err.message);
            }
        }
    } else if !rebuild && plan.baseline {
        // No remote write: establish the fingerprint needed by future runs.
        link.local_hash = local_hash.clone();
        link.doc_updated_at = doc.updated_at;
    }

    if rebuild {
        // The page is inside an unusable tree: replace it with a fresh page
        // under the verified local parent instead of patching it further.
        return create_doc_page(
            ctx,
            node,
            &effective_title,
            notion_parent,
            &doc.content,
            &local_hash,
            doc.updated_at,
        )
        .await;
    }

    // Backfill caches added after the original one-way sync shipped. Empty
    // values mean "unknown", so they must not trigger a rename or move.
    if link.title.is_empty() {
        link.title = effective_title.clone();
    }
    if link.parent_page_id.is_empty() {
        link.parent_page_id = notion_parent.to_string();
    }

    if changed {
        link.synced_at = now_ms();
        ctx.stats.pages_updated += 1;
    } else if restored {
        link.synced_at = now_ms();
        ctx.stats.pages_restored += 1;
    } else {
        ctx.stats.pages_verified += 1;
    }
    // The page was either already active or was just restored/re-created.
    link.in_trash = false;
    ctx.cfg.pages.insert(node.id.clone(), link);
    Ok(())
}

async fn sync_tree<R: Runtime>(ctx: &mut Ctx<'_, R>) -> AppResult<()> {
    let mut queue: Vec<(String, Option<String>)> = vec![(ctx.cfg.parent_page_id.clone(), None)];
    let mut seen_folders: HashSet<String> = HashSet::new();

    while let Some((notion_parent, ws_parent)) = queue.pop() {
        for node in ordered_children(&ctx.ws, ws_parent.as_deref()) {
            match node.kind {
                NodeKind::Folder => {
                    if seen_folders.insert(node.id.clone()) {
                        if let Some(page_id) = sync_folder(ctx, &node, &notion_parent).await? {
                            queue.push((page_id, Some(node.id.clone())));
                        }
                    }
                    ctx.tick("folders", &node.name);
                }
                NodeKind::Doc => {
                    sync_doc(ctx, &node, &notion_parent).await?;
                    ctx.tick("docs", &node.name);
                }
            }
        }

        if ws_parent.is_none() {
            // `ordered_children` deliberately omits built-in system folders.
            // 已归档 always mirrors into its own folder page; 回收站 is never
            // queued, so none of its descendants are touched here (the cleanup
            // pass trashes their mapped pages instead).
            if let Some(completed) = ctx
                .ws
                .nodes
                .iter()
                .find(|node| node.id == COMPLETED_ID)
                .cloned()
            {
                if seen_folders.insert(completed.id.clone()) {
                    if let Some(page_id) = sync_folder(ctx, &completed, &notion_parent).await? {
                        queue.push((page_id, Some(completed.id.clone())));
                    }
                }
                ctx.tick("folders", &completed.name);
            }
        }
    }
    Ok(())
}

/// Moves pages of deleted or trashed local nodes to the Notion trash.
///
/// Nodes that still exist in 回收站 keep their mapping (flagged `in_trash`) so
/// restoring them later reuses the same Notion page. Purged nodes lose theirs.
/// Notion has no permanent-delete endpoint, so "delete" always means "move to
/// the Notion trash".
async fn cleanup_removed<R: Runtime>(
    ctx: &mut Ctx<'_, R>,
    scope: &HashSet<String>,
) -> AppResult<()> {
    let docs: Vec<(String, PageLink)> = ctx
        .cfg
        .pages
        .iter()
        .filter(|(id, _)| !scope.contains(id.as_str()))
        .map(|(id, link)| (id.clone(), link.clone()))
        .collect();
    for (id, mut link) in docs {
        if page_is_sync_root(ctx, &link.page_id) {
            // The configured target is tracked by parentPageId, not by this
            // mapping. Never trash it; drop the stale mapping instead.
            ctx.fail(
                &id,
                &link.title,
                "这个页面是 Notion 同步目标，不能删除。请在设置里重新选择同步页面。",
            );
            ctx.cfg.pages.remove(&id);
            continue;
        }
        let node = ctx.ws.nodes.iter().find(|node| node.id == id);
        let Some(node) = node else {
            // Permanently deleted: archive the page and forget the mapping.
            // The call is made even when `in_trash` is set: the user may have
            // restored the page by hand in Notion, and the local tree wins.
            emit(ctx.app, "cleanup", ctx.done, ctx.total, &link.title);
            if let Err(err) = ctx.client.set_page_trashed(&link.page_id, true).await {
                ctx.fail(&id, &link.title, err.message);
                continue;
            }
            if !link.in_trash {
                ctx.stats.pages_trashed += 1;
            }
            ctx.cfg.pages.remove(&id);
            continue;
        };
        let title = if node.name.trim().is_empty() {
            link.title.clone()
        } else {
            node.name.clone()
        };
        if !workspace::in_trash(&ctx.ws.nodes, &node.id) {
            // Outside the scope for an unexpected reason: never archive blindly.
            continue;
        }
        if link.in_trash {
            // Already trashed by a previous run, but its page may have been
            // restored by hand in Notion; the local trash still wins.
            match remote_page_state(ctx.client, &link.page_id).await {
                Ok(RemotePage::Active) => {
                    emit(ctx.app, "cleanup", ctx.done, ctx.total, &title);
                    if let Err(err) = ctx.client.set_page_trashed(&link.page_id, true).await {
                        ctx.fail(&id, &title, err.message);
                    } else {
                        ctx.stats.pages_trashed += 1;
                    }
                }
                Ok(_) => {}
                Err(err) => ctx.fail(&id, &title, err.message),
            }
            continue;
        }
        emit(ctx.app, "cleanup", ctx.done, ctx.total, &title);
        match ctx.client.set_page_trashed(&link.page_id, true).await {
            Ok(()) => {
                link.in_trash = true;
                link.synced_at = now_ms();
                ctx.cfg.pages.insert(id, link);
                ctx.stats.pages_trashed += 1;
            }
            Err(err) => ctx.fail(&id, &title, err.message),
        }
    }

    let folders: Vec<(String, FolderLink)> = ctx
        .cfg
        .folders
        .iter()
        .filter(|(id, _)| !scope.contains(id.as_str()))
        .map(|(id, link)| (id.clone(), link.clone()))
        .collect();
    for (id, mut link) in folders {
        if page_is_sync_root(ctx, &link.page_id) {
            ctx.fail(
                &id,
                &link.title,
                "这个页面是 Notion 同步目标，不能删除。请在设置里重新选择同步页面。",
            );
            ctx.cfg.folders.remove(&id);
            continue;
        }
        let node = ctx.ws.nodes.iter().find(|node| node.id == id);
        let Some(node) = node else {
            emit(ctx.app, "cleanup", ctx.done, ctx.total, &link.title);
            if let Err(err) = ctx.client.set_page_trashed(&link.page_id, true).await {
                ctx.fail(&id, &link.title, err.message);
                continue;
            }
            if !link.in_trash {
                ctx.stats.folders_trashed += 1;
            }
            ctx.cfg.folders.remove(&id);
            continue;
        };
        let title = if node.name.trim().is_empty() {
            link.title.clone()
        } else {
            node.name.clone()
        };
        if !workspace::in_trash(&ctx.ws.nodes, &node.id) {
            continue;
        }
        if link.in_trash {
            match remote_page_state(ctx.client, &link.page_id).await {
                Ok(RemotePage::Active) => {
                    emit(ctx.app, "cleanup", ctx.done, ctx.total, &title);
                    if let Err(err) = ctx.client.set_page_trashed(&link.page_id, true).await {
                        ctx.fail(&id, &title, err.message);
                    } else {
                        ctx.stats.folders_trashed += 1;
                    }
                }
                Ok(_) => {}
                Err(err) => ctx.fail(&id, &title, err.message),
            }
            continue;
        }
        emit(ctx.app, "cleanup", ctx.done, ctx.total, &title);
        match ctx.client.set_page_trashed(&link.page_id, true).await {
            Ok(()) => {
                link.in_trash = true;
                ctx.cfg.folders.insert(id, link);
                ctx.stats.folders_trashed += 1;
            }
            Err(err) => ctx.fail(&id, &title, err.message),
        }
    }
    Ok(())
}

fn normalize_page_id(id: &str) -> String {
    id.chars()
        .filter(|c| *c != '-')
        .collect::<String>()
        .to_ascii_lowercase()
}

fn page_is_sync_root<R: Runtime>(ctx: &Ctx<'_, R>, page_id: &str) -> bool {
    !ctx.cfg.parent_page_id.is_empty()
        && normalize_page_id(&ctx.cfg.parent_page_id) == normalize_page_id(page_id)
}

// ------------------------------------------------------------------- entry

fn validate(cfg: &notion::NotionConfig) -> AppResult<()> {
    if cfg.token().is_none() {
        return Err(AppError::new(
            "notion_no_token",
            "Notion is not connected: paste an integration token first",
        ));
    }
    if cfg.parent_page_id.is_empty() {
        return Err(AppError::new(
            "notion_no_parent",
            "No sync target yet: paste a Notion page link and press “Check page”",
        ));
    }
    Ok(())
}

// Bind approval to the exact workspace, destination and affected remote pages.
fn cleanup_confirmation(
    cfg: &notion::NotionConfig,
    scope: &HashSet<String>,
) -> Option<(usize, String)> {
    let mut pages: Vec<_> = cfg
        .pages
        .iter()
        .map(|(id, p)| (id, &p.page_id, p.in_trash))
        .chain(
            cfg.folders
                .iter()
                .map(|(id, p)| (id, &p.page_id, p.in_trash)),
        )
        .filter(|(id, _, trashed)| !trashed && !scope.contains(*id))
        .map(|(_, page, _)| page)
        .collect();
    if pages.len() < 10 {
        return None;
    }
    pages.sort_unstable();
    Some((
        pages.len(),
        content_hash(&json!([cfg.source_id, cfg.parent_page_id, pages])),
    ))
}

async fn build_ctx<'a, R: Runtime>(
    app: &'a AppHandle<R>,
    client: &'a NotionClient,
    paths: &'a Paths,
    force: bool,
) -> AppResult<Ctx<'a, R>> {
    let cfg = notion::snapshot(app);
    validate(&cfg)?;
    let expected_parent_page_id = cfg.parent_page_id.clone();
    let ws = workspace::load(paths).await?;
    validate_source(&cfg, &ws)?;
    let total = scope_nodes(&ws).len();
    Ok(Ctx {
        app,
        client,
        paths,
        ws,
        cfg,
        expected_parent_page_id,
        stats: SyncStats::default(),
        uploads: ImageUploads::new(),
        force,
        done: 0,
        total,
    })
}

fn validate_source(cfg: &notion::NotionConfig, ws: &Workspace) -> AppResult<()> {
    if cfg.source_id.is_empty() || cfg.source_id != ws.workspace_id {
        return Err(AppError::new(
            "notion_workspace_changed",
            "同步已暂停。请确认当前工作区正确，再在设置中重新检查 Notion 目标页面。",
        ));
    }
    Ok(())
}

#[tauri::command]
pub async fn notion_sync_docs<R: Runtime>(
    app: AppHandle<R>,
    force: Option<bool>,
    confirmation: Option<String>,
) -> AppResult<SyncStats> {
    let _running = acquire_sync()?;
    let client = NotionClient::from_app(&app)?;
    let paths = Paths::new(workspace_root(&app)?);
    paths.ensure_dirs().await?;
    let mut ctx = build_ctx(&app, &client, &paths, force.unwrap_or(false)).await?;
    let scope: HashSet<String> = scope_nodes(&ctx.ws).into_iter().map(|n| n.id).collect();
    if let Some((count, key)) = cleanup_confirmation(&ctx.cfg, &scope) {
        if confirmation.as_deref() != Some(key.as_str()) {
            return Err(AppError::new(
                &format!("notion_cleanup:{key}"),
                format!("本次同步将把 {count} 个 Notion 页面移入回收站，请核对工作区后确认。"),
            ));
        }
    }
    match prepare_sync_root(&mut ctx).await? {
        RootOutcome::Existing => {}
        RootOutcome::Restored => ctx.stats.root_restored = true,
        RootOutcome::Recreated => {
            ctx.stats.root_recreated = true;
            ctx.stats.root_title = ctx.cfg.parent_page_title.clone();
        }
    }
    emit(&app, "folders", 0, ctx.total, "");
    let outcome = async {
        sync_tree(&mut ctx).await?;
        cleanup_removed(&mut ctx, &scope).await
    }
    .await;
    // Keep successful mappings even when a later write discovers a blocked
    // target, so retrying after recovery does not duplicate earlier pages.
    let stats = finish(ctx).await?;
    outcome?;
    Ok(stats)
}

/// Persists the page mapping and builds final statistics.
async fn finish<R: Runtime>(mut ctx: Ctx<'_, R>) -> AppResult<SyncStats> {
    let now = now_ms();
    let stored_sync_at = notion::update(ctx.app, |latest| {
        let merged = notion::merge_sync_result(latest, &ctx.cfg, &ctx.expected_parent_page_id, now);
        Ok(if merged { now } else { latest.last_sync_at })
    })
    .await?;

    let mut stats = std::mem::take(&mut ctx.stats);
    stats.last_sync_at = stored_sync_at;
    stats.parent_url = notion::page_url(&ctx.cfg.parent_page_id);
    stats.images_uploaded = ctx.uploads.uploaded;
    stats.images_failed = ctx.uploads.failed;
    emit(
        ctx.app,
        "done",
        stats.folders_created
            + stats.pages_created
            + stats.pages_updated
            + stats.pages_restored
            + stats.pages_verified
            + stats.pages_trashed
            + stats.folders_restored
            + stats.folders_trashed,
        ctx.total,
        "",
    );
    Ok(stats)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_and_unrelated_workspaces_cannot_sync() {
        let ws = Workspace::default();
        let mut cfg = notion::NotionConfig::default();
        assert!(validate_source(&cfg, &ws).is_err());
        cfg.source_id = ws.workspace_id.clone();
        assert!(validate_source(&cfg, &ws).is_ok());
        assert!(validate_source(&cfg, &Workspace::default()).is_err());
    }

    #[test]
    fn cleanup_requires_the_same_pages_and_workspace() {
        let mut cfg = notion::NotionConfig::default();
        for i in 0..10 {
            cfg.pages.insert(
                i.to_string(),
                PageLink {
                    page_id: format!("page-{i}"),
                    ..Default::default()
                },
            );
        }
        let scope = HashSet::new();
        let first = cleanup_confirmation(&cfg, &scope).unwrap();
        assert_eq!(first.0, 10);
        cfg.source_id = "other".into();
        assert_ne!(cleanup_confirmation(&cfg, &scope).unwrap(), first);
        assert!(cleanup_confirmation(&cfg, &HashSet::from(["1".to_string()])).is_none());
    }

    #[tokio::test]
    async fn rejects_a_second_concurrent_sync() {
        let first = acquire_sync().expect("the first run takes the lock");
        let second = acquire_sync();
        assert_eq!(
            second.err().map(|error| error.code),
            Some("notion_sync_busy".to_string())
        );
        drop(first);
        assert!(acquire_sync().is_ok());
    }

    fn doc_link(title: &str, parent: &str, hash: &str) -> PageLink {
        PageLink {
            page_id: "page-1".to_string(),
            parent_page_id: parent.to_string(),
            title: title.to_string(),
            doc_updated_at: 10,
            synced_at: 10,
            ok: true,
            local_hash: hash.to_string(),
            in_trash: false,
        }
    }

    #[test]
    fn hashes_stable_and_sensitive() {
        let a = json!({ "type": "doc", "content": [{ "type": "text", "text": "a" }] });
        let b = json!({ "type": "doc", "content": [{ "type": "text", "text": "b" }] });
        assert_eq!(content_hash(&a), content_hash(&a.clone()));
        assert_ne!(content_hash(&a), content_hash(&b));
    }

    #[test]
    fn document_plans_cover_create_skip_and_each_change() {
        let link = doc_link("Title", "parent-a", "hash-a");

        assert_eq!(
            plan_doc(
                None,
                RemotePage::Missing,
                "Title",
                "parent-a",
                "hash-a",
                10,
                false
            ),
            DocPlan {
                create: true,
                ..DocPlan::default()
            }
        );
        assert_eq!(
            plan_doc(
                Some(&link),
                RemotePage::Active,
                "Title",
                "parent-a",
                "hash-a",
                10,
                false
            ),
            DocPlan::default()
        );
        assert_eq!(
            plan_doc(
                Some(&link),
                RemotePage::Active,
                "Title",
                "parent-a",
                "hash-b",
                20,
                false
            ),
            DocPlan {
                rewrite_body: true,
                ..DocPlan::default()
            }
        );
        assert_eq!(
            plan_doc(
                Some(&link),
                RemotePage::Active,
                "Renamed",
                "parent-a",
                "hash-a",
                10,
                false
            ),
            DocPlan {
                rename: true,
                ..DocPlan::default()
            }
        );
        assert_eq!(
            plan_doc(
                Some(&link),
                RemotePage::Active,
                "Title",
                "parent-b",
                "hash-a",
                10,
                false
            ),
            DocPlan {
                move_page: true,
                ..DocPlan::default()
            }
        );
        assert_eq!(
            plan_doc(
                Some(&link),
                RemotePage::Active,
                "Renamed",
                "parent-b",
                "hash-b",
                20,
                false
            ),
            DocPlan {
                rename: true,
                move_page: true,
                rewrite_body: true,
                ..DocPlan::default()
            }
        );
    }

    #[test]
    fn document_plan_restores_trashed_pages_in_place() {
        let link = doc_link("Title", "parent-a", "hash-a");
        assert_eq!(
            plan_doc(
                Some(&link),
                RemotePage::Trashed,
                "Title",
                "parent-a",
                "hash-a",
                10,
                false
            ),
            DocPlan {
                restore: true,
                ..DocPlan::default()
            }
        );
        // A restored page with local edits is restored *and* rewritten.
        assert_eq!(
            plan_doc(
                Some(&link),
                RemotePage::Trashed,
                "Title",
                "parent-a",
                "hash-b",
                20,
                false
            ),
            DocPlan {
                restore: true,
                rewrite_body: true,
                ..DocPlan::default()
            }
        );
    }

    #[test]
    fn document_plan_recreates_only_missing_pages_and_repairs_incomplete_ones() {
        let mut link = doc_link("Title", "parent-a", "hash-a");
        link.ok = false;
        // An incomplete write is repaired on the same page, not duplicated.
        assert_eq!(
            plan_doc(
                Some(&link),
                RemotePage::Active,
                "Title",
                "parent-a",
                "hash-a",
                10,
                false
            ),
            DocPlan {
                rewrite_body: true,
                ..DocPlan::default()
            }
        );
        assert!(
            plan_doc(
                Some(&link),
                RemotePage::Missing,
                "Title",
                "parent-a",
                "hash-a",
                10,
                false
            )
            .create
        );
    }

    #[test]
    fn document_plan_backfills_legacy_links() {
        let mut link = doc_link("", "", "");
        link.doc_updated_at = 10;
        assert_eq!(
            plan_doc(
                Some(&link),
                RemotePage::Active,
                "Title",
                "parent-a",
                "hash-a",
                10,
                false
            ),
            DocPlan {
                baseline: true,
                ..DocPlan::default()
            }
        );
        assert!(
            plan_doc(
                Some(&link),
                RemotePage::Active,
                "Title",
                "parent-a",
                "hash-a",
                11,
                false
            )
            .rewrite_body
        );
    }

    #[test]
    fn document_plan_force_rewrites_everything() {
        let link = doc_link("Title", "parent-a", "hash-a");
        assert_eq!(
            plan_doc(
                Some(&link),
                RemotePage::Active,
                "Title",
                "parent-a",
                "hash-a",
                10,
                true
            ),
            DocPlan {
                rename: true,
                move_page: true,
                rewrite_body: true,
                ..DocPlan::default()
            }
        );
    }

    fn workspace() -> Workspace {
        let mut completed = Node::new(
            COMPLETED_ID.to_string(),
            NodeKind::Folder,
            "Archived".to_string(),
            None,
            1,
        );
        completed.builtin = Some(crate::models::Builtin::Completed);
        let mut trash = Node::new(
            TRASH_ID.to_string(),
            NodeKind::Folder,
            "Trash".to_string(),
            None,
            2,
        );
        trash.builtin = Some(crate::models::Builtin::Trash);
        Workspace {
            workspace_id: uuid::Uuid::new_v4().to_string(),
            version: 1,
            rev: 0,
            updated_at: 0,
            nodes: vec![
                Node::new(
                    "d_active".to_string(),
                    NodeKind::Doc,
                    "Active".to_string(),
                    None,
                    0,
                ),
                completed,
                trash,
                Node::new(
                    "d_archived".to_string(),
                    NodeKind::Doc,
                    "Archived note".to_string(),
                    Some(COMPLETED_ID.to_string()),
                    0,
                ),
                Node::new(
                    "d_trashed".to_string(),
                    NodeKind::Doc,
                    "Trashed note".to_string(),
                    Some(TRASH_ID.to_string()),
                    0,
                ),
            ],
        }
    }

    fn nested_workspace() -> Workspace {
        Workspace {
            workspace_id: uuid::Uuid::new_v4().to_string(),
            version: 1,
            rev: 0,
            updated_at: 0,
            nodes: vec![
                Node::new("f_outer".into(), NodeKind::Folder, "Outer".into(), None, 0),
                Node::new(
                    "f_inner".into(),
                    NodeKind::Folder,
                    "Inner".into(),
                    Some("f_outer".into()),
                    0,
                ),
                Node::new(
                    "d_inner".into(),
                    NodeKind::Doc,
                    "Inner doc".into(),
                    Some("f_inner".into()),
                    0,
                ),
                Node::new("d_outside".into(), NodeKind::Doc, "Outside".into(), None, 0),
            ],
        }
    }

    #[test]
    fn scope_always_includes_archive_and_excludes_trash() {
        let ws = workspace();
        let ids: Vec<String> = scope_nodes(&ws).into_iter().map(|node| node.id).collect();
        assert!(ids.contains(&"d_active".to_string()));
        assert!(ids.contains(&COMPLETED_ID.to_string()));
        assert!(ids.contains(&"d_archived".to_string()));
        assert!(!ids.contains(&"d_trashed".to_string()));
        assert!(!ids.contains(&TRASH_ID.to_string()));
        // active note, archived folder, archived note
        assert_eq!(ids.len(), 3);
    }

    #[test]
    fn subtree_ids_walks_nested_folders_and_stops_at_the_boundary() {
        let ws = nested_workspace();
        let ids = subtree_ids(&ws, "f_outer");
        assert!(ids.contains("f_inner"));
        assert!(ids.contains("d_inner"));
        assert!(!ids.contains("d_outside"));
        assert!(!ids.contains("f_outer"));
    }

    #[test]
    fn root_recovery_uses_existing_restores_when_possible_and_rebuilds_otherwise() {
        assert_eq!(
            plan_root_recovery(RemotePage::Active, false),
            RootRecoveryPlan::UseExisting
        );
        assert_eq!(
            plan_root_recovery(RemotePage::Trashed, true),
            RootRecoveryPlan::Restore
        );
        assert_eq!(
            plan_root_recovery(RemotePage::Trashed, false),
            RootRecoveryPlan::Recreate
        );
        assert_eq!(
            plan_root_recovery(RemotePage::Missing, false),
            RootRecoveryPlan::Recreate
        );
    }

    #[test]
    fn recovery_parents_prefer_cached_then_live_then_workspace() {
        assert_eq!(
            recovery_parents(Some("cached"), Some("live")),
            vec![
                RecoveryParent::Page("cached".to_string()),
                RecoveryParent::Page("live".to_string()),
                RecoveryParent::Workspace,
            ]
        );
        assert_eq!(
            recovery_parents(Some("same"), Some("same")),
            vec![
                RecoveryParent::Page("same".to_string()),
                RecoveryParent::Workspace,
            ]
        );
        assert_eq!(
            recovery_parents(None, Some("live")),
            vec![
                RecoveryParent::Page("live".to_string()),
                RecoveryParent::Workspace,
            ]
        );
        assert_eq!(
            recovery_parents(None, None),
            vec![RecoveryParent::Workspace]
        );
    }

    #[test]
    fn folder_plans_cover_create_skip_rename_move_and_restore() {
        let link = FolderLink {
            page_id: "folder-page".to_string(),
            parent_page_id: "root".to_string(),
            title: "Folder".to_string(),
            in_trash: false,
        };
        assert!(plan_folder(None, RemotePage::Missing, "Folder", "root", false).create);
        assert_eq!(
            plan_folder(Some(&link), RemotePage::Active, "Folder", "root", false),
            FolderPlan::default()
        );
        assert_eq!(
            plan_folder(Some(&link), RemotePage::Trashed, "Folder", "root", false),
            FolderPlan {
                restore: true,
                ..FolderPlan::default()
            }
        );
        assert_eq!(
            plan_folder(Some(&link), RemotePage::Active, "Renamed", "root", false),
            FolderPlan {
                rename: true,
                ..FolderPlan::default()
            }
        );
        assert_eq!(
            plan_folder(Some(&link), RemotePage::Active, "Folder", "other", false),
            FolderPlan {
                move_page: true,
                ..FolderPlan::default()
            }
        );
    }

    #[test]
    fn folder_plan_force_renames_and_moves() {
        let link = FolderLink {
            page_id: "folder-page".to_string(),
            parent_page_id: "root".to_string(),
            title: "Folder".to_string(),
            in_trash: false,
        };
        assert_eq!(
            plan_folder(Some(&link), RemotePage::Active, "Folder", "root", true),
            FolderPlan {
                rename: true,
                move_page: true,
                ..FolderPlan::default()
            }
        );
    }

    fn table_doc(rows: usize) -> Value {
        let content: Vec<Value> = (0..rows)
            .map(|index| {
                json!({
                    "type": "tableRow",
                    "content": [
                        {
                            "type": "tableCell",
                            "content": [{
                                "type": "paragraph",
                                "content": [{ "type": "text", "text": format!("r{index}") }],
                            }],
                        },
                        {
                            "type": "tableCell",
                            "content": [{
                                "type": "paragraph",
                                "content": [{ "type": "text", "text": "x" }],
                            }],
                        },
                    ],
                })
            })
            .collect();
        json!({
            "type": "doc",
            "content": [{ "type": "table", "content": content }],
        })
    }

    #[test]
    fn table_requests_embed_rows_in_the_table_payload() {
        let blocks = notion_blocks::convert_doc(&table_doc(2));
        let value = request_block(&blocks[0]);
        assert_eq!(value["type"], "table");
        assert!(value.get("children").is_none());
        let rows = value["table"]["children"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        for row in rows {
            assert_eq!(row["type"], "table_row");
            assert_eq!(row["table_row"]["cells"].as_array().unwrap().len(), 2);
        }
    }

    #[test]
    fn large_tables_inline_the_request_limit_and_leave_the_rest() {
        let blocks = notion_blocks::convert_doc(&table_doc(120));
        let table = &blocks[0];
        assert_eq!(table.children.len(), 120);
        assert_eq!(inline_child_count(table), TABLE_ROWS_INLINE);
        assert_eq!(request_cost(table), MAX_BLOCKS);
        let value = request_block(table);
        assert_eq!(
            value["table"]["children"].as_array().unwrap().len(),
            TABLE_ROWS_INLINE
        );
        assert_eq!(table.children.len() - inline_child_count(table), 21);
    }

    #[test]
    fn chunk_ranges_stay_inside_the_block_limit() {
        let mut level = notion_blocks::convert_doc(&table_doc(120));
        for _ in 0..10 {
            level.push(BlockNode {
                block: json!({
                    "object": "block",
                    "type": "paragraph",
                    "paragraph": { "rich_text": [] },
                }),
                children: Vec::new(),
            });
        }
        let ranges = chunk_ranges(&level, MAX_BLOCKS);
        let costs: Vec<usize> = ranges
            .iter()
            .map(|range| level[range.clone()].iter().map(request_cost).sum())
            .collect();
        assert_eq!(costs, vec![MAX_BLOCKS, 10]);
        assert!(costs.iter().all(|cost| *cost <= MAX_BLOCKS));
    }
}
