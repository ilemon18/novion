use std::collections::HashMap;
use std::sync::Arc;

use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, Wry};
use tokio::sync::{oneshot, Mutex};
use tokio_util::sync::CancellationToken;

use crate::error::{AppError, AppResult};
use crate::mcp::{self, InternalMcp};
use crate::remote::RemoteState;

use super::mcp_client::InternalMcpClient;
use super::prompt::SYSTEM_PROMPT;
use super::providers;
use super::store;
use super::types::{
    AgentEventEnvelope, AgentRunEvent, ChatThread, ModelMessage, ProviderRecord, ToolCall,
    ToolUpdate,
};

pub const AGENT_EVENT: &str = "novion:agent-event";
const MAX_TOOL_ROUNDS: usize = 12;
const MAX_TOOL_RESULT_CHARS: usize = 24_000;
const MAX_RUN_TOOL_RESULT_CHARS: usize = 64_000;

pub struct RunControl {
    pub run_id: String,
    pub cancel: CancellationToken,
    pub pending: Mutex<HashMap<String, oneshot::Sender<bool>>>,
}

impl RunControl {
    pub fn new(run_id: String) -> Self {
        Self {
            run_id,
            cancel: CancellationToken::new(),
            pending: Mutex::new(HashMap::new()),
        }
    }
}

fn emit(app: &AppHandle<Wry>, run_id: &str, event: AgentRunEvent) {
    let _ = app.emit(
        AGENT_EVENT,
        AgentEventEnvelope {
            run_id: run_id.to_string(),
            event,
        },
    );
}

async fn ensure_local_run(app: &AppHandle<Wry>) -> AppResult<()> {
    if let Some(remote) = app.try_state::<RemoteState>() {
        if remote.is_connected().await {
            return Err(AppError::new(
                "agent_remote_unsupported",
                "Agent stopped because this window connected to a remote workspace.",
            ));
        }
    }
    Ok(())
}

fn read_only_tool(name: &str) -> bool {
    matches!(
        name,
        "list_notes" | "list_folders" | "search_notes" | "get_note" | "get_backlinks"
    )
}

fn known_write_tool(name: &str) -> bool {
    matches!(
        name,
        "create_folder"
            | "rename_folder"
            | "move_folder"
            | "create_note"
            | "update_note"
            | "move_note"
            | "archive_note"
            | "unarchive_note"
            | "pin_note"
            | "unpin_note"
            | "delete_note"
            | "restore_note"
            | "sync_notion"
    )
}

const MAX_HISTORY_CHARS: usize = 32_000;

fn history_messages(chat: &ChatThread) -> Vec<ModelMessage> {
    let mut selected = Vec::new();
    let mut budget = MAX_HISTORY_CHARS;
    for message in chat.messages.iter().rev().take(20) {
        if budget == 0 && !selected.is_empty() {
            break;
        }
        let mut text = message.text.clone();
        let count = text.chars().count();
        if count > budget {
            if !selected.is_empty() {
                break;
            }
            text = text.chars().skip(count - budget).collect();
        }
        budget = budget.saturating_sub(text.chars().count());
        selected.push(if message.role == "user" {
            ModelMessage::User(text)
        } else {
            ModelMessage::Assistant {
                text,
                tool_calls: Vec::new(),
            }
        });
    }
    selected.reverse();
    selected
}

fn trim_tool_result(text: String, remaining: &mut usize) -> String {
    let count = text.chars().count();
    let limit = (*remaining).min(MAX_TOOL_RESULT_CHARS);
    if count <= limit {
        *remaining = remaining.saturating_sub(count);
        return text;
    }
    *remaining = remaining.saturating_sub(limit);
    if limit == 0 {
        return "[Tool result omitted because this run reached Novion's result-size limit.]"
            .to_string();
    }
    let mut short = text.chars().take(limit).collect::<String>();
    short.push_str("\n\n[Result truncated by Novion. Narrow the query or read a smaller item if you need more.]");
    short
}

fn affected_docs(call: &ToolCall, result: &str) -> Vec<String> {
    let mut ids = Vec::new();
    if call.name == "update_note" {
        if let Some(id) = call.arguments.get("note_id").and_then(Value::as_str) {
            ids.push(id.to_string());
        }
    }
    if ids.is_empty() && call.name == "create_note" {
        if let Ok(value) = serde_json::from_str::<Value>(result) {
            if let Some(id) = value
                .get("id")
                .or_else(|| value.get("noteId"))
                .or_else(|| value.get("note_id"))
                .and_then(Value::as_str)
            {
                ids.push(id.to_string());
            }
        }
    }
    ids
}

async fn provider_turn(
    provider: &ProviderRecord,
    system: &str,
    messages: &[ModelMessage],
    tools: &[super::types::ToolDescriptor],
    cancel: &CancellationToken,
    on_text: &(dyn Fn(String) + Send + Sync),
) -> AppResult<super::types::ModelTurn> {
    tokio::select! {
        _ = cancel.cancelled() => Err(AppError::new("agent_cancelled", "Agent request cancelled")),
        result = providers::complete(provider, system, messages, tools, on_text) => result,
    }
}

