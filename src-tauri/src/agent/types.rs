use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::models::now_ms;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderKind {
    #[default]
    OpenAiCompatible,
    Anthropic,
    Gemini,
    #[serde(skip_deserializing)]
    LocalCli,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct AgentConfig {
    pub version: u32,
    pub providers: Vec<ProviderRecord>,
    #[serde(skip)]
    pub local: Vec<ProviderRecord>,
    pub default_provider_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ProviderRecord {
    pub id: String,
    pub name: String,
    pub kind: ProviderKind,
    pub base_url: String,
    pub api_key: Option<String>,
    pub anthropic_bearer: bool,
    pub models: Vec<String>,
    pub default_model: Option<String>,
    pub insecure_http: bool,
    pub source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSummary {
    pub id: String,
    pub name: String,
    pub kind: ProviderKind,
    pub base_url: String,
    pub has_api_key: bool,
    pub api_key_hint: Option<String>,
    pub models: Vec<String>,
    pub default_model: Option<String>,
    pub insecure_http: bool,
    pub source: String,
}

impl From<&ProviderRecord> for ProviderSummary {
    fn from(value: &ProviderRecord) -> Self {
        Self {
            id: value.id.clone(),
            name: value.name.clone(),
            kind: value.kind,
            base_url: value.base_url.clone(),
            has_api_key: value.api_key.as_deref().is_some_and(|key| !key.is_empty()),
            api_key_hint: value.api_key.as_deref().and_then(mask_key),
            models: value.models.clone(),
            default_model: value.default_model.clone(),
            insecure_http: value.insecure_http,
            source: value.source.clone(),
        }
    }
}

pub fn mask_key(key: &str) -> Option<String> {
    if key.is_empty() {
        return None;
    }
    if key.chars().count() <= 4 {
        return Some("••••".into());
    }
    let tail: String = key
        .chars()
        .rev()
        .take(4)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    Some(format!("••••{tail}"))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentStateView {
    pub providers: Vec<ProviderSummary>,
    pub default_provider_id: Option<String>,
    pub default_model: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderInput {
    pub id: Option<String>,
    pub name: String,
    pub kind: ProviderKind,
    pub base_url: String,
    /// Empty / omitted keeps the stored key when editing an existing provider.
    pub api_key: Option<String>,
    pub default_model: Option<String>,
    #[serde(default)]
    pub insecure_http: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredProvider {
    pub candidate_id: String,
    pub name: String,
    pub kind: ProviderKind,
    pub base_url: String,
    pub source: String,
    pub detail: String,
    pub has_api_key: bool,
    pub api_key_hint: Option<String>,
    pub models: Vec<String>,
    #[serde(default)]
    pub insecure_http: bool,
}

#[derive(Debug, Clone)]
pub struct PrivateDiscovery {
    pub public: DiscoveredProvider,
    pub anthropic_bearer: bool,
    pub api_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolDescriptor {
    pub name: String,
    pub description: String,
    #[serde(default)]
    pub input_schema: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub arguments: Value,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelMessage {
    User(String),
    Assistant {
        text: String,
        tool_calls: Vec<ToolCall>,
    },
    Tool {
        call_id: String,
        name: String,
        content: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ModelTurn {
    pub text: String,
    pub tool_calls: Vec<ToolCall>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sources: Vec<String>,
    pub id: String,
    pub role: String,
    pub text: String,
    pub created_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ChatThread {
    pub messages: Vec<ChatMessage>,
}

impl ChatThread {
    pub fn push(&mut self, role: &str, text: String) -> ChatMessage {
        self.push_with_sources(role, text, vec![])
    }

    pub fn push_with_sources(
        &mut self,
        role: &str,
        text: String,
        sources: Vec<String>,
    ) -> ChatMessage {
        let message = ChatMessage {
            sources,
            id: format!("m_{}", uuid::Uuid::new_v4().simple()),
            role: role.to_string(),
            text,
            created_at: now_ms(),
        };
        self.messages.push(message.clone());
        message
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSendResult {
    pub run_id: String,
    pub user_message: ChatMessage,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolUpdate {
    pub call_id: String,
    pub name: String,
    pub arguments: Value,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum AgentRunEvent {
    TextDelta { text: String },
    ToolStarted { call: ToolUpdate },
    ToolApprovalRequired { call: ToolUpdate },
    ToolFinished { call: ToolUpdate },
    WorkspaceChanged { doc_ids: Vec<String> },
    RunFinished { message: ChatMessage },
    RunFailed { message: String },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentEventEnvelope {
    pub run_id: String,
    pub event: AgentRunEvent,
}

#[cfg(test)]
mod tests {
    #[test]
    fn sources_survive_reopening_old_threads() {
        let mut thread: super::ChatThread = serde_json::from_str(
            r#"{"messages":[{"id":"m","role":"user","text":"?","createdAt":1}]}"#,
        )
        .unwrap();
        assert!(thread.messages[0].sources.is_empty());
        thread.push_with_sources("assistant", "answer".into(), vec!["d_1".into()]);
        let stored = serde_json::to_string(&thread).unwrap();
        let restored: super::ChatThread = serde_json::from_str(&stored).unwrap();
        assert_eq!(restored.messages[1].sources, ["d_1"]);
    }

    use super::*;

    #[test]
    fn keys_are_masked_to_the_last_four_characters() {
        assert_eq!(mask_key("sk-secret-1234").as_deref(), Some("••••1234"));
        assert_eq!(mask_key(""), None);
    }
}
