//! Local CLI sessions use their own login. Only Novion executes the returned tool requests.
use std::{env, path::PathBuf, process::Stdio, time::Duration};

use serde_json::json;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    time::timeout,
};

use super::types::{
    ModelMessage, ModelTurn, ProviderKind, ProviderRecord, ToolCall, ToolDescriptor,
};
use crate::error::{AppError, AppResult};

const CLIENTS: [(&str, &str); 2] = [("codex", "Codex"), ("claude", "Claude Code")];

fn search_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<_> = env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .filter(|p| p.is_absolute())
        .collect();
    if let Some(home) = env::home_dir() {
        dirs.extend(
            [
                ".volta/bin",
                ".local/bin",
                ".npm-global/bin",
                ".bun/bin",
                ".asdf/shims",
                ".local/share/mise/shims",
            ]
            .map(|p| home.join(p)),
        );
    }
    #[cfg(unix)]
    dirs.extend(["/opt/homebrew/bin", "/usr/local/bin"].map(PathBuf::from));
    #[cfg(windows)]
    if let Some(dir) = env::var_os("APPDATA") {
        dirs.push(PathBuf::from(dir).join("npm"));
    }
    dirs
}

async fn executable(name: &str, dirs: &[PathBuf]) -> Option<PathBuf> {
    let override_path = env::var_os(format!("{}_CLI_PATH", name.to_ascii_uppercase()))
        .map(PathBuf::from)
        .filter(|p| p.is_absolute());
    let extensions = if cfg!(windows) {
        &[".exe", ".cmd"][..]
    } else {
        &[""][..]
    };
    let candidates: Vec<_> = dirs
        .iter()
        .flat_map(|dir| {
            extensions
                .iter()
                .map(move |ext| dir.join(format!("{name}{ext}")))
        })
        .collect();
    for path in override_path.into_iter().chain(candidates) {
        let Ok(metadata) = tokio::fs::metadata(&path).await else {
            continue;
        };
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if metadata.permissions().mode() & 0o111 == 0 {
                continue;
            }
        }
        if metadata.is_file() {
            return Some(path);
        }
    }
    None
}

pub async fn discover() -> Vec<ProviderRecord> {
    let dirs = search_dirs();
    let mut found = Vec::new();
    for (name, label) in CLIENTS {
        if executable(name, &dirs).await.is_some() {
            found.push(ProviderRecord {
                id: format!("local:{name}"),
                name: format!("{label} CLI"),
                kind: ProviderKind::LocalCli,
                source: "local_cli".into(),
                models: vec!["default".into()],
                default_model: Some("default".into()),
                ..Default::default()
            });
        }
    }
    found
}

fn parse_turn(output: &str) -> AppResult<ModelTurn> {
    let raw = output.trim();
    let body = raw
        .strip_prefix("```json")
        .and_then(|s| s.strip_suffix("```"))
        .unwrap_or(raw)
        .trim();
    let Ok(value) = serde_json::from_str::<serde_json::Value>(body) else {
        if raw.is_empty() {
            return Err(AppError::invalid("CLI 未返回内容"));
        }
        if body.starts_with('{') && body.contains("novionTool") {
            return Err(AppError::new("cli_format", "工具请求不是有效 JSON"));
        }
        return Ok(ModelTurn {
            text: raw.into(),
            ..Default::default()
        });
    };
    if let Some(call) = value.get("novionTool") {
        let name = call["name"]
            .as_str()
            .filter(|name| !name.trim().is_empty() && call["arguments"].is_object())
            .ok_or_else(|| AppError::new("cli_format", "无效的工具请求"))?;
        return Ok(ModelTurn {
            text: String::new(),
            tool_calls: vec![ToolCall {
                id: format!("cli_{}", uuid::Uuid::new_v4().simple()),
                name: name.into(),
                arguments: call["arguments"].clone(),
            }],
        });
    }
    Ok(ModelTurn {
        text: value["answer"].as_str().unwrap_or(raw).into(),
        ..Default::default()
    })
}

pub async fn complete(
    provider: &ProviderRecord,
    system: &str,
    messages: &[ModelMessage],
    tools: &[ToolDescriptor],
) -> AppResult<ModelTurn> {
    let name = match provider.id.as_str() {
        "local:codex" => "codex",
        "local:claude" => "claude",
        _ => return Err(AppError::invalid("未知的本地 CLI")),
    };
    let dirs = search_dirs();
    let path = executable(name, &dirs)
        .await
        .ok_or_else(|| AppError::not_found("找不到本地 CLI，请重新扫描"))?;
    let mut command = Command::new(&path);
    if let Ok(path) = env::join_paths(
        path.parent()
            .into_iter()
            .chain(dirs.iter().map(|d| d.as_path())),
    ) {
        command.env("PATH", path);
    }
    if name == "codex" {
        command.args([
            "exec",
            "--ephemeral",
            "--skip-git-repo-check",
            "--ignore-user-config",
            "--sandbox",
            "read-only",
            "--disable",
            "shell_tool",
            "--disable",
            "plugins",
            "--web-search",
            "disabled",
            "--color",
            "never",
            "-",
        ]);
    } else {
        command.args([
            "--print",
            "--output-format",
            "text",
            "--no-session-persistence",
            "--strict-mcp-config",
            "--tools",
            "",
        ]);
    }
    let data = json!({"tools": tools, "messages": messages});
    let prompt = format!(
        r#"{system}

Continue the supplied conversation. Do not use native CLI tools. Respond with one JSON object only:
{{"answer":"final answer"}} or {{"novionTool":{{"name":"tool name","arguments":{{}}}}}}.
Novion executes one requested tool and returns its result in the next conversation.
{data}"#
    );
    let mut attempt = 0;
    loop {
        let result = run_command(&mut command, &prompt, &provider.name).await;
        if attempt == 0 && matches!(&result,Err(e) if e.code=="cli_format") {
            attempt += 1;
            continue;
        }
        return result;
    }
}

