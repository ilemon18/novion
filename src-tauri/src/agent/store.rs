use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager, Runtime};
use url::{Host, Url};

use crate::atomic::{read_json, write_json_atomic};
use crate::error::{AppError, AppResult};

use super::types::{AgentConfig, ChatThread};

fn config_dir<R: Runtime>(app: &AppHandle<R>) -> AppResult<PathBuf> {
    app.path()
        .app_config_dir()
        .map_err(|error| AppError::new("no_config_dir", format!("无法获取配置目录：{error}")))
}

pub fn load_config<R: Runtime>(app: &AppHandle<R>) -> AgentConfig {
    let Ok(dir) = config_dir(app) else {
        return AgentConfig {
            version: 1,
            ..AgentConfig::default()
        };
    };
    let file = dir.join("agent.json");
    let Ok(bytes) = std::fs::read(file) else {
        return AgentConfig {
            version: 1,
            ..AgentConfig::default()
        };
    };
    let mut cfg = serde_json::from_slice::<AgentConfig>(&bytes).unwrap_or_default();
    cfg.version = 1;
    cfg
}

fn set_private(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    let _ = path;
}

pub async fn save_config<R: Runtime>(app: &AppHandle<R>, cfg: &AgentConfig) -> AppResult<()> {
    let file = config_dir(app)?.join("agent.json");
    write_json_atomic(&file, cfg).await?;
    set_private(&file);
    Ok(())
}

fn chat_file<R: Runtime>(app: &AppHandle<R>, workspace: &Path) -> AppResult<PathBuf> {
    let mut hasher = Sha256::new();
    hasher.update(workspace.to_string_lossy().as_bytes());
    let key = hasher.finalize();
    let suffix: String = key.iter().take(8).map(|b| format!("{b:02x}")).collect();
    Ok(config_dir(app)?
        .join("agent-chats")
        .join(format!("{suffix}.json")))
}

pub async fn load_chat<R: Runtime>(app: &AppHandle<R>, workspace: &Path) -> ChatThread {
    let Ok(file) = chat_file(app, workspace) else {
        return ChatThread::default();
    };
    read_json(&file).await.unwrap_or_default()
}

pub async fn save_chat<R: Runtime>(
    app: &AppHandle<R>,
    workspace: &Path,
    chat: &ChatThread,
) -> AppResult<()> {
    let file = chat_file(app, workspace)?;
    write_json_atomic(&file, chat).await?;
    set_private(&file);
    Ok(())
}

pub async fn clear_chat<R: Runtime>(app: &AppHandle<R>, workspace: &Path) -> AppResult<()> {
    let file = chat_file(app, workspace)?;
    match tokio::fs::remove_file(&file).await {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(AppError::io("清空 Agent 对话失败", error)),
    }
}

pub fn normalize_base_url(raw: &str, insecure_http: bool) -> AppResult<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let url = Url::parse(trimmed).map_err(|_| AppError::invalid("Base URL 格式无效"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(AppError::invalid("Base URL 只支持 HTTP 或 HTTPS"));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(AppError::invalid("Base URL 不能包含用户名或密码"));
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err(AppError::invalid("Base URL 不能包含查询参数或片段"));
    }
    if url.scheme() == "http" {
        let loopback = match url.host() {
            Some(Host::Ipv4(ip)) => ip.is_loopback(),
            Some(Host::Ipv6(ip)) => ip.is_loopback(),
            Some(Host::Domain(host)) => host.eq_ignore_ascii_case("localhost"),
            None => false,
        };
        if !loopback && !insecure_http {
            return Err(AppError::new(
                "insecure_url",
                "非本机地址默认必须使用 HTTPS；如确实需要 HTTP，请先显式允许不安全连接",
            ));
        }
    }
    Ok(trimmed.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_https_and_loopback_http() {
        assert_eq!(
            normalize_base_url("https://api.example.com/v1/", false).unwrap(),
            "https://api.example.com/v1"
        );
        assert_eq!(
            normalize_base_url("http://127.0.0.1:11434/v1", false).unwrap(),
            "http://127.0.0.1:11434/v1"
        );
        assert_eq!(
            normalize_base_url("http://localhost:1234/v1", false).unwrap(),
            "http://localhost:1234/v1"
        );
    }

    #[test]
    fn rejects_remote_http_without_explicit_permission() {
        assert_eq!(
            normalize_base_url("http://192.168.1.5:11434/v1", false)
                .unwrap_err()
                .code,
            "insecure_url"
        );
        assert!(normalize_base_url("http://192.168.1.5:11434/v1", true).is_ok());
    }

    #[test]
    fn rejects_credentials_in_urls() {
        assert!(normalize_base_url("https://user:pass@example.com/v1", false).is_err());
        assert!(normalize_base_url("file:///tmp/model", false).is_err());
    }
}
