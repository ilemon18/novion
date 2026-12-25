mod cli;
pub mod discovery;
mod mcp_client;
pub mod orchestrator;
pub mod prompt;
pub mod providers;
pub mod store;
pub mod types;

use std::collections::HashMap;
use std::sync::Arc;

use tauri::{AppHandle, State as TauriState, Wry};
use tokio::sync::Mutex;

use crate::error::{AppError, AppResult};
use crate::paths::workspace_root;
use crate::remote::RemoteState;

use orchestrator::RunControl;
use types::{
    AgentConfig, AgentSendResult, AgentStateView, ChatThread, DiscoveredProvider, PrivateDiscovery,
    ProviderInput, ProviderRecord, ProviderSummary,
};

struct Inner {
    config: Mutex<AgentConfig>,
    discoveries: Mutex<HashMap<String, PrivateDiscovery>>,
    run: Mutex<Option<Arc<RunControl>>>,
}

#[derive(Clone)]
pub struct AgentState {
    inner: Arc<Inner>,
}

impl AgentState {
    pub fn new(app: &AppHandle<Wry>) -> Self {
        Self {
            inner: Arc::new(Inner {
                config: Mutex::new(store::load_config(app)),
                discoveries: Mutex::new(HashMap::new()),
                run: Mutex::new(None),
            }),
        }
    }

    async fn finish_run(&self, run_id: &str) {
        let mut guard = self.inner.run.lock().await;
        if guard.as_ref().is_some_and(|run| run.run_id == run_id) {
            guard.take();
        }
    }
}

async fn ensure_local(remote: &RemoteState) -> AppResult<()> {
    if remote.is_connected().await {
        return Err(AppError::new(
            "agent_remote_unsupported",
            "Agent is unavailable while connected to a shared remote workspace.",
        ));
    }
    Ok(())
}

fn selected(config: &AgentConfig) -> Option<&ProviderRecord> {
    let Some(id) = &config.default_provider_id else {
        return config.local.first();
    };
    config
        .providers
        .iter()
        .chain(&config.local)
        .find(|provider| &provider.id == id)
}

fn view(config: &AgentConfig) -> AgentStateView {
    let default_provider = selected(config);
    AgentStateView {
        providers: config
            .providers
            .iter()
            .chain(&config.local)
            .map(ProviderSummary::from)
            .collect(),
        default_provider_id: default_provider.map(|p| p.id.clone()),
        default_model: default_provider.and_then(|provider| provider.default_model.clone()),
    }
}

#[tauri::command]
pub async fn agent_get_state(state: TauriState<'_, AgentState>) -> AppResult<AgentStateView> {
    let local = cli::discover().await;
    let mut config = state.inner.config.lock().await;
    config.local = local;
    Ok(view(&config))
}

#[tauri::command]
pub async fn agent_scan_providers(
    state: TauriState<'_, AgentState>,
) -> AppResult<Vec<DiscoveredProvider>> {
    let found = discovery::scan().await;
    let public = found.iter().map(|item| item.public.clone()).collect();
    let mut map = state.inner.discoveries.lock().await;
    map.clear();
    for item in found
        .into_iter()
        .filter(|item| item.public.source != "cli_setup")
    {
        map.insert(item.public.candidate_id.clone(), item);
    }
    Ok(public)
}

#[tauri::command]
pub async fn agent_import_candidate(
    app: AppHandle<Wry>,
    state: TauriState<'_, AgentState>,
    candidate_id: String,
) -> AppResult<AgentStateView> {
    let mut private = state
        .inner
        .discoveries
        .lock()
        .await
        .get(&candidate_id)
        .cloned()
        .ok_or_else(|| AppError::not_found("发现项已过期，请重新扫描"))?;
    private.public.base_url = store::normalize_base_url(&private.public.base_url, false)?;
    let mut config = state.inner.config.lock().await;
    let existing_id = config
        .providers
        .iter_mut()
        .find(|provider| provider.source == candidate_id)
        .map(|existing| {
            existing.name = private.public.name.clone();
            existing.base_url = private.public.base_url.clone();
            existing.kind = private.public.kind;
            existing.api_key = private.api_key.clone();
            existing.anthropic_bearer = private.anthropic_bearer;
            if !private.public.models.is_empty() {
                existing.models = private.public.models.clone();
                if existing
                    .default_model
                    .as_deref()
                    .is_none_or(|model| model.trim().is_empty())
                {
                    existing.default_model = existing.models.first().cloned();
                }
            }
            existing.id.clone()
        });
    if let Some(id) = existing_id {
        if config.default_provider_id.is_none() {
            config.default_provider_id = Some(id.clone());
        }
        store::save_config(&app, &config).await?;
        drop(config);
        if private.public.models.is_empty() {
            let _ = fetch_and_store_models(&app, &state, Some(&id)).await;
        }
        let config = state.inner.config.lock().await;
        return Ok(view(&config));
    }
    let provider = ProviderRecord {
        id: format!("p_{}", uuid::Uuid::new_v4().simple()),
        name: private.public.name.clone(),
        kind: private.public.kind,
        base_url: private.public.base_url.clone(),
        api_key: private.api_key,
        anthropic_bearer: private.anthropic_bearer,
        models: private.public.models.clone(),
        default_model: private.public.models.first().cloned(),
        insecure_http: private.public.insecure_http,
        source: candidate_id,
    };
    let id = provider.id.clone();
    config.providers.push(provider);
    if config.default_provider_id.is_none() {
        config.default_provider_id = Some(id.clone());
    }
    store::save_config(&app, &config).await?;
    drop(config);
    // Import is an explicit user choice, so refreshing cloud models here is safe.
    if private.public.models.is_empty() {
        let _ = fetch_and_store_models(&app, &state, Some(&id)).await;
    }
    let config = state.inner.config.lock().await;
    Ok(view(&config))
}

