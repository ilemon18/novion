use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Runtime};

use crate::atomic::write_atomic;
use crate::error::{AppError, AppResult};
use crate::models::{now_ms, AssetRef};
use crate::paths::{
    attachment_extension, extension_of, short_id, to_display, workspace_root, Paths,
};

const MAX_ASSET_BYTES: usize = 32 * 1024 * 1024;
/// Attachments are not re-encoded; the limit is about the base64 IPC payload
/// staying within a desktop webview's comfortable heap budget.
const MAX_ATTACHMENT_BYTES: usize = 50 * 1024 * 1024;

/// Decodes `%XX` escapes so a percent-encoded asset URL can be matched like the
/// on-disk form. Invalid escapes are kept literally.
fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = |b: u8| (b as char).to_digit(16);
            if let (Some(hi), Some(lo)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                out.push((hi * 16 + lo) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Normalises an image `src`/`alt` into a workspace-relative asset path.
/// Accepts what the editor holds (`asset://localhost/.../assets/x.png`,
/// `http://asset.localhost/...`) as well as the on-disk form (`assets/x.png`).
///
/// WebView2 hands back `C%3A%5CUsers%5C...%5Cassets%5Cx.png`, so the input is
/// percent-decoded and its separators are normalised before matching; without
/// that the image would never be exported, garbage-collected or synced.
fn normalize_asset_ref(raw: &str, must_start: bool) -> Option<String> {
    let text = percent_decode(raw.trim()).replace('\\', "/");
    if must_start && !text.starts_with("assets/") {
        return None;
    }
    let at = text.find("assets/")?;
    let rel = text[at..].split(['?', '#']).next()?.trim_end_matches('/');
    if rel.len() <= "assets/".len() || rel.contains("..") {
        return None;
    }
    Some(rel.to_string())
}

/// Every `assets/...` path referenced by an image or attachment node.
///
/// This is the single index used by save-time retirement, version-history
/// protection and export asset copying, so a new asset-bearing node must be
/// added here or its files will be treated as garbage.
pub fn collect_asset_refs(content: &Value) -> Vec<String> {
    fn walk(value: &Value, out: &mut Vec<String>) {
        match value {
            Value::Array(items) => {
                for item in items {
                    walk(item, out);
                }
            }
            Value::Object(map) => {
                let kind = map.get("type").and_then(Value::as_str);
                if kind == Some("image") || kind == Some("attachment") {
                    if let Some(attrs) = map.get("attrs").and_then(Value::as_object) {
                        if let Some(src) = attrs.get("src").and_then(Value::as_str) {
                            if let Some(rel) = normalize_asset_ref(src, false) {
                                out.push(rel);
                            }
                        }
                        // Older image nodes stored the workspace path in `alt`.
                        if kind == Some("image") {
                            if let Some(alt) = attrs.get("alt").and_then(Value::as_str) {
                                if let Some(rel) = normalize_asset_ref(alt, true) {
                                    out.push(rel);
                                }
                            }
                        }
                    }
                }
                if let Some(content) = map.get("content") {
                    walk(content, out);
                }
            }
            _ => {}
        }
    }

    let mut out = Vec::new();
    walk(content, &mut out);
    out.sort();
    out.dedup();
    out
}

/// Asset refs inside one JSON file. Documents put the block tree at `content`;
/// history snapshots wrap the same tree in `content` as well, so one parser
/// handles both and ignores files whose raw bytes never mention `assets/`.
fn refs_in_bytes(bytes: &[u8]) -> Vec<String> {
    if !contains_subslice(bytes, b"assets/") {
        return Vec::new();
    }
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(bytes) else {
        return Vec::new();
    };
    let content = value.get("content").unwrap_or(&value);
    collect_asset_refs(content)
}

/// Every asset ref that is still referenced by a document other than
/// `exclude_doc` (`""` = no exclusion), or by any version-history snapshot.
///
/// History matters: a version restored from five minutes ago must still have
/// its images. The `.trash` area itself is never a source of references.
pub async fn refs_used_elsewhere(
    paths: &Paths,
    exclude_doc: &str,
) -> std::collections::HashSet<String> {
    let mut out = std::collections::HashSet::new();
    if let Ok(mut dir) = tokio::fs::read_dir(paths.docs_dir()).await {
        while let Ok(Some(entry)) = dir.next_entry().await {
            let name = entry.file_name().to_string_lossy().to_string();
            let is_doc = name.ends_with(".json");
            let is_backup = name.ends_with(".json.bak");
            if !is_doc && !is_backup {
                continue;
            }
            if is_doc {
                let id = name.trim_end_matches(".json");
                if id == exclude_doc {
                    continue;
                }
            } else {
                let id = name.trim_end_matches(".json.bak");
                // The current document's own backup does not block retirement:
                // restoring it can pull the image back out of `.trash`.
                if id == exclude_doc {
                    continue;
                }
            }
            // A `.json.bak` of another document is a restorable version, so its
            // image refs keep those bytes alive too.
            if let Ok(bytes) = tokio::fs::read(entry.path()).await {
                out.extend(refs_in_bytes(&bytes));
            }
        }
    }

    if let Ok(mut dir) = tokio::fs::read_dir(paths.history_dir()).await {
        while let Ok(Some(entry)) = dir.next_entry().await {
            if !entry.file_type().await.map(|t| t.is_dir()).unwrap_or(false) {
                continue;
            }
            if let Ok(mut versions) = tokio::fs::read_dir(entry.path()).await {
                while let Ok(Some(version)) = versions.next_entry().await {
                    if !version.file_name().to_string_lossy().ends_with(".json") {
                        continue;
                    }
                    if let Ok(bytes) = tokio::fs::read(version.path()).await {
                        out.extend(refs_in_bytes(&bytes));
                    }
                }
            }
        }
    }
    out
}

fn contains_subslice(haystack: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() || haystack.len() < needle.len() {
        return false;
    }
    haystack.windows(needle.len()).any(|chunk| chunk == needle)
}

/// True when a *different* document still points at `rel`.
#[cfg(test)]
pub async fn referenced_elsewhere(paths: &Paths, rel: &str, exclude_doc: &str) -> bool {
    refs_used_elsewhere(paths, exclude_doc).await.contains(rel)
}

/// Moves the given assets into `assets/.trash/<timestamp>/`, ignoring missing
/// ones. Nothing is physically deleted here: undo and version restore still
/// need the bytes.
pub async fn retire_assets(paths: &Paths, refs: &[String]) -> usize {
    if refs.is_empty() {
        return 0;
    }
    let dir = paths.asset_trash_dir().join(now_ms().to_string());
    if tokio::fs::create_dir_all(&dir).await.is_err() {
        return 0;
    }
    let mut moved = 0;
    for rel in refs {
        let Ok(source) = paths.asset_file(rel) else {
            continue;
        };
        if !tokio::fs::try_exists(&source).await.unwrap_or(false) {
            continue;
        }
        let name = source
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(short_id);
        let mut target = dir.join(&name);
        if tokio::fs::try_exists(&target).await.unwrap_or(false) {
            target = dir.join(format!("{}_{}", short_id(), name));
        }
        if tokio::fs::rename(&source, &target).await.is_ok() {
            moved += 1;
        }
    }
    moved
}

/// Restores assets from the newest matching `.trash` folder. Missing or already
/// present files are skipped.
pub async fn restore_assets(paths: &Paths, refs: &[String]) -> usize {
    if refs.is_empty() {
        return 0;
    }
    let Ok(mut dir) = tokio::fs::read_dir(paths.asset_trash_dir()).await else {
        return 0;
    };
    let mut folders: Vec<(u64, std::path::PathBuf)> = Vec::new();
    while let Ok(Some(entry)) = dir.next_entry().await {
        let name = entry.file_name().to_string_lossy().to_string();
        if let Ok(ts) = name.parse::<u64>() {
            folders.push((ts, entry.path()));
        }
    }
    folders.sort_by_key(|(ts, _)| *ts);
    folders.reverse();

    let mut restored = 0;
    for rel in refs {
        let Ok(target) = paths.asset_file(rel) else {
            continue;
        };
        if tokio::fs::try_exists(&target).await.unwrap_or(false) {
            continue;
        }
        let Some(name) = target.file_name().map(|n| n.to_string_lossy().to_string()) else {
            continue;
        };
        for (_, folder) in &folders {
            let candidate = folder.join(&name);
            if tokio::fs::try_exists(&candidate).await.unwrap_or(false) {
                if let Some(parent) = target.parent() {
                    let _ = tokio::fs::create_dir_all(parent).await;
                }
                if tokio::fs::rename(&candidate, &target).await.is_ok() {
                    restored += 1;
                }
                break;
            }
        }
    }
    restored
}

/// Physically removes `.trash/<timestamp>` folders older than `days`.
pub async fn purge_asset_trash(paths: &Paths, days: u64) {
    let Ok(mut dir) = tokio::fs::read_dir(paths.asset_trash_dir()).await else {
        return;
    };
    let cutoff = now_ms().saturating_sub(days.saturating_mul(24 * 60 * 60 * 1000));
    while let Ok(Some(entry)) = dir.next_entry().await {
        let name = entry.file_name().to_string_lossy().to_string();
        let Ok(ts) = name.parse::<u64>() else {
            continue;
        };
        if ts <= cutoff {
            let _ = tokio::fs::remove_dir_all(entry.path()).await;
        }
    }
}

/// Accepts both raw base64 and a full `data:*;base64,...` payload.
fn decode_base64_payload(data_base64: &str) -> AppResult<Vec<u8>> {
    let trimmed = data_base64.trim();
    let payload = trimmed
        .split_once("base64,")
        .map(|(_, rest)| rest)
        .unwrap_or(trimmed);
    let bytes = STANDARD
        .decode(payload)
        .map_err(|e| AppError::invalid(format!("文件数据解码失败：{e}")))?;
    if bytes.is_empty() {
        return Err(AppError::invalid("文件内容为空"));
    }
    Ok(bytes)
}

fn asset_ref(paths: &Paths, rel: String) -> AssetRef {
    let path = paths.root.join(&rel);
    AssetRef {
        rel,
        abs: to_display(&path),
    }
}

/// Persist pasted / dropped image bytes under `assets/`.
#[tauri::command]
pub async fn save_asset<R: Runtime>(
    app: AppHandle<R>,
    name_hint: String,
    data_base64: String,
) -> AppResult<AssetRef> {
    let paths = Paths::new(workspace_root(&app)?);
    paths.ensure_dirs().await?;

    let bytes = decode_base64_payload(&data_base64)?;
    if bytes.len() > MAX_ASSET_BYTES {
        return Err(AppError::invalid("图片超过 32MB，请压缩后再插入"));
    }

    let ext = extension_of(&name_hint);
    let rel = format!("assets/img_{}.{ext}", short_id());
    write_atomic(&paths.root.join(&rel), &bytes).await?;
    Ok(asset_ref(&paths, rel))
}

/// Persist a non-image attachment under `assets/`.
///
/// The original file name is kept only in the editor node (`attachment.name`);
/// the stored name is an opaque id plus a validated extension. That keeps path
/// traversal and platform-specific file-name rules out of the asset folder.
#[tauri::command]
pub async fn save_attachment<R: Runtime>(
    app: AppHandle<R>,
    name_hint: String,
    data_base64: String,
) -> AppResult<AssetRef> {
    let paths = Paths::new(workspace_root(&app)?);
    paths.ensure_dirs().await?;

    let ext = attachment_extension(&name_hint)?;
    let bytes = decode_base64_payload(&data_base64)?;
    if bytes.len() > MAX_ATTACHMENT_BYTES {
        return Err(AppError::invalid("附件超过 50MB，无法添加"));
    }

    let rel = format!("assets/att_{}.{ext}", short_id());
    write_atomic(&paths.root.join(&rel), &bytes).await?;
    Ok(asset_ref(&paths, rel))
}

/// Hands one stored attachment to the OS. Only workspace asset paths are
/// accepted, so the webview cannot use this command to open arbitrary files.
#[tauri::command]
pub async fn open_attachment<R: Runtime>(app: AppHandle<R>, rel: String) -> AppResult<()> {
    use tauri_plugin_opener::OpenerExt;

    let paths = Paths::new(workspace_root(&app)?);
    let path = paths.asset_file(&rel)?;
    if !tokio::fs::try_exists(&path).await.unwrap_or(false) {
        return Err(AppError::not_found("附件文件不存在"));
    }
    app.opener()
        .open_path(path.to_string_lossy(), None::<&str>)
        .map_err(|e| AppError::wrap("打开附件失败", e))?;
    Ok(())
}

#[tauri::command]
pub async fn delete_asset<R: Runtime>(app: AppHandle<R>, rel: String) -> AppResult<()> {
    let paths = Paths::new(workspace_root(&app)?);
    paths.asset_file(&rel)?;
    retire_assets(&paths, &[rel]).await;
    Ok(())
}

/// Shallow listing, relative to the workspace root (`""` = root, `"docs"`, `"assets"`).
#[tauri::command]
pub async fn list_dir<R: Runtime>(app: AppHandle<R>, rel: String) -> AppResult<Vec<String>> {
    let root = workspace_root(&app)?;
    let rel = rel.trim().replace('\\', "/");
    // `Path::starts_with` compares components without resolving `..`, so the
    // check below cannot catch `root.join("../..")` on its own.
    if rel.split('/').any(|part| part == "..") {
        return Err(AppError::invalid("目录路径越界"));
    }
    let target = if rel.is_empty() {
        root.clone()
    } else {
        root.join(rel.trim_start_matches('/'))
    };

    if !target.starts_with(&root) {
        return Err(AppError::invalid("目录路径越界"));
    }

    let mut reader = tokio::fs::read_dir(&target)
        .await
        .map_err(|e| AppError::io(&format!("读取目录 {} 失败", target.display()), e))?;

    let mut names = Vec::new();
    while let Some(entry) = reader
        .next_entry()
        .await
        .map_err(|e| AppError::io("遍历目录失败", e))?
    {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.starts_with('.') {
            names.push(name);
        }
    }
    names.sort();
    Ok(names)
}
/// One file in `assets/` that no document, backup or history snapshot points
/// at any more.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnusedAsset {
    pub rel: String,
    pub bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetCleanup {
    pub count: usize,
    pub bytes: u64,
}

/// Files under `assets/` with no reference left anywhere in the workspace.
///
/// The used set is built once for the whole scan (`refs_used_elsewhere` walks
/// docs, their `.bak` copies and every history snapshot), so this stays linear
/// in the number of files instead of re-reading documents per asset.
pub async fn unused_assets_at(paths: &Paths) -> Vec<UnusedAsset> {
    let used = refs_used_elsewhere(paths, "").await;
    let mut out = Vec::new();
    let Ok(mut dir) = tokio::fs::read_dir(paths.assets_dir()).await else {
        return out;
    };
    while let Ok(Some(entry)) = dir.next_entry().await {
        let Ok(kind) = entry.file_type().await else {
            continue;
        };
        // `.trash` is a directory and is never a candidate; dotfiles are
        // internal bookkeeping too.
        if !kind.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        let rel = format!("assets/{name}");
        if used.contains(&rel) {
            continue;
        }
        let bytes = entry.metadata().await.map(|m| m.len()).unwrap_or(0);
        out.push(UnusedAsset { rel, bytes });
    }
    out.sort_by(|a, b| a.rel.cmp(&b.rel));
    out
}

#[tauri::command]
pub async fn list_unused_assets<R: Runtime>(app: AppHandle<R>) -> AppResult<Vec<UnusedAsset>> {
    let paths = Paths::new(workspace_root(&app)?);
    Ok(unused_assets_at(&paths).await)
}

/// Moves every unreferenced asset into `assets/.trash/`, which the startup
/// sweeper empties after a week — a mistaken cleanup is still recoverable.
#[tauri::command]
pub async fn clean_unused_assets<R: Runtime>(app: AppHandle<R>) -> AppResult<AssetCleanup> {
    let paths = Paths::new(workspace_root(&app)?);
    let items = unused_assets_at(&paths).await;
    if items.is_empty() {
        return Ok(AssetCleanup { count: 0, bytes: 0 });
    }
    let refs: Vec<String> = items.iter().map(|item| item.rel.clone()).collect();
    let bytes = items.iter().map(|item| item.bytes).sum();
    retire_assets(&paths, &refs).await;
    Ok(AssetCleanup {
        count: items.len(),
        bytes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{now_ms, DocFile};
    use serde_json::json;

    fn doc_with_image(src: &str) -> DocFile {
        DocFile {
            id: "d_test".to_string(),
            title: "t".to_string(),
            created_at: 1,
            updated_at: 2,
            schema_version: 1,
            content: json!({
                "type": "doc",
                "content": [
                    { "type": "image", "attrs": { "src": src, "alt": "assets/x.png" } },
                    { "type": "paragraph", "content": [
                        { "type": "text", "text": "正文" } ] }
                ]
            }),
        }
    }

    fn temp_paths() -> Paths {
        Paths::new(std::env::temp_dir().join(format!(
            "novion-assets-test-{}",
            uuid::Uuid::new_v4().simple()
        )))
    }

    #[test]
    fn asset_refs_accept_both_on_disk_and_webview_forms() {
        let refs = collect_asset_refs(&json!({
            "type": "doc",
            "content": [
                { "type": "image", "attrs": { "src": "assets/a.png" } },
                { "type": "image", "attrs": {
                    "src": "asset://localhost/Users/me/Documents/Novion/assets/b.png" } }
            ]
        }));
        assert_eq!(refs, vec!["assets/a.png", "assets/b.png"]);
    }

    #[test]
    fn asset_refs_survive_windows_encoded_urls() {
        // What WebView2 produces for `C:\Users\me\Documents\Novion\assets\b.png`
        // after `convertFileSrc` percent-encodes it.
        let refs = collect_asset_refs(&json!({
            "type": "doc",
            "content": [
                { "type": "image", "attrs": {
                    "src": "http://asset.localhost/C%3A%5CUsers%5Cme%5CDocuments%5CNovion%5Cassets%5Cb.png" } },
                { "type": "image", "attrs": { "src": "assets\\win.png" } }
            ]
        }));
        assert_eq!(refs, vec!["assets/b.png", "assets/win.png"]);
    }

    #[test]
    fn attachment_refs_are_collected_for_gc_and_export() {
        let refs = collect_asset_refs(&json!({
            "type": "doc",
            "content": [
                { "type": "attachment", "attrs": {
                    "src": "assets/att_a.pdf", "name": "Spec.pdf", "size": 12 } },
                { "type": "attachment", "attrs": {
                    "src": "asset://localhost/Users/me/Documents/Novion/assets/att_b.zip",
                    "name": "Bundle.zip" } }
            ]
        }));
        assert_eq!(refs, vec!["assets/att_a.pdf", "assets/att_b.zip"]);
    }

    #[test]
    fn percent_decode_keeps_invalid_escapes() {
        assert_eq!(percent_decode("a%20b"), "a b");
        assert_eq!(percent_decode("100%"), "100%");
        assert_eq!(percent_decode("%zz"), "%zz");
    }

    #[tokio::test]
    async fn refs_used_elsewhere_ignores_the_excluded_document() {
        let paths = temp_paths();
        paths.ensure_dirs().await.unwrap();

        let with_image = doc_with_image("assets/a.png");
        for (id, doc) in [("d_one", &with_image), ("d_two", &with_image)] {
            let mut doc = doc.clone();
            doc.id = id.to_string();
            doc.updated_at = now_ms();
            crate::atomic::write_json_atomic(&paths.doc_file(id).unwrap(), &doc)
                .await
                .unwrap();
        }

        let used = refs_used_elsewhere(&paths, "d_one").await;
        assert!(used.contains("assets/a.png"));
        assert!(referenced_elsewhere(&paths, "assets/a.png", "d_two").await);
        assert!(!referenced_elsewhere(&paths, "assets/missing.png", "").await);

        let _ = tokio::fs::remove_dir_all(&paths.root).await;
    }

    #[tokio::test]
    async fn retired_assets_can_be_restored() {
        let paths = temp_paths();
        paths.ensure_dirs().await.unwrap();
        let file = paths.assets_dir().join("a.png");
        tokio::fs::write(&file, b"png").await.unwrap();

        assert_eq!(
            retire_assets(&paths, &["assets/a.png".to_string()]).await,
            1
        );
        assert!(!file.exists());
        assert_eq!(
            restore_assets(&paths, &["assets/a.png".to_string()]).await,
            1
        );
        assert_eq!(tokio::fs::read(&file).await.unwrap(), b"png");
        let _ = tokio::fs::remove_dir_all(&paths.root).await;
    }

    #[tokio::test]
    async fn document_backups_keep_their_images_alive() {
        let paths = temp_paths();
        paths.ensure_dirs().await.unwrap();
        let doc = doc_with_image("assets/only-in-backup.png");
        let backup = paths.doc_backup_file("d_a").unwrap();
        crate::atomic::write_json_atomic(&backup, &doc)
            .await
            .unwrap();

        let used = refs_used_elsewhere(&paths, "d_b").await;
        assert!(used.contains("assets/only-in-backup.png"));
        // The document's own backup does not block retiring the image; restore
        // reads it back from `.trash`.
        assert!(!refs_used_elsewhere(&paths, "d_a")
            .await
            .contains("assets/only-in-backup.png"));
        let _ = tokio::fs::remove_dir_all(&paths.root).await;
    }

    #[tokio::test]
    async fn history_snapshots_keep_their_images_alive() {
        let paths = temp_paths();
        paths.ensure_dirs().await.unwrap();
        let dir = paths.history_doc_dir("d_a").unwrap();
        tokio::fs::create_dir_all(&dir).await.unwrap();
        let version = json!({
            "ts": 1,
            "title": "t",
            "createdAt": 1,
            "content": {
                "type": "doc",
                "content": [{ "type": "image", "attrs": { "src": "assets/only-in-history.png" } }]
            }
        });
        tokio::fs::write(dir.join("1.json"), serde_json::to_vec(&version).unwrap())
            .await
            .unwrap();

        let used = refs_used_elsewhere(&paths, "").await;
        assert!(used.contains("assets/only-in-history.png"));
        let _ = tokio::fs::remove_dir_all(&paths.root).await;
    }

    #[tokio::test]
    async fn old_asset_trash_folders_are_purged() {
        let paths = temp_paths();
        paths.ensure_dirs().await.unwrap();
        let old = paths.asset_trash_dir().join("1");
        tokio::fs::create_dir_all(&old).await.unwrap();
        tokio::fs::write(old.join("a.png"), b"png").await.unwrap();

        purge_asset_trash(&paths, 7).await;
        assert!(!old.exists());
        let _ = tokio::fs::remove_dir_all(&paths.root).await;
    }
    #[tokio::test]
    async fn unused_assets_ignore_documents_backups_and_history() {
        let paths = temp_paths();
        paths.ensure_dirs().await.unwrap();
        for name in ["used.png", "bak.png", "history.png", "orphan.png"] {
            tokio::fs::write(paths.assets_dir().join(name), b"png")
                .await
                .unwrap();
        }
        let doc = doc_with_image("assets/used.png");
        tokio::fs::write(
            paths.doc_file("d_test").unwrap(),
            serde_json::to_vec(&doc).unwrap(),
        )
        .await
        .unwrap();
        tokio::fs::write(
            paths.doc_backup_file("d_test").unwrap(),
            serde_json::to_vec(&doc_with_image("assets/bak.png")).unwrap(),
        )
        .await
        .unwrap();
        let history_dir = paths.history_doc_dir("d_test").unwrap();
        tokio::fs::create_dir_all(&history_dir).await.unwrap();
        tokio::fs::write(
            history_dir.join("1.json"),
            serde_json::to_vec(&doc_with_image("assets/history.png")).unwrap(),
        )
        .await
        .unwrap();

        let unused = unused_assets_at(&paths).await;
        assert_eq!(unused.len(), 1);
        assert_eq!(unused[0].rel, "assets/orphan.png");
        let _ = tokio::fs::remove_dir_all(&paths.root).await;
    }

}
