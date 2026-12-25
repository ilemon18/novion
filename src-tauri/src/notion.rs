//! Notion integration.
//!
//! Everything here runs in Rust on purpose: the webview never talks to the
//! network, and the integration token never leaves this process except in the
//! `Authorization` header. The token and the doc → page mapping live in
//! `<app config>/notion.json` with `0600` permissions.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, Runtime};

use crate::atomic::write_json_atomic;
use crate::error::{AppError, AppResult};

pub const NOTION_VERSION: &str = "2022-06-28";
/// The page-move endpoint was introduced after the integration API version
/// used by every other request. Keep the override local to `move_page`.
pub const NOTION_MOVE_VERSION: &str = "2026-03-11";
const API_BASE: &str = "https://api.notion.com/v1";
const USER_AGENT: &str = concat!("Novion/", env!("CARGO_PKG_VERSION"));
/// Notion allows ~3 requests per second on average; stay a little below it.
const MIN_GAP: Duration = Duration::from_millis(360);
const MAX_ATTEMPTS: u32 = 4;
const AUTO_SYNC_INTERVALS: [u64; 3] = [1, 7, 30];

// --------------------------------------------------------------------- state

/// One synced document: the Notion page it became and the revision it holds.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PageLink {
    pub page_id: String,
    /// Notion page that currently contains this page. Empty on links created
    /// before parent caching existed; the first sync backfills it without
    /// moving the page.
    pub parent_page_id: String,
    pub title: String,
    /// document `updatedAt` at the moment the page content was written
    pub doc_updated_at: u64,
    pub synced_at: u64,
    /// false while the page exists but its body was never fully written
    pub ok: bool,
    /// Hash of the local body at the last successful push. Empty on links
    /// created before incremental sync existed; the next sync fills it in
    /// without touching the remote body unless the local document is newer.
    #[serde(default)]
    pub local_hash: String,
    /// true after the page was moved to the Notion trash because the local
    /// node went to 回收站. Kept so a later restore can reuse the same page
    /// instead of creating a duplicate.
    #[serde(default)]
    pub in_trash: bool,
}

/// One synced folder. The parent and title are cached so a run can tell a
/// local rename or move from an unchanged page without reading remote content.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FolderLink {
    pub page_id: String,
    pub parent_page_id: String,
    pub title: String,
    /// see [`PageLink::in_trash`]
    #[serde(default)]
    pub in_trash: bool,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum FolderLinkCompat {
    Legacy(String),
    Current(FolderLink),
}

fn deserialize_folders<'de, D>(deserializer: D) -> Result<HashMap<String, FolderLink>, D::Error>
where
    D: Deserializer<'de>,
{
    let stored = HashMap::<String, FolderLinkCompat>::deserialize(deserializer)?;
    Ok(stored
        .into_iter()
        .map(|(folder_id, value)| {
            let link = match value {
                FolderLinkCompat::Legacy(page_id) => FolderLink {
                    page_id,
                    ..FolderLink::default()
                },
                FolderLinkCompat::Current(link) => link,
            };
            (folder_id, link)
        })
        .collect())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NotionConfig {
    pub source_id: String,
    pub version: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    pub workspace_name: String,
    pub bot_name: String,
    pub parent_page_id: String,
    pub parent_page_title: String,
    /// Parent page of the sync target, captured when the target is chosen.
    /// Kept so a target that was permanently deleted can be re-created in the
    /// same place instead of falling back to the workspace root.
    #[serde(default)]
    pub parent_page_parent_id: String,
    /// Novion doc id → Notion page
    pub pages: HashMap<String, PageLink>,
    /// Novion folder id → synced Notion folder page
    #[serde(default, deserialize_with = "deserialize_folders")]
    pub folders: HashMap<String, FolderLink>,
    pub last_sync_at: u64,
    /// opt-in periodic incremental synchronization while Novion is open
    pub auto_sync: bool,
    /// one of [`AUTO_SYNC_INTERVALS`]; retained while `auto_sync` is off
    pub auto_sync_interval_days: u64,
}

impl Default for NotionConfig {
    fn default() -> Self {
        Self {
            source_id: String::new(),
            version: 1,
            token: None,
            workspace_name: String::new(),
            bot_name: String::new(),
            parent_page_id: String::new(),
            parent_page_title: String::new(),
            parent_page_parent_id: String::new(),
            pages: HashMap::new(),
            folders: HashMap::new(),
            last_sync_at: 0,
            auto_sync: false,
            auto_sync_interval_days: 1,
        }
    }
}

impl NotionConfig {
    pub fn token(&self) -> Option<&str> {
        self.token
            .as_deref()
            .map(str::trim)
            .filter(|t| !t.is_empty())
    }
}

pub fn is_valid_auto_sync_interval(days: u64) -> bool {
    AUTO_SYNC_INTERVALS.contains(&days)
}

fn configure_auto_sync(cfg: &mut NotionConfig, enabled: bool, interval_days: u64) -> AppResult<()> {
    if !is_valid_auto_sync_interval(interval_days) {
        return Err(AppError::new(
            "notion_invalid_auto_sync_interval",
            "自动同步间隔只能是 1 天、7 天或 30 天",
        ));
    }
    if enabled && cfg.token().is_none() {
        return Err(AppError::new(
            "notion_no_token",
            "还没有连接 Notion：请先验证并保存 Integration Token",
        ));
    }
    if enabled && cfg.parent_page_id.is_empty() {
        return Err(AppError::new(
            "notion_no_parent",
            "请先选择一个 Notion 页面作为同步目标",
        ));
    }
    cfg.auto_sync = enabled;
    cfg.auto_sync_interval_days = interval_days;
    Ok(())
}

/// Merge the parts of a completed sync run back into the latest config.
///
/// A sync can run for several minutes, during which the user may change the
/// automatic-sync preference. Only the mapping and sync timestamp belong to
/// the run. If the connection or target changed meanwhile, discard the run's
/// mappings instead of resurrecting stale state.
pub fn merge_sync_result(
    latest: &mut NotionConfig,
    run: &NotionConfig,
    expected_parent_page_id: &str,
    now: u64,
) -> bool {
    if latest.source_id != run.source_id
        || latest.token() != run.token()
        || latest.parent_page_id != expected_parent_page_id
    {
        return false;
    }
    latest.pages = run.pages.clone();
    latest.folders = run.folders.clone();
    latest.parent_page_id = run.parent_page_id.clone();
    latest.parent_page_title = run.parent_page_title.clone();
    latest.parent_page_parent_id = run.parent_page_parent_id.clone();
    latest.last_sync_at = now;
    true
}

/// Cached view of `notion.json` so commands do not hit the disk on every call.
pub struct NotionState(pub Mutex<NotionConfig>);

/// Config writes happen in a few places: connect, target selection, preference
/// changes, and the end of a potentially long sync. Serialize the read/modify/
/// write sections so a stale snapshot cannot overwrite a newer preference.
static CONFIG_WRITE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub fn config_file<R: Runtime>(app: &AppHandle<R>) -> AppResult<PathBuf> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| AppError::new("no_config_dir", format!("无法获取配置目录：{e}")))?;
    Ok(dir.join("notion.json"))
}

