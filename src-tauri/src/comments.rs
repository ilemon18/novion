//! Per-document comment threads.
//!
//! Comments live in `comments/<docId>.json`, deliberately outside the document
//! file: a comment write must never race the autosave path, and a comment does
//! not change what Notion or an export sees. In a shared workspace every call
//! goes through the same RPC layer as the rest of the workspace, so clients add
//! comments on the host without any extra transport.

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Runtime};

use crate::atomic::{read_json, write_atomic};
use crate::error::{AppError, AppResult};
use crate::models::now_ms;
use crate::paths::{workspace_root, Paths};

const MAX_BODY_CHARS: usize = 4000;
const MAX_AUTHOR_CHARS: usize = 80;
const MAX_QUOTE_CHARS: usize = 140;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommentAnchor {
    /// top-level block index at the time the comment was written
    pub block: usize,
    /// a short excerpt, so the row still reads after the block moved
    #[serde(default)]
    pub quote: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Comment {
    pub id: String,
    pub body: String,
    pub author: String,
    pub created_at: u64,
    pub updated_at: u64,
    #[serde(default)]
    pub resolved: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor: Option<CommentAnchor>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommentFile {
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default)]
    pub rev: u64,
    #[serde(default)]
    pub updated_at: u64,
    #[serde(default)]
    pub comments: Vec<Comment>,
}

fn default_version() -> u32 {
    1
}

impl Default for CommentFile {
    fn default() -> Self {
        Self {
            version: 1,
            rev: 0,
            updated_at: 0,
            comments: Vec::new(),
        }
    }
}

fn clean_body(raw: &str) -> AppResult<String> {
    let body = raw.trim();
    if body.is_empty() {
        return Err(AppError::invalid("评论不能为空"));
    }
    if body.chars().count() > MAX_BODY_CHARS {
        return Err(AppError::invalid(format!(
            "评论超过 {MAX_BODY_CHARS} 个字符"
        )));
    }
    Ok(body.to_string())
}

fn clean_author(raw: &str) -> String {
    let author = raw.trim();
    if author.is_empty() {
        return "Novion".to_string();
    }
    author.chars().take(MAX_AUTHOR_CHARS).collect()
}

fn clean_anchor(anchor: Option<CommentAnchor>) -> Option<CommentAnchor> {
    let anchor = anchor?;
    let quote: String = anchor.quote.trim().chars().take(MAX_QUOTE_CHARS).collect();
    Some(CommentAnchor {
        block: anchor.block,
        quote,
    })
}

pub async fn load_at(paths: &Paths, doc_id: &str) -> AppResult<CommentFile> {
    let file = paths.comment_file(doc_id)?;
    if !tokio::fs::try_exists(&file).await.unwrap_or(false) {
        return Ok(CommentFile::default());
    }
    read_json::<CommentFile>(&file).await
}

async fn save_at(paths: &Paths, doc_id: &str, file: &mut CommentFile) -> AppResult<()> {
    file.version = 1;
    file.rev = file.rev.saturating_add(1);
    file.updated_at = now_ms();
    file.comments.sort_by_key(|comment| comment.created_at);
    let bytes = serde_json::to_vec(file).map_err(|e| AppError::json("序列化评论失败", e))?;
    write_atomic(&paths.comment_file(doc_id)?, &bytes).await
}

pub async fn add_at(
    paths: &Paths,
    doc_id: &str,
    body: &str,
    author: &str,
    anchor: Option<CommentAnchor>,
) -> AppResult<CommentFile> {
    let body = clean_body(body)?;
    let mut file = load_at(paths, doc_id).await?;
    let now = now_ms();
    file.comments.push(Comment {
        id: format!("c_{}", crate::paths::short_id()),
        body,
        author: clean_author(author),
        created_at: now,
        updated_at: now,
        resolved: false,
        anchor: clean_anchor(anchor),
    });
    save_at(paths, doc_id, &mut file).await?;
    Ok(file)
}

pub async fn update_at(
    paths: &Paths,
    doc_id: &str,
    id: &str,
    body: Option<&str>,
    resolved: Option<bool>,
) -> AppResult<CommentFile> {
    let mut file = load_at(paths, doc_id).await?;
    let comment = file
        .comments
        .iter_mut()
        .find(|comment| comment.id == id)
        .ok_or_else(|| AppError::not_found("评论不存在"))?;
    if let Some(body) = body {
        comment.body = clean_body(body)?;
    }
    if let Some(resolved) = resolved {
        comment.resolved = resolved;
    }
    comment.updated_at = now_ms();
    save_at(paths, doc_id, &mut file).await?;
    Ok(file)
}

