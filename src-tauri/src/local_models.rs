//! Models on this Mac (#1272, slice 1: #1970): what the model servers on
//! this Mac really serve, asked, not read off a list of names.
//!
//! **Who is asked.** Only a base URL that names this Mac by `localhost`,
//! `127.0.0.1` or `::1` (`providers::is_loopback_literal`), and only for the
//! builtin `ollama` provider or a provider the person added. Any other base
//! is never asked. No redirect is followed (`connection::no_redirect_client`)
//! and no key is sent.
//!
//! **What is asked.** Ollama: `GET /api/tags`, then `GET /api/ps` and one
//! `POST /api/show` per model (the first [`MAX_OLLAMA_SHOWS`]) together. Any
//! other server: LM Studio's `GET /api/v0/models`, and when that isn't there,
//! `GET /v1/models` (ids only). Each request is bounded by
//! [`REQUEST_TIMEOUT`], and all of one discovery by one shared deadline.
//!
//! **What is known.** Per model: its id, size, quantisation, native context,
//! the context it is served with (only while it is loaded), and whether it
//! takes tools and images. A fact the answer leaves out is
//! [`Support::Unknown`] or `None`, never a guess.

use crate::connection::{bounded_bytes, no_redirect_client, ollama_api_url, MAX_OLLAMA_SHOWS, OLLAMA_BODY_CAP};
use crate::error::{AppError, AppResult};
use crate::provider_router::ProviderConfig;
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::time::Duration;
use tokio::time::Instant;

/// All of one discovery: every request is done by then.
pub const DISCOVERY_BUDGET: Duration = Duration::from_secs(3);
/// The longest one request may take, inside the shared deadline.
pub const REQUEST_TIMEOUT: Duration = Duration::from_millis(1500);
/// The most models kept from one answer.
const MAX_MODELS: usize = 200;

/// Whether a model takes tools (or images): what its server said.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Support {
    Yes,
    No,
    /// The answer didn't say (an older server, or an API that can't).
    Unknown,
}

/// Which API answered.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum ServerKind {
    Ollama,
    LmStudio,
    /// `/v1/models` only: ids, capabilities unknown.
    OpenaiCompatible,
}

/// How the server answered.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum ServerState {
    /// The base isn't on this Mac, the provider isn't one discovery asks, or
    /// no client that refuses redirects could be built: nothing was sent.
    NotProbed,
    /// Nothing answered there.
    Down,
    /// No whole answer by the deadline.
    TimedOut,
    /// Something answered, but not with a model list discovery can read.
    Unreadable,
    Answered,
}

/// One model a server on this Mac has.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalModel {
    pub id: String,
    /// On disk, in bytes (Ollama only).
    pub size_bytes: Option<u64>,
    /// The parameter count as the server writes it (`7.6B`; Ollama only).
    pub parameters: Option<String>,
    /// As the server writes it (`Q4_K_M`, `4bit`).
    pub quantization: Option<String>,
    /// The longest context the model was trained for.
    pub native_context: Option<u64>,
    /// The context it is served with now: only while it is loaded.
    pub served_context: Option<u64>,
    pub tools: Support,
    pub vision: Support,
}

impl LocalModel {
    fn new(id: &str) -> Self {
        LocalModel {
            id: id.to_string(),
            size_bytes: None,
            parameters: None,
            quantization: None,
            native_context: None,
            served_context: None,
            tools: Support::Unknown,
            vision: Support::Unknown,
        }
    }
}

/// What one provider's server on this Mac has.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalModels {
    pub provider: String,
    pub base: String,
    pub state: ServerState,
    /// The API that answered; `None` when none did.
    pub server: Option<ServerKind>,
    pub models: Vec<LocalModel>,
}

impl LocalModels {
    fn of(provider: &str, base: &str, state: ServerState, server: Option<ServerKind>, models: Vec<LocalModel>) -> Self {
        LocalModels { provider: provider.to_string(), base: base.to_string(), state, server, models }
    }
}

