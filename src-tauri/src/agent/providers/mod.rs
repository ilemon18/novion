pub mod anthropic;
pub mod gemini;
pub mod openai;
mod sse;

use std::time::Duration;

use reqwest::header::{HeaderMap, HeaderValue};
use serde_json::Value;

use crate::error::{AppError, AppResult};

use super::types::{ModelMessage, ModelTurn, ProviderKind, ProviderRecord, ToolDescriptor};

pub fn http_client() -> AppResult<reqwest::Client> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(240))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| AppError::wrap("创建模型 HTTP 客户端失败", error))
}

pub fn metadata_client() -> AppResult<reqwest::Client> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| AppError::wrap("创建模型列表 HTTP 客户端失败", error))
}

pub async fn error_for_status(response: reqwest::Response) -> AppResult<reqwest::Response> {
    let status = response.status();
    if status.is_success() {
        return Ok(response);
    }
    let body = response.text().await.unwrap_or_default();
    let detail = serde_json::from_str::<Value>(&body)
        .ok()
        .and_then(|v| {
            v.pointer("/error/message")
                .or_else(|| v.get("message"))
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_else(|| body.chars().take(240).collect());
    Err(AppError::new(
        "provider_error",
        format!("模型服务返回 {}：{}", status.as_u16(), detail),
    ))
}

pub fn bearer_headers(key: Option<&str>) -> AppResult<HeaderMap> {
    let mut headers = HeaderMap::new();
    if let Some(key) = key.filter(|value| !value.is_empty()) {
        let value = HeaderValue::from_str(&format!("Bearer {key}"))
            .map_err(|_| AppError::invalid("API Key 含有无效字符"))?;
        headers.insert(reqwest::header::AUTHORIZATION, value);
    }
    Ok(headers)
}

pub async fn complete(
    provider: &ProviderRecord,
    system: &str,
    messages: &[ModelMessage],
    tools: &[ToolDescriptor],
    on_text: &(dyn Fn(String) + Send + Sync),
) -> AppResult<ModelTurn> {
    match provider.kind {
        ProviderKind::LocalCli => super::cli::complete(provider, system, messages, tools).await,
        ProviderKind::OpenAiCompatible => {
            openai::complete(provider, system, messages, tools, on_text).await
        }
        ProviderKind::Anthropic => {
            anthropic::complete(provider, system, messages, tools, on_text).await
        }
        ProviderKind::Gemini => gemini::complete(provider, system, messages, tools, on_text).await,
    }
}

pub async fn list_models(provider: &ProviderRecord) -> AppResult<Vec<String>> {
    match provider.kind {
        ProviderKind::LocalCli => Ok(provider.models.clone()),
        ProviderKind::OpenAiCompatible => openai::list_models(provider).await,
        ProviderKind::Anthropic => anthropic::list_models(provider).await,
        ProviderKind::Gemini => gemini::list_models(provider).await,
    }
}