/// Never fails: a broken file simply means "not connected yet".
pub fn load<R: Runtime>(app: &AppHandle<R>) -> NotionConfig {
    let Ok(file) = config_file(app) else {
        return NotionConfig::default();
    };
    let Ok(bytes) = std::fs::read(&file) else {
        return NotionConfig::default();
    };
    let mut cfg = serde_json::from_slice::<NotionConfig>(&bytes).unwrap_or_default();
    if !is_valid_auto_sync_interval(cfg.auto_sync_interval_days) {
        cfg.auto_sync_interval_days = 1;
    }
    cfg
}

/// Persists the config atomically and keeps the token file private.
///
/// The `0600` mode only exists on Unix; Windows inherits the ACL of the user's
/// profile directory, which already keeps the file out of other accounts.
pub async fn save<R: Runtime>(app: &AppHandle<R>, cfg: &NotionConfig) -> AppResult<()> {
    let file = config_file(app)?;
    write_json_atomic(&file, cfg).await?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // ignore failures: the file is already written, a stricter umask is
        // the only thing that could make this fail
        let _ = std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

/// Cheap copy of the cached config; callers never hold the lock across an await.
pub fn snapshot<R: Runtime>(app: &AppHandle<R>) -> NotionConfig {
    if let Some(state) = app.try_state::<NotionState>() {
        if let Ok(guard) = state.0.lock() {
            return guard.clone();
        }
    }
    load(app)
}

pub fn remember<R: Runtime>(app: &AppHandle<R>, cfg: &NotionConfig) {
    if let Some(state) = app.try_state::<NotionState>() {
        if let Ok(mut guard) = state.0.lock() {
            *guard = cfg.clone();
        }
    }
}

/// Atomically apply a mutation against the latest cached config, persist it,
/// and publish the result to the cache.
pub async fn update<R, T, F>(app: &AppHandle<R>, mutate: F) -> AppResult<T>
where
    R: Runtime,
    F: FnOnce(&mut NotionConfig) -> AppResult<T>,
{
    let _guard = CONFIG_WRITE_LOCK.lock().await;
    let mut cfg = snapshot(app);
    let value = mutate(&mut cfg)?;
    save(app, &cfg).await?;
    remember(app, &cfg);
    Ok(value)
}

// -------------------------------------------------------------------- client

/// Notion requires ~3 req/s; the slot is shared by every request of the app.
static LAST_REQUEST: Mutex<Option<Instant>> = Mutex::new(None);

async fn throttle() {
    let wait = {
        let mut guard = match LAST_REQUEST.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        let now = Instant::now();
        let wait = match *guard {
            Some(prev) => (prev + MIN_GAP).saturating_duration_since(now),
            None => Duration::ZERO,
        };
        *guard = Some(now + wait);
        wait
    };
    if !wait.is_zero() {
        tokio::time::sleep(wait).await;
    }
}

/// Result of healing a page and its accessible ancestors.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HealOutcome {
    /// The page and every accessible ancestor are usable.
    Healthy,
    /// At least one archived ancestor was restored.
    Restored,
    /// The trash cannot be healed from here (database/block parent, missing
    /// page, or the integration may not update the page).
    Unrecoverable(String),
}