/// Where discovery may ask a provider, and how.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Target {
    /// The builtin `ollama` on this Mac: Ollama's own API.
    Ollama(String),
    /// A provider the person added, on this Mac: LM Studio's API, else `/v1/models`.
    Other(String),
    /// Never asked: off this Mac, or a builtin other than `ollama`.
    Never(String),
}

/// Where discovery may ask the provider `name`: its base URL (the settings'
/// override first, like a request to it), read as a [`Target`]. `None` when
/// there is no such provider. Pure.
pub fn target(providers: &[ProviderConfig], base_urls: &HashMap<String, String>, name: &str) -> Option<Target> {
    let p = providers.iter().find(|p| p.name == name)?;
    let base = base_urls.get(name).map(|u| u.trim()).filter(|u| !u.is_empty()).unwrap_or(p.api_base.trim()).to_string();
    Some(if !crate::providers::is_loopback_literal(&base) {
        Target::Never(base)
    } else if name == "ollama" {
        Target::Ollama(base)
    } else if crate::provider_router::builtin_providers().contains_key(name) {
        Target::Never(base)
    } else {
        Target::Other(base)
    })
}

/// What the server behind the provider `name` has, all of it asked within
/// `budget`. An error only when there is no such provider.
pub async fn discover(providers: &[ProviderConfig], base_urls: &HashMap<String, String>, name: &str, budget: Duration) -> AppResult<LocalModels> {
    let target = target(providers, base_urls, name).ok_or_else(|| AppError::Other(format!("no provider named {name}")))?;
    Ok(discover_at(name, target, budget).await)
}

/// [`discover`] for a provider already read as a [`Target`].
pub async fn discover_at(provider: &str, target: Target, budget: Duration) -> LocalModels {
    let (base, ollama) = match target {
        Target::Ollama(base) => (base, true),
        Target::Other(base) => (base, false),
        Target::Never(base) => return LocalModels::of(provider, &base, ServerState::NotProbed, None, Vec::new()),
    };
    // Checked again here: nothing off this Mac is ever asked.
    if !crate::providers::is_loopback_literal(&base) {
        return LocalModels::of(provider, &base, ServerState::NotProbed, None, Vec::new());
    }
    // No client that refuses redirects: nothing is asked (fail closed).
    let Some(client) = no_redirect_client(&base) else {
        return LocalModels::of(provider, &base, ServerState::NotProbed, None, Vec::new());
    };
    let deadline = Instant::now() + budget;
    let (state, server, models) = if ollama { ask_ollama(&client, &base, deadline).await } else { ask_other(&client, &base, deadline).await };
    LocalModels::of(provider, &base, state, server, models)
}

/// What one request got.
enum Got {
    /// A 2xx answer, read whole (at most [`OLLAMA_BODY_CAP`]).
    Body(Vec<u8>),
    /// It answered, but with nothing to read: another status (a redirect
    /// included, never followed), or a body too long or cut off.
    Other,
    /// Nothing answered there.
    Down,
    /// No answer by its timeout or the deadline.
    TimedOut,
}

/// Send `req`, bounded by [`REQUEST_TIMEOUT`] and by `deadline`.
async fn fetch(req: reqwest::RequestBuilder, deadline: Instant) -> Got {
    let left = deadline.saturating_duration_since(Instant::now());
    if left.is_zero() {
        return Got::TimedOut;
    }
    match req.timeout(left.min(REQUEST_TIMEOUT)).send().await {
        Err(e) if e.is_timeout() => Got::TimedOut,
        Err(e) if e.is_connect() => Got::Down,
        Err(_) => Got::Other,
        Ok(resp) if !resp.status().is_success() => Got::Other,
        Ok(resp) => match bounded_bytes(resp, OLLAMA_BODY_CAP).await {
            (body, true) => Got::Body(body),
            (_, false) => Got::Other,
        },
    }
}

/// The list request's [`Got`] that isn't a body, as the server's state.
fn state_of(got: &Got) -> ServerState {
    match got {
        Got::Down => ServerState::Down,
        Got::TimedOut => ServerState::TimedOut,
        Got::Body(_) | Got::Other => ServerState::Unreadable,
    }
}