pub async fn delete_at(paths: &Paths, doc_id: &str, id: &str) -> AppResult<CommentFile> {
    let mut file = load_at(paths, doc_id).await?;
    file.comments.retain(|comment| comment.id != id);
    save_at(paths, doc_id, &mut file).await?;
    Ok(file)
}

/// Removes the thread when the document is purged for good.
pub(crate) async fn purge(paths: &Paths, doc_id: &str) {
    if let Ok(file) = paths.comment_file(doc_id) {
        let _ = tokio::fs::remove_file(file).await;
    }
}

#[tauri::command]
pub async fn list_comments<R: Runtime>(app: AppHandle<R>, doc_id: String) -> AppResult<CommentFile> {
    let paths = Paths::new(workspace_root(&app)?);
    load_at(&paths, &doc_id).await
}

#[tauri::command]
pub async fn add_comment<R: Runtime>(
    app: AppHandle<R>,
    doc_id: String,
    body: String,
    author: String,
    anchor: Option<CommentAnchor>,
) -> AppResult<CommentFile> {
    let paths = Paths::new(workspace_root(&app)?);
    let _guard = crate::docs::lock_doc(&paths, &doc_id).await;
    add_at(&paths, &doc_id, &body, &author, anchor).await
}

#[tauri::command]
pub async fn update_comment<R: Runtime>(
    app: AppHandle<R>,
    doc_id: String,
    id: String,
    body: Option<String>,
    resolved: Option<bool>,
) -> AppResult<CommentFile> {
    let paths = Paths::new(workspace_root(&app)?);
    let _guard = crate::docs::lock_doc(&paths, &doc_id).await;
    update_at(&paths, &doc_id, &id, body.as_deref(), resolved).await
}

#[tauri::command]
pub async fn delete_comment<R: Runtime>(
    app: AppHandle<R>,
    doc_id: String,
    id: String,
) -> AppResult<CommentFile> {
    let paths = Paths::new(workspace_root(&app)?);
    let _guard = crate::docs::lock_doc(&paths, &doc_id).await;
    delete_at(&paths, &doc_id, &id).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_paths() -> Paths {
        Paths::new(std::env::temp_dir().join(format!(
            "novion-comments-test-{}",
            crate::paths::short_id()
        )))
    }

    #[tokio::test]
    async fn comments_can_be_added_edited_resolved_and_deleted() {
        let paths = temp_paths();
        paths.ensure_dirs().await.unwrap();

        let file = add_at(
            &paths,
            "d_a",
            "  第一条评论  ",
            "Alice",
            Some(CommentAnchor {
                block: 2,
                quote: "选中的句子".to_string(),
            }),
        )
        .await
        .unwrap();
        assert_eq!(file.comments.len(), 1);
        assert_eq!(file.comments[0].body, "第一条评论");
        assert_eq!(file.comments[0].author, "Alice");
        assert_eq!(file.comments[0].anchor.as_ref().unwrap().block, 2);

        let id = file.comments[0].id.clone();
        let file = update_at(&paths, "d_a", &id, Some("改过的内容"), Some(true))
            .await
            .unwrap();
        assert_eq!(file.comments[0].body, "改过的内容");
        assert!(file.comments[0].resolved);

        let file = delete_at(&paths, "d_a", &id).await.unwrap();
        assert!(file.comments.is_empty());

        purge(&paths, "d_a").await;
        assert!(!paths.comment_file("d_a").unwrap().exists());
        let _ = tokio::fs::remove_dir_all(&paths.root).await;
    }

    #[tokio::test]
    async fn empty_and_oversized_bodies_are_rejected() {
        let paths = temp_paths();
        paths.ensure_dirs().await.unwrap();
        assert!(add_at(&paths, "d_a", "   ", "Alice", None).await.is_err());
        let too_long = "x".repeat(MAX_BODY_CHARS + 1);
        assert!(add_at(&paths, "d_a", &too_long, "Alice", None)
            .await
            .is_err());
        let _ = tokio::fs::remove_dir_all(&paths.root).await;
    }

    #[tokio::test]
    async fn a_missing_thread_reads_as_empty() {
        let paths = temp_paths();
        paths.ensure_dirs().await.unwrap();
        let file = load_at(&paths, "d_none").await.unwrap();
        assert!(file.comments.is_empty());
        assert_eq!(file.rev, 0);
        let _ = tokio::fs::remove_dir_all(&paths.root).await;
    }
}