#[tauri::command]
pub async fn agent_save_provider(
    app: AppHandle<Wry>,
    state: TauriState<'_, AgentState>,
    input: ProviderInput,
) -> AppResult<AgentStateView> {
    let name = input.name.trim();
    if name.is_empty() {
        return Err(AppError::invalid("请填写供应商名称"));
    }
    let base_url = store::normalize_base_url(&input.base_url, input.insecure_http)?;
    let mut config = state.inner.config.lock().await;
    let existing = input
        .id
        .as_ref()
        .and_then(|id| config.providers.iter().position(|p| &p.id == id));
    let provider = if let Some(index) = existing {
        let record = &mut config.providers[index];
        let endpoint_changed = record.kind != input.kind || record.base_url != base_url;
        record.name = name.to_string();
        record.kind = input.kind;
        record.base_url = base_url;
        if endpoint_changed {
            record.models.clear();
            // Never forward an existing secret to a newly entered endpoint. A
            // replacement key must be supplied explicitly for the new host.
            record.api_key = None;
            record.anthropic_bearer = false;
        }
        record.insecure_http = input.insecure_http;
        record.default_model = input
            .default_model
            .clone()
            .filter(|value| !value.trim().is_empty());
        if let Some(key) = input.api_key.filter(|value| !value.trim().is_empty()) {
            record.api_key = Some(key.trim().to_string());
            record.anthropic_bearer = false;
        }
        index
    } else {
        config.providers.push(ProviderRecord {
            id: format!("p_{}", uuid::Uuid::new_v4().simple()),
            name: name.to_string(),
            kind: input.kind,
            base_url,
            api_key: input
                .api_key
                .filter(|value| !value.trim().is_empty())
                .map(|value| value.trim().to_string()),
            models: Vec::new(),
            default_model: input.default_model.filter(|value| !value.trim().is_empty()),
            insecure_http: input.insecure_http,
            source: "manual".to_string(),
            anthropic_bearer: false,
        });
        config.providers.len() - 1
    };
    if config.default_provider_id.is_none() {
        config.default_provider_id = Some(config.providers[provider].id.clone());
    }
    let response = view(&config);
    store::save_config(&app, &config).await?;
    Ok(response)
}

#[tauri::command]
pub async fn agent_delete_provider(
    app: AppHandle<Wry>,
    state: TauriState<'_, AgentState>,
    provider_id: String,
) -> AppResult<AgentStateView> {
    if state.inner.run.lock().await.is_some() {
        return Err(AppError::new("agent_busy", "请先停止当前 Agent 回复"));
    }
    let mut config = state.inner.config.lock().await;
    config
        .providers
        .retain(|provider| provider.id != provider_id);
    if config.default_provider_id.as_deref() == Some(provider_id.as_str()) {
        config.default_provider_id = config.providers.first().map(|provider| provider.id.clone());
    }
    let response = view(&config);
    store::save_config(&app, &config).await?;
    Ok(response)
}

#[tauri::command]
pub async fn agent_set_default_model(
    app: AppHandle<Wry>,
    state: TauriState<'_, AgentState>,
    provider_id: String,
    model: String,
) -> AppResult<AgentStateView> {
    let model = model.trim();
    if model.is_empty() {
        return Err(AppError::invalid("请选择模型"));
    }
    let mut config = state.inner.config.lock().await;
    if let Some(provider) = config.providers.iter_mut().find(|p| p.id == provider_id) {
        provider.default_model = Some(model.to_string());
    } else if !config
        .local
        .iter()
        .any(|p| p.id == provider_id && p.models.iter().any(|m| m == model))
    {
        return Err(AppError::not_found("供应商或模型不存在"));
    }
    config.default_provider_id = Some(provider_id);
    let response = view(&config);
    store::save_config(&app, &config).await?;
    Ok(response)
}