/// Ollama: `/api/tags` for the models, then `/api/ps` (what is loaded, and
/// with what context) and `/api/show` (what each can do) together.
async fn ask_ollama(client: &reqwest::Client, base: &str, deadline: Instant) -> (ServerState, Option<ServerKind>, Vec<LocalModel>) {
    let tags = fetch(client.get(ollama_api_url(base, "tags")), deadline).await;
    let parsed = match &tags {
        Got::Body(body) => parse_ollama_models(body),
        _ => None,
    };
    let Some(mut models) = parsed else {
        let state = state_of(&tags);
        let server = (state == ServerState::Unreadable).then_some(ServerKind::Ollama);
        return (state, server, Vec::new());
    };
    let show_url = ollama_api_url(base, "show");
    let ps = async {
        match fetch(client.get(ollama_api_url(base, "ps")), deadline).await {
            Got::Body(body) => parse_ollama_ps(&body),
            _ => None,
        }
    };
    let shows = futures_util::future::join_all(models.iter().take(MAX_OLLAMA_SHOWS).map(|m| {
        let req = client.post(&show_url).json(&serde_json::json!({ "model": m.id }));
        async move {
            match fetch(req, deadline).await {
                Got::Body(body) => parse_ollama_show(&body),
                _ => None,
            }
        }
    }));
    let (ps, shows) = tokio::join!(ps, shows);
    for (model, show) in models.iter_mut().zip(shows) {
        if let Some(show) = show {
            model.tools = show.tools;
            model.vision = show.vision;
            model.native_context = show.native_context;
            if model.quantization.is_none() {
                model.quantization = show.quantization;
            }
        }
    }
    if let Some(loaded) = ps {
        for model in &mut models {
            model.served_context = loaded.get(&model.id).copied().flatten();
        }
    }
    (ServerState::Answered, Some(ServerKind::Ollama), models)
}

/// Any other server: LM Studio's `/api/v0/models`, and when that isn't
/// there, `/v1/models`.
async fn ask_other(client: &reqwest::Client, base: &str, deadline: Instant) -> (ServerState, Option<ServerKind>, Vec<LocalModel>) {
    let root = server_root(base);
    match fetch(client.get(format!("{root}/api/v0/models")), deadline).await {
        Got::Down => return (ServerState::Down, None, Vec::new()),
        Got::TimedOut => return (ServerState::TimedOut, None, Vec::new()),
        Got::Body(body) => {
            if let Some(models) = parse_lm_studio_models(&body) {
                return (ServerState::Answered, Some(ServerKind::LmStudio), models);
            }
        }
        Got::Other => {}
    }
    let v1 = fetch(client.get(format!("{root}/v1/models")), deadline).await;
    match &v1 {
        Got::Body(body) => match parse_v1_models(body) {
            Some(models) => (ServerState::Answered, Some(ServerKind::OpenaiCompatible), models),
            None => (ServerState::Unreadable, None, Vec::new()),
        },
        other => (state_of(other), None, Vec::new()),
    }
}

/// A base URL without its `/v1` (`http://localhost:1234/v1` →
/// `http://localhost:1234`). Pure.
fn server_root(base: &str) -> String {
    let b = base.trim().trim_end_matches('/');
    b.strip_suffix("/v1").unwrap_or(b).to_string()
}

/// A non-blank string field of `v`, trimmed.
fn text(v: Option<&Value>, key: &str) -> Option<String> {
    v?.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
}

/// Whether `caps` lists `name`; [`Support::Unknown`] with no list. Pure.
fn listed(caps: Option<&Vec<Value>>, name: &str) -> Support {
    match caps {
        Some(caps) if caps.iter().any(|c| c.as_str() == Some(name)) => Support::Yes,
        Some(_) => Support::No,
        None => Support::Unknown,
    }
}

