use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE};
use serde_json::{json, Value};

use crate::error::{AppError, AppResult};
use crate::mcp::InternalMcp;

use super::types::{ToolCall, ToolDescriptor};

pub struct InternalMcpClient {
    endpoint: String,
    token: String,
    http: reqwest::Client,
    next_id: AtomicU64,
}

impl InternalMcpClient {
    pub fn new(server: &InternalMcp) -> AppResult<Self> {
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(300))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|error| AppError::wrap("创建内部 MCP 客户端失败", error))?;
        Ok(Self {
            endpoint: server.endpoint.clone(),
            token: server.token.clone(),
            http,
            next_id: AtomicU64::new(1),
        })
    }

    async fn rpc(&self, method: &str, params: Value) -> AppResult<Value> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let response = self
            .http
            .post(&self.endpoint)
            .header(CONTENT_TYPE, "application/json")
            .header(ACCEPT, "application/json, text/event-stream")
            .header(AUTHORIZATION, format!("Bearer {}", self.token))
            .header("MCP-Protocol-Version", "2025-06-18")
            .json(&json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}))
            .send()
            .await
            .map_err(|error| AppError::wrap("调用内部 MCP 失败", error))?;
        let status = response.status();
        let body = response
            .text()
            .await
            .map_err(|error| AppError::wrap("读取内部 MCP 响应失败", error))?;
        if !status.is_success() {
            return Err(AppError::new(
                "internal_mcp_error",
                format!(
                    "内部 MCP 返回 {}：{}",
                    status.as_u16(),
                    body.chars().take(240).collect::<String>()
                ),
            ));
        }
        let value: Value = serde_json::from_str(&body)
            .map_err(|error| AppError::json("解析内部 MCP 响应失败", error))?;
        if let Some(error) = value.get("error") {
            let message = error
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("内部 MCP 调用失败");
            return Err(AppError::new("internal_mcp_error", message));
        }
        Ok(value.get("result").cloned().unwrap_or(Value::Null))
    }

    pub async fn initialize(&self) -> AppResult<()> {
        self.rpc(
            "initialize",
            json!({
                "protocolVersion": "2025-06-18",
                "capabilities": {},
                "clientInfo": {"name": "novion-agent", "version": env!("CARGO_PKG_VERSION")}
            }),
        )
        .await?;
        Ok(())
    }

    pub async fn list_tools(&self) -> AppResult<Vec<ToolDescriptor>> {
        let result = self.rpc("tools/list", json!({})).await?;
        let tools = result
            .get("tools")
            .and_then(Value::as_array)
            .ok_or_else(|| AppError::new("internal_mcp_error", "内部 MCP 没有返回工具清单"))?;
        Ok(tools
            .iter()
            .filter_map(|tool| {
                let name = tool.get("name")?.as_str()?.to_string();
                let description = tool
                    .get("description")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let input_schema = tool
                    .get("inputSchema")
                    .or_else(|| tool.get("input_schema"))
                    .cloned()
                    .unwrap_or_else(|| json!({"type": "object", "properties": {}}));
                Some(ToolDescriptor {
                    name,
                    description,
                    input_schema,
                })
            })
            .collect())
    }

    pub async fn call_tool(&self, call: &ToolCall) -> AppResult<String> {
        let arguments = if call.arguments.is_null() {
            json!({})
        } else {
            call.arguments.clone()
        };
        let result = self
            .rpc(
                "tools/call",
                json!({"name": call.name, "arguments": arguments}),
            )
            .await?;
        let text = result
            .get("content")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|block| block.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n");
        if result.get("isError").and_then(Value::as_bool) == Some(true) {
            return Err(AppError::new(
                "mcp_tool_error",
                if text.is_empty() {
                    "工具执行失败".into()
                } else {
                    text
                },
            ));
        }
        Ok(text)
    }
}
