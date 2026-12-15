use std::path::{Path, PathBuf};

use tauri::{AppHandle, Manager, Runtime};

use crate::config::Storage;
use crate::error::{AppError, AppResult};
use crate::models::now_ms;

pub struct Paths {
    pub root: PathBuf,
}

/// `~/Library/Mobile Documents/com~apple~CloudDocs/Novion` — the iCloud Drive
/// folder every Mac signed into the same Apple ID syncs.
///
/// macOS only: on other systems this path never exists, `icloud_available`
/// reports false and the UI hides the iCloud switch entirely (see
/// `StorageState::icloud_supported`). Selecting iCloud while it is unavailable
/// is an explicit error, never a silent local fallback.
pub const ICLOUD_REL: &str = "Library/Mobile Documents/com~apple~CloudDocs/Novion";

pub fn document_dir<R: Runtime>(app: &AppHandle<R>) -> AppResult<PathBuf> {
    app.path()
        .document_dir()
        .map_err(|e| AppError::new("no_document_dir", format!("无法获取用户文档目录：{e}")))
}

pub fn local_root<R: Runtime>(app: &AppHandle<R>) -> AppResult<PathBuf> {
    Ok(document_dir(app)?.join("Novion"))
}

/// Where exports and backups land: `~/Downloads/Novion`, falling back to the
/// documents folder on systems without a Downloads directory.
pub fn export_root<R: Runtime>(app: &AppHandle<R>) -> PathBuf {
    app.path()
        .download_dir()
        .or_else(|_| app.path().document_dir())
        .map(|dir| dir.join("Novion"))
        .unwrap_or_else(|_| PathBuf::from("Novion"))
}

pub fn icloud_root<R: Runtime>(app: &AppHandle<R>) -> AppResult<PathBuf> {
    let home = app
        .path()
        .home_dir()
        .map_err(|e| AppError::new("no_home_dir", format!("无法获取用户目录：{e}")))?;
    Ok(home.join(ICLOUD_REL))
}

/// True when iCloud Drive is actually present (signed in + enabled).
pub fn icloud_available<R: Runtime>(app: &AppHandle<R>) -> bool {
    let Ok(root) = icloud_root(app) else {
        return false;
    };
    match root.parent() {
        Some(parent) => parent.is_dir(),
        None => false,
    }
}

/// Chooses the active root without silently changing the user's storage choice.
///
/// Selecting iCloud and then losing it must never fall back to the local folder:
/// that would create a second workspace and later look like data loss. The UI
/// offers an explicit "use local storage" action instead.
pub fn resolve_workspace_root(
    storage: Storage,
    local: PathBuf,
    icloud: PathBuf,
    icloud_available: bool,
) -> AppResult<PathBuf> {
    match storage {
        Storage::Local => Ok(local),
        Storage::Icloud if icloud_available => Ok(icloud),
        Storage::Icloud => Err(AppError::new(
            "storage_unavailable",
            "iCloud Drive is not available right now.",
        )),
    }
}

/// The directory every command reads and writes.
pub fn workspace_root<R: Runtime>(app: &AppHandle<R>) -> AppResult<PathBuf> {
    resolve_workspace_root(
        crate::config::current(app),
        local_root(app)?,
        icloud_root(app)?,
        icloud_available(app),
    )
}

impl Paths {
    pub fn new(root: PathBuf) -> Self {
        Self { root }
    }

    pub async fn ensure_dirs(&self) -> AppResult<()> {
        for dir in [&self.root, &self.docs_dir(), &self.assets_dir()] {
            tokio::fs::create_dir_all(dir)
                .await
                .map_err(|e| AppError::io(&format!("创建目录 {} 失败", dir.display()), e))?;
        }
        Ok(())
    }

    pub fn workspace_file(&self) -> PathBuf {
        self.root.join("workspace.json")
    }

    /// Last known-good `workspace.json`, restored when the main file is
    /// unreadable (an interrupted iCloud download, for example).
    pub fn workspace_backup_file(&self) -> PathBuf {
        self.root.join("workspace.json.bak")
    }

    pub fn docs_dir(&self) -> PathBuf {
        self.root.join("docs")
    }

    pub fn assets_dir(&self) -> PathBuf {
        self.root.join("assets")
    }

    /// Delayed-deletion area for assets. Images removed from a note spend a few
    /// days here so undo and version-history restore can still bring them back.
    pub fn asset_trash_dir(&self) -> PathBuf {
        self.assets_dir().join(".trash")
    }

    /// `docs/<id>.json` — the id is validated so it can never escape `docs/`.
    pub fn doc_file(&self, id: &str) -> AppResult<PathBuf> {
        validate_id(id)?;
        Ok(self.docs_dir().join(format!("{id}.json")))
    }

    /// Previous good body of one document; the recovery panel restores it when
    /// the main file is corrupt.
    pub fn doc_backup_file(&self, id: &str) -> AppResult<PathBuf> {
        validate_id(id)?;
        Ok(self.docs_dir().join(format!("{id}.json.bak")))
    }