/// An `/api/tags` answer's models (`models[].name`, else `.model`), with
/// `size`, `details.parameter_size` and `details.quantization_level`; `None`
/// when it isn't that shape. Pure.
pub fn parse_ollama_models(body: &[u8]) -> Option<Vec<LocalModel>> {
    let v: Value = serde_json::from_slice(body).ok()?;
    let list = v.get("models")?.as_array()?;
    Some(
        list.iter()
            .filter_map(|m| {
                let id = text(Some(m), "name").or_else(|| text(Some(m), "model"))?;
                let mut model = LocalModel::new(&id);
                model.size_bytes = m.get("size").and_then(Value::as_u64);
                model.parameters = text(m.get("details"), "parameter_size");
                model.quantization = text(m.get("details"), "quantization_level");
                Some(model)
            })
            .take(MAX_MODELS)
            .collect(),
    )
}

/// What one `/api/show` answer says about its model.
#[derive(Debug, PartialEq, Eq)]
pub struct OllamaShow {
    pub tools: Support,
    pub vision: Support,
    pub native_context: Option<u64>,
    pub quantization: Option<String>,
}

/// An `/api/show` answer: `capabilities` (`tools`, `vision`; without it, an
/// Ollama from before them, both unknown), `model_info`'s
/// `<general.architecture>.context_length` and
/// `details.quantization_level`. `None` when it isn't an object. Pure.
pub fn parse_ollama_show(body: &[u8]) -> Option<OllamaShow> {
    let v: Value = serde_json::from_slice(body).ok()?;
    v.as_object()?;
    let caps = v.get("capabilities").and_then(Value::as_array);
    let info = v.get("model_info");
    let native_context = text(info, "general.architecture").and_then(|arch| info?.get(format!("{arch}.context_length"))?.as_u64());
    Some(OllamaShow {
        tools: listed(caps, "tools"),
        vision: listed(caps, "vision"),
        native_context,
        quantization: text(v.get("details"), "quantization_level"),
    })
}

/// An `/api/ps` answer: each loaded model and its `context_length` (`None`
/// when it doesn't say); `None` when it isn't that shape. Pure.
pub fn parse_ollama_ps(body: &[u8]) -> Option<HashMap<String, Option<u64>>> {
    let v: Value = serde_json::from_slice(body).ok()?;
    let list = v.get("models")?.as_array()?;
    Some(
        list.iter()
            .filter_map(|m| {
                let id = text(Some(m), "name").or_else(|| text(Some(m), "model"))?;
                Some((id, m.get("context_length").and_then(Value::as_u64)))
            })
            .collect(),
    )
}

/// An LM Studio `/api/v0/models` answer: `data[].id` with `quantization`,
/// `max_context_length`, `loaded_context_length` (only when `state` is
/// `loaded`), `capabilities` (`tool_use`; without it, unknown) and `type`
/// (`vlm` takes images, `llm` doesn't). `None` when it isn't that shape.
/// Pure.
pub fn parse_lm_studio_models(body: &[u8]) -> Option<Vec<LocalModel>> {
    let v: Value = serde_json::from_slice(body).ok()?;
    let list = v.get("data")?.as_array()?;
    Some(
        list.iter()
            .filter_map(|m| {
                let id = text(Some(m), "id")?;
                let mut model = LocalModel::new(&id);
                model.quantization = text(Some(m), "quantization");
                model.native_context = m.get("max_context_length").and_then(Value::as_u64);
                if text(Some(m), "state").as_deref() == Some("loaded") {
                    model.served_context = m.get("loaded_context_length").and_then(Value::as_u64);
                }
                model.tools = listed(m.get("capabilities").and_then(Value::as_array), "tool_use");
                model.vision = match text(Some(m), "type").as_deref() {
                    Some("vlm") => Support::Yes,
                    Some("llm") => Support::No,
                    _ => Support::Unknown,
                };
                Some(model)
            })
            .take(MAX_MODELS)
            .collect(),
    )
}