pub struct NotionClient {
    http: reqwest::Client,
    token: String,
}

impl NotionClient {
    /// Client bound to the stored token.
    pub fn from_app<R: Runtime>(app: &AppHandle<R>) -> AppResult<Self> {
        let cfg = snapshot(app);
        let token = cfg.token().ok_or_else(|| {
            AppError::new(
                "notion_no_token",
                "还没有连接 Notion：请先填入 Integration Token 并点「验证并保存」",
            )
        })?;
        Self::with_token(token)
    }

    pub fn with_token(token: &str) -> AppResult<Self> {
        let http = reqwest::Client::builder()
            .user_agent(USER_AGENT)
            .timeout(Duration::from_secs(45))
            .build()
            .map_err(|e| AppError::new("notion_network", format!("初始化网络客户端失败：{e}")))?;
        Ok(Self {
            http,
            token: token.trim().to_string(),
        })
    }

    fn base_headers(&self, rb: reqwest::RequestBuilder, version: &str) -> reqwest::RequestBuilder {
        rb.header("Authorization", format!("Bearer {}", self.token))
            .header("Notion-Version", version)
            .header("Accept", "application/json")
    }

    async fn request(
        &self,
        method: reqwest::Method,
        url: String,
        body: Option<Value>,
    ) -> AppResult<Value> {
        self.request_with_version(method, url, body, NOTION_VERSION)
            .await
    }