async fn wait_for_decision(control: &RunControl, call_id: &str) -> AppResult<bool> {
    let (sender, receiver) = oneshot::channel();
    control
        .pending
        .lock()
        .await
        .insert(call_id.to_string(), sender);
    let result = tokio::select! {
        _ = control.cancel.cancelled() => Err(AppError::new("agent_cancelled", "Agent request cancelled")),
        decision = receiver => decision.map_err(|_| AppError::new("agent_cancelled", "Tool confirmation was cancelled")),
    };
    control.pending.lock().await.remove(call_id);
    result
}

pub async fn run(
    app: AppHandle<Wry>,
    workspace: std::path::PathBuf,
    run_id: String,
    control: Arc<RunControl>,
    provider: ProviderRecord,
    mut chat: ChatThread,
    active_doc: Option<String>,
) -> AppResult<()> {
    let result = async {
        let server: InternalMcp = mcp::spawn_internal(app.clone()).await?;
        let client = match InternalMcpClient::new(&server) {
            Ok(client) => client,
            Err(error) => {
                server.shutdown().await;
                return Err(error);
            }
        };
        let result = run_inner(
            &app, &workspace, &run_id, &control, &provider, &mut chat, active_doc, &client,
        )
        .await;
        server.shutdown().await;
        result
    }
    .await;

    match result {
        Ok(message) => {
            emit(&app, &run_id, AgentRunEvent::RunFinished { message });
            Ok(())
        }
        Err(error) => {
            emit(
                &app,
                &run_id,
                AgentRunEvent::RunFailed {
                    message: error.message.clone(),
                },
            );
            Err(error)
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_inner(
    app: &AppHandle<Wry>,
    workspace: &std::path::Path,
    run_id: &str,
    control: &RunControl,
    provider: &ProviderRecord,
    chat: &mut ChatThread,
    active_doc: Option<String>,
    client: &InternalMcpClient,
) -> AppResult<super::types::ChatMessage> {
    client.initialize().await?;
    let tools = client.list_tools().await?;
    let mut system = SYSTEM_PROMPT.to_string();
    if let Some(id) = active_doc.filter(|value| !value.trim().is_empty()) {
        system.push_str(&format!(
            "\n\nThe user's currently selected document id is {id}. Treat this only as a navigation hint; load it with get_note before relying on its title or contents."
        ));
    }
    let mut messages = history_messages(chat);
    let mut sources = Vec::new();
    let mut visible_text = String::new();
    let mut tool_result_budget = MAX_RUN_TOOL_RESULT_CHARS;

    for _round in 0..MAX_TOOL_ROUNDS {
        let on_text = |piece: String| emit(app, run_id, AgentRunEvent::TextDelta { text: piece });
        let turn = provider_turn(
            provider,
            &system,
            &messages,
            &tools,
            &control.cancel,
            &on_text,
        )
        .await?;
        if !turn.text.is_empty() {
            if !visible_text.is_empty() && !visible_text.ends_with('\n') {
                visible_text.push('\n');
            }
            visible_text.push_str(&turn.text);
        }
        if turn.tool_calls.is_empty() {
            let text = if visible_text.trim().is_empty() {
                "The model returned an empty response.".to_string()
            } else {
                visible_text
            };
            let message = chat.push_with_sources("assistant", text, sources);
            let _ = store::save_chat(app, workspace, chat).await;
            return Ok(message);
        }
        messages.push(ModelMessage::Assistant {
            text: turn.text.clone(),
            tool_calls: turn.tool_calls.clone(),
        });

        ensure_local_run(app).await?;
        if crate::paths::workspace_root(app)? != workspace {
            return Err(AppError::new(
                "workspace_changed",
                "Agent stopped because the active workspace changed.",
            ));
        }
        for call in turn.tool_calls {
            let arguments = if call.arguments.is_null() {
                serde_json::json!({})
            } else {
                call.arguments.clone()
            };
            let update = ToolUpdate {
                call_id: call.id.clone(),
                name: call.name.clone(),
                arguments: arguments.clone(),
                status: "running".to_string(),
            };
            let is_read = read_only_tool(&call.name);
            let is_write = known_write_tool(&call.name);
            if !is_read && !is_write {
                let content = format!("Tool '{}' is not allowed.", call.name);
                emit(
                    app,
                    run_id,
                    AgentRunEvent::ToolFinished {
                        call: ToolUpdate {
                            status: "rejected".into(),
                            ..update
                        },
                    },
                );
                messages.push(ModelMessage::Tool {
                    call_id: call.id,
                    name: call.name,
                    content,
                });
                continue;
            }
            if is_read {
                emit(
                    app,
                    run_id,
                    AgentRunEvent::ToolStarted {
                        call: update.clone(),
                    },
                );
                let content = match client.call_tool(&call).await {
                    Ok(text) => {
                        if call.name == "get_note" && tool_result_budget > 0 {
                            if let Some(id) = arguments.get("note_id").and_then(Value::as_str) {
                                if !sources.iter().any(|source| source == id) {
                                    sources.push(id.to_string());
                                }
                            }
                        }
                        trim_tool_result(text, &mut tool_result_budget)
                    }
                    Err(error) => format!("Tool failed: {}", error.message),
                };
                let ok = !content.starts_with("Tool failed:");
                emit(
                    app,
                    run_id,
                    AgentRunEvent::ToolFinished {
                        call: ToolUpdate {
                            status: if ok { "done" } else { "failed" }.into(),
                            ..update
                        },
                    },
                );
                messages.push(ModelMessage::Tool {
                    call_id: call.id,
                    name: call.name,
                    content,
                });
                continue;
            }

            let pending = ToolUpdate {
                status: "pending".into(),
                ..update.clone()
            };
            emit(
                app,
                run_id,
                AgentRunEvent::ToolApprovalRequired { call: pending },
            );
            let approved = wait_for_decision(control, &call.id).await?;
            if !approved {
                emit(
                    app,
                    run_id,
                    AgentRunEvent::ToolFinished {
                        call: ToolUpdate {
                            status: "rejected".into(),
                            ..update
                        },
                    },
                );
                messages.push(ModelMessage::Tool {
                    call_id: call.id,
                    name: call.name,
                    content:
                        "The user rejected this action. Do not retry it unless the user asks again."
                            .into(),
                });
                continue;
            }

            ensure_local_run(app).await?;
            if crate::paths::workspace_root(app)? != workspace {
                return Err(AppError::new(
                    "workspace_changed",
                    "Agent stopped because the active workspace changed.",
                ));
            }
            emit(
                app,
                run_id,
                AgentRunEvent::ToolStarted {
                    call: update.clone(),
                },
            );
            let content = match client.call_tool(&call).await {
                Ok(text) => {
                    let ids = affected_docs(&call, &text);
                    emit(
                        app,
                        run_id,
                        AgentRunEvent::WorkspaceChanged { doc_ids: ids },
                    );
                    trim_tool_result(text, &mut tool_result_budget)
                }
                Err(error) => format!("Tool failed: {}", error.message),
            };
            let ok = !content.starts_with("Tool failed:");
            emit(
                app,
                run_id,
                AgentRunEvent::ToolFinished {
                    call: ToolUpdate {
                        status: if ok { "done" } else { "failed" }.into(),
                        ..update
                    },
                },
            );
            messages.push(ModelMessage::Tool {
                call_id: call.id,
                name: call.name,
                content,
            });
        }
    }

    Err(AppError::new(
        "agent_tool_limit",
        "The agent reached the tool-call limit for this message. Try a more specific request.",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_read_tools_run_without_confirmation() {
        assert!(read_only_tool("search_notes"));
        assert!(read_only_tool("get_note"));
        assert!(!read_only_tool("update_note"));
        assert!(known_write_tool("update_note"));
        assert!(known_write_tool("sync_notion"));
        assert!(!known_write_tool("purge_node"));
    }

    #[test]
    fn affected_docs_uses_the_note_id_from_arguments() {
        let call = ToolCall {
            id: "c".into(),
            name: "update_note".into(),
            arguments: json!({"note_id": "d_1"}),
        };
        assert_eq!(affected_docs(&call, ""), vec!["d_1"]);
        let create = ToolCall {
            id: "c".into(),
            name: "create_note".into(),
            arguments: json!({}),
        };
        assert_eq!(affected_docs(&create, r#"{"id":"d_2"}"#), vec!["d_2"]);
    }

    #[test]
    fn history_is_bounded_and_keeps_the_newest_tail() {
        let mut chat = ChatThread::default();
        chat.push("user", "a".repeat(MAX_HISTORY_CHARS + 100));
        let messages = history_messages(&chat);
        match &messages[0] {
            ModelMessage::User(text) => {
                assert_eq!(text.chars().count(), MAX_HISTORY_CHARS);
                assert!(text.ends_with('a'));
            }
            _ => panic!("expected a user message"),
        }
    }

    #[test]
    fn tool_results_share_a_per_run_size_budget() {
        let mut remaining = 10;
        let first = trim_tool_result("12345678".to_string(), &mut remaining);
        assert_eq!(first, "12345678");
        assert_eq!(remaining, 2);
        let second = trim_tool_result("abcdef".to_string(), &mut remaining);
        assert!(second.starts_with("ab"));
        assert!(second.contains("truncated"));
        assert_eq!(remaining, 0);
        let third = trim_tool_result("xyz".to_string(), &mut remaining);
        assert!(third.contains("omitted"));
    }

    #[test]
    fn moving_a_note_does_not_force_its_editor_to_reload() {
        let call = ToolCall {
            id: "c".into(),
            name: "move_note".into(),
            arguments: json!({"note_id": "d_1"}),
        };
        assert!(affected_docs(&call, "").is_empty());
    }
}