/// A `/v1/models` answer: `data[].id` only, every other fact unknown;
/// `None` when it isn't that shape. Pure.
pub fn parse_v1_models(body: &[u8]) -> Option<Vec<LocalModel>> {
    let v: Value = serde_json::from_slice(body).ok()?;
    let list = v.get("data")?.as_array()?;
    Some(list.iter().filter_map(|m| text(Some(m), "id")).take(MAX_MODELS).map(|id| LocalModel::new(&id)).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    const OLLAMA_TAGS: &str = include_str!("../tests/fixtures/local-models/ollama-api-tags.json");
    const OLLAMA_PS: &str = include_str!("../tests/fixtures/local-models/ollama-api-ps.json");
    const OLLAMA_SHOW_CODER: &str = include_str!("../tests/fixtures/local-models/ollama-api-show-coder.json");
    const OLLAMA_SHOW_VISION: &str = include_str!("../tests/fixtures/local-models/ollama-api-show-vision.json");
    const OLLAMA_SHOW_NO_CAPABILITIES: &str = include_str!("../tests/fixtures/local-models/ollama-api-show-no-capabilities.json");
    const LM_STUDIO_V0_MODELS: &str = include_str!("../tests/fixtures/local-models/lm-studio-api-v0-models.json");
    const V1_MODELS: &str = include_str!("../tests/fixtures/local-models/v1-models.json");

    fn http(status: &str, body: &str) -> Option<String> {
        Some(format!(
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        ))
    }

    fn not_found() -> Option<String> {
        http("404 Not Found", "{}")
    }

    /// Every request a [`serve`] server read, whole.
    type Seen = Arc<Mutex<Vec<String>>>;

    /// A server on this Mac that answers each request (head and body) with
    /// `route(request)`; `None` never answers (a hung server).
    async fn serve(route: fn(&str) -> Option<String>) -> (u16, Seen) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen: Seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let log = log.clone();
                tokio::spawn(async move {
                    let (mut got, mut buf) = (Vec::new(), [0u8; 8192]);
                    // The head, then as much body as it says.
                    loop {
                        let text = String::from_utf8_lossy(&got).into_owned();
                        if let Some(end) = text.find("\r\n\r\n") {
                            let len = text[..end]
                                .lines()
                                .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0)))
                                .unwrap_or(0);
                            if got.len() >= end + 4 + len {
                                break;
                            }
                        }
                        match sock.read(&mut buf).await {
                            Ok(0) | Err(_) => break,
                            Ok(n) => got.extend_from_slice(&buf[..n]),
                        }
                    }
                    let req = String::from_utf8_lossy(&got).into_owned();
                    log.lock().unwrap().push(req.clone());
                    match route(&req) {
                        Some(raw) => {
                            let _ = sock.write_all(raw.as_bytes()).await;
                            let _ = sock.shutdown().await;
                        }
                        // Keep a hung connection open until the client gives up.
                        None => tokio::time::sleep(Duration::from_secs(5)).await,
                    }
                });
            }
        });
        (port, seen)
    }

    /// The model an `/api/show` request asks about.
    fn asked_model(req: &str) -> String {
        let body = req.split_once("\r\n\r\n").map_or("", |(_, b)| b);
        serde_json::from_str::<Value>(body).ok().and_then(|v| v["model"].as_str().map(str::to_string)).unwrap_or_default()
    }

    fn ollama_show(model: &str) -> Option<String> {
        match model {
            "sample-coder:7b" => http("200 OK", OLLAMA_SHOW_CODER),
            "sample-vision:11b" => http("200 OK", OLLAMA_SHOW_VISION),
            "sample-old:3b" => http("200 OK", OLLAMA_SHOW_NO_CAPABILITIES),
            _ => not_found(),
        }
    }

    fn ollama(req: &str) -> Option<String> {
        if req.starts_with("GET /api/tags ") {
            http("200 OK", OLLAMA_TAGS)
        } else if req.starts_with("GET /api/ps ") {
            http("200 OK", OLLAMA_PS)
        } else if req.starts_with("POST /api/show ") {
            ollama_show(&asked_model(req))
        } else {
            not_found()
        }
    }

    fn model<'a>(found: &'a LocalModels, id: &str) -> &'a LocalModel {
        found.models.iter().find(|m| m.id == id).unwrap_or_else(|| panic!("{id} in {found:?}"))
    }

    fn provider(name: &str, base: &str) -> ProviderConfig {
        let mut p = crate::provider_router::builtin_providers()["ollama"].clone();
        p.name = name.to_string();
        p.api_base = base.to_string();
        p
    }

    #[tokio::test]
    async fn ollama_says_what_each_model_is_and_can_do() {
        let (port, seen) = serve(ollama).await;
        let base = format!("http://127.0.0.1:{port}/v1");
        let found = discover_at("ollama", Target::Ollama(base.clone()), Duration::from_secs(3)).await;
        assert_eq!((found.state, found.server, found.models.len()), (ServerState::Answered, Some(ServerKind::Ollama), 3), "{found:?}");
        assert_eq!(found.base, base);

        // Loaded: served with the context `/api/ps` says.
        let coder = model(&found, "sample-coder:7b");
        assert_eq!(
            coder,
            &LocalModel {
                id: "sample-coder:7b".into(),
                size_bytes: Some(4_683_087_332),
                parameters: Some("7.6B".into()),
                quantization: Some("Q4_K_M".into()),
                native_context: Some(32_768),
                served_context: Some(8_192),
                tools: Support::Yes,
                vision: Support::No,
            }
        );
        // Not loaded: served context unknown.
        let vision = model(&found, "sample-vision:11b");
        assert_eq!((vision.native_context, vision.served_context, vision.tools, vision.vision), (Some(131_072), None, Support::No, Support::Yes));
        // A model with no `capabilities`: tools and vision unknown, never no.
        let old = model(&found, "sample-old:3b");
        assert_eq!((old.native_context, old.quantization.as_deref(), old.tools, old.vision), (Some(131_072), Some("Q8_0"), Support::Unknown, Support::Unknown));

        let seen = seen.lock().unwrap().clone();
        assert!(seen.iter().any(|r| r.starts_with("GET /api/tags ")), "{seen:?}");
        assert!(seen.iter().any(|r| r.starts_with("GET /api/ps ")), "{seen:?}");
        assert_eq!(seen.iter().filter(|r| r.starts_with("POST /api/show ")).count(), 3, "{seen:?}");
        assert!(seen.iter().all(|r| !r.to_ascii_lowercase().contains("authorization")), "no credential is sent: {seen:?}");
    }

    #[test]
    fn a_base_off_this_mac_or_a_builtin_other_than_ollama_is_never_a_target() {
        let providers = vec![
            provider("ollama", "http://localhost:11434/v1"),
            provider("openai", "https://api.openai.com/v1"),
            provider("my-studio", "http://localhost:1234/v1"),
            provider("gpu-box", "http://gpu-box.example:1234/v1"),
            provider("near", "http://127.0.0.2:1234/v1"),
            provider("named", "http://models.localhost:1234/v1"),
        ];
        let none = HashMap::new();
        let t = |name: &str| target(&providers, &none, name);
        assert_eq!(t("ollama"), Some(Target::Ollama("http://localhost:11434/v1".into())));
        assert_eq!(t("my-studio"), Some(Target::Other("http://localhost:1234/v1".into())));
        assert_eq!(t("openai"), Some(Target::Never("https://api.openai.com/v1".into())));
        assert_eq!(t("gpu-box"), Some(Target::Never("http://gpu-box.example:1234/v1".into())));
        // Only the three names nothing can send elsewhere count as this Mac.
        assert_eq!(t("near"), Some(Target::Never("http://127.0.0.2:1234/v1".into())));
        assert_eq!(t("named"), Some(Target::Never("http://models.localhost:1234/v1".into())));
        assert_eq!(t("missing"), None);

        // The settings' base wins, both ways.
        let moved = HashMap::from([
            ("ollama".to_string(), "http://gpu-box.example:11434".to_string()),
            ("openai".to_string(), "http://localhost:4000/v1".to_string()),
        ]);
        assert_eq!(target(&providers, &moved, "ollama"), Some(Target::Never("http://gpu-box.example:11434".into())));
        assert_eq!(target(&providers, &moved, "openai"), Some(Target::Never("http://localhost:4000/v1".into())), "a builtin other than ollama");
    }

    #[tokio::test]
    async fn a_base_off_this_mac_is_never_asked() {
        // Asked straight, without `target`: still refused, and at once.
        let started = std::time::Instant::now();
        for target in [Target::Ollama("http://gpu-box.example:11434".into()), Target::Other("https://models.example/v1".into())] {
            let found = discover_at("x", target, Duration::from_secs(3)).await;
            assert_eq!((found.state, found.server, found.models.len()), (ServerState::NotProbed, None, 0));
        }
        assert!(started.elapsed() < Duration::from_millis(200));

        // Through `discover`, a provider moved off this Mac sends nothing to
        // the server still listening here.
        let (port, seen) = serve(ollama).await;
        let providers = vec![provider("ollama", &format!("http://127.0.0.1:{port}"))];
        let moved = HashMap::from([("ollama".to_string(), format!("http://gpu-box.example:{port}"))]);
        let found = discover(&providers, &moved, "ollama", Duration::from_secs(3)).await.unwrap();
        assert_eq!(found.state, ServerState::NotProbed);
        assert!(seen.lock().unwrap().is_empty());
        // The same provider on this Mac is asked.
        let found = discover(&providers, &HashMap::new(), "ollama", Duration::from_secs(3)).await.unwrap();
        assert_eq!(found.state, ServerState::Answered);
        assert!(discover(&providers, &HashMap::new(), "missing", Duration::from_secs(3)).await.is_err());
    }

    #[tokio::test]
    async fn a_server_that_is_down_reads_as_down() {
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let base = format!("http://127.0.0.1:{port}/v1");
        for target in [Target::Ollama(base.clone()), Target::Other(base.clone())] {
            let found = discover_at("x", target, Duration::from_secs(3)).await;
            assert_eq!((found.state, found.server, found.models.len()), (ServerState::Down, None, 0), "{found:?}");
        }
    }

    fn hang(_: &str) -> Option<String> {
        None
    }

    /// Lists its models at once, then never says more about them.
    fn ollama_slow_after_tags(req: &str) -> Option<String> {
        if req.starts_with("GET /api/tags ") {
            ollama(req)
        } else {
            None
        }
    }

    #[tokio::test]
    async fn a_slow_server_is_cut_at_the_shared_deadline() {
        let budget = Duration::from_millis(500);
        let (port, _seen) = serve(hang).await;
        let base = format!("http://127.0.0.1:{port}");
        for target in [Target::Ollama(base.clone()), Target::Other(base.clone())] {
            let started = std::time::Instant::now();
            let found = discover_at("x", target, budget).await;
            assert_eq!((found.state, found.models.len()), (ServerState::TimedOut, 0), "{found:?}");
            assert!(started.elapsed() < Duration::from_secs(2), "{:?}", started.elapsed());
        }

        // The list came, `/api/ps` and every `/api/show` hang: all of them
        // end at the one deadline, and what they would have said is unknown.
        let (port, _seen) = serve(ollama_slow_after_tags).await;
        let started = std::time::Instant::now();
        let found = discover_at("ollama", Target::Ollama(format!("http://127.0.0.1:{port}")), budget).await;
        assert!(started.elapsed() < Duration::from_secs(2), "{:?}", started.elapsed());
        assert_eq!((found.state, found.models.len()), (ServerState::Answered, 3), "{found:?}");
        for m in &found.models {
            assert_eq!((m.tools, m.vision, m.native_context, m.served_context), (Support::Unknown, Support::Unknown, None, None), "{m:?}");
            assert!(m.size_bytes.is_some() && m.quantization.is_some(), "the list's own facts stay: {m:?}");
        }
    }

    fn lm_studio(req: &str) -> Option<String> {
        if req.starts_with("GET /api/v0/models ") {
            http("200 OK", LM_STUDIO_V0_MODELS)
        } else {
            not_found()
        }
    }

    fn v1_only(req: &str) -> Option<String> {
        if req.starts_with("GET /v1/models ") {
            http("200 OK", V1_MODELS)
        } else {
            not_found()
        }
    }

    fn nothing_known(_: &str) -> Option<String> {
        not_found()
    }

    #[tokio::test]
    async fn lm_studio_is_asked_first_and_any_other_server_falls_back_to_v1_models() {
        let (port, seen) = serve(lm_studio).await;
        let found = discover_at("my-studio", Target::Other(format!("http://127.0.0.1:{port}/v1")), Duration::from_secs(3)).await;
        assert_eq!((found.state, found.server, found.models.len()), (ServerState::Answered, Some(ServerKind::LmStudio), 3), "{found:?}");
        let loaded = model(&found, "sample-coder-14b-instruct");
        assert_eq!(
            (loaded.quantization.as_deref(), loaded.native_context, loaded.served_context, loaded.tools, loaded.vision),
            (Some("Q4_K_M"), Some(32_768), Some(16_384), Support::Yes, Support::No)
        );
        let vision = model(&found, "sample-vision-7b");
        assert_eq!((vision.served_context, vision.tools, vision.vision), (None, Support::No, Support::Yes));
        // No `capabilities`: tools unknown.
        let older = model(&found, "sample-older-8b");
        assert_eq!((older.native_context, older.tools, older.vision), (Some(8_192), Support::Unknown, Support::No));
        assert!(seen.lock().unwrap().iter().all(|r| !r.starts_with("GET /v1/models ")), "LM Studio answered: no fallback");

        let (port, _seen) = serve(v1_only).await;
        let found = discover_at("llama-server", Target::Other(format!("http://127.0.0.1:{port}")), Duration::from_secs(3)).await;
        assert_eq!((found.state, found.server), (ServerState::Answered, Some(ServerKind::OpenaiCompatible)), "{found:?}");
        assert_eq!(found.models, vec![LocalModel::new("sample-served-model"), LocalModel::new("sample-second-model")], "ids only");

        let (port, _seen) = serve(nothing_known).await;
        let found = discover_at("other", Target::Other(format!("http://127.0.0.1:{port}/v1")), Duration::from_secs(3)).await;
        assert_eq!((found.state, found.server, found.models.len()), (ServerState::Unreadable, None, 0));
    }

    #[test]
    fn answers_that_are_not_model_lists_read_as_nothing() {
        for body in [&b"<html>"[..], &b"{}"[..], &br#"{"models": "x"}"#[..], &b"[]"[..]] {
            assert_eq!(parse_ollama_models(body), None);
            assert_eq!(parse_ollama_ps(body), None);
            assert_eq!(parse_lm_studio_models(body), None);
            assert_eq!(parse_v1_models(body), None);
        }
        assert_eq!(parse_ollama_show(b"[]"), None);
        // An object with nothing in it: every fact unknown.
        assert_eq!(
            parse_ollama_show(b"{}"),
            Some(OllamaShow { tools: Support::Unknown, vision: Support::Unknown, native_context: None, quantization: None })
        );
        assert_eq!(server_root("http://localhost:1234/v1/"), "http://localhost:1234");
        assert_eq!(server_root("http://localhost:8080"), "http://localhost:8080");
    }

    #[test]
    fn a_discovery_reads_as_the_ipc_shape() {
        let found = LocalModels::of("ollama", "http://localhost:11434", ServerState::TimedOut, Some(ServerKind::LmStudio), vec![LocalModel::new("m")]);
        let v = serde_json::to_value(&found).unwrap();
        assert_eq!(v["state"], "timed-out");
        assert_eq!(v["server"], "lm-studio");
        assert_eq!(v["models"][0]["servedContext"], Value::Null);
        assert_eq!(v["models"][0]["tools"], "unknown");
        assert_eq!(serde_json::to_value(ServerKind::OpenaiCompatible).unwrap(), "openai-compatible");
        assert_eq!(serde_json::to_value(ServerState::NotProbed).unwrap(), "not-probed");
    }
}
