use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

use futures_util::future::join_all;
use serde_json::Value;

use super::types::{mask_key, DiscoveredProvider, PrivateDiscovery, ProviderKind};

const PROBE_TIMEOUT: Duration = Duration::from_millis(900);

struct EnvProvider {
    key_var: &'static str,
    base_vars: &'static [&'static str],
    name: &'static str,
    kind: ProviderKind,
    default_base: &'static str,
}

const ENV_PROVIDERS: &[EnvProvider] = &[
    EnvProvider {
        key_var: "OPENAI_API_KEY",
        base_vars: &["OPENAI_BASE_URL", "OPENAI_API_BASE"],
        name: "OpenAI",
        kind: ProviderKind::OpenAiCompatible,
        default_base: "https://api.openai.com/v1",
    },
    EnvProvider {
        key_var: "ANTHROPIC_API_KEY",
        base_vars: &["ANTHROPIC_BASE_URL"],
        name: "Anthropic",
        kind: ProviderKind::Anthropic,
        default_base: "https://api.anthropic.com/v1",
    },
    EnvProvider {
        key_var: "GEMINI_API_KEY",
        base_vars: &[],
        name: "Google Gemini",
        kind: ProviderKind::Gemini,
        default_base: "https://generativelanguage.googleapis.com/v1beta",
    },
    EnvProvider {
        key_var: "GOOGLE_API_KEY",
        base_vars: &[],
        name: "Google Gemini",
        kind: ProviderKind::Gemini,
        default_base: "https://generativelanguage.googleapis.com/v1beta",
    },
    EnvProvider {
        key_var: "OPENROUTER_API_KEY",
        base_vars: &["OPENROUTER_BASE_URL"],
        name: "OpenRouter",
        kind: ProviderKind::OpenAiCompatible,
        default_base: "https://openrouter.ai/api/v1",
    },
    EnvProvider {
        key_var: "DEEPSEEK_API_KEY",
        base_vars: &["DEEPSEEK_BASE_URL"],
        name: "DeepSeek",
        kind: ProviderKind::OpenAiCompatible,
        default_base: "https://api.deepseek.com/v1",
    },
    EnvProvider {
        key_var: "GROQ_API_KEY",
        base_vars: &["GROQ_BASE_URL"],
        name: "Groq",
        kind: ProviderKind::OpenAiCompatible,
        default_base: "https://api.groq.com/openai/v1",
    },
    EnvProvider {
        key_var: "MISTRAL_API_KEY",
        base_vars: &["MISTRAL_BASE_URL"],
        name: "Mistral",
        kind: ProviderKind::OpenAiCompatible,
        default_base: "https://api.mistral.ai/v1",
    },
    EnvProvider {
        key_var: "XAI_API_KEY",
        base_vars: &["XAI_BASE_URL"],
        name: "xAI",
        kind: ProviderKind::OpenAiCompatible,
        default_base: "https://api.x.ai/v1",
    },
];

fn nonempty(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

fn base_from_env(base_vars: &[&str], fallback: &str) -> String {
    base_vars
        .iter()
        .find_map(|name| nonempty(name))
        .unwrap_or_else(|| fallback.to_string())
        .trim_end_matches('/')
        .to_string()
}

#[allow(clippy::too_many_arguments)]
fn candidate(
    id: &str,
    name: &str,
    kind: ProviderKind,
    base_url: &str,
    source: &str,
    detail: String,
    api_key: Option<String>,
    models: Vec<String>,
) -> PrivateDiscovery {
    PrivateDiscovery {
        public: DiscoveredProvider {
            candidate_id: id.to_string(),
            name: name.to_string(),
            kind,
            base_url: base_url.trim_end_matches('/').to_string(),
            source: source.to_string(),
            detail,
            has_api_key: api_key.as_deref().is_some_and(|key| !key.is_empty()),
            api_key_hint: api_key.as_deref().and_then(mask_key),
            models,
            insecure_http: false,
        },
        api_key,
        anthropic_bearer: false,
    }
}

fn parse_openai_models(value: &Value) -> Vec<String> {
    value
        .get("data")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|item| item.get("id").and_then(Value::as_str))
        .map(str::to_string)
        .collect()
}