// Only expose known diagnostic categories. CLI logs may contain note text or credentials.
fn cli_failure(label: &str, stderr: &[u8]) -> AppError {
    let msg = String::from_utf8_lossy(stderr).to_ascii_lowercase();
    let (code, hint) = if [
        "not logged in",
        "please log in",
        "please run /login",
        "unauthorized",
        "authentication failed",
    ]
    .iter()
    .any(|s| msg.contains(s))
    {
        ("cli_login", "请在终端重新登录")
    } else if [
        "unexpected argument",
        "unknown option",
        "unknown flag",
        "unrecognized option",
    ]
    .iter()
    .any(|s| msg.contains(s))
    {
        ("cli_version", "命令参数不兼容，请检查 CLI 版本")
    } else {
        ("cli_error", "调用失败，请检查 CLI 版本及登录状态")
    };
    AppError::new(code, format!("{label} {hint}"))
}

async fn run_command(command: &mut Command, prompt: &str, label: &str) -> AppResult<ModelTurn> {
    let run = async {
        let mut child = command
            .current_dir(env::temp_dir())
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| AppError::io("无法启动本地 CLI", e))?;
        let mut input = child
            .stdin
            .take()
            .ok_or_else(|| AppError::invalid("无法打开 CLI 输入"))?;
        let mut errors = child
            .stderr
            .take()
            .ok_or_else(|| AppError::invalid("无法打开 CLI 错误输出"))?;
        let write = async move { input.write_all(prompt.as_bytes()).await };
        let diagnostics = async move {
            let mut sample = Vec::new();
            let _ = (&mut errors).take(8192).read_to_end(&mut sample).await;
            let _ = tokio::io::copy(&mut errors, &mut tokio::io::sink()).await;
            sample
        };
        let (written, output, stderr) = tokio::join!(write, child.wait_with_output(), diagnostics);
        let output = output.map_err(|e| AppError::io("读取 CLI 失败", e))?;
        if !output.status.success() {
            return Err(cli_failure(label, &stderr));
        }
        written.map_err(|e| AppError::io("无法写入 CLI", e))?;
        parse_turn(&String::from_utf8_lossy(&output.stdout))
    };
    timeout(Duration::from_secs(240), run)
        .await
        .map_err(|_| AppError::new("cli_timeout", "本地 CLI 响应超时"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn errors_hide_cli_output() {
        let err = cli_failure("Codex", b"unexpected argument private-note");
        assert_eq!(err.code, "cli_version");
        assert!(!err.message.contains("private-note"));
        assert_eq!(cli_failure("Claude", b"not logged in").code, "cli_login");
        assert!(parse_turn(r#"{"novionTool":{"name":"create_note","arguments":null}}"#).is_err());
    }

    #[test]
    fn cli_tool_requests_return_to_the_approval_loop() {
        let turn =
            parse_turn(r#"{"novionTool":{"name":"create_note","arguments":{"title":"draft"}}}"#)
                .unwrap();
        assert_eq!(turn.tool_calls[0].name, "create_note");
        assert_eq!(turn.tool_calls[0].arguments["title"], "draft");
        assert!(turn.text.is_empty());
        assert_eq!(parse_turn(r#"{"answer":"done"}"#).unwrap().text, "done");
        assert_eq!(parse_turn("plain reply").unwrap().text, "plain reply");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn subprocess_round_trip_uses_stdin() {
        let mut command = Command::new("/bin/cat");
        let turn = run_command(&mut command, r#"{"answer":"本地 CLI"}"#, "test")
            .await
            .unwrap();
        assert_eq!(turn.text, "本地 CLI");
    }

    #[test]
    fn runtime_providers_preserve_user_selection_without_saving_cli_records() {
        use super::super::{types::AgentConfig, view};
        let mut config = AgentConfig {
            local: CLIENTS
                .iter()
                .map(|(name, _)| ProviderRecord {
                    id: format!("local:{name}"),
                    kind: ProviderKind::LocalCli,
                    default_model: Some("default".into()),
                    ..Default::default()
                })
                .collect(),
            ..Default::default()
        };
        assert_eq!(
            view(&config).default_provider_id.as_deref(),
            Some("local:codex")
        );
        config.default_provider_id = Some("local:claude".into());
        assert_eq!(
            view(&config).default_provider_id.as_deref(),
            Some("local:claude")
        );
        assert_eq!(json!(view(&config))["providers"][0]["kind"], "local_cli");
        assert!(json!(config).get("local").is_none());
        config.local.pop();
        assert!(view(&config).default_provider_id.is_none());
    }

    #[tokio::test]
    async fn resolves_executable_in_extra_directory() {
        let file = env::current_exe().unwrap();
        let name = file.file_stem().unwrap().to_str().unwrap();
        assert_eq!(
            executable(name, &[file.parent().unwrap().to_owned()]).await,
            Some(file)
        );
    }
}
