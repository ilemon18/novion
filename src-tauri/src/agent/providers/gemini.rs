use reqwest::header::{HeaderMap, HeaderValue, CONTENT_TYPE};
use serde_json::{json, Value};

use crate::error::{AppError, AppResult};

use super::{error_for_status, http_client, metadata_client, sse};
use crate::agent::types::{ModelMessage, ModelTurn, ProviderRecord, ToolCall, ToolDescriptor};

fn headers(provider: &ProviderRecord) -> AppResult<HeaderMap> {
    let mut headers = HeaderMap::new();
    if let Some(key) = provider
        .api_key
        .as_deref()
        .filter(|value| !value.is_empty())
    {
        headers.insert(
            "x-goog-api-key",
            HeaderValue::from_str(key).map_err(|_| AppError::invalid("API Key 含有无效字符"))?,
        );
    }
    Ok(headers)
}

fn request_contents(messages: &[ModelMessage]) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    for message in messages {
        let (role, mut parts): (&str, Vec<Value>) = match message {
            ModelMessage::User(text) => ("user", vec![json!({"text": text})]),
            ModelMessage::Assistant { text, tool_calls } => {
                let mut parts = Vec::new();
                if !text.is_empty() {
                    parts.push(json!({"text": text}));
                }
                for call in tool_calls {
                    parts.push(json!({"functionCall": {
                        "name": call.name,
                        "args": if call.arguments.is_null() { json!({}) } else { call.arguments.clone() },
                    }}));
                }
                ("model", parts)
            }
            ModelMessage::Tool { name, content, .. } => (
                "user",
                vec![json!({"functionResponse": {
                    "name": name,
                    "response": {"content": content},
                }})],
            ),
        };
        if let Some(last) = out.last_mut() {
            if last.get("role").and_then(Value::as_str) == Some(role) {
                if let Some(existing) = last.get_mut("parts").and_then(Value::as_array_mut) {
                    existing.append(&mut parts);
                    continue;
                }
            }
        }
        out.push(json!({"role": role, "parts": parts}));
    }
    out
}

fn parse_chunk(
    value: &Value,
    text: &mut String,
    calls: &mut Vec<ToolCall>,
    on_text: &(dyn Fn(String) + Send + Sync),
) {
    for part in value
        .pointer("/candidates/0/content/parts")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if part.get("thought").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        if let Some(piece) = part.get("text").and_then(Value::as_str) {
            if !piece.is_empty() {
                text.push_str(piece);
                on_text(piece.to_string());
            }
        }
        if let Some(call) = part.get("functionCall") {
            if let Some(name) = call.get("name").and_then(Value::as_str) {
                calls.push(ToolCall {
                    id: format!("call_{}", uuid::Uuid::new_v4().simple()),
                    name: name.to_string(),
                    arguments: call.get("args").cloned().unwrap_or_else(|| json!({})),
                });
            }
        }
    }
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
        .ok_or_else(|| AppError::invalid("请先为该供应商选择模型"))?
        .trim_start_matches("models/");
    let mut body = json!({
        "systemInstruction": {"parts": [{"text": system}]},
        "contents": request_contents(messages),
    });
    if !tools.is_empty() {
        body["tools"] = json!([{
            "functionDeclarations": tools.iter().map(|tool| {
                let mut parameters = tool.input_schema.clone();
                if let Some(object) = parameters.as_object_mut() {
                    object.remove("$schema");
                    object.remove("additionalProperties");
                }
                json!({
                    "name": tool.name,
                    "description": tool.description,
                    "parameters": parameters,
                })
            }).collect::<Vec<_>>()
        }]);
    }
    let response = http_client()?
        .post(format!(
            "{}/models/{}:streamGenerateContent?alt=sse",
            provider.base_url, model
        ))
        .headers(headers(provider)?)
        .json(&body)
        .send()
        .await
        .map_err(|error| AppError::wrap("连接 Gemini 失败", error))?;
    let response = error_for_status(response).await?;
    let is_sse = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.contains("text/event-stream"));
    let mut text = String::new();
    let mut calls = Vec::new();
    if is_sse {
        sse::for_each_event(response, |data| {
            let value: Value = serde_json::from_str(data)
                .map_err(|error| AppError::json("解析 Gemini 流事件失败", error))?;
            if let Some(error) = value.get("error") {
                let message = error
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("Gemini stream failed");
                return Err(AppError::new("provider_error", message));
            }
            parse_chunk(&value, &mut text, &mut calls, on_text);
            Ok(())
        })
        .await?;
    } else {
        let value = response
            .json::<Value>()
            .await
            .map_err(|error| AppError::wrap("解析 Gemini 响应失败", error))?;
        if let Some(chunks) = value.as_array() {
            for chunk in chunks {
                parse_chunk(chunk, &mut text, &mut calls, on_text);
            }
        } else {
            parse_chunk(&value, &mut text, &mut calls, on_text);
        }
    }
    Ok(ModelTurn {
        text,
        tool_calls: calls,
    })
}

pub async fn list_models(provider: &ProviderRecord) -> AppResult<Vec<String>> {
    let response = metadata_client()?
        .get(format!("{}/models", provider.base_url))
        .headers(headers(provider)?)
        .send()
        .await
        .map_err(|error| AppError::wrap("获取 Gemini 模型列表失败", error))?;
    let value = error_for_status(response)
        .await?
        .json::<Value>()
        .await
        .map_err(|error| AppError::wrap("解析 Gemini 模型列表失败", error))?;
    let models = value
        .get("models")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|item| item.get("name").and_then(Value::as_str))
        .map(|name| name.trim_start_matches("models/").to_string())
        .collect::<Vec<_>>();
    if models.is_empty() {
        return Err(AppError::new("provider_error", "Gemini 没有返回可用模型"));
    }
    Ok(models)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn response_normalizes_function_call() {
        let value = json!({"candidates": [{"content": {"parts": [
            {"text": "thinking "},
            {"functionCall": {"name": "list_notes", "args": {"root_only": true}}}
        ]}}]});
        let mut text = String::new();
        let mut calls = Vec::new();
        parse_chunk(&value, &mut text, &mut calls, &|_| {});
        assert_eq!(text, "thinking ");
        assert_eq!(calls[0].name, "list_notes");
        assert_eq!(calls[0].arguments["root_only"], true);
    }
}