fn parse_ollama_models(value: &Value) -> Vec<String> {
    value
        .get("models")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|item| item.get("name").and_then(Value::as_str))
        .map(str::to_string)
        .collect()
}

fn ollama_base(raw: Option<String>) -> String {
    let raw = raw.unwrap_or_else(|| "127.0.0.1:11434".to_string());
    let with_scheme = if raw.contains("://") {
        raw
    } else {
        format!("http://{raw}")
    };
    with_scheme.trim_end_matches('/').to_string()
}

fn loopback_http(raw: &str) -> bool {
    raw.starts_with("http://127.0.0.1:") || raw.starts_with("http://localhost:")
}

async fn probe_ollama(client: &reqwest::Client, base: &str) -> Option<Vec<String>> {
    let url = format!("{base}/api/tags");
    let value = client
        .get(url)
        .send()
        .await
        .ok()?
        .error_for_status()
        .ok()?
        .json::<Value>()
        .await
        .ok()?;
    let models = parse_ollama_models(&value);
    (!models.is_empty()).then_some(models)
}

async fn probe_openai_compatible(client: &reqwest::Client, base: &str) -> Option<Vec<String>> {
    let value = client
        .get(format!("{base}/models"))
        .send()
        .await
        .ok()?
        .error_for_status()
        .ok()?
        .json::<Value>()
        .await
        .ok()?;
    let models = parse_openai_models(&value);
    (!models.is_empty()).then_some(models)
}

fn cli_dir(home: &Path, var: &str, fallback: &str) -> PathBuf {
    nonempty(var)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .unwrap_or_else(|| home.join(fallback))
}

async fn installed(home: &Path, name: &str) -> bool {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let dirs =
        [".volta/bin", ".local/bin", ".npm-global/bin", ".bun/bin"].map(|dir| home.join(dir));
    for dir in dirs
        .into_iter()
        .chain(std::env::split_paths(&path))
        .filter(|dir| dir.is_absolute())
    {
        for ext in if cfg!(windows) {
            &[".exe", ".cmd"][..]
        } else {
            &[""][..]
        } {
            if tokio::fs::metadata(dir.join(format!("{name}{ext}")))
                .await
                .is_ok_and(|m| m.is_file())
            {
                return true;
            }
        }
    }
    false
}

fn field<'a>(value: &'a Value, name: &str) -> Option<&'a str> {
    value
        .get(name)?
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn claude(settings: &Value) -> PrivateDiscovery {
    let env = &settings["env"];
    let token = field(env, "ANTHROPIC_AUTH_TOKEN");
    let key = token.or_else(|| field(env, "ANTHROPIC_API_KEY"));
    let base = field(env, "ANTHROPIC_BASE_URL").unwrap_or("https://api.anthropic.com");
    let valid = super::store::normalize_base_url(base, false).ok();
    let key = valid.as_ref().and(key);
    let mut base = valid.unwrap_or_else(|| "https://api.anthropic.com".into());
    if !base.ends_with("/v1") {
        base.push_str("/v1");
    }
    let mut models = Vec::new();
    for model in [
        "ANTHROPIC_MODEL",
        "ANTHROPIC_DEFAULT_SONNET_MODEL",
        "ANTHROPIC_DEFAULT_OPUS_MODEL",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    ]
    .iter()
    .filter_map(|name| field(env, name))
    {
        if !models.iter().any(|m| m == model) {
            models.push(model.to_owned());
        }
    }
    let mut item = candidate(
        "cli:claude",
        "Claude Code",
        ProviderKind::Anthropic,
        &base,
        if key.is_some() { "cli" } else { "cli_setup" },
        "settings.json".into(),
        key.map(str::to_owned),
        models,
    );
    item.anthropic_bearer = token.is_some() && key.is_some();
    item
}