    /// Where a corrupt file is parked instead of being deleted or overwritten.
    pub fn corrupt_path(&self, path: &Path) -> PathBuf {
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "corrupt.json".to_string());
        path.with_file_name(format!("{name}.corrupt-{}", now_ms()))
    }

    /// `comments/<docId>.json` — comment threads live beside the documents,
    /// never inside them, so a comment save cannot race the body autosave.
    pub fn comments_dir(&self) -> PathBuf {
        self.root.join("comments")
    }

    pub fn comment_file(&self, id: &str) -> AppResult<PathBuf> {
        validate_id(id)?;
        Ok(self.comments_dir().join(format!("{id}.json")))
    }

    /// `history/<docId>/` — one rolling snapshot file per version.
    pub fn history_dir(&self) -> PathBuf {
        self.root.join("history")
    }

    pub fn history_doc_dir(&self, id: &str) -> AppResult<PathBuf> {
        validate_id(id)?;
        Ok(self.history_dir().join(id))
    }

    /// Resolve a workspace-relative asset path (`assets/x.png`).
    ///
    /// Backslashes are accepted and normalised: a document written on Windows
    /// may carry `assets\img.png`, which means the same file.
    pub fn asset_file(&self, rel: &str) -> AppResult<PathBuf> {
        let normalized = rel.trim().replace('\\', "/");
        let rel = normalized.trim_start_matches('/');
        if !rel.starts_with("assets/") || rel.contains("..") {
            return Err(AppError::invalid(format!("非法的资源路径：{rel}")));
        }
        let path = self.root.join(rel);
        if !path.starts_with(self.assets_dir()) {
            return Err(AppError::invalid("资源路径越界"));
        }
        Ok(path)
    }
}

/// Ids are generated by this app: `d_ab12cd34ef`, `f_1a2b`, `img_9f8e...`
pub fn validate_id(id: &str) -> AppResult<()> {
    let ok = !id.is_empty()
        && id.len() <= 80
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    if ok {
        Ok(())
    } else {
        Err(AppError::invalid(format!("非法 id：{id}")))
    }
}

pub fn short_id() -> String {
    let raw = uuid::Uuid::new_v4().simple().to_string();
    raw[..10].to_string()
}

/// Executable/script extensions are refused for note attachments. The editor
/// hands an attachment to the OS on click, and a shared workspace can contain
/// files the user did not choose themselves.
const BLOCKED_ATTACHMENT_EXTENSIONS: &[&str] = &[
    "app", "bat", "cmd", "com", "command", "cpl", "dmg", "exe", "hta", "jar", "js", "jse", "lnk",
    "msi", "msix", "pkg", "ps1", "psm1", "reg", "scr", "sh", "url", "vb", "vbe", "vbs", "wsf",
    "wsh",
];

/// A safe extension for a non-image attachment. Unlike [`extension_of`] this
/// keeps the original extension instead of forcing `png`, so a PDF stays a PDF
/// and the OS opens it with the right application.
pub fn attachment_extension(name_hint: &str) -> AppResult<String> {
    if name_hint.contains(['/', '\\']) {
        return Err(AppError::invalid("附件名不能包含路径"));
    }
    let ext = name_hint
        .rsplit('.')
        .next()
        .filter(|e| *e != name_hint)
        .unwrap_or("")
        .to_ascii_lowercase();
    let valid =
        !ext.is_empty() && ext.len() <= 12 && ext.chars().all(|c| c.is_ascii_alphanumeric());
    if !valid {
        return Err(AppError::invalid("附件需要有效的文件扩展名"));
    }
    if BLOCKED_ATTACHMENT_EXTENSIONS.contains(&ext.as_str()) {
        return Err(AppError::invalid(format!(
            "出于安全考虑，不能添加可执行文件或脚本：.{ext}"
        )));
    }
    Ok(ext)
}

/// Normalise a user supplied file name into a safe extension.
pub fn extension_of(name_hint: &str) -> String {
    let ext = name_hint
        .rsplit('.')
        .next()
        .filter(|e| *e != name_hint)
        .unwrap_or("png")
        .to_ascii_lowercase();
    match ext.as_str() {
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "avif" | "svg" | "bmp" | "heic" => ext,
        _ => "png".to_string(),
    }
}

pub fn to_display(path: &Path) -> String {
    path.to_string_lossy().to_string()
}
#[cfg(test)]
mod tests {
    use super::*;

    fn roots() -> (PathBuf, PathBuf) {
        (
            PathBuf::from("/local/Novion"),
            PathBuf::from("/icloud/Novion"),
        )
    }

    #[test]
    fn local_storage_never_depends_on_icloud() {
        let (local, icloud) = roots();
        assert_eq!(
            resolve_workspace_root(Storage::Local, local.clone(), icloud, false).unwrap(),
            local
        );
    }

    #[test]
    fn icloud_storage_uses_icloud_when_available() {
        let (local, icloud) = roots();
        assert_eq!(
            resolve_workspace_root(Storage::Icloud, local, icloud.clone(), true).unwrap(),
            icloud
        );
    }

    #[test]
    fn missing_icloud_is_an_error_instead_of_a_silent_local_fallback() {
        let (local, icloud) = roots();
        let err = resolve_workspace_root(Storage::Icloud, local, icloud, false).unwrap_err();
        assert_eq!(err.code, "storage_unavailable");
    }

    #[test]
    fn attachment_extensions_keep_common_documents_but_reject_scripts() {
        assert_eq!(attachment_extension("Spec.PDF").unwrap(), "pdf");
        assert_eq!(attachment_extension("archive.tar.gz").unwrap(), "gz");
        assert_eq!(attachment_extension(".env").unwrap(), "env");
        assert!(attachment_extension("README").is_err());
        assert!(attachment_extension("installer.exe").is_err());
        assert!(attachment_extension("run.JS").is_err());
        assert!(attachment_extension("../escape.pdf").is_err());
    }

    #[test]
    fn corrupt_files_are_parked_next_to_the_original() {
        let paths = Paths::new(PathBuf::from("/workspace"));
        let file = paths.workspace_file();
        let parked = paths.corrupt_path(&file);
        assert_eq!(parked.parent(), file.parent());
        assert!(parked
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("workspace.json.corrupt-"));
    }
}