    async fn request_with_version(
        &self,
        method: reqwest::Method,
        url: String,
        body: Option<Value>,
        version: &str,
    ) -> AppResult<Value> {
        let mut attempt: u32 = 0;
        loop {
            attempt += 1;
            throttle().await;
            let mut rb = self.base_headers(self.http.request(method.clone(), &url), version);
            if let Some(body) = &body {
                rb = rb.json(body);
            }

            let response = match rb.send().await {
                Ok(response) => response,
                Err(err) => {
                    let retryable = err.is_timeout() || err.is_connect() || err.is_request();
                    if retryable && attempt < MAX_ATTEMPTS {
                        tokio::time::sleep(Duration::from_millis(500 * attempt as u64)).await;
                        continue;
                    }
                    return Err(network_error(&err));
                }
            };

            let status = response.status();
            let retry_after = response
                .headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.trim().parse::<u64>().ok());
            let text = response.text().await.unwrap_or_default();
            let parsed: Value = serde_json::from_str(&text).unwrap_or(Value::Null);

            if status.is_success() {
                return Ok(parsed);
            }

            let retryable = status.as_u16() == 429 || status.is_server_error();
            if retryable && attempt < MAX_ATTEMPTS {
                let wait = retry_after
                    .map(Duration::from_secs)
                    .unwrap_or_else(|| Duration::from_millis(700 * attempt as u64));
                tokio::time::sleep(wait.min(Duration::from_secs(10))).await;
                continue;
            }
            return Err(map_api_error(status.as_u16(), &parsed, &text));
        }
    }

    pub async fn get(&self, path: &str) -> AppResult<Value> {
        self.request(reqwest::Method::GET, format!("{API_BASE}{path}"), None)
            .await
    }

    /// Check the target and its accessible ancestors. A connection shared on a
    /// child page need not have access to its parents, so an inaccessible
    /// ancestor does not by itself make the target unusable.
    pub async fn archived_location(&self, page: &Value) -> AppResult<Option<Value>> {
        let mut current = page.clone();
        let mut seen = HashSet::new();
        for _ in 0..64 {
            if page_is_archived(&current) {
                return Ok(Some(current));
            }
            let parent = &current["parent"];
            let kind = parent["type"].as_str().unwrap_or("");
            let collection = match kind {
                "page_id" => "pages",
                "block_id" => "blocks",
                "database_id" => "databases",
                _ => return Ok(None),
            };
            let Some(id) = parent[kind].as_str().filter(|id| !id.is_empty()) else {
                return Ok(None);
            };
            if !seen.insert((
                collection.to_string(),
                id.replace('-', "").to_ascii_lowercase(),
            )) {
                break;
            }
            current = match self.get(&format!("/{collection}/{id}")).await {
                Ok(parent) => parent,
                Err(err) if err.code == "notion_not_found" || err.code == "notion_forbidden" => {
                    return Ok(None);
                }
                Err(err) => return Err(err),
            };
        }
        Err(AppError::new(
            "notion_invalid_parent_chain",
            "无法确认 Notion 目标页的父级状态：页面层级过深或存在循环，请重新选择同步页面",
        ))
    }

    pub async fn post(&self, path: &str, body: Value) -> AppResult<Value> {
        self.request(
            reqwest::Method::POST,
            format!("{API_BASE}{path}"),
            Some(body),
        )
        .await
    }

    pub async fn patch(&self, path: &str, body: Value) -> AppResult<Value> {
        self.request(
            reqwest::Method::PATCH,
            format!("{API_BASE}{path}"),
            Some(body),
        )
        .await
    }

    pub async fn delete(&self, path: &str) -> AppResult<Value> {
        self.request(reqwest::Method::DELETE, format!("{API_BASE}{path}"), None)
            .await
    }

    /// Moves a page under another page. Only this request opts into the newer
    /// Notion API version that exposes `POST /pages/{id}/move`.
    pub async fn move_page(&self, page_id: &str, parent_page_id: &str) -> AppResult<Value> {
        self.request_with_version(
            reqwest::Method::POST,
            format!("{API_BASE}/pages/{page_id}/move"),
            Some(json!({
                "parent": { "type": "page_id", "page_id": parent_page_id }
            })),
            NOTION_MOVE_VERSION,
        )
        .await
    }

    /// Creates a new page under an explicit Notion parent.
    ///
    /// `parent` is the raw API object: `{"type":"page_id","page_id":...}` for a
    /// child page or `{"type":"workspace","workspace":true}` for a top-level
    /// page. Used when a sync target has to be rebuilt in place.
    pub async fn create_page_in(&self, parent: Value, title: &str) -> AppResult<String> {
        let page = self
            .post(
                "/pages",
                json!({
                    "parent": parent,
                    "properties": { "title": title_property(title) }
                }),
            )
            .await?;
        page.get("id")
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| {
                AppError::new(
                    "notion_create_failed",
                    "Notion did not return the new page id",
                )
            })
    }

    /// Restores a page and every archived accessible ancestor.
    ///
    /// `archived_location` reports the top-most trashed object in the chain;
    /// restoring that object unblocks the whole subtree. Network errors and
    /// authorization failures are propagated so a transient failure never
    /// triggers a duplicate rebuild.
    pub async fn heal_page_chain(&self, page_id: &str) -> AppResult<HealOutcome> {
        let page = match self.get(&format!("/pages/{page_id}")).await {
            Ok(page) => page,
            Err(err) if err.code == "notion_not_found" => {
                return Ok(HealOutcome::Unrecoverable(
                    "the page no longer exists".to_string(),
                ));
            }
            Err(err) => return Err(err),
        };
        let location = match self.archived_location(&page).await {
            Ok(location) => location,
            Err(err) if err.code == "notion_invalid_parent_chain" => {
                return Ok(HealOutcome::Unrecoverable(err.message));
            }
            Err(err) => return Err(err),
        };
        let Some(location) = location else {
            return Ok(HealOutcome::Healthy);
        };
        if location.get("object").and_then(Value::as_str) != Some("page") {
            return Ok(HealOutcome::Unrecoverable(
                "a trashed database or block sits above this page".to_string(),
            ));
        }
        let id = location
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or(page_id);
        match self.restore_page(id).await {
            Ok(()) => Ok(HealOutcome::Restored),
            Err(err) if err.code == "notion_restore_failed" => {
                Ok(HealOutcome::Unrecoverable(err.message))
            }
            Err(err) => Err(err),
        }
    }

    /// Moves a page into (or out of) the Notion trash.
    ///
    /// The pinned API version names the field `archived`; newer versions call
    /// it `in_trash`. Trashing an already-trashed page (for example a child of
    /// a page we just trashed) is treated as success.
    pub async fn set_page_trashed(&self, page_id: &str, trashed: bool) -> AppResult<()> {
        match self
            .patch(&format!("/pages/{page_id}"), json!({ "archived": trashed }))
            .await
        {
            Ok(_) => Ok(()),
            Err(err)
                if trashed
                    && matches!(err.code.as_str(), "notion_archived" | "notion_not_found") =>
            {
                // The parent page already put this one in the trash, or it is
                // gone entirely: either way there is nothing left to archive.
                Ok(())
            }
            Err(err) => Err(err),
        }
    }

    /// Restores a page and every archived ancestor from the Notion trash.
    ///
    /// Notion refuses to edit a page whose parent is still trashed, so the
    /// chain is restored top-down. A page that is not trashed is a no-op.
    pub async fn restore_page(&self, page_id: &str) -> AppResult<()> {
        let page = self.get(&format!("/pages/{page_id}")).await?;
        if !page_is_archived(&page) {
            return Ok(());
        }

        // Collect the archived part of the ancestor chain, page first.
        let mut chain: Vec<String> = Vec::new();
        let mut current = page;
        let mut seen: HashSet<(String, String)> = HashSet::new();
        for _ in 0..64 {
            let object = current.get("object").and_then(Value::as_str);
            if page_is_archived(&current) {
                // Only pages can be restored through PATCH /pages; a trashed
                // database/block ancestor cannot be healed from here.
                if object != Some("page") {
                    break;
                }
                if let Some(id) = current.get("id").and_then(Value::as_str) {
                    chain.push(id.to_string());
                }
            }
            let parent = &current["parent"];
            let kind = parent["type"].as_str().unwrap_or("");
            let collection = match kind {
                "page_id" => "pages",
                "block_id" => "blocks",
                "database_id" => "databases",
                _ => break,
            };
            let Some(id) = parent[kind].as_str().filter(|id| !id.is_empty()) else {
                break;
            };
            if !seen.insert((
                collection.to_string(),
                id.replace('-', "").to_ascii_lowercase(),
            )) {
                break;
            }
            current = match self.get(&format!("/{collection}/{id}")).await {
                Ok(parent) => parent,
                Err(err) if err.code == "notion_not_found" || err.code == "notion_forbidden" => {
                    break;
                }
                Err(err) => return Err(err),
            };
        }

        // Ancestors first, then the page itself.
        for id in chain.iter().rev() {
            if let Err(err) = self.set_page_trashed(id, false).await {
                return Err(AppError::new(
                    "notion_restore_failed",
                    format!("Notion 页面「{}」恢复失败：{}", id, err.message),
                ));
            }
        }
        Ok(())
    }

    /// Uploads raw bytes to a signed Notion upload URL (multipart, field `file`).
    pub async fn upload_bytes(
        &self,
        upload_url: &str,
        filename: &str,
        mime: &str,
        bytes: Vec<u8>,
    ) -> AppResult<Value> {
        let mut attempt: u32 = 0;
        loop {
            attempt += 1;
            throttle().await;
            let part = reqwest::multipart::Part::bytes(bytes.clone())
                .file_name(filename.to_string())
                .mime_str(mime)
                .map_err(|e| AppError::new("notion_upload", format!("图片类型不支持：{e}")))?;
            let form = reqwest::multipart::Form::new().part("file", part);
            let rb = self
                .base_headers(self.http.post(upload_url), NOTION_VERSION)
                .multipart(form);
            let response = match rb.send().await {
                Ok(response) => response,
                Err(err) => {
                    if (err.is_timeout() || err.is_connect()) && attempt < MAX_ATTEMPTS {
                        tokio::time::sleep(Duration::from_millis(500 * attempt as u64)).await;
                        continue;
                    }
                    return Err(network_error(&err));
                }
            };
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            let parsed: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
            if status.is_success() {
                return Ok(parsed);
            }
            let retryable = status.as_u16() == 429 || status.is_server_error();
            if retryable && attempt < MAX_ATTEMPTS {
                tokio::time::sleep(Duration::from_millis(700 * attempt as u64)).await;
                continue;
            }
            return Err(map_api_error(status.as_u16(), &parsed, &text));
        }
    }
}

