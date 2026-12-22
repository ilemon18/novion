use std::collections::HashSet;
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

pub async fn scan() -> Vec<PrivateDiscovery> {
    let mut found = Vec::new();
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
