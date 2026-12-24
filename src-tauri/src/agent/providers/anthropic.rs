use std::collections::BTreeMap;

use reqwest::header::{HeaderMap, HeaderValue, CONTENT_TYPE};
use serde_json::{json, Value};

use crate::error::{AppError, AppResult};

use super::{error_for_status, http_client, metadata_client, sse};
use crate::agent::types::{ModelMessage, ModelTurn, ProviderRecord, ToolCall, ToolDescriptor};

fn headers(provider: &ProviderRecord) -> AppResult<HeaderMap> {
    let mut headers = HeaderMap::new();
    headers.insert("anthropic-version", HeaderValue::from_static("2023-06-01"));
    if let Some(key) = provider
        .api_key
        .as_deref()
        .filter(|value| !value.is_empty())
    {
        let (name, value) = if provider.anthropic_bearer {
            ("authorization", format!("Bearer {key}"))
        } else {
            ("x-api-key", key.to_string())
        };
        let mut value =
            HeaderValue::from_str(&value).map_err(|_| AppError::invalid("API Key 含有无效字符"))?;
        value.set_sensitive(true);
        headers.insert(name, value);
    }
    Ok(headers)
}

fn request_messages(messages: &[ModelMessage]) -> Vec<Value> {
    let mut out: Vec<(String, Vec<Value>)> = Vec::new();
    for message in messages {
        let (role, blocks): (&str, Vec<Value>) = match message {
            ModelMessage::User(text) => ("user", vec![json!({"type": "text", "text": text})]),
            ModelMessage::Assistant { text, tool_calls } => {
                let mut blocks = Vec::new();
                if !text.is_empty() {
                    blocks.push(json!({"type": "text", "text": text}));
                }
                for call in tool_calls {
                    blocks.push(json!({
                        "type": "tool_use",
                        "id": call.id,
                        "name": call.name,
                        "input": if call.arguments.is_null() { json!({}) } else { call.arguments.clone() },
                    }));
                }
                ("assistant", blocks)
            }
            ModelMessage::Tool {
                call_id, content, ..
            } => (
                "user",
                vec![json!({"type": "tool_result", "tool_use_id": call_id, "content": content})],
            ),
        };
        if let Some((last_role, last_blocks)) = out.last_mut() {
            if last_role == role {
                last_blocks.extend(blocks);
                continue;
            }
        }
        out.push((role.to_string(), blocks));
    }
    out.into_iter()
        .map(|(role, content)| json!({"role": role, "content": content}))
        .collect()
}

fn parse_turn(value: &Value) -> ModelTurn {
    let mut turn = ModelTurn::default();
    for block in value
        .get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        match block.get("type").and_then(Value::as_str) {
            Some("text") => {
                if let Some(text) = block.get("text").and_then(Value::as_str) {
                    turn.text.push_str(text);
                }
            }
            Some("tool_use") => {
                if let (Some(id), Some(name)) = (
                    block.get("id").and_then(Value::as_str),
                    block.get("name").and_then(Value::as_str),
                ) {
                    turn.tool_calls.push(ToolCall {
                        id: id.to_string(),
                        name: name.to_string(),
                        arguments: block.get("input").cloned().unwrap_or_else(|| json!({})),
                    });
                }
            }
            _ => {}
        }
    }
    turn
}