fn network_error(err: &reqwest::Error) -> AppError {
    let detail = if err.is_timeout() {
        "请求超时".to_string()
    } else if err.is_connect() {
        "无法连到 api.notion.com".to_string()
    } else {
        err.to_string()
    };
    AppError::new(
        "notion_network",
        format!("网络请求失败（{detail}）：请检查网络连接、代理或 VPN 设置后重试"),
    )
}

/// Turns a Notion API error into an actionable Chinese message.
fn map_api_error(status: u16, body: &Value, raw: &str) -> AppError {
    let code = body.get("code").and_then(Value::as_str).unwrap_or("");
    let message = body
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let detail = if message.is_empty() {
        raw.trim().chars().take(200).collect::<String>()
    } else {
        message.to_string()
    };

    match status {
        401 => AppError::new(
            "notion_unauthorized",
            "Token 无效或已被撤销：请到 Notion「设置 → 连接 / Connections」重新获取 Integration Token（Token 只显示一次）",
        ),
        403 => AppError::new(
            "notion_forbidden",
            format!(
                "这个集成没有权限访问目标页面（{code}）：请在 Notion 里打开目标页面 → 右上角「…」→「连接」→ 添加你的集成后重试"
            ),
        ),
        404 => AppError::new(
            "notion_not_found",
            "Notion 找不到目标页面或内容：链接里的 id 可能不对，或者该页面没有分享给你的集成",
        ),
        400 if code == "validation_error"
            && (message.contains("Can't edit block that is archived")
                || message.contains("Can't edit page that is archived")) => AppError::new(
            "notion_archived",
            "Notion 页面、区块或其父级在回收站里，无法写入。请在 Notion 里恢复对应页面及父级，或在设置里重新选择同步页面后重试。",
        ),
        400 => AppError::new(
            "notion_validation",
            format!("Notion 拒绝了这次写入（{code}）：{detail}"),
        ),
        409 => AppError::new(
            "notion_conflict",
            format!("Notion 报告冲突（{code}）：{detail}"),
        ),
        429 => AppError::new(
            "notion_rate_limited",
            "Notion 接口限流了（429）：已自动重试仍失败，请等 30 秒再试",
        ),
        _ if status >= 500 => AppError::new(
            "notion_server",
            format!("Notion 服务端出错（{status}）：请稍后重试"),
        ),
        _ => AppError::new(
            "notion_api_error",
            format!("Notion 返回错误（{status} {code}）：{detail}"),
        ),
    }
}

// ---------------------------------------------------------------- page utils

fn is_hex32(text: &str) -> bool {
    text.len() == 32 && text.chars().all(|c| c.is_ascii_hexdigit())
}