#[derive(Default, serde::Deserialize)]
struct CodexConfig {
    model: Option<String>,
    model_provider: Option<String>,
    openai_base_url: Option<String>,
    profile: Option<String>,
}

// Only an explicit OpenAI API key belongs on the standard API. Never import
// ChatGPT session tokens or reroute keys from custom Codex providers.
fn codex(auth: &Value, config: Option<CodexConfig>) -> PrivateDiscovery {
    let standard = config.filter(|c| {
        c.profile.is_none()
            && c.openai_base_url.is_none()
            && c.model_provider.as_deref().is_none_or(|p| p == "openai")
    });
    let key = standard
        .as_ref()
        .and_then(|_| field(auth, "OPENAI_API_KEY"));
    candidate(
        "cli:codex",
        "Codex",
        ProviderKind::OpenAiCompatible,
        "https://api.openai.com/v1",
        if key.is_some() { "cli" } else { "cli_setup" },
        "auth.json".into(),
        key.map(str::to_owned),
        standard.and_then(|c| c.model).into_iter().collect(),
    )
}

async fn read_json(path: PathBuf) -> Value {
    tokio::fs::read(path)
        .await
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

async fn scan_cli(home: &Path, found: &mut Vec<PrivateDiscovery>) {
    let claude_dir = cli_dir(home, "CLAUDE_CONFIG_DIR", ".claude");
    let settings = read_json(claude_dir.join("settings.json")).await;
    if settings.is_object() || installed(home, "claude").await {
        found.push(claude(&settings));
    }
    let dir = cli_dir(home, "CODEX_HOME", ".codex");
    let auth = read_json(dir.join("auth.json")).await;
    let config = tokio::fs::read_to_string(dir.join("config.toml")).await;
    if auth.is_object() || config.is_ok() || installed(home, "codex").await {
        let parsed = match config {
            Ok(raw) => toml::from_str(&raw).ok(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Some(CodexConfig::default()),
            Err(_) => None,
        };
        found.push(codex(&auth, parsed));
    }
}

pub async fn scan() -> Vec<PrivateDiscovery> {
    let mut found = Vec::new();
    if let Some(home) = std::env::home_dir() {
        scan_cli(&home, &mut found).await;
    }
    let mut seen_env = HashSet::new();

    for spec in ENV_PROVIDERS {
        let Some(key) = nonempty(spec.key_var) else {
            continue;
        };
        if !seen_env.insert((spec.name, spec.kind as u8)) {
            continue;
        }
        let mut base = base_from_env(spec.base_vars, spec.default_base);
        if matches!(spec.kind, ProviderKind::Anthropic) && !base.ends_with("/v1") {
            base.push_str("/v1");
        }
        found.push(candidate(
            &format!("env:{}", spec.key_var),
            spec.name,
            spec.kind,
            &base,
            "environment",
            format!("{}={}", spec.key_var, mask_key(&key).unwrap_or_default()),
            Some(key),
            Vec::new(),
        ));
    }

    let client = reqwest::Client::builder()
        .timeout(PROBE_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());

    let local_ollama = ollama_base(nonempty("OLLAMA_HOST"));
    let mut probes = Vec::new();
    if loopback_http(&local_ollama) {
        probes.push((ProbeKind::Ollama, local_ollama.clone()));
    }
    for (kind, base) in [
        (ProbeKind::OpenAi, "http://127.0.0.1:1234/v1".to_string()),
        (ProbeKind::OpenAi, "http://127.0.0.1:8000/v1".to_string()),
        (ProbeKind::OpenAi, "http://127.0.0.1:8080/v1".to_string()),
    ] {
        probes.push((kind, base));
    }

    let futures = probes.into_iter().map(|(kind, base)| {
        let client = client.clone();
        async move {
            let models = match kind {
                ProbeKind::Ollama => probe_ollama(&client, &base).await,
                ProbeKind::OpenAi => probe_openai_compatible(&client, &base).await,
            };
            (kind, base, models)
        }
    });
    let mut seen_local = HashSet::new();
    for (kind, base, models) in join_all(futures).await {
        let Some(models) = models else { continue };
        if !seen_local.insert(base.clone()) {
            continue;
        }
        match kind {
            ProbeKind::Ollama => found.push(candidate(
                "local:ollama",
                "Ollama",
                ProviderKind::OpenAiCompatible,
                &format!("{base}/v1"),
                "local_service",
                base.clone(),
                None,
                models,
            )),
            ProbeKind::OpenAi => {
                let name = if base.contains(":1234") {
                    "LM Studio"
                } else if base.contains(":8000") {
                    "vLLM"
                } else {
                    "llama.cpp"
                };
                found.push(candidate(
                    &format!("local:{base}"),
                    name,
                    ProviderKind::OpenAiCompatible,
                    &base,
                    "local_service",
                    base.clone(),
                    None,
                    models,
                ));
            }
        }
    }

    found
}

#[derive(Clone, Copy)]
enum ProbeKind {
    Ollama,
    OpenAi,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn claude_keeps_token_private_and_preserves_gateway_and_model() {
        let item = claude(&json!({"env": {
            "ANTHROPIC_BASE_URL": "https://gateway.example/v1/",
            "ANTHROPIC_AUTH_TOKEN": "secret-token",
            "ANTHROPIC_DEFAULT_SONNET_MODEL": "test-model"
        }}));
        assert!(item.anthropic_bearer);
        assert_eq!(item.public.base_url, "https://gateway.example/v1");
        assert_eq!(item.public.models, ["test-model"]);
        assert!(!serde_json::to_string(&item.public)
            .unwrap()
            .contains("secret-token"));
        let invalid = claude(&json!({"env": {
            "ANTHROPIC_BASE_URL": "http://remote.example", "ANTHROPIC_API_KEY": "secret"
        }}));
        assert!(invalid.api_key.is_none());
        assert_eq!(invalid.public.source, "cli_setup");
    }

    #[test]
    fn codex_distinguishes_api_keys_from_sessions_and_custom_endpoints() {
        let auth = json!({"OPENAI_API_KEY": "test-key"});
        let item = codex(&auth, toml::from_str("model = 'test-model'").ok());
        assert_eq!(item.public.models, ["test-model"]);
        assert_eq!(item.api_key.as_deref(), Some("test-key"));
        let session = codex(
            &json!({"tokens": {"access_token": "private"}}),
            Some(CodexConfig::default()),
        );
        assert_eq!(session.public.source, "cli_setup");
        assert!(session.api_key.is_none());
        assert!(
            codex(&auth, toml::from_str("model_provider = 'custom'").ok())
                .api_key
                .is_none()
        );
        assert!(codex(&auth, None).api_key.is_none());
    }

    #[test]
    fn parses_known_model_response_shapes_only() {
        let openai = json!({"data": [{"id": "gpt-test"}, {"id": "gpt-other"}]});
        assert_eq!(parse_openai_models(&openai), vec!["gpt-test", "gpt-other"]);
        let ollama = json!({"models": [{"name": "llama3:latest"}]});
        assert_eq!(parse_ollama_models(&ollama), vec!["llama3:latest"]);
        assert!(parse_openai_models(&json!({"status": "ok"})).is_empty());
    }

    #[tokio::test]
    async fn invalid_local_response_is_not_treated_as_a_model() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let task = tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 1024];
            let _ = stream.read(&mut buf).await;
            stream.write_all(b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 15\r\n\r\n{\"status\":\"ok\"}").await.unwrap();
        });
        let client = reqwest::Client::builder()
            .timeout(PROBE_TIMEOUT)
            .build()
            .unwrap();
        assert!(
            probe_openai_compatible(&client, &format!("http://127.0.0.1:{port}/v1"))
                .await
                .is_none()
        );
        task.await.unwrap();
    }
}