enum Block {
    Text,
    Tool {
        id: String,
        name: String,
        args: String,
    },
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
        "system": system,
        "messages": request_messages(messages),
        "max_tokens": 4096,
        "stream": true,
    });
    if !tools.is_empty() {
        body["tools"] = Value::Array(
            tools
                .iter()
                .map(|tool| {
                    json!({
                        "name": tool.name,
                        "description": tool.description,
                        "input_schema": tool.input_schema,
                    })
                })
                .collect(),
        );
    }
    let response = http_client()?
        .post(format!("{}/messages", provider.base_url))
        .headers(headers(provider)?)
        .json(&body)
        .send()
        .await
        .map_err(|error| AppError::wrap("连接 Anthropic 失败", error))?;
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
            .map_err(|error| AppError::wrap("解析 Anthropic 响应失败", error))?;
        return Ok(parse_turn(&value));
    }

    let mut text = String::new();
    let mut blocks: BTreeMap<u64, Block> = BTreeMap::new();
    sse::for_each_event(response, |data| {
        let value: Value = serde_json::from_str(data)
            .map_err(|error| AppError::json("解析 Anthropic 流事件失败", error))?;
        if value.get("type").and_then(Value::as_str) == Some("error") {
            let message = value
                .pointer("/error/message")
                .and_then(Value::as_str)
                .unwrap_or("Anthropic stream failed");
            return Err(AppError::new("provider_error", message));
        }
        match value.get("type").and_then(Value::as_str) {
            Some("content_block_start") => {
                let index = value.get("index").and_then(Value::as_u64).unwrap_or(0);
                let block = &value["content_block"];
                match block.get("type").and_then(Value::as_str) {
                    Some("text") => {
                        let piece = block
                            .get("text")
                            .and_then(Value::as_str)
                            .unwrap_or_default();
                        if !piece.is_empty() {
                            text.push_str(piece);
                            on_text(piece.to_string());
                        }
                        blocks.insert(index, Block::Text);
                    }
                    Some("tool_use") => {
                        blocks.insert(
                            index,
                            Block::Tool {
                                id: block
                                    .get("id")
                                    .and_then(Value::as_str)
                                    .unwrap_or_default()
                                    .to_string(),
                                name: block
                                    .get("name")
                                    .and_then(Value::as_str)
                                    .unwrap_or_default()
                                    .to_string(),
                                args: String::new(),
                            },
                        );
                    }
                    _ => {}
                }
            }
            Some("content_block_delta") => {
                let index = value.get("index").and_then(Value::as_u64).unwrap_or(0);
                let delta = &value["delta"];
                match delta.get("type").and_then(Value::as_str) {
                    Some("text_delta") => {
                        let piece = delta
                            .get("text")
                            .and_then(Value::as_str)
                            .unwrap_or_default();
                        if !piece.is_empty() {
                            text.push_str(piece);
                            on_text(piece.to_string());
                        }
                    }
                    Some("input_json_delta") => {
                        if let Some(Block::Tool { args, .. }) = blocks.get_mut(&index) {
                            args.push_str(
                                delta
                                    .get("partial_json")
                                    .and_then(Value::as_str)
                                    .unwrap_or_default(),
                            );
                        }
                    }
                    _ => {}
                }
            }
            _ => {}
        }
        Ok(())
    })
    .await?;

    let tool_calls = blocks
        .into_values()
        .filter_map(|block| match block {
            Block::Text => None,
            Block::Tool { id, name, args } if !name.is_empty() => Some(ToolCall {
                id: if id.is_empty() {
                    format!("call_{}", uuid::Uuid::new_v4().simple())
                } else {
                    id
                },
                name,
                arguments: serde_json::from_str(&args).unwrap_or_else(|_| json!({})),
            }),
            _ => None,
        })
        .collect();
    Ok(ModelTurn { text, tool_calls })
}

pub async fn list_models(provider: &ProviderRecord) -> AppResult<Vec<String>> {
    let response = metadata_client()?
        .get(format!("{}/models?limit=100", provider.base_url))
        .headers(headers(provider)?)
        .send()
        .await
        .map_err(|error| AppError::wrap("获取 Anthropic 模型列表失败", error))?;
    let value = error_for_status(response)
        .await?
        .json::<Value>()
        .await
        .map_err(|error| AppError::wrap("解析 Anthropic 模型列表失败", error))?;
    let models = value
        .get("data")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|item| item.get("id").and_then(Value::as_str))
        .map(str::to_string)
        .collect::<Vec<_>>();
    if models.is_empty() {
        return Err(AppError::new(
            "provider_error",
            "Anthropic 没有返回可用模型",
        ));
    }
    Ok(models)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn bearer_and_api_key_headers_are_mutually_exclusive() {
        let mut provider = ProviderRecord {
            api_key: Some("test-key".into()),
            ..Default::default()
        };
        let api = headers(&provider).unwrap();
        assert_eq!(api["x-api-key"], "test-key");
        assert!(!api.contains_key("authorization"));
        provider.anthropic_bearer = true;
        let bearer = headers(&provider).unwrap();
        assert_eq!(bearer["authorization"], "Bearer test-key");
        assert!(!bearer.contains_key("x-api-key"));
    }

    #[test]
    fn response_normalizes_text_and_tool_use() {
        let turn = parse_turn(&json!({"content": [
            {"type": "text", "text": "hello"},
            {"type": "tool_use", "id": "c1", "name": "search_notes", "input": {"query": "x"}}
        ]}));
        assert_eq!(turn.text, "hello");
        assert_eq!(turn.tool_calls[0].name, "search_notes");
    }
}
