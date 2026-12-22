use std::collections::BTreeMap;

use reqwest::header::CONTENT_TYPE;
use serde_json::{json, Value};

use crate::error::{AppError, AppResult};

use super::http_client;
use super::{bearer_headers, error_for_status, metadata_client, sse};
use crate::agent::types::{ModelMessage, ModelTurn, ProviderRecord, ToolCall, ToolDescriptor};

fn request_messages(system: &str, messages: &[ModelMessage]) -> Vec<Value> {
    let mut out = vec![json!({"role": "system", "content": system})];
    for message in messages {
        match message {
            ModelMessage::User(text) => out.push(json!({"role": "user", "content": text})),
            ModelMessage::Assistant { text, tool_calls } => {
                let mut item = json!({"role": "assistant", "content": if text.is_empty() { Value::Null } else { json!(text) }});
                if !tool_calls.is_empty() {
                    item["tool_calls"] = Value::Array(
                        tool_calls
                            .iter()
                            .map(|call| {
                                let args = serde_json::to_string(&call.arguments)
                                    .unwrap_or_else(|_| "{}".into());
                                json!({
                                    "id": call.id,
                                    "type": "function",
                                    "function": {"name": call.name, "arguments": args}
                                })
                            })
                            .collect(),
                    );
                }
                out.push(item);
            }
            ModelMessage::Tool {
                call_id, content, ..
            } => {
                out.push(json!({"role": "tool", "tool_call_id": call_id, "content": content}));
            }
        }
    }
    out
}

fn request_tools(tools: &[ToolDescriptor]) -> Vec<Value> {
    tools
        .iter()
        .map(|tool| {
            json!({
                "type": "function",
                "function": {
                    "name": tool.name,
                    "description": tool.description,
                    "parameters": tool.input_schema,
                }
            })
        })
        .collect()
}

fn parse_arguments(raw: &str) -> Value {
    serde_json::from_str(raw).unwrap_or(Value::Null)
}

#[derive(Default)]
struct PendingCall {
    id: String,
    name: String,
    arguments: String,
}

fn parse_message(value: &Value) -> ModelTurn {
    let message = &value["choices"][0]["message"];
    let text = message
        .get("content")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let tool_calls = message
        .get("tool_calls")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .enumerate()
        .filter_map(|(index, call)| {
            let name = call.pointer("/function/name")?.as_str()?.to_string();
            let id = call
                .get("id")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| format!("call_{index}"));
            let arguments = call
                .pointer("/function/arguments")
                .and_then(Value::as_str)
                .map(parse_arguments)
                .unwrap_or_else(|| {
                    call.pointer("/function/arguments")
                        .cloned()
                        .unwrap_or(Value::Null)
                });
            Some(ToolCall {
                id,
                name,
                arguments,
            })
        })
        .collect();
    ModelTurn { text, tool_calls }
}

pub async fn complete(
    provider: &ProviderRecord,
    system: &str,
    messages: &[ModelMessage],
    tools: &[ToolDescriptor],
    on_text: &(dyn Fn(String) + Send + Sync),
) -> AppResult<ModelTurn> {
    let model = provider
        .default_model
        .as_deref()
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| AppError::invalid("请先为该供应商选择模型"))?;
    let mut body = json!({
        "model": model,
        "messages": request_messages(system, messages),
        "stream": true,
    });
    if !tools.is_empty() {
        body["tools"] = Value::Array(request_tools(tools));
        body["tool_choice"] = json!("auto");
    }
    let response = http_client()?
        .post(format!("{}/chat/completions", provider.base_url))
        .headers(bearer_headers(provider.api_key.as_deref())?)
        .json(&body)
        .send()
        .await
        .map_err(|error| AppError::wrap("连接模型服务失败", error))?;
    let response = error_for_status(response).await?;
    let is_sse = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.contains("text/event-stream"));
    if !is_sse {
        let value = response
            .json::<Value>()
            .await
            .map_err(|error| AppError::wrap("解析模型响应失败", error))?;
        return Ok(parse_message(&value));
    }

    let mut text = String::new();
    let mut calls: BTreeMap<u64, PendingCall> = BTreeMap::new();
    sse::for_each_event(response, |data| {
        let value: Value = serde_json::from_str(data)
            .map_err(|error| AppError::json("解析 OpenAI 流事件失败", error))?;
        if let Some(error) = value.get("error") {
            let message = error
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("OpenAI-compatible stream failed");
            return Err(AppError::new("provider_error", message));
        }
        if let Some(delta) = value.pointer("/choices/0/delta") {
            if let Some(piece) = delta.get("content").and_then(Value::as_str) {
                if !piece.is_empty() {
                    text.push_str(piece);
                    on_text(piece.to_string());
                }
            }
            if let Some(items) = delta.get("tool_calls").and_then(Value::as_array) {
                for item in items {
                    let index = item.get("index").and_then(Value::as_u64).unwrap_or(0);
                    let pending = calls.entry(index).or_default();
                    if let Some(id) = item.get("id").and_then(Value::as_str) {
                        pending.id = id.to_string();
                    }
                    if let Some(name) = item.pointer("/function/name").and_then(Value::as_str) {
                        pending.name.push_str(name);
                    }
                    if let Some(args) = item.pointer("/function/arguments").and_then(Value::as_str)
                    {
                        pending.arguments.push_str(args);
                    }
                }
            }
        }
        Ok(())
    })
    .await?;

    let tool_calls = calls
        .into_values()
        .filter(|call| !call.name.is_empty())
        .enumerate()
        .map(|(index, call)| ToolCall {
            id: if call.id.is_empty() {
                format!("call_{index}")
            } else {
                call.id
            },
            name: call.name,
            arguments: parse_arguments(&call.arguments),
        })
        .collect();
    Ok(ModelTurn { text, tool_calls })
}

pub async fn list_models(provider: &ProviderRecord) -> AppResult<Vec<String>> {
    let response = metadata_client()?
        .get(format!("{}/models", provider.base_url))
        .headers(bearer_headers(provider.api_key.as_deref())?)
        .send()
        .await
        .map_err(|error| AppError::wrap("获取模型列表失败", error))?;
    let value = error_for_status(response)
        .await?
        .json::<Value>()
        .await
        .map_err(|error| AppError::wrap("解析模型列表失败", error))?;
    let models = value
        .get("data")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|item| item.get("id").and_then(Value::as_str))
        .map(str::to_string)
        .collect::<Vec<_>>();
    if models.is_empty() {
        return Err(AppError::new("provider_error", "模型服务没有返回可用模型"));
    }
    Ok(models)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn non_stream_response_normalizes_tool_calls() {
        let turn = parse_message(&json!({"choices": [{"message": {
            "content": "checking",
            "tool_calls": [{"id": "c1", "type": "function", "function": {
                "name": "get_note", "arguments": "{\"note_id\":\"d_1\"}"
            }}]
        }}]}));
        assert_eq!(turn.text, "checking");
        assert_eq!(turn.tool_calls[0].name, "get_note");
        assert_eq!(turn.tool_calls[0].arguments["note_id"], "d_1");
    }
}