/// Accepts a Notion page URL, a dashed UUID or a bare 32-char id.
pub fn extract_page_id(input: &str) -> Option<String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return None;
    }
    // drop query string / fragment
    let path = trimmed
        .split(['?', '#'])
        .next()
        .unwrap_or(trimmed)
        .trim_end_matches('/');
    let segment = path.rsplit('/').next().unwrap_or(path);

    let bare: String = segment.chars().filter(|c| *c != '-').collect();
    if segmented_is_id(segment) {
        return Some(bare.to_ascii_lowercase());
    }
    // "My-Page-Title-<32 hex>": the last dash-separated chunk is the id
    if let Some(idx) = segment.rfind('-') {
        let tail = &segment[idx + 1..];
        if is_hex32(tail) {
            return Some(tail.to_ascii_lowercase());
        }
    }
    // "...Title1a2b3c4d5e6f7890abcd1234ef567890" — grab the trailing run
    if segment.len() > 32 {
        let tail = &segment[segment.len() - 32..];
        if is_hex32(tail) {
            return Some(tail.to_ascii_lowercase());
        }
    }
    None
}

/// True when the whole segment is an id, optionally with uuid dashes.
fn segmented_is_id(segment: &str) -> bool {
    let stripped: String = segment.chars().filter(|c| *c != '-').collect();
    if !is_hex32(&stripped) {
        return false;
    }
    // A dashed uuid has exactly the 8-4-4-4-12 shape; anything else that merely
    // strips down to 32 hex chars (a page title made of a-f/0-9) is treated as
    // an id too — it cannot be confused with a real title in practice.
    segment.chars().filter(|c| *c == '-').count() <= 4
}

fn rich_text_plain(items: &Value) -> String {
    items
        .as_array()
        .map(|list| {
            list.iter()
                .filter_map(|item| item.get("plain_text").and_then(Value::as_str))
                .collect::<String>()
        })
        .unwrap_or_default()
}

/// Reads the title property (or a "title" / "name" field) of a page object.
pub fn page_title(page: &Value) -> String {
    if let Some(properties) = page.get("properties").and_then(Value::as_object) {
        for value in properties.values() {
            let kind = value.get("type").and_then(Value::as_str);
            if kind == Some("title") {
                if let Some(title) = value.get("title") {
                    let text = rich_text_plain(title);
                    if !text.trim().is_empty() {
                        return text;
                    }
                }
            }
        }
        for key in ["title", "Name", "名称", "标题"] {
            if let Some(value) = properties.get(key) {
                let text = rich_text_plain(value);
                if !text.trim().is_empty() {
                    return text;
                }
            }
        }
    }
    String::new()
}

/// True when a page is archived or sitting in the workspace trash.
pub fn page_is_archived(page: &Value) -> bool {
    page.get("archived").and_then(Value::as_bool) == Some(true)
        || page.get("in_trash").and_then(Value::as_bool) == Some(true)
}

pub fn page_url(page_id: &str) -> String {
    let compact: String = page_id.chars().filter(|c| *c != '-').collect();
    format!("https://www.notion.so/{compact}")
}

// ------------------------------------------------------------------- commands

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotionStateInfo {
    pub connected: bool,
    /// only the last 4 characters ever leave Rust
    pub token_tail: String,
    pub workspace_name: String,
    pub bot_name: String,
    pub parent_page_id: String,
    pub parent_page_title: String,
    pub parent_url: String,
    pub synced_docs: usize,
    pub synced_folders: usize,
    pub last_sync_at: u64,
    pub auto_sync: bool,
    pub auto_sync_interval_days: u64,
}

fn state_info(cfg: &NotionConfig) -> NotionStateInfo {
    let tail = cfg
        .token()
        .map(|t| {
            let chars: Vec<char> = t.chars().collect();
            let start = chars.len().saturating_sub(4);
            chars[start..].iter().collect::<String>()
        })
        .unwrap_or_default();
    NotionStateInfo {
        connected: cfg.token().is_some(),
        token_tail: tail,
        workspace_name: cfg.workspace_name.clone(),
        bot_name: cfg.bot_name.clone(),
        parent_page_id: cfg.parent_page_id.clone(),
        parent_page_title: cfg.parent_page_title.clone(),
        parent_url: if cfg.parent_page_id.is_empty() {
            String::new()
        } else {
            page_url(&cfg.parent_page_id)
        },
        synced_docs: cfg.pages.values().filter(|link| !link.in_trash).count(),
        synced_folders: cfg.folders.values().filter(|link| !link.in_trash).count(),
        last_sync_at: cfg.last_sync_at,
        auto_sync: cfg.auto_sync,
        auto_sync_interval_days: cfg.auto_sync_interval_days,
    }
}