async fn fetch_and_store_models(
    app: &AppHandle<Wry>,
    state: &AgentState,
    provider_id: Option<&str>,
) -> AppResult<AgentStateView> {
    let id = provider_id.ok_or_else(|| AppError::invalid("没有可用的供应商"))?;
    let provider = {
        let config = state.inner.config.lock().await;
        config
            .providers
            .iter()
            .find(|provider| provider.id == id)
            .cloned()
            .ok_or_else(|| AppError::not_found("供应商不存在"))?
    };
    let models = providers::list_models(&provider).await?;
    let mut config = state.inner.config.lock().await;
    let record = config
        .providers
        .iter_mut()
        .find(|provider| provider.id == id)
        .ok_or_else(|| AppError::not_found("供应商不存在"))?;
    record.models = models;
    if record
        .default_model
        .as_deref()
        .is_none_or(|value| value.trim().is_empty())
    {
        record.default_model = record.models.first().cloned();
    }
    let response = view(&config);
    store::save_config(app, &config).await?;
    Ok(response)
}

#[tauri::command]
pub async fn agent_fetch_models(
    app: AppHandle<Wry>,
    state: TauriState<'_, AgentState>,
    provider_id: String,
) -> AppResult<AgentStateView> {
    fetch_and_store_models(&app, &state, Some(&provider_id)).await
}

#[tauri::command]
pub async fn agent_get_chat(
    app: AppHandle<Wry>,
    remote: TauriState<'_, RemoteState>,
    _state: TauriState<'_, AgentState>,
) -> AppResult<ChatThread> {
    ensure_local(&remote).await?;
    let root = workspace_root(&app)?;
    Ok(store::load_chat(&app, &root).await)
}

#[tauri::command]
pub async fn agent_clear_chat(
    app: AppHandle<Wry>,
    remote: TauriState<'_, RemoteState>,
    state: TauriState<'_, AgentState>,
) -> AppResult<()> {
    ensure_local(&remote).await?;
    if state.inner.run.lock().await.is_some() {
        return Err(AppError::new("agent_busy", "请先停止当前 Agent 回复"));
    }
    let root = workspace_root(&app)?;
    store::clear_chat(&app, &root).await
}

#[tauri::command]
pub async fn agent_send(
    app: AppHandle<Wry>,
    remote: TauriState<'_, RemoteState>,
    state: TauriState<'_, AgentState>,
    text: String,
    active_doc_id: Option<String>,
) -> AppResult<AgentSendResult> {
    ensure_local(&remote).await?;
    let text = text.trim().to_string();
    if text.is_empty() {
        return Err(AppError::invalid("请输入要发送的内容"));
    }
    let mut run_slot = state.inner.run.lock().await;
    if run_slot.is_some() {
        return Err(AppError::new(
            "agent_busy",
            "Agent 正在回复，请先等待或停止",
        ));
    }
    let provider = {
        let config = state.inner.config.lock().await;
        let provider = selected(&config)
            .cloned()
            .ok_or_else(|| AppError::new("agent_no_provider", "默认模型供应商不存在"))?;
        if provider
            .default_model
            .as_deref()
            .is_none_or(|value| value.trim().is_empty())
        {
            return Err(AppError::new("agent_no_model", "请先为供应商选择模型"));
        }
        provider
    };
    let workspace = workspace_root(&app)?;
    let mut chat = store::load_chat(&app, &workspace).await;
    let user_message = chat.push("user", text);
    store::save_chat(&app, &workspace, &chat).await?;
    let run_id = format!("run_{}", uuid::Uuid::new_v4().simple());
    let control = Arc::new(RunControl::new(run_id.clone()));
    *run_slot = Some(control.clone());
    drop(run_slot);

    let task_state = state.inner.clone();
    let task_run_id = run_id.clone();
    let task_app = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = orchestrator::run(
            task_app,
            workspace,
            task_run_id.clone(),
            control,
            provider,
            chat,
            active_doc_id,
        )
        .await;
        let mut guard = task_state.run.lock().await;
        if guard.as_ref().is_some_and(|run| run.run_id == task_run_id) {
            guard.take();
        }
    });
    Ok(AgentSendResult {
        run_id,
        user_message,
    })
}

#[tauri::command]
pub async fn agent_stop(
    state: TauriState<'_, AgentState>,
    run_id: Option<String>,
) -> AppResult<()> {
    let guard = state.inner.run.lock().await;
    if let Some(run) = guard.as_ref() {
        if run_id.as_deref().is_none_or(|id| id == run.run_id) {
            run.cancel.cancel();
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn agent_resolve_tool(
    state: TauriState<'_, AgentState>,
    run_id: String,
    call_id: String,
    approve: bool,
) -> AppResult<()> {
    let guard = state.inner.run.lock().await;
    let run = guard
        .as_ref()
        .filter(|run| run.run_id == run_id)
        .ok_or_else(|| AppError::not_found("Agent 运行已结束"))?;
    let sender = run.pending.lock().await.remove(&call_id);
    sender
        .ok_or_else(|| AppError::not_found("该工具确认已处理或已过期"))?
        .send(approve)
        .map_err(|_| AppError::new("agent_cancelled", "Agent 已取消"))
}

#[allow(dead_code)]
async fn finish_for_test(state: &AgentState, run_id: &str) {
    state.finish_run(run_id).await;
}