#[tauri::command]
pub async fn notion_get_state<R: Runtime>(app: AppHandle<R>) -> AppResult<NotionStateInfo> {
    Ok(state_info(&snapshot(&app)))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotionConnection {
    pub state: NotionStateInfo,
    pub workspace_name: String,
    pub bot_name: String,
}

#[tauri::command]
pub async fn notion_connect<R: Runtime>(
    app: AppHandle<R>,
    token: String,
) -> AppResult<NotionConnection> {
    let token = token.trim().to_string();
    if token.is_empty() {
        return Err(AppError::new(
            "notion_no_token",
            "请先填入 Integration Token（Notion 里的 ntn_... 或 secret_...）",
        ));
    }
    if token.chars().any(char::is_whitespace) || token.chars().count() < 20 {
        return Err(AppError::new(
            "notion_invalid_token",
            "Token 格式看起来不对：它应该是一段没有空格的长字符串，通常以 ntn_ 或 secret_ 开头",
        ));
    }

    let client = NotionClient::with_token(&token)?;
    let me = client.get("/users/me").await.map_err(|err| {
        if err.code == "notion_unauthorized" {
            AppError::new(
                "notion_unauthorized",
                "Token 无效：Notion 拒绝了这个 Token，请确认复制完整、且没有被重置或删除",
            )
        } else {
            err
        }
    })?;

    let bot_name = me
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("Notion 集成")
        .to_string();
    let workspace_name = me
        .pointer("/bot/workspace_name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();

    let state = update(&app, |cfg| {
        let switched_token = cfg.token() != Some(token.as_str());
        cfg.token = Some(token);
        cfg.bot_name = bot_name.clone();
        cfg.workspace_name = workspace_name.clone();
        if switched_token {
            // a new token may point at a totally different integration
            cfg.parent_page_id.clear();
            cfg.parent_page_title.clear();
            cfg.parent_page_parent_id.clear();
            cfg.pages.clear();
            cfg.folders.clear();
        }
        Ok(state_info(cfg))
    })
    .await?;

    Ok(NotionConnection {
        state,
        workspace_name,
        bot_name,
    })
}

#[tauri::command]
pub async fn notion_disconnect<R: Runtime>(app: AppHandle<R>) -> AppResult<NotionStateInfo> {
    update(&app, |cfg| {
        *cfg = NotionConfig::default();
        Ok(state_info(cfg))
    })
    .await
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotionParent {
    pub id: String,
    pub title: String,
    pub url: String,
    /// true when the target changed and the old page mapping was discarded
    pub reset: bool,
    pub state: NotionStateInfo,
}

#[tauri::command]
pub async fn notion_set_parent<R: Runtime>(
    app: AppHandle<R>,
    target: String,
) -> AppResult<NotionParent> {
    let id = extract_page_id(&target).ok_or_else(|| {
        AppError::new(
            "notion_bad_target",
            "没能从这段内容里认出页面 id：请粘贴 Notion 页面的完整链接，或 32 位的页面 id",
        )
    })?;

    let client = NotionClient::from_app(&app)?;
    let page = client.get(&format!("/pages/{id}")).await?;

    if page.get("object").and_then(Value::as_str) == Some("database") {
        return Err(AppError::new(
            "notion_bad_target",
            "这是一个数据库，不是页面：请选择普通页面作为同步目标",
        ));
    }
    if client.archived_location(&page).await?.is_some() {
        return Err(AppError::new(
            "notion_target_in_trash",
            "这个页面或其父级在回收站里：请先在 Notion 里恢复它及父级，或直接选择父级页面",
        ));
    }
    let parent_parent_id =
        if page.pointer("/parent/type").and_then(Value::as_str) == Some("page_id") {
            page.pointer("/parent/page_id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string()
        } else {
            String::new()
        };
    let title = {
        let title = page_title(&page);
        if title.trim().is_empty() {
            "（未命名页面）".to_string()
        } else {
            title
        }
    };

    let paths = crate::paths::Paths::new(crate::paths::workspace_root(&app)?);
    let source = crate::workspace::ensure_at(paths, None).await?.workspace_id;
    let (reset, state) = update(&app, |cfg| {
        let reset = (!cfg.parent_page_id.is_empty() && cfg.parent_page_id != id)
            || (!cfg.source_id.is_empty() && cfg.source_id != source);
        cfg.source_id = source;
        if reset {
            cfg.last_sync_at = 0;
            cfg.auto_sync = false;
            cfg.pages.clear();
            cfg.folders.clear();
        }
        cfg.parent_page_id = id.clone();
        cfg.parent_page_title = title.clone();
        cfg.parent_page_parent_id = parent_parent_id;
        Ok((reset, state_info(cfg)))
    })
    .await?;

    Ok(NotionParent {
        id: id.clone(),
        title,
        url: page_url(&id),
        reset,
        state,
    })
}

#[tauri::command]
pub async fn notion_set_auto_sync<R: Runtime>(
    app: AppHandle<R>,
    enabled: bool,
    interval_days: u64,
) -> AppResult<NotionStateInfo> {
    update(&app, |cfg| {
        configure_auto_sync(cfg, enabled, interval_days)?;
        Ok(state_info(cfg))
    })
    .await
}

/// Convenience for the sync module: the shared title property payload.
pub fn title_property(title: &str) -> Value {
    let content: String = title.trim().chars().take(200).collect();
    json!({
        "title": [{
            "type": "text",
            "text": { "content": if content.is_empty() { "Untitled".to_string() } else { content } }
        }]
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_notion_urls_and_ids() {
        let id = "1a2b3c4d5e6f7890abcd1234ef567890";
        let dashed = "1a2b3c4d-5e6f-7890-abcd-1234ef567890";
        assert_eq!(extract_page_id(id).as_deref(), Some(id));
        assert_eq!(extract_page_id(dashed).as_deref(), Some(id));
        assert_eq!(
            extract_page_id("https://www.notion.so/My-Page-1a2b3c4d5e6f7890abcd1234ef567890?pvs=4")
                .as_deref(),
            Some(id)
        );
        assert_eq!(
            extract_page_id("  https://notion.so/1a2b3c4d5e6f7890abcd1234ef567890/").as_deref(),
            Some(id)
        );
        assert_eq!(extract_page_id("https://www.notion.so/settings"), None);
        assert_eq!(extract_page_id(""), None);
    }

    #[test]
    fn deserializes_legacy_folder_ids_without_losing_the_config() {
        let cfg: NotionConfig = serde_json::from_value(json!({
            "version": 1,
            "token": "ntn_legacy_token_value",
            "workspaceName": "Workspace",
            "botName": "Novion",
            "parentPageId": "root-page",
            "parentPageTitle": "Root",
            "pages": {},
            "folders": { "folder-1": "folder-page-1" },
            "lastSyncAt": 42
        }))
        .expect("old notion.json should still load");

        let folder = cfg
            .folders
            .get("folder-1")
            .expect("legacy mapping survives");
        assert_eq!(folder.page_id, "folder-page-1");
        assert!(folder.parent_page_id.is_empty());
        assert!(folder.title.is_empty());
        assert_eq!(cfg.parent_page_id, "root-page");
        assert_eq!(cfg.last_sync_at, 42);
        assert!(!cfg.auto_sync);
        assert_eq!(cfg.auto_sync_interval_days, 1);
    }

    #[test]
    fn round_trips_auto_sync_preferences() {
        let cfg = NotionConfig {
            token: Some("ntn_auto_sync_token_value".to_string()),
            parent_page_id: "root-page".to_string(),
            auto_sync: true,
            auto_sync_interval_days: 30,
            ..NotionConfig::default()
        };
        let encoded = serde_json::to_string(&cfg).unwrap();
        let decoded: NotionConfig = serde_json::from_str(&encoded).unwrap();
        assert!(decoded.auto_sync);
        assert_eq!(decoded.auto_sync_interval_days, 30);
    }

    #[test]
    fn validates_auto_sync_preferences() {
        let mut cfg = NotionConfig::default();
        assert_eq!(
            configure_auto_sync(&mut cfg, true, 1)
                .err()
                .map(|err| err.code),
            Some("notion_no_token".to_string())
        );
        cfg.token = Some("ntn_auto_sync_token_value".to_string());
        assert_eq!(
            configure_auto_sync(&mut cfg, true, 7)
                .err()
                .map(|err| err.code),
            Some("notion_no_parent".to_string())
        );
        cfg.parent_page_id = "root-page".to_string();
        assert_eq!(
            configure_auto_sync(&mut cfg, true, 2)
                .err()
                .map(|err| err.code),
            Some("notion_invalid_auto_sync_interval".to_string())
        );
        configure_auto_sync(&mut cfg, true, 30).unwrap();
        assert!(cfg.auto_sync);
        assert_eq!(cfg.auto_sync_interval_days, 30);
        configure_auto_sync(&mut cfg, false, 7).unwrap();
        assert!(!cfg.auto_sync);
        assert_eq!(cfg.auto_sync_interval_days, 7);
    }

    #[test]
    fn merges_sync_results_without_overwriting_preferences() {
        let mut run = NotionConfig {
            token: Some("ntn_auto_sync_token_value".to_string()),
            parent_page_id: "replacement-root".to_string(),
            parent_page_title: "Replacement".to_string(),
            ..NotionConfig::default()
        };
        run.pages.insert(
            "doc-1".to_string(),
            PageLink {
                page_id: "page-1".to_string(),
                ..PageLink::default()
            },
        );
        let mut latest = NotionConfig {
            token: run.token.clone(),
            parent_page_id: "root-page".to_string(),
            auto_sync: true,
            auto_sync_interval_days: 30,
            ..NotionConfig::default()
        };

        assert!(merge_sync_result(&mut latest, &run, "root-page", 99));
        assert_eq!(latest.parent_page_id, "replacement-root");
        assert_eq!(latest.last_sync_at, 99);
        assert!(latest.pages.contains_key("doc-1"));
        assert!(latest.auto_sync);
        assert_eq!(latest.auto_sync_interval_days, 30);

        let mut retargeted = latest.clone();
        retargeted.parent_page_id = "another-target".to_string();
        retargeted.pages.clear();
        assert!(!merge_sync_result(&mut retargeted, &run, "root-page", 100));
        assert!(retargeted.pages.is_empty());
        assert_eq!(retargeted.last_sync_at, 99);

        let mut disconnected = latest;
        disconnected.token = None;
        assert!(!merge_sync_result(
            &mut disconnected,
            &run,
            "root-page",
            100
        ));
        assert!(disconnected.token.is_none());
    }

    #[test]
    fn reads_the_title_property() {
        let page = json!({
            "object": "page",
            "properties": {
                "Name": { "id": "title", "type": "title", "title": [{ "plain_text": "我的页面" }] }
            }
        });
        assert_eq!(page_title(&page), "我的页面");
    }

    #[test]
    fn detects_archived_and_trashed_pages() {
        assert!(page_is_archived(&json!({ "archived": true })));
        assert!(page_is_archived(&json!({ "in_trash": true })));
        assert!(!page_is_archived(
            &json!({ "archived": false, "in_trash": false })
        ));
    }
}
