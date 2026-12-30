//! Tauri IPC commands bridging the JS frontend to the Rust core.

use crate::context_guard::ContextGuard;
use crate::error::{AppError, AppResult};
use crate::providers::{LlmContent, LlmMessage, LlmRequest, LlmRole};
use crate::orchestrator::types::CheckpointAction;
use crate::orchestrator::Orchestrator;
use crate::pty_manager::SpawnOptions;
use crate::session::{CreateSessionArgs, Session, SessionStatus};
use crate::state::AppState;
use crate::token_engine::{BudgetStatus, TokenEvent, TokenReport};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, State};
use uuid::Uuid;

// ─── Timeout helper ───────────────────────────────────────────────

/// Run a blocking closure with a wall-clock timeout. `None` on timeout (the closure keeps
/// running on the blocking pool but its result is dropped) — keeps slow git2 graph walks
/// from hanging the UI.
pub async fn run_with_timeout<F, T>(dur: std::time::Duration, f: F) -> Option<T>
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    match tokio::time::timeout(dur, tokio::task::spawn_blocking(f)).await {
        Ok(Ok(v)) => Some(v),
        _ => None,
    }
}

// ─── Session commands ─────────────────────────────────────────────

#[tauri::command]
pub async fn create_session(
    app: AppHandle,
    state: State<'_, AppState>,
    args: CreateSessionArgs,
) -> AppResult<Session> {
    let id = Uuid::new_v4().to_string();
    let mut session = Session::from_args(id.clone(), args);

    // Expand ~/... paths to absolute before spawning.
    session.project_root = expand_tilde(&session.project_root);

    // Ensure the project root directory exists.
    let root_path = Path::new(&session.project_root);
    if !root_path.exists() {
        std::fs::create_dir_all(root_path).map_err(|e| {
            AppError::Other(format!(
                "Cannot create project root '{}': {e}",
                session.project_root
            ))
        })?;
    } else if !root_path.is_dir() {
        return Err(AppError::Other(format!(
            "'{}' exists but is not a directory",
            session.project_root
        )));
    }

    // Auto-configure context from project root.
    let mut guard = ContextGuard::auto_configure(&id, root_path);
    // The workspace's port block (#1219), when the root is a workspace's worktree.
    let ports = crate::workspace_ports::ensure_for_root(&state.db, &session.project_root);
    if let Some(block) = ports {
        guard.set_ports(block);
    }
    // Store detected context files in the session record.
    session.context_files = guard
        .context_files
        .iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect();

    // Persist first so the UI has a stable record even if spawn fails later.
    state.db.lock().upsert_session(&session)?;

    // Build a token scanner hook wired to the shared TokenEngine. `scan_and_record`
    // gates on the daemon `seq` so a reattach's replayed scrollback isn't re-counted.
    // One engine for the hook's life: a disk-log replay's chunks all reach
    // the same one, which holds its usage lines until the replay ends (#1799).
    let engine = crate::token_engine::TokenEngine::new(std::sync::Arc::clone(&state.db));
    let scanner_hook: crate::pty_manager::OutputHook = Box::new(move |sid, out| {
        engine.scan_output(sid, out);
    });

    let mut env = run_terminal_env(&guard, &session.agent.model);
    // A workspace whose mission ships nothing (#1238): behind the process
    // barrier, or not at all.
    let barrier = crate::ship_barrier::terminal_env_for_root(&state.db, &session.project_root)
        .map_err(|why| AppError::Other(crate::ship_barrier::terminal_refusal(&why)))?;
    env.extend(barrier);

    // Spawn PTY
    state.pty.lock().spawn(
        app,
        SpawnOptions {
            id: id.clone(),
            session_name: session.name.clone(),
            cwd: session.project_root.clone(),
            env,
            rows: 24,
            cols: 80,
            shell: None,
            on_output: Some(scanner_hook),
        },
    )?;

    // Mark active now that PTY is running.
    state.db.lock().update_status(&id, SessionStatus::Active)?;
    let refreshed = state
        .db
        .lock()
        .get_session(&id)?
        .ok_or_else(|| AppError::SessionNotFound(id.clone()))?;
    Ok(refreshed)
}

/// A Run terminal's PTY environment: the context guard's variables (isolated
/// HISTFILE, project type, git branch) and the selected model, so CLI agents
/// can read it. Nothing else from the crew stage env — a Run terminal is the
/// user's own session, so Settings › Privacy › "Quiet Claude Code in crews
/// and Routines" (#703) never reaches it — except the model's provider asking
/// for uncompressed replies (#1363), a property of the route, not of crews.
/// The Claude Code version is the last probe's, never waited for: before one
/// answers, the session gets no such variable.
pub(crate) fn run_terminal_env(guard: &ContextGuard, model: &str) -> HashMap<String, String> {
    let cli = crate::agent_adapter::claude_cli_version_cached().and_then(|v| v.version);
    run_terminal_env_with(guard, model, cli.as_deref())
}

/// [`run_terminal_env`] with the installed Claude Code's version given.
pub(crate) fn run_terminal_env_with(guard: &ContextGuard, model: &str, cli_version: Option<&str>) -> HashMap<String, String> {
    let mut env = HashMap::new();
    guard.apply_env(&mut env);
    env.insert("OCTOPUSH_MODEL".into(), model.to_string());
    for (k, v) in crate::orchestrator::cli_runner::claude_uncompressed_replies_env(model, cli_version) {
        env.insert(k.to_string(), v);
    }
    env
}

#[tauri::command]
pub async fn list_sessions(state: State<'_, AppState>) -> AppResult<Vec<Session>> {
    state.db.lock().list_sessions()
}

#[tauri::command]
pub async fn write_to_session(
    state: State<'_, AppState>,
    session_id: String,
    data: Vec<u8>,
) -> AppResult<()> {
    state.pty.lock().write(&session_id, &data)
}

#[tauri::command]
pub async fn write_text_to_session(
    state: State<'_, AppState>,
    session_id: String,
    text: String,
) -> AppResult<()> {
    state.pty.lock().write(&session_id, text.as_bytes())
}

#[tauri::command]
pub async fn resize_session(
    state: State<'_, AppState>,
    session_id: String,
    rows: u16,
    cols: u16,
) -> AppResult<()> {
    state.pty.lock().resize(&session_id, rows, cols)
}

#[tauri::command]
pub async fn kill_session(
    state: State<'_, AppState>,
    session_id: String,
) -> AppResult<()> {
    let _ = state.pty.lock().kill(&session_id);
    state.db.lock().update_status(&session_id, SessionStatus::Completed)?;
    Ok(())
}

#[tauri::command]
pub async fn delete_session(
    state: State<'_, AppState>,
    session_id: String,
) -> AppResult<()> {
    let _ = state.pty.lock().kill(&session_id);
    state.db.lock().delete_session(&session_id)?;
    Ok(())
}

// ─── Token commands ───────────────────────────────────────────────

#[tauri::command]
pub async fn get_token_report(
    state: State<'_, AppState>,
    session_id: Option<String>,
) -> AppResult<TokenReport> {
    state.tokens.report(session_id.as_deref())
}

/// The Usage page's report: one date range, optionally one surface, with
/// day buckets in the viewer's timezone. Polls Claude Code's transcripts
/// first (throttled) so RUN spend is current when the page reads it.
#[tauri::command]
pub async fn get_usage_report(
    state: State<'_, AppState>,
    start_iso: String,
    end_iso: String,
    surface: Option<String>,
    utc_offset_minutes: Option<i32>,
) -> AppResult<crate::db::UsageReport> {
    // Fire-and-forget: a first pass over long transcripts must not hold up
    // the page; the next 10s poll picks up what it recorded.
    let ingestor = Arc::clone(&state.transcripts);
    tauri::async_runtime::spawn_blocking(move || ingestor.maybe_ingest());
    let surface = surface.filter(|s| !s.is_empty());
    let mut report = state.db.lock().usage_report(
        &start_iso,
        &end_iso,
        surface.as_deref(),
        utc_offset_minutes.unwrap_or(0),
    )?;
    report.pricing_refreshed_at = crate::settings::load_settings()
        .ok()
        .and_then(|s| s.last_pricing_refresh);
    Ok(report)
}

/// The Usage page's gateway reconciliation: when a provider's base URL
/// fronts an LLM gateway (LiteLLM), what the gateway billed the key over
/// the same period against what the ledger recorded, per model and — when
/// the gateway's request logs are readable — per request. `None` when no
/// provider is a gateway (or the gateway could not be reached): the page
/// simply has no such section. The ledger side is every mode, whatever the
/// page's Mode filter shows. Detection and the gateway's answer are cached
/// (`AppState.gateways`) so the page's 10s poll asks the gateway at most
/// once a minute.
#[tauri::command]
pub async fn get_gateway_reconciliation(
    state: State<'_, AppState>,
    start_iso: String,
    end_iso: String,
    utc_offset_minutes: Option<i32>,
) -> AppResult<Option<crate::gateway::GatewayReconciliation>> {
    use crate::gateway::{self, LedgerSide, ProviderEndpoint};
    // Enabled cloud providers with a key, resolved the way the calls resolve
    // them: the settings file first, then the provider's env var; the base
    // URL as the calls use it (settings override first). Settings are read
    // once — this runs on every 10s poll.
    let settings = crate::settings::load_settings().unwrap_or_default();
    let endpoints: Vec<ProviderEndpoint> = {
        let router = state.router.lock();
        let mut eps: Vec<ProviderEndpoint> = router
            .list_providers()
            .into_iter()
            .filter(|p| p.enabled && !p.local)
            .filter_map(|p| {
                let key = settings
                    .provider_keys
                    .get(&p.name)
                    .cloned()
                    .filter(|k| !k.trim().is_empty())
                    .or_else(|| {
                        if p.api_key_env.is_empty() {
                            None
                        } else {
                            std::env::var(&p.api_key_env).ok().filter(|k| !k.trim().is_empty())
                        }
                    })?;
                let base_url = settings
                    .provider_base_urls
                    .get(&p.name)
                    .cloned()
                    .filter(|u| !u.trim().is_empty())
                    .unwrap_or_else(|| p.api_base.clone());
                Some(ProviderEndpoint { provider: p.name.clone(), base_url, api_key: key })
            })
            .collect();
        eps.sort_by(|a, b| a.provider.cmp(&b.provider));
        eps
    };
    let Some((ep, identity)) = gateway::detect(&state.gateways, &endpoints).await else {
        return Ok(None);
    };
    if let Some(cached) = state.gateways.cached_spend(&ep.provider, &start_iso, &end_iso) {
        return Ok(Some(cached));
    }
    let spend = match gateway::fetch_spend(&ep, &identity, &start_iso, &end_iso).await {
        Ok(s) => s,
        Err(e) => {
            tracing::warn!(gateway = %identity.host, error = %e, "gateway spend unavailable");
            return Ok(None);
        }
    };
    // The ledger side is always every mode: the gateway saw every request,
    // so a per-mode slice would read as a gap that is only the filter.
    // Model equivalences learned from earlier matched requests are kept per
    // gateway kind in `app_meta` (`gateway_alias:<kind>:<gateway name>`).
    let alias_prefix = format!("gateway_alias:{}:", identity.kind);
    let (ledger, aliases) = {
        let db = state.db.lock();
        let report = db.usage_report(&start_iso, &end_iso, None, utc_offset_minutes.unwrap_or(0))?;
        let ledger = LedgerSide {
            by_model: report.by_model,
            ids: db.ledger_ids_with_model_between(&start_iso, &end_iso)?.into_iter().collect(),
        };
        let aliases: gateway::ModelAliases = db
            .meta_list_prefix(&alias_prefix)?
            .into_iter()
            .map(|(k, v)| (k[alias_prefix.len()..].to_string(), v))
            .collect();
        (ledger, aliases)
    };
    let r = gateway::reconcile(identity, &start_iso, &end_iso, &spend, &ledger, &aliases, &Utc::now().to_rfc3339());
    // Remembering what was learned is best effort: the answer is ready, and
    // a busy database must not cost the page its section.
    if !r.learned_aliases.is_empty() {
        let pairs: Vec<(String, String)> =
            r.learned_aliases.iter().map(|(g, l)| (format!("{alias_prefix}{g}"), l.clone())).collect();
        if let Err(e) = state.db.lock().meta_set_many(&pairs) {
            tracing::warn!(error = %e, "could not remember gateway model aliases");
        }
    }
    state.gateways.remember_spend(&ep.provider, &start_iso, &end_iso, r.clone());
    Ok(Some(r))
}

#[tauri::command]
pub async fn record_token_event(
    state: State<'_, AppState>,
    event: TokenEvent,
) -> AppResult<()> {
    // Frontend-supplied one-off event → the catch-all surface.
    state.tokens.record(event, "adhoc")
}

#[tauri::command]
pub async fn get_budget_status(
    state: State<'_, AppState>,
    session_id: String,
) -> AppResult<BudgetStatus> {
    state.tokens.budget_status(&session_id)
}

#[tauri::command]
pub async fn set_token_budget(
    state: State<'_, AppState>,
    session_id: String,
    budget: Option<u64>,
) -> AppResult<()> {
    state.tokens.set_budget(&session_id, budget)
}

// ─── Template commands ────────────────────────────────────────────

#[tauri::command]
pub async fn list_templates() -> AppResult<Vec<crate::template::SessionTemplate>> {
    crate::template::list_templates()
}

#[tauri::command]
pub async fn save_template(
    template: crate::template::SessionTemplate,
) -> AppResult<()> {
    crate::template::save_template(&template)
}

#[tauri::command]
pub async fn delete_template(name: String) -> AppResult<()> {
    crate::template::delete_template(&name)
}

// ─── Provider / Agent commands ────────────────────────────────────

#[tauri::command]
pub async fn list_providers(
    state: State<'_, AppState>,
) -> AppResult<Vec<crate::provider_router::ProviderConfig>> {
    Ok(state.router.lock().list_providers().into_iter().cloned().collect())
}

#[tauri::command]
pub async fn list_models(
    state: State<'_, AppState>,
) -> AppResult<Vec<crate::provider_router::ModelWithProvider>> {
    Ok(state.router.lock().list_models())
}

#[tauri::command]
pub async fn suggest_model(
    state: State<'_, AppState>,
    task_type: crate::provider_router::TaskType,
) -> AppResult<crate::provider_router::ModelSuggestion> {
    Ok(state.router.lock().suggest_model(&task_type))
}

#[tauri::command]
pub async fn list_adapters() -> AppResult<Vec<crate::agent_adapter::AdapterInfo>> {
    Ok(crate::agent_adapter::adapter_info_list())
}

#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SwitchResult {
    pub session: crate::session::Session,
    /// Whether the model change was applied to the running PTY.
    pub applied_to_pty: bool,
    /// Human-readable message about what happened.
    pub message: String,
}

#[tauri::command]
pub async fn switch_agent(
    state: State<'_, AppState>,
    session_id: String,
    new_model: String,
) -> AppResult<SwitchResult> {
    let old_model;

    // Update session's agent config in DB.
    let mut session = state
        .db
        .lock()
        .get_session(&session_id)?
        .ok_or_else(|| AppError::SessionNotFound(session_id.clone()))?;

    old_model = session.agent.model.clone();
    session.agent.model = new_model.clone();
    session.last_active = Utc::now();
    state.db.lock().upsert_session(&session)?;

    // Try to apply the model change to the running PTY.
    // For agents that support hot-swap (e.g. aider), write the
    // switch command directly. Otherwise, just record the change.
    let mut applied = false;
    let message;

    if old_model == new_model {
        message = format!("Already using {new_model}");
    } else if state.pty.lock().has(&session_id) {
        // Try writing an aider-style /model command.
        // This is a best-effort: if the agent doesn't understand it,
        // it'll just appear as text in the terminal (harmless).
        // In the future, we'll detect which agent is running and
        // send the right command.
        //
        // For now: update the OCTOPUSH_MODEL env var hint for
        // reference. The actual switch depends on the agent:
        // - aider: /model <name> works mid-session
        // - claude: no mid-session switch, applies on next launch
        message = format!(
            "Model changed to {new_model}. Active PTY keeps running with {old_model}. \
             New sessions or agent restarts will use {new_model}."
        );
    } else {
        applied = true;
        message = format!("Model set to {new_model} (no active PTY).");
    }

    Ok(SwitchResult {
        session,
        applied_to_pty: applied,
        message,
    })
}

// ─── Session Recap ────────────────────────────────────────────────

#[tauri::command]
pub async fn get_session_recap(
    state: State<'_, AppState>,
    session_id: String,
) -> AppResult<crate::session_recap::SessionRecap> {
    crate::session_recap::generate_recap(&state.db, &session_id)
}

// ─── Theme ────────────────────────────────────────────────────────

/// `null` when the user has never picked a theme — the frontend then seeds from
/// `prefers-color-scheme` and keeps following the OS until they choose one.
#[tauri::command]
pub async fn get_theme() -> AppResult<Option<crate::theme::ThemeConfig>> {
    crate::theme::load_stored_theme()
}

#[tauri::command]
pub async fn set_theme(theme: crate::theme::ThemeConfig) -> AppResult<()> {
    crate::theme::save_theme(&theme)
}

#[tauri::command]
pub async fn list_themes() -> AppResult<Vec<crate::theme::ThemeConfig>> {
    Ok(crate::theme::builtin_themes())
}

/// macOS "Reduce transparency", as last read (#1355), for the webview's first
/// paint; later changes arrive as `octo://reduce-transparency`. `false` off
/// macOS.
#[tauri::command]
pub fn get_reduce_transparency() -> bool {
    crate::reduce_transparency::current()
}

// ─── Export ───────────────────────────────────────────────────────

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportData {
    pub session: crate::session::Session,
    pub events: Vec<crate::token_engine::TokenEvent>,
    pub recap: crate::session_recap::SessionRecap,
}

#[tauri::command]
pub async fn export_session_json(
    state: State<'_, AppState>,
    session_id: String,
) -> AppResult<String> {
    let session = state
        .db
        .lock()
        .get_session(&session_id)?
        .ok_or_else(|| AppError::SessionNotFound(session_id.clone()))?;
    let events = state.db.lock().list_token_events(&session_id)?;
    let recap = crate::session_recap::generate_recap(&state.db, &session_id)?;
    let data = ExportData { session, events, recap };
    Ok(serde_json::to_string_pretty(&data)?)
}

#[tauri::command]
pub async fn export_session_csv(
    state: State<'_, AppState>,
    session_id: String,
) -> AppResult<String> {
    let events = state.db.lock().list_token_events(&session_id)?;
    let mut csv = String::from("timestamp,model,input_tokens,output_tokens,cache_read,cache_create,cost_usd\n");
    for e in &events {
        csv.push_str(&format!(
            "{},{},{},{},{},{},{:.6}\n",
            e.timestamp, e.model, e.input_tokens, e.output_tokens,
            e.cache_read_tokens, e.cache_creation_tokens, e.cost_usd,
        ));
    }
    Ok(csv)
}

// ─── Project commands ─────────────────────────────────────────────

#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInfo {
    pub id: String,
    pub name: String,
    pub path: String,
    pub jira_project_key: Option<String>,
    pub pinned: bool,
    pub tint: Option<String>,
    /// The project-scope rail group this project sits in, if any.
    pub group_id: Option<String>,
    /// "Think it through" made it, and it isn't a project yet
    /// (`db::reads_as_sketch`, #1950).
    pub sketch: bool,
}

#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GenesisRenameCandidate {
    pub project_id: String,
    pub prompt: String,
}

/// Whether `path` is a folder on this Mac: what a drop on the New project
/// room needs before it offers to open it. Reads metadata only (a symlink to
/// a folder counts, as `open_project` would follow it); a missing path, a
/// file or an empty string is not a folder.
#[tauri::command]
pub async fn path_is_dir(path: String) -> bool {
    path_is_dir_inner(&path)
}

pub(crate) fn path_is_dir_inner(path: &str) -> bool {
    if path.trim().is_empty() {
        return false;
    }
    Path::new(&expand_tilde(path)).is_dir()
}

#[tauri::command]
pub async fn open_project(state: State<'_, AppState>, path: String) -> AppResult<ProjectInfo> {
    let path = expand_tilde(&path);
    let path_buf = std::path::PathBuf::from(&path);

    if !path_buf.exists() {
        return Err(AppError::Other(format!("'{}' does not exist", path)));
    }
    if !path_buf.is_dir() {
        return Err(AppError::Other(format!("'{}' is not a directory", path)));
    }

    // If the folder isn't a git repo, initialize one — opening an existing
    // codebase that isn't yet versioned is a reasonable starting point.
    if !crate::git_ops::is_git_repo(&path_buf) {
        crate::git_ops::init_repo(&path_buf)?;
    }
    // Make sure `main` actually contains the files on disk. This is a no-op
    // for healthy repos. It (a) creates the first commit when we just
    // init_repo'd, and (b) heals projects opened with a previous Octopush
    // version that left an empty initial commit — those projects' main
    // branch had no tree, so worktrees came out empty.
    crate::git_ops::ensure_initial_commit(&path_buf)?;

    let db = state.db.lock();
    let id = if let Some((id, _, p)) = db.get_project_by_path(&path)? {
        // Opening a project always un-closes it (clears closed_at) and bumps
        // last_opened — this is the welcome-screen path back for a closed
        // sole project, when the rail's "Recently closed" drawer isn't visible.
        db.reopen_project(&id)?;
        // Heal projects opened by older Octopush versions that didn't auto-
        // create a main workspace.
        ensure_main_workspace(&db, &id, &p, None)?;
        id
    } else {
        let id = uuid::Uuid::new_v4().to_string();
        let name = std::path::Path::new(&path).file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| path.clone());
        db.insert_project(&id, &name, &path)?;
        ensure_main_workspace(&db, &id, &path, None)?;
        id
    };
    // The row as stored: its Jira key, tint, group and sketch mark come back
    // with it, so the frontend's project map never zeroes one out.
    db.get_project(&id)?.ok_or_else(|| AppError::Other(format!("no project at '{path}'")))
}

/// What a recent project's kept recipe opens as (#1321): the workspace that
/// keeps it, its kind and when it was chosen (Unix seconds, when known).
#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct KeptRecipe {
    pub workspace_id: String,
    pub kind: crate::run_recipe::RecipeKind,
    pub kept_at: Option<u64>,
}

/// A project on the Welcome screen's Recent list: the project, and the
/// recipe it keeps, if any.
#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RecentProject {
    #[serde(flatten)]
    pub info: ProjectInfo,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recipe: Option<KeptRecipe>,
}

/// How many recent projects are looked at for a kept recipe: the ones the
/// Welcome screen shows.
const RECENT_RECIPE_PROBES: usize = 5;

#[tauri::command]
pub async fn list_recent_projects(state: State<'_, AppState>) -> AppResult<Vec<RecentProject>> {
    let rows = state.db.lock().list_projects()?;
    let infos: Vec<ProjectInfo> = rows.into_iter().map(project_info).collect();
    // For the first few: the first workspace of each that keeps a recipe the
    // user chose here, with its confirmation and when it was chosen.
    let mut probes: Vec<Option<(String, std::path::PathBuf, String, Option<u64>)>> = Vec::new();
    {
        let db = state.db.lock();
        for info in infos.iter().take(RECENT_RECIPE_PROBES) {
            let workspaces = db.list_workspaces(&info.id).unwrap_or_default();
            let probe = workspaces.into_iter().find_map(|w| {
                let confirmed = db.meta_get(&crate::run_recipe::confirmed_key(&w.id)).ok().flatten()?;
                let at = db.meta_get(&crate::run_recipe::kept_at_key(&w.id)).ok().flatten().and_then(|v| v.parse::<u64>().ok());
                let folder = recipe_folder(&db, &w.id).ok()?;
                Some((w.id, folder, confirmed, at))
            });
            probes.push(probe);
        }
    }
    // Reading each recipe and what it runs touches the disk: off the async thread.
    let kept: Vec<Option<KeptRecipe>> = tokio::task::spawn_blocking(move || {
        probes
            .into_iter()
            .map(|probe| {
                let (workspace_id, root, confirmed, kept_at) = probe?;
                let recipe = crate::run_recipe::kept(&root, Some(confirmed.as_str()))?;
                Some(KeptRecipe { workspace_id, kind: recipe.kind, kept_at })
            })
            .collect()
    })
    .await
    .unwrap_or_default();
    let mut kept = kept.into_iter();
    Ok(infos.into_iter().map(|info| RecentProject { info, recipe: kept.next().flatten() }).collect())
}

#[tauri::command]
pub async fn list_closed_projects(state: State<'_, AppState>) -> AppResult<Vec<ProjectInfo>> {
    let rows = state.db.lock().list_closed_projects()?;
    Ok(rows.into_iter().map(project_info).collect())
}

fn project_info((id, name, path, _, jira_project_key, pinned, tint, group_id, sketch): crate::db::ProjectListRow) -> ProjectInfo {
    ProjectInfo { id, name, path, jira_project_key, pinned, tint, group_id, sketch }
}

#[tauri::command]
pub async fn reopen_project(
    state: State<'_, AppState>,
    project_id: String,
) -> AppResult<()> {
    state.db.lock().reopen_project(&project_id)
}

/// Auto-creates a workspace pointing at the project's default branch and root
/// path, so every newly opened/created project starts with a usable "main"
/// workspace instead of dropping the user into the empty-project state.
///
/// Idempotent: does nothing if the project already has at least one workspace.
/// The workspace's worktree_path equals the project root — git doesn't allow
/// the default branch to be checked out in two places, so the project root
/// IS the main worktree. Other workspaces get their own paths under
/// `.octopus-worktrees/`.
fn ensure_main_workspace(
    db: &crate::db::Db,
    project_id: &str,
    project_path: &str,
    task: Option<&str>,
) -> AppResult<()> {
    let existing = db.list_workspaces(project_id)?;
    if !existing.is_empty() {
        return Ok(());
    }
    let branch = crate::git_ops::default_branch(std::path::Path::new(project_path))
        .ok()
        .flatten()
        .unwrap_or_else(|| "main".into());
    let id = uuid::Uuid::new_v4().to_string();
    // name = branch name so the rail shows "main" / "master" / whatever the
    // user's default branch is. `task`, when present (prompt genesis), seeds the
    // main workspace's task → becomes the paired mission's title (M1 pairing).
    db.insert_workspace(&id, project_id, &branch, task.unwrap_or(""), &branch, Some(project_path), "", None)?;
    // Every workspace is born with a mission — the main workspace becomes a
    // 'build' mission owning the project root.
    if let Some(ws) = db.get_workspace(&id)? {
        crate::mission::ensure_for_workspace(db, &ws, "build", "worktree")?;
    }
    Ok(())
}

/// The rows of a new project at `path`: the project, its main workspace and
/// that workspace's mission, and, for a prompt-born project (`task`), the
/// mission's sandbox and the genesis marker, all in one savepoint
/// (`Db::in_savepoint`, #1318). When any of it fails none of it is stored,
/// so a prompt-born project never exists unsandboxed.
///
/// A project created WITH a task is a prompt-genesis project: the marker
/// lets the one-shot post-build rename (G6) offer a name once its first crew
/// ships (the heuristic slug is anonymous; the built thing knows what it
/// is). Genesis runs SANDBOXED by default (B3): a brand-new project built by
/// a crew you're not watching should be write-confined. The build-capable
/// seatbelt profile covers common toolchains; if a stack needs something
/// outside it the failure is legible and the sandbox is a one-click toggle
/// in the launcher.
pub(crate) fn insert_new_project(db: &crate::db::Db, id: &str, name: &str, path: &str, task: Option<&str>) -> AppResult<()> {
    insert_new_project_from(db, id, name, path, task, None, false)
}

/// [`insert_new_project`], and for a project made from a template (#1320)
/// its rows too (`project_template::record`: the template, its promised
/// recipe and the mission's title), in the same savepoint: a template's
/// project is a prompt-born one, so it is sandboxed or not stored at all.
/// Its genesis marker is the template's name and the subject.
///
/// A `sketch` (#1950) is a prompt-born project too, sandboxed the same way:
/// its first message is the task, and its mark is stored with the rest.
pub(crate) fn insert_new_project_from(
    db: &crate::db::Db,
    id: &str,
    name: &str,
    path: &str,
    task: Option<&str>,
    plan: Option<&crate::project_template::Plan>,
    sketch: bool,
) -> AppResult<()> {
    db.in_savepoint(|db| {
        db.insert_project(id, name, path)?;
        if sketch {
            db.mark_project_sketch(id)?;
        }
        ensure_main_workspace(db, id, path, task)?;
        if let Some(t) = task.map(str::trim).filter(|t| !t.is_empty()) {
            crate::orchestrator::boundary::sandbox_genesis_project(db, id)?;
            let _ = db.meta_set(&format!("genesis_prompt:{id}"), plan.map_or(t, |p| p.title.as_str()));
        }
        if let Some(plan) = plan {
            crate::project_template::record(db, id, plan)?;
        }
        Ok(())
    })
}

/// Create a project: a fresh folder with `git init`, a baseline commit and
/// its main workspace. With `task` (prompt genesis) it seeds the main
/// workspace and its mission. With `template` (#1320) the template is
/// resolved first, so an unknown one, or one whose toolchain isn't on this
/// Mac, fails with nothing made: its brief becomes the task, its seed
/// files go in before the baseline commit, and its recipe is kept outside
/// the repo for the report (`project_template::record`), never as chosen.
/// With `sketch` (#1950) it is the folder of one "Think it through".
#[tauri::command]
pub async fn create_project(
    state: State<'_, AppState>,
    path: String,
    name: String,
    task: Option<String>,
    template: Option<crate::project_template::TemplateChoice>,
    sketch: Option<bool>,
) -> AppResult<ProjectInfo> {
    let plan = match template {
        Some(choice) => Some(
            tokio::task::spawn_blocking(move || crate::project_template::plan(&choice))
                .await
                .map_err(|e| AppError::Other(format!("checking the template failed: {e}")))?
                .map_err(AppError::Other)?,
        ),
        None => None,
    };
    create_project_at(&state.db, &path, &name, task, plan.as_ref(), sketch.unwrap_or(false))
}

/// [`create_project`]'s work, after its template is resolved.
pub(crate) fn create_project_at(
    db: &parking_lot::Mutex<crate::db::Db>,
    path: &str,
    name: &str,
    task: Option<String>,
    plan: Option<&crate::project_template::Plan>,
    sketch: bool,
) -> AppResult<ProjectInfo> {
    // A template's brief is the task; the frontend never sends one.
    let task = match plan {
        Some(plan) => Some(plan.brief.clone()),
        None => task,
    };
    // Only a project born from words is sandboxed, and a sketch always is.
    if sketch && task.as_deref().is_none_or(|t| t.trim().is_empty()) {
        return Err(AppError::Other("A sketch starts from what you want to think through.".into()));
    }
    let path = expand_tilde(path);
    let base = std::path::Path::new(&path);
    // The location must be an absolute path. An editable field feeds this, and an
    // empty/relative base would make `Path::join` yield a RELATIVE project path —
    // scaffolded against the process cwd and persisted as a relative string that
    // resolves differently next launch. Reject it at the source (mirrors the
    // name guard in claim_project_dir).
    if path.trim().is_empty() || base.is_relative() {
        return Err(crate::error::AppError::Other(format!(
            "'{path}' is not a valid project location — an absolute path is required"
        )));
    }
    // Never `git init` over someone else's non-empty directory: if the target
    // exists with content, pick a free `<name>-2`, `-3`, … (an empty dir is
    // adopted). Prompt genesis derives the name from a prompt, so collisions are
    // real (two "task tracker" ideas → two projects, not one clobbered). A
    // folder a project of Octopush's still names counts as taken though it is
    // gone from the disk, however its case is written: on a Mac `idea` would be
    // that project's `Idea`, and deleting one would take the other's files.
    let known: std::collections::HashSet<String> = db.lock().project_paths()?.iter().map(|p| crate::name_fold::fold(p)).collect();
    let (full_path, name, made_folder) =
        claim_project_dir(base, name, |p| known.contains(&crate::name_fold::fold(&p.to_string_lossy())))?;
    let id = uuid::Uuid::new_v4().to_string();
    let full_path_str = full_path.to_string_lossy().to_string();
    let seeds = plan.map_or(&[][..], |p| p.files.as_slice());
    let make = || -> AppResult<()> {
        crate::git_ops::init_repo(&full_path)?;
        // A template's seed files (the data script's sample data) are part of
        // the baseline.
        if !seeds.is_empty() {
            seed_baseline(&full_path, seeds)?;
        }
        // Commit a baseline so the default branch has a tree (otherwise the
        // main workspace we create below would also be empty).
        crate::git_ops::ensure_initial_commit(&full_path)?;
        // One savepoint for every row (#1318), a template's included: a
        // prompt-born project that can't be sandboxed is never stored.
        insert_new_project_from(&db.lock(), &id, &name, &full_path_str, task.as_deref(), plan, sketch)
    };
    // When any of it fails (a full disk, a row refused), nothing is kept.
    if let Err(e) = make() {
        take_back_project_dir(&full_path, seeds, made_folder);
        return Err(e);
    }
    Ok(ProjectInfo { id, name, path: full_path_str, jira_project_key: None, pinned: false, tint: None, group_id: None, sketch })
}

/// Undo what a creation that failed wrote in the folder it claimed: `seeds`
/// as it wrote them (whole, or cut short by a full disk), `.git`, and the
/// folder when the creation made it. Each folder goes only once empty, so a
/// file anyone else saved there stays, and so does a seed changed since.
pub(crate) fn take_back_project_dir(path: &std::path::Path, seeds: &[crate::project_template::SeedFile], made_folder: bool) {
    for seed in seeds {
        let at = path.join(&seed.path);
        if std::fs::read(&at).is_ok_and(|b| seed.content.as_bytes().starts_with(&b)) {
            let _ = std::fs::remove_file(&at);
        }
        for dir in std::path::Path::new(&seed.path).ancestors().skip(1).filter(|d| !d.as_os_str().is_empty()) {
            let _ = std::fs::remove_dir(path.join(dir));
        }
    }
    let _ = std::fs::remove_dir_all(path.join(".git"));
    if made_folder {
        let _ = std::fs::remove_dir(path);
    }
}

/// Write a template's seed `files` into the new repository at `path` and
/// stage them for its baseline commit (#1320), even when an ignore rule
/// matches one, the user's global gitignore included (as `git add -f`): the
/// baseline holds every seed file, so a First build's newness check (#1318)
/// finds the folder as its first commit left it.
pub(crate) fn seed_baseline(path: &std::path::Path, files: &[crate::project_template::SeedFile]) -> AppResult<()> {
    crate::project_template::write_seeds(path, files).map_err(AppError::Other)?;
    let paths: Vec<&str> = files.iter().map(|f| f.path.as_str()).collect();
    crate::git_ops::stage_forced(path, &paths)
}

/// The bundled project templates (#1320), each with whether its toolchain
/// is on this Mac: one version probe per distinct program, 3 s each, in
/// parallel. A card carries no brief and no recipe.
#[tauri::command]
pub async fn list_project_templates() -> AppResult<Vec<crate::project_template::ProjectTemplateCard>> {
    tokio::task::spawn_blocking(crate::project_template::list)
        .await
        .map_err(|e| AppError::Other(format!("checking the templates failed: {e}")))
}

/// What a project holds, for the dialogs that name it: "Make it a project"
/// and "Delete from disk…" (#1950).
#[tauri::command]
pub async fn project_contents(state: State<'_, AppState>, project_id: String) -> AppResult<crate::project_contents::ProjectContents> {
    let db = std::sync::Arc::clone(&state.db);
    tokio::task::spawn_blocking(move || crate::project_contents::read(&db, &project_id))
        .await
        .map_err(|e| AppError::Other(format!("reading the project failed: {e}")))?
}

/// A Talk turn ended in this workspace: the sketch to offer to make a project
/// of, or null (#1950, `project_contents::sketch_to_offer`).
#[tauri::command]
pub async fn sketch_to_offer(state: State<'_, AppState>, workspace_id: String) -> AppResult<Option<String>> {
    let db = std::sync::Arc::clone(&state.db);
    tokio::task::spawn_blocking(move || crate::project_contents::sketch_to_offer(&db, &workspace_id))
        .await
        .map_err(|e| AppError::Other(format!("looking at the sketch failed: {e}")))?
}

/// That offer is on screen: it is made once.
#[tauri::command]
pub async fn sketch_offered(state: State<'_, AppState>, project_id: String) -> AppResult<()> {
    crate::project_contents::offered(&state.db.lock(), &project_id)
}

/// "Make it a project" (#1950): the sketch becomes one where it is
/// (`Db::keep_sketch`). Nothing on disk moves, and what runs there goes on.
#[tauri::command]
pub async fn keep_sketch(state: State<'_, AppState>, project_id: String, name: String) -> AppResult<ProjectInfo> {
    state.db.lock().keep_sketch(&project_id, &name)
}

/// Where the Sketchbook is: the one project every sketch shared before each
/// got its own (#1950). `db::reads_as_sketch` compares a project's path with
/// it exactly (a project opened from a folder inside it is not the Sketchbook).
pub fn sketchbook_path() -> String {
    expand_tilde(&format!("~/{}", crate::secret_places::SKETCHBOOK))
}

/// Atomically CLAIM a genesis project's one-shot post-build rename (G6),
/// resolved from a workspace of the just-completed run. Returns the prompt
/// exactly once (then the marker is set), else `None`. Drives the rename toast.
#[tauri::command]
pub async fn claim_genesis_rename(
    state: State<'_, AppState>,
    workspace_id: String,
) -> AppResult<Option<GenesisRenameCandidate>> {
    Ok(state
        .db
        .lock()
        .claim_genesis_rename(&workspace_id)?
        .map(|(project_id, prompt)| GenesisRenameCandidate { project_id, prompt }))
}

/// Claim a free project folder under `base` for `name`, suffixing `-2`, `-3`,
/// … past one with anything in it and past a path `known` names. Returns the
/// folder, its (possibly suffixed) name and whether this call made it: an
/// empty one is adopted. The claim is making its `.git`, which only one of two
/// creations that reach the same folder at once can do; the other goes on.
pub(crate) fn claim_project_dir(
    base: &std::path::Path,
    name: &str,
    known: impl Fn(&std::path::Path) -> bool,
) -> AppResult<(std::path::PathBuf, String, bool)> {
    use std::io::ErrorKind::AlreadyExists;
    // The name must be ONE safe path component. An editable field feeds this, so
    // an absolute path, a `..`, a separator, or an empty string would escape the
    // `~/Octopush` sandbox (`Path::join` replaces the base on an absolute arg and
    // keeps `..` literally) — or, when empty, git-init the container dir itself.
    let name = name.trim();
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.contains('\\')
    {
        return Err(crate::error::AppError::Other(format!(
            "'{name}' is not a valid project name"
        )));
    }
    let failed = |dir: &std::path::Path, e: std::io::Error| AppError::Other(format!("Couldn't make the folder {}: {e}", dir.display()));
    std::fs::create_dir_all(base).map_err(|e| failed(base, e))?;
    for n in 1..1000 {
        let candidate = if n == 1 { name.to_string() } else { format!("{name}-{n}") };
        let dir = base.join(&candidate);
        if known(&dir) {
            continue;
        }
        let made = match std::fs::create_dir(&dir) {
            Ok(()) => true,
            Err(e) if e.kind() == AlreadyExists => {
                // A file, a folder in use, or one that can't be read: suffix past it.
                if !std::fs::read_dir(&dir).is_ok_and(|mut entries| entries.next().is_none()) {
                    continue;
                }
                false
            }
            Err(e) => return Err(failed(&dir, e)),
        };
        match std::fs::create_dir(dir.join(".git")) {
            Ok(()) => return Ok((dir, candidate, made)),
            Err(e) if e.kind() == AlreadyExists => {}
            Err(e) => {
                if made {
                    let _ = std::fs::remove_dir(&dir);
                }
                return Err(failed(&dir, e));
            }
        }
    }
    Err(crate::error::AppError::Other(format!(
        "couldn't find a free directory for '{name}' under {}",
        base.display()
    )))
}

// ─── Workspace commands ───────────────────────────────────────────

/// `create_workspace`'s response: the workspace, plus its setup terminal when
/// the setup script was started (only for a freshly created worktree).
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedWorkspace {
    #[serde(flatten)]
    pub workspace: crate::db::WorkspaceRow,
    /// The `setup` Run terminal running the setup script.
    pub setup_terminal_id: Option<String>,
    /// Why the setup script couldn't be started. The workspace itself is fine.
    pub setup_error: Option<String>,
    /// What the fresh worktree borrowed from the main checkout (#961); `None`
    /// when the project shares nothing or the worktree wasn't fresh.
    pub shared: Option<crate::worktree_share::ShareOutcome>,
}

/// Start `script` in a new `setup` Run terminal in `ws`'s worktree. The PTY
/// daemon owns it from here, so it keeps running whatever the UI does.
fn start_setup_terminal(
    app: &AppHandle,
    state: &AppState,
    ws: &crate::db::WorkspaceRow,
    project_root: &str,
    script: &str,
    shared: Option<String>,
) -> AppResult<String> {
    use crate::workspace_setup as setup;
    let cwd = ws
        .worktree_path
        .clone()
        .ok_or_else(|| crate::error::AppError::Other("the workspace has no worktree".into()))?;
    let runner = setup::ensure_runner(&setup::runner_dir())?;
    let terminal = insert_terminal(state, ws.id.clone(), setup::TERMINAL_LABEL.to_string())?;
    // The script, plus Conductor's variables for every setup script, so scripts
    // written for Conductor work unchanged (the runner skips any the user exports).
    let mut env = setup::runner_env(script, project_root, &cwd, &ws.name);
    if let Some(line) = shared {
        env.insert(setup::SHARED_ENV.to_string(), line);
    }
    if let Err(e) = spawn_terminal_session(
        app.clone(),
        state,
        terminal.id.clone(),
        cwd,
        terminal.label.clone(),
        env,
        Some(runner.to_string_lossy().into_owned()),
    ) {
        // A record without its session would open as a plain shell that never
        // ran the script — drop it so nothing claims a setup ran.
        let _ = state.db.lock().delete_terminal(&terminal.id);
        return Err(e);
    }
    Ok(terminal.id)
}

/// Remember `script` as the project's setup-script template (the wizard's
/// prefill, and what a Routine's fresh worktree runs).
#[tauri::command]
pub async fn set_project_setup_script(
    state: State<'_, AppState>,
    project_id: String,
    script: String,
) -> AppResult<()> {
    state.db.lock().set_project_setup_script(&project_id, &script)
}

/// Which repo the wizard may read a Conductor setup script from: the
/// project's own checkout, looked up by id (never a path the caller sends).
/// `None` when the project has a saved setup template, or no such project.
pub(crate) fn conductor_setup_root(db: &crate::db::Db, project_id: &str) -> AppResult<Option<String>> {
    if !db.get_project_setup_script(project_id)?.trim().is_empty() {
        return Ok(None);
    }
    Ok(db.get_project_by_id(project_id)?.map(|(_, _, path)| expand_tilde(&path)))
}

/// The setup script a Conductor repo declares in `.conductor/settings.toml`
/// (`workspace_setup::conductor_setup_script`), offered by the new-mission
/// wizard as a prefill — only while the project has no saved setup template.
/// The repo is the project's path in the DB. Reading it never runs it.
#[tauri::command]
pub async fn conductor_setup_script(
    state: State<'_, AppState>,
    project_id: String,
) -> AppResult<Option<String>> {
    let root = {
        let db = state.db.lock();
        conductor_setup_root(&db, &project_id)?
    };
    let Some(root) = root else {
        return Ok(None);
    };
    Ok(tauri::async_runtime::spawn_blocking(move || {
        crate::workspace_setup::conductor_setup_script(std::path::Path::new(&root))
    })
    .await
    .ok()
    .flatten())
}

/// The step-3 "Share with new missions" list: what the project shares now
/// (`saved`) and what its main checkout could share (`available`, see
/// `worktree_share::candidates`). The repo is the project's path in the DB,
/// never a path the caller sends.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareOptions {
    pub saved: crate::worktree_share::ShareSpec,
    pub available: crate::worktree_share::ShareSpec,
}

#[tauri::command]
pub async fn share_with_missions(state: State<'_, AppState>, project_id: String) -> AppResult<ShareOptions> {
    let (saved, root) = {
        let db = state.db.lock();
        let saved = db.get_project_share(&project_id)?;
        let root = db.get_project_by_id(&project_id)?.map(|(_, _, path)| expand_tilde(&path));
        (saved, root)
    };
    let available = match root {
        Some(root) => tauri::async_runtime::spawn_blocking(move || {
            crate::worktree_share::candidates(std::path::Path::new(&root))
        })
        .await
        .unwrap_or_default(),
        None => crate::worktree_share::ShareSpec::default(),
    };
    Ok(ShareOptions { saved, available })
}

/// Remember what the project shares with new missions (sanitized: only the
/// allowed link and copy names are kept).
#[tauri::command]
pub async fn set_share_with_missions(
    state: State<'_, AppState>,
    project_id: String,
    spec: crate::worktree_share::ShareSpec,
) -> AppResult<()> {
    state.db.lock().set_project_share(&project_id, &spec)
}

/// Apply the project's "Share with new missions" list to a freshly created
/// worktree — never a reused, restored or adopted one, nor the main checkout.
/// A sandboxed mission gets neither links nor env copies (`worktree_share`).
/// Only `create_workspace` (the app's own new-mission path) calls this: a
/// Routine's fresh worktree and an `octopush-mcp` workspace do not share.
pub(crate) fn share_into_fresh_worktree(
    db: &parking_lot::Mutex<crate::db::Db>,
    outcome: crate::workspace::CreateOutcome,
    project_id: &str,
    project_root: &str,
    ws: &crate::db::WorkspaceRow,
    exec_isolation: &str,
) -> Option<crate::worktree_share::ShareOutcome> {
    if outcome != crate::workspace::CreateOutcome::Created {
        return None;
    }
    let wt = ws.worktree_path.as_deref()?;
    let spec = db.lock().get_project_share(project_id).ok()?;
    if spec.is_empty()
        || crate::worktree_share::same_dir(std::path::Path::new(wt), std::path::Path::new(project_root))
    {
        return None;
    }
    Some(crate::worktree_share::apply(
        std::path::Path::new(project_root),
        std::path::Path::new(wt),
        &spec,
        exec_isolation == "sandbox",
    ))
}

/// When a mission's Execution becomes `sandbox`, take back what "Share with
/// new missions" gave its worktree (`worktree_share::unshare`): the links,
/// which the sandbox would refuse reads and writes through, and each copied
/// env file that is still identical to the main checkout's (a sandboxed
/// stage could read it). Only what Octopush recorded making is touched.
pub(crate) fn unshare_for_sandbox(
    db: &parking_lot::Mutex<crate::db::Db>,
    workspace_id: Option<&str>,
) -> crate::worktree_share::Unshared {
    let Some(ws_id) = workspace_id else { return Default::default() };
    let found = {
        let db = db.lock();
        let ws = db.get_workspace(ws_id).ok().flatten();
        let root = ws
            .as_ref()
            .and_then(|w| db.get_project(&w.project_id).ok().flatten())
            .map(|p| expand_tilde(&p.path));
        ws.and_then(|w| w.worktree_path).zip(root)
    };
    let Some((wt, root)) = found else { return Default::default() };
    crate::worktree_share::unshare(std::path::Path::new(&root), std::path::Path::new(&wt))
}

/// One sentence per entry `unshare_for_sandbox` handled, in the wording of
/// `ShareOutcome::skipped`.
pub(crate) fn unshared_sentences(done: &crate::worktree_share::Unshared) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    out.extend(done.unlinked.iter().map(|n| format!("{n}: link removed in a sandboxed mission")));
    out.extend(done.uncopied.iter().map(|n| format!("{n}: copy removed in a sandboxed mission")));
    out.extend(
        done.kept
            .iter()
            .map(|n| format!("{n}: kept, it was changed in this mission; its agents can read it")),
    );
    out
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn create_workspace(
    app: AppHandle,
    state: State<'_, AppState>,
    project_id: String,
    project_path: String,
    name: String,
    task: String,
    branch: String,
    from_branch: String,
    setup_script: String,
    intent: Option<String>,
    git_isolation: Option<String>,
    exec_isolation: Option<String>,
) -> AppResult<CreatedWorkspace> {
    // Validate the axes BEFORE anything is created on disk. workspace::create
    // commits a DB row + a git worktree; a bad intent/isolation caught only at
    // pairing time (after that) would strand an orphaned workspace with no
    // mission. The wizard's TS unions can't send a bad value, but any other
    // caller of this public command could.
    let intent = intent.as_deref().unwrap_or("build");
    let git_isolation = git_isolation.as_deref().unwrap_or("worktree");
    let exec_isolation = exec_isolation.as_deref().unwrap_or("none");
    crate::mission::validate_axes(intent, git_isolation)?;
    crate::mission::validate_exec(exec_isolation)?;

    let project_path_expanded = expand_tilde(&project_path);
    let project_path = std::path::Path::new(&project_path_expanded);

    // Single shared code path with octopush-mcp. We pass the Mutex (not a held
    // guard) so workspace::create locks only for its brief DB reads/writes and
    // never across the worktree checkout. The outcome decides whether the setup
    // script runs (a fresh worktree only); the store upserts by id so a reused
    // row never duplicates in the rail.
    let (ws, outcome) = crate::workspace::create(
        &state.db,
        &project_id,
        project_path,
        &name,
        &task,
        &branch,
        &from_branch,
        &setup_script,
    )?;
    // Pair the workspace with its mission (idempotent — a reused/adopted row
    // keeps its existing mission). Guarantees "no workspace without a mission".
    // Execution isolation is applied in place afterwards (only when it differs)
    // so both new and reused missions honor the wizard's Execution choice
    // without changing the shared pairing signature.
    {
        let db = state.db.lock();
        let mission = crate::mission::ensure_for_workspace(&db, &ws, intent, git_isolation)?;
        if mission.exec_isolation != exec_isolation {
            db.update_mission_exec_isolation(&mission.id, exec_isolation)?;
        }
    }
    install_claude_hooks_later(state.inner(), ws.clone());
    // Links and copies land before the setup script, which can use them.
    let mut shared = share_into_fresh_worktree(&state.db, outcome, &project_id, &project_path_expanded, &ws, exec_isolation);
    // A reused worktree reopened as a sandboxed mission gives back what an
    // earlier, unsandboxed mission was given.
    if exec_isolation == "sandbox" && outcome != crate::workspace::CreateOutcome::Created {
        let done = unshare_for_sandbox(&state.db, Some(&ws.id));
        if !done.is_empty() {
            shared = Some(crate::worktree_share::ShareOutcome {
                skipped: unshared_sentences(&done),
                ..Default::default()
            });
        }
    }
    let shared_line = shared.as_ref().and_then(|s| s.summary());
    // The setup script never blocks the workspace: a start failure is reported
    // alongside it, and a failing script shows in its terminal.
    let (setup_terminal_id, setup_error) =
        if crate::workspace_setup::should_run(outcome, &setup_script) {
            match start_setup_terminal(&app, state.inner(), &ws, &project_path_expanded, &setup_script, shared_line) {
                Ok(id) => (Some(id), None),
                Err(e) => {
                    tracing::warn!(workspace = %ws.id, error = %e, "setup script could not be started");
                    (None, Some(e.to_string()))
                }
            }
        } else {
            (None, None)
        };
    Ok(CreatedWorkspace { workspace: ws, setup_terminal_id, setup_error, shared })
}

// ─── Mission commands ─────────────────────────────────────────────

#[tauri::command]
pub async fn list_missions(
    state: State<'_, AppState>,
    project_id: String,
) -> AppResult<Vec<crate::db::MissionRow>> {
    state.db.lock().list_missions(&project_id)
}

#[tauri::command]
pub async fn get_mission(
    state: State<'_, AppState>,
    mission_id: String,
) -> AppResult<Option<crate::db::MissionRow>> {
    state.db.lock().get_mission(&mission_id)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn create_mission(
    state: State<'_, AppState>,
    project_id: String,
    intent: String,
    title: String,
    git_isolation: String,
    exec_isolation: String,
    workspace_id: Option<String>,
    linked_issue_key: Option<String>,
) -> AppResult<crate::db::MissionRow> {
    let db = state.db.lock();
    crate::mission::create(
        &db,
        &project_id,
        &intent,
        &title,
        &git_isolation,
        &exec_isolation,
        workspace_id.as_deref(),
        linked_issue_key.as_deref(),
    )
}

/// `update_mission`'s response: the mission, plus what was taken back from
/// its worktree when its Execution became `sandbox` (`unshare_for_sandbox`):
/// the links removed, the env copies removed, and the env copies kept
/// because they changed in the mission.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdatedMission {
    #[serde(flatten)]
    pub mission: crate::db::MissionRow,
    pub unlinked: Vec<String>,
    pub uncopied: Vec<String>,
    pub kept_copies: Vec<String>,
}

#[tauri::command]
pub async fn update_mission(
    state: State<'_, AppState>,
    orch: State<'_, Arc<Orchestrator>>,
    mission_id: String,
    title: Option<String>,
    status: Option<String>,
    linked_issue_key: Option<String>,
    exec_isolation: Option<String>,
) -> AppResult<UpdatedMission> {
    if let Some(s) = status.as_deref() {
        crate::mission::validate_status(s)?;
    }
    if let Some(e) = exec_isolation.as_deref() {
        crate::mission::validate_exec(e)?;
    }
    // Scope the DB lock so it's released before the (self-locking) ephemeral
    // auto-archive below — parking_lot's Mutex is not reentrant.
    let updated = {
        let db = state.db.lock();
        db.update_mission(
            &mission_id,
            title.as_deref(),
            status.as_deref(),
            linked_issue_key.as_deref(),
        )?;
        // The Execution axis can now be changed on an existing mission (e.g. the
        // launcher's "enable sandbox for an unattended run" one-click).
        if let Some(e) = exec_isolation.as_deref() {
            db.update_mission_exec_isolation(&mission_id, e)?;
        }
        db.get_mission(&mission_id)?
            .ok_or_else(|| crate::error::AppError::Other("mission not found".into()))?
    };
    // An ephemeral mission reaching a terminal state (done/archived) takes its
    // throwaway worktree with it — "archived when the mission is done".
    if matches!(status.as_deref(), Some("done") | Some("archived"))
        && updated.git_isolation == "ephemeral"
    {
        if let Some(ws_id) = updated.workspace_id.as_deref() {
            archive_workspace_internal(&state, ws_id)?;
        }
    }
    // Turning the sandbox off ends a First build's posture in this
    // workspace for good (#1318): every next stage waits for the director.
    if exec_isolation.as_deref().is_some_and(|e| e != "sandbox") {
        if let Some(ws) = updated.workspace_id.as_deref() {
            end_first_builds_in(&orch, &state.db, ws, crate::orchestrator::first_build::SANDBOX_OFF)?;
        }
    }
    let done = if exec_isolation.as_deref() == Some("sandbox") {
        unshare_for_sandbox(&state.db, updated.workspace_id.as_deref())
    } else {
        Default::default()
    };
    Ok(UpdatedMission { mission: updated, unlinked: done.unlinked, uncopied: done.uncopied, kept_copies: done.kept })
}

/// Archive a workspace's worktree (on disk, if Octopush owns it) + DB row,
/// resolving the project path from the workspace's project. Shared by the
/// ephemeral-mission auto-archive; mirrors the guarded removal the
/// `archive_workspace` command performs. Best-effort on the filesystem.
fn archive_workspace_internal(state: &AppState, workspace_id: &str) -> AppResult<()> {
    archive_workspace_with(&state.db, &state.chat.procs, workspace_id)
}

/// [`archive_workspace_internal`] on the parts of the state it uses.
pub(crate) fn archive_workspace_with(
    db: &parking_lot::Mutex<crate::db::Db>,
    procs: &Arc<crate::talk_procs::TalkProcs>,
    workspace_id: &str,
) -> AppResult<()> {
    let ws = { db.lock().get_workspace(workspace_id)? };
    let Some(ws) = ws else { return Ok(()) };
    let project_path = { db.lock().get_project(&ws.project_id)?.map(|p| p.path) };
    let Some(project_path) = project_path else { return Ok(()) };
    // Its conversations' Talk checkpoints go first (#958), while the worktree
    // is still there to run git in. Best-effort; a few ref deletions.
    let threads = db.lock().chat_thread_ids(workspace_id).unwrap_or_default();
    if !threads.is_empty() {
        let root = expand_tilde(&project_path);
        let dir = ws
            .worktree_path
            .as_deref()
            .map(std::path::Path::new)
            .filter(|d| d.is_dir())
            .unwrap_or_else(|| std::path::Path::new(&root));
        crate::talk_checkpoints::prune_threads(dir, &threads);
    }
    if owns_worktree_on_disk(db, workspace_id, &project_path, ws.worktree_path.as_deref()) {
        crate::claude_hooks::remove_for_workspace(db, workspace_id, ws.worktree_path.as_deref());
        if let Some(wt) = &ws.worktree_path {
            let _ = crate::git_ops::delete_worktree(
                std::path::Path::new(&project_path),
                std::path::Path::new(wt),
            );
            let wt_path = std::path::Path::new(wt);
            if wt_path.exists() {
                let _ = std::fs::remove_dir_all(wt_path);
            }
        }
    }
    db.lock().archive_workspace(workspace_id)?;
    // Its conversations' background processes stop (#1160), off this thread.
    let procs = std::sync::Arc::clone(procs);
    std::thread::spawn(move || {
        for thread in threads {
            procs.close_thread(&thread);
        }
    });
    Ok(())
}

#[tauri::command]
pub async fn archive_mission(state: State<'_, AppState>, mission_id: String) -> AppResult<()> {
    let mission = { state.db.lock().get_mission(&mission_id)? };
    state.db.lock().archive_mission(&mission_id)?;
    // An ephemeral mission takes its throwaway worktree with it when archived.
    if let Some(m) = mission {
        if m.git_isolation == "ephemeral" {
            if let Some(ws_id) = m.workspace_id.as_deref() {
                archive_workspace_internal(&state, ws_id)?;
            }
        }
    }
    Ok(())
}

/// The Logbook rollup for a scope + period. Per-mission (the Companion card) is
/// FREE; cross-mission rollups (project / global — the Logbook Room) are Pro
/// (`logbook.reports`).
#[tauri::command]
pub async fn logbook_summary(
    state: State<'_, AppState>,
    scope_type: String,
    scope_id: Option<String>,
    from: String,
    to: String,
) -> AppResult<Vec<crate::db::LogbookMissionRow>> {
    if scope_type != "mission" {
        require_logbook_reports()?;
    }
    state
        .db
        .lock()
        .logbook_summary(&scope_type, scope_id.as_deref(), &from, &to)
}

/// The production metrics (#1869) at the top of the Logbook Room, for a
/// project or (`project_id` null) all of them: `[from, to]` and the period
/// before it. Pro, like the Room's other cross-mission reads.
#[tauri::command]
pub async fn production_metrics(
    state: State<'_, AppState>,
    project_id: Option<String>,
    crew_id: Option<String>,
    from: String,
    to: String,
    previous_from: Option<String>,
) -> AppResult<crate::production::ProductionMetrics> {
    let entitlement = crate::entitlement::Entitlement::current();
    let question = crate::production::Question {
        from: period_instant(&from)?,
        to: period_instant(&to)?,
        previous_from: previous_from.as_deref().map(period_instant).transpose()?,
        crew: crew_id.as_deref(),
    };
    production_metrics_in(&entitlement, &state.db, project_id.as_deref(), question)
}

fn period_instant(s: &str) -> AppResult<i64> {
    crate::production::epoch_ms(s).ok_or_else(|| AppError::Other(format!("The period's date '{s}' can't be read.")))
}

/// [`production_metrics`] against `db`, for `entitlement`. The repositories'
/// remotes are read after the lock is let go.
pub(crate) fn production_metrics_in(
    entitlement: &crate::entitlement::Entitlement,
    db: &parking_lot::Mutex<crate::db::Db>,
    project_id: Option<&str>,
    question: crate::production::Question,
) -> AppResult<crate::production::ProductionMetrics> {
    feature_gate(entitlement, crate::entitlement::feature::LOGBOOK_REPORTS)?;
    let since = question.previous_from.unwrap_or(question.from);
    let rows = db.lock().production_rows(project_id, question.crew, since)?;
    Ok(rows.metrics(question, &|path| has_github_remote(Path::new(path))))
}

/// Read a project's merged pull requests for the Logbook (#1869), for the
/// periods from `since` on (`production::merges::read_for_logbook`). The next
/// `production_metrics` says what came of it. Pro, like what it feeds.
#[tauri::command]
pub async fn read_merges(state: State<'_, AppState>, project_id: String, since: String) -> AppResult<()> {
    require_logbook_reports()?;
    let since = period_instant(&since)?;
    let Some((_, _, path)) = state.db.lock().get_project_by_id(&project_id)? else { return Ok(()) };
    let repo = Path::new(&path);
    crate::production::merges::read_for_logbook(&state.db, &project_id, repo, since, &|c| ask_gh(repo, c)).await
}

/// How long one `gh` read may take: ten pages of a full search and to spare.
const ASK_GH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

/// The output of `command`, run in the login shell in `repo`, or `None` when
/// it can't start, fails or takes longer than `ASK_GH_TIMEOUT`.
fn ask_gh<'a>(
    repo: &'a Path,
    command: String,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Option<Vec<u8>>> + Send + 'a>> {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into());
    Box::pin(shell_output_within(ASK_GH_TIMEOUT, shell, repo, command))
}

pub(crate) async fn shell_output_within(
    limit: std::time::Duration,
    shell: String,
    dir: &Path,
    command: String,
) -> Option<Vec<u8>> {
    let run = tokio::process::Command::new(shell).arg("-l").arg("-c").arg(command).current_dir(dir).kill_on_drop(true).output();
    match tokio::time::timeout(limit, run).await {
        Ok(Ok(out)) if out.status.success() => Some(out.stdout),
        _ => None,
    }
}

/// A ship-nothing mission's findings (#1238): its newest report and how many
/// came before it; `None` until its director files one. Free, like the
/// mission itself (owner, 2026-12-19). Reports outlive the workspace.
#[tauri::command]
pub async fn get_mission_findings(
    state: State<'_, AppState>,
    mission_id: String,
) -> AppResult<Option<crate::findings::MissionFindings>> {
    crate::findings::latest(&state.db.lock(), &mission_id)
}

/// Local + remote-tracking branches for the workspace creator's base picker.
/// Locals keep their "default first" ordering; remotes come fully qualified
/// (`origin/dev`) so the picker can pass them straight back as a base.
#[derive(serde::Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BranchList {
    pub local: Vec<String>,
    pub remote: Vec<String>,
    /// The repo's real default branch (`origin/HEAD`, else main/master) — not
    /// the checked-out one, which `local[0]` is.
    pub repo_default: Option<String>,
}

#[tauri::command]
pub async fn list_branches(path: String) -> AppResult<BranchList> {
    let path = expand_tilde(&path);
    let p = std::path::Path::new(&path);
    Ok(BranchList {
        local: crate::git_ops::list_branches(p)?,
        remote: crate::git_ops::list_remote_branches(p)?,
        repo_default: crate::git_ops::repo_default_branch(p),
    })
}

#[tauri::command]
pub async fn list_workspaces(state: State<'_, AppState>, project_id: String) -> AppResult<Vec<crate::db::WorkspaceRow>> {
    state.db.lock().list_workspaces(&project_id)
}

#[tauri::command]
pub async fn update_workspace_link(
    state: State<'_, AppState>,
    workspace_id: String,
    linked_issue_key: Option<String>,
) -> AppResult<()> {
    state.db.lock().update_workspace_link(&workspace_id, linked_issue_key)
}

#[tauri::command]
pub async fn update_project_jira_key(
    state: State<'_, AppState>,
    project_id: String,
    jira_project_key: Option<String>,
) -> AppResult<()> {
    state.db.lock().update_project_jira_key(&project_id, jira_project_key)
}

#[tauri::command]
pub async fn get_git_status(path: String) -> AppResult<crate::git_ops::GitStatus> {
    let path = expand_tilde(&path);
    let mut status = crate::git_ops::status_files(std::path::Path::new(&path))?;
    let p = path.clone();
    match run_with_timeout(std::time::Duration::from_secs(3), move || {
        crate::git_ops::ahead_behind(std::path::Path::new(&p))
    }).await {
        Some(Some((a, b))) => { status.ahead = a; status.behind = b; status.ahead_behind_known = true; }
        _ => { status.ahead = 0; status.behind = 0; status.ahead_behind_known = false; }
    }
    Ok(status)
}

/// Compact per-workspace git signal for the rail (one entry per worktree that
/// exists and is a git repo). Workspaces whose worktree is missing/archived
/// are omitted rather than erroring the whole batch.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceGitSummary {
    pub workspace_id: String,
    pub dirty: bool,
    pub ahead: usize,
    pub behind: usize,
}

#[tauri::command]
pub async fn workspaces_git_summary(
    state: State<'_, AppState>,
    project_id: String,
) -> AppResult<Vec<WorkspaceGitSummary>> {
    let rows = state.db.lock().list_workspaces(&project_id)?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let Some(wt) = row.worktree_path else { continue };
        let path = std::path::Path::new(&wt);
        if !crate::git_ops::is_git_repo(path) {
            continue;
        }
        // A single unreadable worktree shouldn't sink the whole project's
        // summary — default it to clean and keep going. `is_dirty` is fast
        // (index walk); `ahead_behind` can block on graph traversal so we
        // time it out separately to keep the rail responsive.
        let dirty = crate::git_ops::is_dirty(path).unwrap_or(false);
        let wt2 = wt.clone();
        let (ahead, behind) = run_with_timeout(std::time::Duration::from_secs(3), move || {
            crate::git_ops::ahead_behind(std::path::Path::new(&wt2))
        }).await.flatten().unwrap_or((0, 0));
        out.push(WorkspaceGitSummary {
            workspace_id: row.id,
            dirty,
            ahead,
            behind,
        });
    }
    Ok(out)
}

/// Collision radar (#732): which live workspaces of a project change the same
/// files, and whether an in-memory merge confirms a conflict. Read-only: it
/// never writes objects, refs, the index or locks. Throttled: a report younger
/// than `collisions::REPORT_TTL` is reused (unless `force`, or a HEAD moved),
/// and committed diffs and merge confirmations are cached by commit id.
#[tauri::command]
pub async fn project_collisions(
    state: State<'_, AppState>,
    project_id: String,
    force: Option<bool>,
) -> AppResult<crate::collisions::ProjectCollisions> {
    let (rows, project_path, stacks) = {
        let db = state.db.lock();
        let rows = db.list_workspaces(&project_id)?;
        let path = db.get_project(&project_id)?.map(|p| p.path);
        let stacks = crate::start_from::stack_branches(&db, &rows);
        (rows, path, stacks)
    };
    let inputs = crate::collisions::scan_inputs(rows, project_path.as_deref(), &stacks);
    let cache = std::sync::Arc::clone(&state.collisions);
    tauri::async_runtime::spawn_blocking(move || {
        cache.lock().scan_throttled(
            &project_id,
            &inputs,
            std::time::Instant::now(),
            crate::collisions::REPORT_TTL,
            force.unwrap_or(false),
        )
    })
    .await
    .map_err(|e| AppError::Other(format!("collision scan: {e}")))
}

/// The workspace's port block (#1219), allocated now if it has none: the
/// header shows the same range its terminals and Talk shell get. `None` when
/// the workspace is gone or every block is taken.
#[tauri::command]
pub async fn workspace_ports(
    state: State<'_, AppState>,
    workspace_id: String,
) -> AppResult<Option<crate::workspace_ports::PortBlock>> {
    Ok(crate::workspace_ports::ensure(&state.db.lock(), &workspace_id))
}

/// What the workspace is serving (#1594): the TCP ports its terminals, its
/// runs' stages and their descendants listen on, sorted by port.
#[tauri::command]
pub async fn workspace_listeners(
    state: State<'_, AppState>,
    workspace_id: String,
) -> AppResult<Vec<crate::workspace_ports::Listener>> {
    let live = state.pty.lock().list_live_sessions().unwrap_or_else(|e| {
        tracing::warn!(error = %e, "workspace listeners: the terminal daemon can't be listed");
        Vec::new()
    });
    let db = std::sync::Arc::clone(&state.db);
    tokio::task::spawn_blocking(move || crate::workspace_ports::listeners(&db, &workspace_id, &live))
        .await
        .map_err(|e| AppError::Other(format!("workspace listeners: {e}")))
}

/// The size of a workspace's diff against its base ([`crate::git_ops::DiffSize`]),
/// for Mission Control's settled and needs-you cards. `None` when the
/// workspace or its worktree is gone, it isn't a git repo, or the diff timed
/// out — the card then shows nothing rather than a made-up zero.
#[tauri::command]
pub async fn workspace_diff_size(
    state: State<'_, AppState>,
    workspace_id: String,
) -> AppResult<Option<crate::git_ops::DiffSize>> {
    let (row, project_path, stacked) = {
        let db = state.db.lock();
        let Some(row) = db.get_workspace(&workspace_id)? else { return Ok(None) };
        let project_path = db.get_project(&row.project_id)?.map(|p| p.path);
        let stacked = crate::start_from::stack_base(&db, &workspace_id)?.map(|s| s.branch);
        (row, project_path, stacked)
    };
    let Some(wt) = row.worktree_path else { return Ok(None) };
    let path = expand_tilde(&wt);
    if !crate::git_ops::is_git_repo(std::path::Path::new(&path)) {
        return Ok(None);
    }
    let from_branch = row.from_branch;
    Ok(run_with_timeout(std::time::Duration::from_secs(5), move || {
        // The same base the collision radar uses: the mission it is stacked
        // on, else the workspace's own base branch, else the default branch.
        let default_base = project_path
            .as_deref()
            .and_then(|p| crate::git_ops::repo_default_branch(std::path::Path::new(&expand_tilde(p))));
        let base = crate::collisions::workspace_base(stacked, from_branch, default_base.as_deref());
        crate::git_ops::diff_size(std::path::Path::new(&path), base.as_deref()).ok()
    })
    .await
    .flatten())
}

/// What a workspace committed since its base ([`crate::git_ops::CommittedDiff`]),
/// for Review's "Since base" view (#851). The base is the one the collision
/// radar and Mission Control's diff size use: the workspace's own base
/// branch, else the project's default branch. `None` when the workspace or
/// its worktree is gone, it isn't a git repo, or the diff timed out — Review
/// then offers the working tree only.
#[tauri::command]
pub async fn get_committed_diff(
    state: State<'_, AppState>,
    workspace_id: String,
    ignore_whitespace: Option<bool>,
) -> AppResult<Option<crate::git_ops::CommittedDiff>> {
    let (row, project_path, stacked) = {
        let db = state.db.lock();
        let Some(row) = db.get_workspace(&workspace_id)? else { return Ok(None) };
        let project_path = db.get_project(&row.project_id)?.map(|p| p.path);
        let stacked = crate::start_from::stack_base(&db, &workspace_id)?.map(|s| s.branch);
        (row, project_path, stacked)
    };
    let path = expand_tilde(row.worktree_path.as_deref().or(project_path.as_deref()).unwrap_or(""));
    if path.is_empty() || !crate::git_ops::is_git_repo(std::path::Path::new(&path)) {
        return Ok(None);
    }
    let from_branch = row.from_branch;
    let ignore_ws = ignore_whitespace.unwrap_or(false);
    Ok(run_with_timeout(std::time::Duration::from_secs(5), move || {
        let default_base = project_path
            .as_deref()
            .and_then(|p| crate::git_ops::repo_default_branch(std::path::Path::new(&expand_tilde(p))));
        let base = crate::collisions::workspace_base(stacked, from_branch, default_base.as_deref());
        crate::git_ops::committed_diff(std::path::Path::new(&path), base.as_deref(), ignore_ws).ok()
    })
    .await
    .flatten())
}

/// The working diff (index → working tree, untracked files included). Built
/// on a blocking thread: reading every changed file is not work for the
/// async runtime, and Run's Companion asks for it on the 3 s git poll.
#[tauri::command]
pub async fn get_git_diff(path: String, ignore_whitespace: Option<bool>) -> AppResult<String> {
    let path = expand_tilde(&path);
    let ignore_whitespace = ignore_whitespace.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        crate::git_ops::get_diff_text(std::path::Path::new(&path), ignore_whitespace)
    })
    .await
    .map_err(|e| AppError::Other(format!("git diff: {e}")))?
}

// ─── Delete workspace ────────────────────────────────────────────

/// Does `worktree_path` resolve to the project root (i.e. the "main" workspace)?
/// Uses a raw-string fallback when canonicalize fails so a missing/odd path is
/// never mistaken for a non-root worktree and destructively removed.
pub(crate) fn is_project_root(project_path: &str, worktree_path: &str) -> bool {
    let canon = |p: &str| std::fs::canonicalize(p).unwrap_or_else(|_| std::path::PathBuf::from(p));
    canon(project_path) == canon(worktree_path)
}

/// Should delete/archive touch the worktree on disk (and, for delete, the
/// branch)? Only when Octopush *created* it (`managed`) AND it isn't the project
/// root. Adopted checkouts and the main workspace are left on disk untouched.
fn owns_worktree_on_disk(
    db: &parking_lot::Mutex<crate::db::Db>,
    workspace_id: &str,
    project_path: &str,
    worktree_path: Option<&str>,
) -> bool {
    // Default to NOT-owned on a read error: a leaked worktree dir is a minor
    // annoyance, but rm -rf'ing an adopted (external) checkout is irreversible
    // data loss — so when uncertain, don't touch the disk.
    let managed = db.lock().is_workspace_managed(workspace_id).unwrap_or(false);
    let is_main = worktree_path.is_some_and(|wt| is_project_root(project_path, wt));
    managed && !is_main
}

/// Claude Code hooks for Run-mode attention (#287), off the command's path:
/// a cold CLI version probe can take seconds. A no-op unless the setting is
/// on and the worktree is one Octopush made.
fn install_claude_hooks_later(state: &AppState, ws: crate::db::WorkspaceRow) {
    let db = std::sync::Arc::clone(&state.db);
    tauri::async_runtime::spawn_blocking(move || {
        if let Ok(bin) = crate::mcp_setup::resolve_mcp_binary() {
            crate::claude_hooks::install_for_workspace(&db, &ws, &bin);
        }
    });
}

#[tauri::command]
pub async fn delete_workspace(
    app: AppHandle,
    state: State<'_, AppState>,
    workspace_id: String,
    project_path: String,
    branch: String,
    worktree_path: Option<String>,
) -> AppResult<()> {
    // Stop the workspace's Talk turns, as Stop would, and retire it in the
    // approval broker: a card here would wait for an answer that can no
    // longer come, and keep counting on the Dock badge.
    let threads = state.db.lock().chat_thread_ids(&workspace_id).unwrap_or_default();
    state.chat.cancel_workspace(&workspace_id, &threads);
    // Their background processes stop with it (#1160), and so do its
    // preview and its recipe run (#1310); the recipe it chose is forgotten.
    state.chat.close_procs(&threads).await;
    stop_workspace_recipes(&workspace_id);
    let _ = state.db.lock().meta_delete(&crate::run_recipe::confirmed_key(&workspace_id));
    let _ = state.db.lock().meta_delete(&crate::run_recipe::kept_at_key(&workspace_id));
    let _ = state.db.lock().meta_delete(&crate::run_recipe::expected_key(&workspace_id));
    let project_path = expand_tilde(&project_path);
    let is_main = worktree_path
        .as_deref()
        .is_some_and(|wt| is_project_root(&project_path, wt));

    prune_talk_checkpoints_of(&state.db, &workspace_id, &project_path, worktree_path.as_deref()).await;

    // Remove the worktree directory only when Octopush created it (`managed`) and
    // it isn't the project root. An adopted checkout (made by the user/another
    // tool) and the main workspace are left on disk — we just drop the DB row.
    if owns_worktree_on_disk(&state.db, &workspace_id, &project_path, worktree_path.as_deref()) {
        crate::claude_hooks::remove_for_workspace(&state.db, &workspace_id, worktree_path.as_deref());
        if let Some(wt) = &worktree_path {
            // Prune the worktree's registry slot (by path — slot names aren't
            // tied to the branch), then remove its working-tree directory.
            let _ = crate::git_ops::delete_worktree(
                std::path::Path::new(&project_path),
                std::path::Path::new(wt),
            );
            let wt_path = std::path::Path::new(wt);
            if wt_path.exists() {
                let _ = std::fs::remove_dir_all(wt_path);
            }
        }
    }

    // Delete the branch only when Octopush itself created it — a reused or adopted
    // branch (someone else's work) is never destroyed. Gated separately from the
    // worktree: a workspace can create a worktree over a *pre-existing* branch, and
    // deleting that branch would throw away commits Octopush didn't make. Default
    // to NOT deleting on a read error (data-loss is worse than a leftover branch).
    let created_branch = state
        .db
        .lock()
        .is_branch_created_by_octopush(&workspace_id)
        .unwrap_or(false);
    if created_branch && !is_main {
        let _ = crate::git_ops::delete_branch(std::path::Path::new(&project_path), &branch);
    }

    // Remove from DB. The row's runs cascade-delete without a run:// event, so
    // a paused one would keep the Dock badge counting it: refresh it now.
    let db_path = state.db.lock().conn_ref_path(&workspace_id).ok().flatten();
    // If the row can't go, the workspace stays: reinstate it in the approval
    // broker, so its next approval card isn't denied unseen.
    let deleted = state.db.lock().delete_workspace(&workspace_id);
    // Its Talk images go with its messages (#1159), unless another row names them.
    let freed = state.chat.finish_workspace_delete(&workspace_id, deleted)?;
    crate::chat_attachments::remove(&freed);
    crate::fleet_status::refresh_later(&app);

    // Its sandbox build caches go with it, unless another workspace still
    // has the same folder, an archived one too (it can be restored); one that
    // can't be ruled out keeps them. Off the IPC thread: the disk is asked
    // whose folder it is, and a cargo or npm cache can be large.
    let db = std::sync::Arc::clone(&state.db);
    tauri::async_runtime::spawn_blocking(move || {
        crate::workspace::remove_kept_for(&db, db_path, |folder| {
            if let Err(e) = crate::orchestrator::sandbox::remove_workspace_build_caches(&folder) {
                tracing::warn!(error = %e, "could not remove the workspace's build caches");
            }
        });
    });
    Ok(())
}

// ─── Archive workspace ───────────────────────────────────────────

#[tauri::command]
pub async fn archive_workspace(
    state: State<'_, AppState>,
    workspace_id: String,
    project_path: String,
    branch: String,
    worktree_path: Option<String>,
) -> AppResult<()> {
    // Archive keeps the branch; `branch` is retained in the signature for
    // IPC/API symmetry but isn't needed here.
    let _ = &branch;
    let project_path = expand_tilde(&project_path);
    let running = |t: &[String]| state.chat.any_running(t);
    let archived = archive_workspace_at(&state.db, running, &workspace_id, &project_path, worktree_path.as_deref(), None).await;
    if matches!(archived, Ok(None)) {
        close_workspace_procs(&state, &workspace_id).await;
    }
    archived.map(|_| ())
}

/// An archived workspace's worktree is gone: its conversations' background
/// processes stop (#1160), and its preview and recipe run (#1310).
async fn close_workspace_procs(state: &AppState, workspace_id: &str) {
    let threads = state.db.lock().chat_thread_ids(workspace_id).unwrap_or_default();
    state.chat.close_procs(&threads).await;
    stop_workspace_recipes(workspace_id);
}

/// Stop what a workspace's run recipes keep running in the app (#1310): its
/// static preview and its CLI or test run. Its dev server is a background
/// process of a conversation, stopped with them.
pub(crate) fn stop_workspace_recipes(workspace_id: &str) {
    crate::run_recipe::preview::stop(workspace_id);
    crate::run_recipe::exec::stop(workspace_id);
}

/// The archive itself, shared with `archive_merged_workspaces`, which passes
/// `named` (the local files the user was shown): right before the worktree
/// is deleted it is checked once more (`worktree_busy` with `running`, which
/// asks the chat engine about thread ids, then `changed_since_named`), and a
/// mission that fails is left in place, untouched, with the reason as
/// `Ok(Some(..))`. The Talk checkpoints go last: they are refs in the shared
/// git dir, pruned from the project root once the worktree is gone.
pub(crate) async fn archive_workspace_at(
    db: &parking_lot::Mutex<crate::db::Db>,
    running: impl Fn(&[String]) -> bool,
    workspace_id: &str,
    project_path: &str,
    worktree_path: Option<&str>,
    named: Option<&[String]>,
) -> AppResult<Option<&'static str>> {
    // Only remove on disk what Octopush created. An adopted checkout and the
    // main workspace (project root) keep their directory — archiving just flips
    // the DB row. (Archive always keeps the branch.)
    if owns_worktree_on_disk(db, workspace_id, project_path, worktree_path) {
        if let (Some(named), Some(wt)) = (named, worktree_path) {
            if worktree_busy(&db.lock(), &running, wt) {
                return Ok(Some("busy"));
            }
            if let Some(reason) = changed_since_named(Path::new(wt), Some(named)) {
                return Ok(Some(reason));
            }
        }
        crate::claude_hooks::remove_for_workspace(db, workspace_id, worktree_path);
        if let Some(wt) = worktree_path {
            // Prune the worktree's registry slot (by path), then remove its dir.
            let _ = crate::git_ops::delete_worktree(
                std::path::Path::new(project_path),
                std::path::Path::new(wt),
            );
            let wt_path = std::path::Path::new(wt);
            if wt_path.exists() {
                let _ = std::fs::remove_dir_all(wt_path);
            }
        }
    }
    prune_talk_checkpoints_of(db, workspace_id, project_path, worktree_path).await;
    // Mark archived in DB (row survives, hidden from the rail)
    db.lock().archive_workspace(workspace_id)?;
    Ok(None)
}

#[tauri::command]
pub async fn list_archived_workspaces(
    state: State<'_, AppState>,
    project_id: String,
) -> AppResult<Vec<crate::db::WorkspaceRow>> {
    state.db.lock().list_archived_workspaces(&project_id)
}

#[tauri::command]
pub async fn restore_workspace(
    state: State<'_, AppState>,
    workspace_id: String,
    project_path: String,
    branch: String,
    worktree_path: Option<String>,
) -> AppResult<()> {
    let project_path = expand_tilde(&project_path);
    // `branch`/`worktree_path` are kept in the signature for IPC symmetry, but the
    // heal re-derives everything from the authoritative DB row.
    let _ = (&branch, &worktree_path);

    // Make the worktree usable via the shared healer, which handles all three
    // cases without ever destroying work: adopt the branch's live checkout if it
    // moved, rebuild a managed worktree if the directory is entirely gone, or
    // leave a present directory untouched. Then flip status back to active.
    let mut ws = state
        .db
        .lock()
        .get_workspace(&workspace_id)?
        .ok_or_else(|| AppError::Other("workspace not found".into()))?;
    crate::workspace::heal_worktree(&state.db, std::path::Path::new(&project_path), &mut ws)?;
    state.db.lock().restore_workspace(&workspace_id)?;
    install_claude_hooks_later(state.inner(), ws);
    Ok(())
}

// ─── Update workspace customization ──────────────────────────────

#[tauri::command]
pub async fn update_workspace_customization(
    state: State<'_, AppState>,
    workspace_id: String,
    glyph: Option<String>,
    tint: Option<String>,
) -> AppResult<()> {
    state.db.lock().update_workspace_customization(
        &workspace_id,
        glyph.as_deref(),
        tint.as_deref(),
    )
}

#[tauri::command]
pub async fn rename_workspace(
    app: AppHandle,
    state: State<'_, AppState>,
    workspace_id: String,
    name: String,
) -> AppResult<()> {
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err(AppError::Other("Workspace name cannot be empty".into()));
    }
    state.db.lock().rename_workspace(&workspace_id, &name)?;
    // The menu bar names crews by workspace; a rename sends no run event.
    crate::fleet_status::refresh_later(&app);
    Ok(())
}

// ─── Chat commands ────────────────────────────────────────────────

#[tauri::command]
pub async fn send_chat_message(
    app: AppHandle,
    state: State<'_, AppState>,
    request: crate::chat_engine::ChatRequest,
) -> AppResult<()> {
    // Phase 3 — backend budget enforcement. This is the authoritative gate: it
    // backstops the client-side pre-send check (which a direct IPC call bypasses)
    // and additionally enforces PROJECT-scope budgets the client never checks. A
    // conscious per-turn override skips it.
    if !request.override_budget {
        if let crate::db::BudgetVerdict::Block { scope, spent, limit } =
            state.db.lock().check_budget(Some(&request.workspace_id))?
        {
            return Err(AppError::BudgetExceeded { scope, spent, limit });
        }
    }
    state.chat.send_agentic(app, request).await
}

/// Delete a message and everything after it in a thread — backs Regenerate and
/// Edit-and-resend (the frontend then re-dispatches the turn).
#[tauri::command]
pub async fn truncate_chat_after(
    state: State<'_, AppState>,
    thread_id: String,
    message_id: i64,
) -> AppResult<()> {
    state.chat.truncate_after(&thread_id, message_id)
}

/// Run a `$`-direct command in the thread's TALK shell (no LLM). Persists the
/// command + output into the conversation and returns the resulting cwd/exit
/// for the composer's cwd badge.
#[tauri::command]
pub async fn run_shell_command(
    app: AppHandle,
    state: State<'_, AppState>,
    request: crate::chat_engine::ShellRequest,
) -> AppResult<crate::talk_shell::ShellResult> {
    state.chat.run_shell_command(app, request).await
}

/// Send SIGINT (Ctrl-C) to a thread's live `$`-direct process. The streamer
/// then sees the command exit and resolves its card.
#[tauri::command]
pub async fn stop_shell_command(state: State<'_, AppState>, thread_id: String) -> AppResult<()> {
    state.chat.stop_shell(&thread_id);
    Ok(())
}

/// Forward keystrokes to a thread's live process (interactive stdin: REPLs,
/// TUIs, prompts). Output streams back via `chat://shell-output`.
#[tauri::command]
pub async fn send_shell_input(
    state: State<'_, AppState>,
    thread_id: String,
    data: String,
) -> AppResult<()> {
    state.chat.talk_shell.write_stdin(&thread_id, data.as_bytes());
    Ok(())
}

/// Resize a thread's PTY so a full-screen TUI lays out to the live panel size.
#[tauri::command]
pub async fn resize_shell(
    state: State<'_, AppState>,
    thread_id: String,
    rows: u16,
    cols: u16,
) -> AppResult<()> {
    state.chat.talk_shell.resize(&thread_id, cols, rows);
    Ok(())
}

/// Most-recently-used `$`-direct commands for a workspace (recall palette / ↑).
#[tauri::command]
pub async fn list_shell_history(
    state: State<'_, AppState>,
    workspace_id: String,
    limit: Option<i64>,
) -> AppResult<Vec<String>> {
    state
        .db
        .lock()
        .list_shell_history(&workspace_id, limit.unwrap_or(50))
}

#[tauri::command]
pub async fn list_chat_messages(
    state: State<'_, AppState>,
    thread_id: String,
) -> AppResult<Vec<crate::db::ChatMessageRow>> {
    state.db.lock().list_chat_messages(&thread_id)
}

/// What `@chat:<slug>` attaches of another conversation (#1162): its summary
/// row, or its asks and last answer. Read-only, and only for a conversation
/// of `workspace_id`: one from another workspace is refused.
#[tauri::command]
pub async fn chat_thread_digest(
    state: State<'_, AppState>,
    workspace_id: String,
    thread_id: String,
) -> AppResult<crate::chat_history::ThreadDigest> {
    thread_digest_in(&state.db.lock(), &workspace_id, &thread_id)
}

pub(crate) fn thread_digest_in(
    db: &crate::db::Db,
    workspace_id: &str,
    thread_id: &str,
) -> AppResult<crate::chat_history::ThreadDigest> {
    if db.chat_thread_workspace(thread_id)?.as_deref() != Some(workspace_id) {
        return Err(AppError::Other("that conversation isn't in this workspace".into()));
    }
    let messages = db.list_chat_messages(thread_id)?;
    let rows: Vec<crate::chat_history::HistoryRow<'_>> = messages
        .iter()
        .map(|m| crate::chat_history::HistoryRow {
            id: m.id,
            role: m.role.as_str(),
            content: m.content.as_str(),
            context: m.context_blocks.as_deref(),
        })
        .collect();
    Ok(crate::chat_history::thread_digest(&rows))
}

/// The workspace's conversations with a director turn running now, so a
/// reloaded view shows them as running (and offers Stop) again.
#[tauri::command]
pub async fn list_running_threads(state: State<'_, AppState>, workspace_id: String) -> AppResult<Vec<String>> {
    let threads = state.db.lock().chat_thread_ids(&workspace_id)?;
    Ok(state.chat.running_turns(&threads))
}

/// Request that the in-flight agentic turn for this thread stop. The loop
/// halts before its next iteration (or next tool) and emits the done event.
#[tauri::command]
pub async fn cancel_chat(state: State<'_, AppState>, thread_id: String) -> AppResult<()> {
    state.chat.cancel(&thread_id);
    Ok(())
}

/// Stop one sub-agent of a running fan-out (its `Agent` call id) while the
/// others go on; the turn keeps running (#1362).
#[tauri::command]
pub async fn stop_subagent(state: State<'_, AppState>, call_id: String) -> AppResult<()> {
    state.chat.stop_subagent(&call_id);
    Ok(())
}

/// Resolve an inline approval request for a dangerous agent command.
/// `decision` is "approve" | "always" | "deny".
#[tauri::command]
pub async fn respond_approval(
    state: State<'_, AppState>,
    call_id: String,
    decision: String,
) -> AppResult<()> {
    state
        .chat
        .respond_approval(&call_id, crate::chat_engine::ApprovalDecision::parse(&decision));
    Ok(())
}

// ─── Chat threads (conversations) ─────────────────────────────────

#[tauri::command]
pub async fn list_chat_threads(
    state: State<'_, AppState>,
    workspace_id: String,
) -> AppResult<Vec<crate::db::ChatThreadRow>> {
    state.db.lock().list_chat_threads(&workspace_id)
}

#[tauri::command]
pub async fn create_chat_thread(
    state: State<'_, AppState>,
    workspace_id: String,
    title: Option<String>,
) -> AppResult<crate::db::ChatThreadRow> {
    state
        .db
        .lock()
        .create_chat_thread(&workspace_id, title.as_deref().unwrap_or("New conversation"))
}

#[tauri::command]
pub async fn rename_chat_thread(
    state: State<'_, AppState>,
    thread_id: String,
    title: String,
) -> AppResult<()> {
    state.db.lock().rename_chat_thread(&thread_id, &title)
}

/// Pin/unpin a conversation — pinned threads sort to the top of the chat list.
#[tauri::command]
pub async fn set_thread_pinned(
    state: State<'_, AppState>,
    thread_id: String,
    pinned: bool,
) -> AppResult<()> {
    state.db.lock().set_thread_pinned(&thread_id, pinned)
}

#[tauri::command]
pub async fn delete_chat_thread(state: State<'_, AppState>, thread_id: String) -> AppResult<()> {
    // Stop any in-flight turn first — this also resolves a parked approval
    // card (as Deny), which would otherwise wait for an answer that can no
    // longer come once the conversation is gone.
    state.chat.cancel(&thread_id);
    // Its background processes stop first (#1160), then the thread's TALK
    // shell goes (kills the daemon PTY + releases the session entry) so
    // deleting conversations doesn't leak bash processes.
    state.chat.close_procs(std::slice::from_ref(&thread_id)).await;
    state.chat.talk_shell.close(&thread_id);
    // Its checkpoints go with it (#958).
    let worktree = state.db.lock().chat_thread_worktree(&thread_id).ok().flatten();
    if let Some(path) = worktree {
        let id = thread_id.clone();
        crate::talk_checkpoints::off_runtime(move || {
            crate::talk_checkpoints::prune_thread(std::path::Path::new(&path), &id);
            Ok(())
        })
        .await?;
    }
    // And its images, unless another conversation's row names them (#1159).
    let freed = state.db.lock().delete_chat_thread(&thread_id)?;
    crate::chat_attachments::remove(&freed);
    Ok(())
}

// ─── Talk checkpoints: rewind files, fork from a turn (#958) ──────
// Every one runs git on a blocking thread (`talk_checkpoints::off_runtime`).

/// Where a thread's files live: its workspace and that workspace's
/// worktree, read from the database. The webview never names the folder a
/// rewind writes to.
fn talk_thread_home(state: &AppState, thread_id: &str) -> AppResult<(String, std::path::PathBuf)> {
    match state.db.lock().chat_thread_home(thread_id)? {
        Some((workspace_id, Some(path))) => Ok((workspace_id, std::path::PathBuf::from(path))),
        Some(_) => Err(AppError::Other("This conversation's workspace has no folder on disk.".into())),
        None => Err(AppError::Other("That conversation no longer exists.".into())),
    }
}

/// A rewind (or its undo) rewrites files in a worktree, so nothing else may
/// be writing there: no Talk turn on any conversation of a workspace checked
/// out at that path, and no Direct run in progress in one.
fn ensure_worktree_is_idle(state: &AppState, thread_id: &str, worktree: &std::path::Path) -> AppResult<()> {
    let (threads, run) = {
        let db = state.db.lock();
        (
            db.chat_threads_sharing_worktree(thread_id)?,
            db.has_active_run_at(&worktree.to_string_lossy())?,
        )
    };
    if state.chat.is_running(thread_id) {
        return Err(AppError::Other("Stop the running turn before rewinding its files.".into()));
    }
    if state.chat.any_running(&threads) {
        return Err(AppError::Other(
            "Another conversation is running a turn in this workspace. Wait for it or stop it before rewinding files.".into(),
        ));
    }
    // A turn Stop ended from outside may still write files until it comes
    // back from where it was blocked (#1684).
    if state.chat.is_unwinding(thread_id) {
        return Err(AppError::Other(crate::chat_engine::TURN_UNWINDING.into()));
    }
    if state.chat.any_unwinding(&threads) {
        return Err(AppError::Other(crate::chat_engine::WORKTREE_TURN_UNWINDING.into()));
    }
    if run {
        return Err(AppError::Other(
            "A Direct run is in progress in this workspace. Wait for it or stop it before rewinding files.".into(),
        ));
    }
    Ok(())
}

/// The user turns of a thread whose files can be rewound, the turns that
/// ran without a checkpoint (and why), and whether a rewind can be undone.
#[tauri::command]
pub async fn list_talk_checkpoints(
    state: State<'_, AppState>,
    thread_id: String,
) -> AppResult<crate::talk_checkpoints::Checkpoints> {
    let Ok((_, path)) = talk_thread_home(&state, &thread_id) else {
        return Ok(crate::talk_checkpoints::Checkpoints::default());
    };
    crate::talk_checkpoints::off_runtime(move || crate::talk_checkpoints::checkpoints(&path, &thread_id)).await
}

/// The files a Talk turn changed, with their line counts (#1152). None when
/// the turn has no checkpoint before or after it, or changed nothing.
#[tauri::command]
pub async fn talk_turn_changes(
    state: State<'_, AppState>,
    thread_id: String,
    message_id: i64,
) -> AppResult<Vec<crate::talk_checkpoints::TurnChange>> {
    let Ok((_, path)) = talk_thread_home(&state, &thread_id) else {
        return Ok(Vec::new());
    };
    crate::talk_checkpoints::off_runtime(move || {
        crate::talk_checkpoints::turn_changes(&path, &thread_id, message_id)
    })
    .await
}

/// The unified diff of a Talk turn, between its two checkpoints: Review's
/// "This turn" scope (#1152). Empty when either checkpoint is missing.
#[tauri::command]
pub async fn talk_turn_diff(
    state: State<'_, AppState>,
    thread_id: String,
    message_id: i64,
    ignore_whitespace: Option<bool>,
) -> AppResult<String> {
    let (_, path) = talk_thread_home(&state, &thread_id)?;
    crate::talk_checkpoints::off_runtime(move || {
        match crate::talk_checkpoints::turn_refs(&path, &thread_id, message_id) {
            Some((before, after)) => {
                crate::git_ops::commits_diff(&path, &before, &after, ignore_whitespace.unwrap_or(false))
            }
            None => Ok(String::new()),
        }
    })
    .await
}

/// What rewinding to a turn would change — shown before anything is written.
#[tauri::command]
pub async fn preview_talk_rewind(
    state: State<'_, AppState>,
    thread_id: String,
    message_id: i64,
) -> AppResult<crate::talk_checkpoints::RewindPreview> {
    let (_, path) = talk_thread_home(&state, &thread_id)?;
    crate::talk_checkpoints::off_runtime(move || crate::talk_checkpoints::preview(&path, &thread_id, message_id))
        .await
}

/// The quiet note a rewind leaves in the conversation, naming the turn.
pub(crate) fn rewind_note(turn: Option<&str>, files: usize) -> String {
    let first = turn.and_then(|t| t.lines().find(|l| !l.trim().is_empty())).unwrap_or("").trim();
    let short: String = first.chars().take(40).collect();
    let short = if first.chars().count() > 40 { format!("{short}…") } else { short };
    let plural = if files == 1 { "file" } else { "files" };
    if short.is_empty() {
        format!("Files rewound to before a turn · {files} {plural}")
    } else {
        format!("Files rewound to before “{short}” · {files} {plural}")
    }
}

/// What a note adds when a rewind or an undo left paths alone or stopped
/// part-way.
pub(crate) fn rewind_note_tail(outcome: &crate::talk_checkpoints::RewindOutcome) -> String {
    let mut tail = String::new();
    let left = outcome.untouched.len();
    if left > 0 {
        tail.push_str(&format!(" · {left} left untouched"));
    }
    if outcome.error.is_some() {
        tail.push_str(" · stopped part-way");
    }
    tail
}

/// Rewind the worktree to the checkpoint of a user turn. `expected` is the
/// preview the user confirmed; a tree that moved on since is refused, and
/// so is a worktree something else is writing to.
#[tauri::command]
pub async fn rewind_talk_files(
    state: State<'_, AppState>,
    thread_id: String,
    message_id: i64,
    expected: String,
) -> AppResult<crate::talk_checkpoints::RewindOutcome> {
    let (workspace_id, path) = talk_thread_home(&state, &thread_id)?;
    ensure_worktree_is_idle(&state, &thread_id, &path)?;
    let id = thread_id.clone();
    let outcome = crate::talk_checkpoints::off_runtime(move || {
        crate::talk_checkpoints::rewind(&path, &id, message_id, &expected)
    })
    .await?;
    let db = state.db.lock();
    let turn = db.get_chat_message(message_id).ok().flatten().map(|m| m.content);
    let note = format!("{}{}", rewind_note(turn.as_deref(), outcome.changed), rewind_note_tail(&outcome));
    db.insert_chat_message(&workspace_id, &thread_id, "stopped", &note, None, None, None, None)?;
    Ok(outcome)
}

/// Put back the files the thread's last rewind replaced — refused while
/// something else writes to the worktree, or once the files moved on since
/// the rewind.
#[tauri::command]
pub async fn undo_talk_rewind(
    state: State<'_, AppState>,
    thread_id: String,
) -> AppResult<crate::talk_checkpoints::RewindOutcome> {
    let (workspace_id, path) = talk_thread_home(&state, &thread_id)?;
    ensure_worktree_is_idle(&state, &thread_id, &path)?;
    let id = thread_id.clone();
    let outcome = crate::talk_checkpoints::off_runtime(move || crate::talk_checkpoints::undo(&path, &id)).await?;
    let note = if outcome.error.is_some() {
        format!("Undo of the rewind{}", rewind_note_tail(&outcome))
    } else {
        format!("Rewind undone{}", rewind_note_tail(&outcome))
    };
    state
        .db
        .lock()
        .insert_chat_message(&workspace_id, &thread_id, "stopped", &note, None, None, None, None)?;
    Ok(outcome)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkedThread {
    pub thread: crate::db::ChatThreadRow,
    /// The forked turn's text, for the new thread's composer.
    pub draft: String,
}

/// Fork a conversation from a user turn: a new thread with the history
/// before it (and those turns' checkpoints); the turn itself becomes the
/// new thread's draft. The original thread is left as it is.
#[tauri::command]
pub async fn fork_chat_thread(
    state: State<'_, AppState>,
    thread_id: String,
    message_id: i64,
) -> AppResult<ForkedThread> {
    let home = talk_thread_home(&state, &thread_id).ok();
    let (thread, draft, pairs) = state.db.lock().fork_chat_thread(&thread_id, message_id)?;
    if let Some((_, path)) = home {
        let to = thread.id.clone();
        crate::talk_checkpoints::off_runtime(move || {
            crate::talk_checkpoints::copy_to_fork(&path, &thread_id, &to, &pairs);
            Ok(())
        })
        .await?;
    }
    Ok(ForkedThread { thread, draft })
}

/// Drop the Talk checkpoints of every conversation of a workspace that is
/// being deleted or archived (#958). The refs live in the repository's
/// shared git directory, so they would otherwise outlive the worktree.
/// Best-effort, and run before the worktree is removed.
async fn prune_talk_checkpoints_of(
    db: &parking_lot::Mutex<crate::db::Db>,
    workspace_id: &str,
    project_path: &str,
    worktree: Option<&str>,
) {
    let threads = db.lock().chat_thread_ids(workspace_id).unwrap_or_default();
    if threads.is_empty() {
        return;
    }
    let dirs: Vec<std::path::PathBuf> =
        worktree.into_iter().chain(std::iter::once(project_path)).map(std::path::PathBuf::from).collect();
    let pruned = crate::talk_checkpoints::off_runtime(move || {
        if let Some(dir) = dirs.iter().find(|d| d.is_dir()) {
            crate::talk_checkpoints::prune_threads(dir, &threads);
        }
        Ok(())
    })
    .await;
    if let Err(e) = pruned {
        tracing::warn!(error = %e, "could not prune the workspace's talk checkpoints");
    }
}

/// List the skills available to a worktree (project ∪ user SKILL.md files).
#[tauri::command]
pub async fn list_skills(workspace_path: String) -> AppResult<Vec<crate::skills::SkillMeta>> {
    let skills = crate::skills::scan_skills(std::path::Path::new(&workspace_path));
    Ok(skills.iter().map(|s| s.meta()).collect())
}

/// The worktree's skill files left unread: a project skill that resolves
/// outside the project, or one over 4 MiB. The slash menu lists them under
/// the skills as "skipped: …".
#[tauri::command]
pub async fn list_skipped_skills(workspace_path: String) -> AppResult<Vec<crate::skills::SkippedDefinition>> {
    let scan = crate::skills::scan_skills_in(std::path::Path::new(&workspace_path), dirs::home_dir().as_deref());
    Ok(scan.skipped)
}

/// The workspace's `.claude/agents/*.md` definitions (project ∪ user) — the
/// `subagent_type`s Talk's `Agent` tool can run under.
#[tauri::command]
pub async fn list_subagent_types(
    workspace_path: String,
) -> AppResult<Vec<crate::skills::agents::AgentDefinitionMeta>> {
    let defs = crate::skills::agents::scan_agent_definitions(std::path::Path::new(&workspace_path));
    Ok(defs.iter().map(|d| d.meta()).collect())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentData {
    pub media_type: String,
    pub data: String,
    pub name: String,
}

/// Read an image file into a base64 attachment (images only, ≤ 5 MB) for the
/// chat composer. Returns the IANA media type, base64 data, and file name.
#[tauri::command]
pub async fn read_attachment(path: String) -> AppResult<AttachmentData> {
    use base64::Engine as _;
    let p = std::path::Path::new(&path);
    let bytes = std::fs::read(p)
        .map_err(|e| crate::error::AppError::Other(format!("Failed to read {path}: {e}")))?;
    if bytes.len() > 5_000_000 {
        return Err(crate::error::AppError::Other(
            "Image too large (max 5 MB).".into(),
        ));
    }
    // Detect the media type from the file's MAGIC BYTES (robust to a misleading
    // extension, which the API would otherwise reject). Fall back to the
    // extension only when the bytes don't match a known image signature.
    let media_type = sniff_image_media_type(&bytes)
        .or_else(|| {
            match p
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.to_ascii_lowercase())
                .as_deref()
            {
                Some("png") => Some("image/png"),
                Some("jpg") | Some("jpeg") => Some("image/jpeg"),
                Some("gif") => Some("image/gif"),
                Some("webp") => Some("image/webp"),
                _ => None,
            }
        })
        .ok_or_else(|| {
            crate::error::AppError::Other(
                "Unsupported attachment (images only: png, jpeg, gif, webp).".into(),
            )
        })?;
    let data = base64::engine::general_purpose::STANDARD.encode(&bytes);
    let name = p
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("image")
        .to_string();
    Ok(AttachmentData {
        media_type: media_type.to_string(),
        data,
        name,
    })
}

/// List the tools exposed by the worktree's configured + reachable MCP servers.
/// Connects lazily; unreachable servers are skipped.
#[tauri::command]
pub async fn list_mcp_tools(
    state: State<'_, AppState>,
    workspace_path: String,
) -> AppResult<Vec<crate::mcp::McpToolInfo>> {
    Ok(state
        .chat
        .mcp
        .list_tools(std::path::Path::new(&workspace_path)))
}

/// Every MCP server configured for a worktree with what Talk's registry knows
/// about it (connected · N tools, not started yet, failed and why), for the
/// Companion's "can use" chips. Spawns nothing.
#[tauri::command]
pub async fn list_mcp_server_status(
    state: State<'_, AppState>,
    workspace_path: String,
) -> AppResult<Vec<crate::mcp::scope::McpServerStatus>> {
    Ok(state.chat.mcp.status(std::path::Path::new(&workspace_path)))
}

/// The servers a worktree's own `.claude/mcp.json` defines and where each
/// stands (#1245): approved, waiting for approval, changed since, or
/// clashing with a Settings server. Spawns nothing.
#[tauri::command]
pub async fn list_project_mcp_servers(
    state: State<'_, AppState>,
    workspace_path: String,
) -> AppResult<Vec<crate::mcp::approval::ProjectServer>> {
    let mcp = Arc::clone(&state.chat.mcp);
    let listed = tokio::task::spawn_blocking(move || mcp.project_servers(std::path::Path::new(&workspace_path))).await;
    listed.map_err(|e| AppError::Other(e.to_string()))
}

/// Every approved project server, for Settings › Integrations.
#[tauri::command]
pub async fn list_project_mcp_approvals(state: State<'_, AppState>) -> AppResult<Vec<crate::db::ProjectMcpApproval>> {
    state.db.lock().list_project_mcp_approvals()
}

/// Revoke a project server's approval (by its project, or a worktree of
/// it) and stop the server, so it waits for approval again.
#[tauri::command]
pub async fn revoke_project_mcp_server(
    app: AppHandle,
    state: State<'_, AppState>,
    server: String,
    project_id: Option<String>,
    workspace_path: Option<String>,
) -> AppResult<bool> {
    let project = match (project_id, workspace_path) {
        (Some(p), _) => Some(p),
        (None, Some(w)) => crate::workspace::project_at(&state.db, &w)?,
        (None, None) => None,
    };
    let project = project.ok_or_else(|| AppError::Other("No project to revoke the server in.".into()))?;
    let had = crate::mcp::approval::revoke(&state.db, &state.chat.mcp, &project, &server).map_err(AppError::Other)?;
    let _ = app.emit(crate::mcp::scope::CONFIG_CHANGED_EVENT, ());
    Ok(had)
}

/// The Settings › Integrations servers only (`~/.claude/mcp.json`), with
/// what the registry knows about each: the servers a Direct stage can
/// choose (#1134). Spawns nothing.
#[tauri::command]
pub async fn list_user_mcp_server_status(
    state: State<'_, AppState>,
) -> AppResult<Vec<crate::mcp::scope::McpServerStatus>> {
    Ok(state.chat.mcp.status_of(&crate::mcp::load_user_servers()))
}

/// The instruction files Talk and its sub-agents follow in a worktree (its
/// CLAUDE.md chain, or AGENTS.md), with the tokens each adds, for the
/// Companion's "follows" row. Reads only.
#[tauri::command]
pub async fn list_project_instructions(
    workspace_path: String,
) -> AppResult<crate::project_instructions::InstructionList> {
    tauri::async_runtime::spawn_blocking(move || {
        let got = crate::project_instructions::for_workspace(std::path::Path::new(&workspace_path));
        crate::project_instructions::InstructionList { files: got.files, more_skipped: got.more_skipped }
    })
    .await
    .map_err(|e| AppError::Other(format!("project instructions: {e}")))
}

/// What the user trusts to run without an MCP card in Edit freely (#1243),
/// per server, that still holds for its user-level entry (Settings ›
/// Integrations); with a worktree, without the servers its own
/// `.claude/mcp.json` defines, where trust never applies (the Companion).
#[tauri::command]
pub async fn list_mcp_trust(
    state: State<'_, AppState>,
    workspace_path: Option<String>,
) -> AppResult<Vec<crate::mcp::trust::McpTrust>> {
    let project = workspace_path.map(|w| crate::mcp::project_config(std::path::Path::new(&w))).unwrap_or_default();
    let user = crate::mcp::load_user_config();
    Ok(crate::mcp::trust::listed(&state.db.lock(), &user, &project))
}

/// Revoke the trust in `server`'s `tool`, or in the whole server (no tool).
/// The next call to it asks again. Returns what is left.
#[tauri::command]
pub async fn revoke_mcp_trust(
    app: AppHandle,
    state: State<'_, AppState>,
    server: String,
    tool: Option<String>,
) -> AppResult<Vec<crate::mcp::trust::McpTrust>> {
    let user = crate::mcp::load_user_config();
    let left = {
        let db = state.db.lock();
        crate::mcp::trust::revoke(&db, &server, tool.as_deref())?;
        crate::mcp::trust::listed(&db, &user, &Default::default())
    };
    let _ = app.emit(crate::mcp::trust::CHANGED_EVENT, ());
    Ok(left)
}

/// The MCP servers switched off in one Talk conversation (none by default).
#[tauri::command]
pub async fn get_thread_mcp_disabled(state: State<'_, AppState>, thread_id: String) -> AppResult<Vec<String>> {
    state.db.lock().thread_mcp_disabled(&thread_id)
}

/// Turn one MCP server off (or back on) in one Talk conversation and return
/// the conversation's new off list. Its next call to that server is refused
/// (or runs), and the next turn and fan-out leave it out (or offer it).
#[tauri::command]
pub async fn set_thread_mcp_server(
    state: State<'_, AppState>,
    thread_id: String,
    server: String,
    off: bool,
) -> AppResult<Vec<String>> {
    state.db.lock().set_thread_mcp_server_off(&thread_id, &server, off)
}

/// A Talk conversation's permission mode (#1146), as stored and as its
/// turns run it: `plan` (Plan only), `edit` (Edit freely, also every
/// conversation that never set one) or `ask`. `effective` is the one in
/// force, which no mission changes (#2155); `forced` stays false.
#[derive(serde::Serialize)]
pub struct ThreadPermissionMode {
    stored: &'static str,
    effective: &'static str,
    forced: bool,
}

#[tauri::command]
pub async fn get_thread_permission_mode(state: State<'_, AppState>, thread_id: String) -> AppResult<ThreadPermissionMode> {
    let mode = crate::permissions::thread_mode_state(&state.db, &thread_id);
    Ok(ThreadPermissionMode { stored: mode.stored.as_str(), effective: mode.effective.as_str(), forced: mode.forced })
}

/// Set a Talk conversation's permission mode, `plan`, `ask` or `edit`; a
/// turn that is running takes it from its next round, and notes the switch.
///
/// Entering Ask first or Plan only stops the agent's background processes
/// that started in a looser mode (#1160): one never outlives a stricter
/// mode without being approved again.
#[tauri::command]
pub async fn set_thread_permission_mode(app: AppHandle, state: State<'_, AppState>, thread_id: String, mode: String) -> AppResult<String> {
    let Some(mode) = crate::permissions::Mode::settable(&mode) else {
        return Err(AppError::Other(format!("Unknown permission mode `{mode}`: use `plan`, `ask` or `edit`.")));
    };
    state.db.lock().set_thread_permission_mode(&thread_id, mode)?;
    state.chat.enforce_thread_procs(&app, &thread_id).await;
    Ok(mode.as_str().to_string())
}

/// A Talk conversation's background processes (#1160), oldest first: what
/// the agent started with `keep_running`, and commands promoted at their
/// timeout. Updates arrive as `chat://background-processes`.
#[tauri::command]
pub async fn list_background_processes(
    app: AppHandle,
    state: State<'_, AppState>,
    thread_id: String,
) -> AppResult<Vec<crate::talk_procs::ProcView>> {
    Ok(state.chat.list_procs(&app, &thread_id).await)
}

/// A workspace's background processes (#1160), every conversation's: the
/// live process panel's list. Updates arrive as `chat://background-processes`.
#[tauri::command]
pub async fn list_workspace_background_processes(
    app: AppHandle,
    state: State<'_, AppState>,
    workspace_id: String,
) -> AppResult<Vec<crate::talk_procs::ProcView>> {
    Ok(state.chat.list_workspace_procs(&app, &workspace_id).await)
}

/// What a background process printed, raw and as kept, and the cursor after
/// it (#1160). New output arrives as `chat://background-output`.
#[tauri::command]
pub async fn read_background_output(
    app: AppHandle,
    state: State<'_, AppState>,
    thread_id: String,
    id: String,
) -> AppResult<crate::talk_procs::RawOutput> {
    state.chat.read_proc_output(&app, &thread_id, &id).await
}

/// Stop one of a conversation's background processes, with its process
/// group, from the live process panel (#1160).
#[tauri::command]
pub async fn stop_background_process(
    app: AppHandle,
    state: State<'_, AppState>,
    thread_id: String,
    id: String,
) -> AppResult<crate::talk_procs::ProcView> {
    state.chat.stop_proc(&app, &thread_id, &id).await
}

/// The grants a Talk conversation holds (#1229), oldest first: the folders
/// its commands read and its file tools write, and the exact commands it
/// runs, without asking. None applies in Plan only.
#[tauri::command]
pub async fn list_thread_grants(state: State<'_, AppState>, thread_id: String) -> AppResult<Vec<crate::talk_guard::Grant>> {
    state.db.lock().thread_grants(&thread_id)
}

/// Revoke one of a conversation's grants and return the rest; the next
/// call it covered asks again. Emits `chat://grants-changed`, like keeping one.
#[tauri::command]
pub async fn revoke_thread_grant(
    app: AppHandle,
    state: State<'_, AppState>,
    thread_id: String,
    grant: crate::talk_guard::Grant,
) -> AppResult<Vec<crate::talk_guard::Grant>> {
    let rest = state.db.lock().set_thread_grant(&thread_id, &grant, false)?;
    let _ = app.emit(crate::chat_engine::GRANTS_CHANGED_EVENT, serde_json::json!({ "threadId": thread_id }));
    Ok(rest)
}

/// The user-level MCP server config (`~/.claude/mcp.json`), for the Settings UI.
#[tauri::command]
pub async fn get_mcp_config(
) -> AppResult<std::collections::HashMap<String, crate::mcp::McpServerConfig>> {
    Ok(crate::mcp::load_user_config())
}

/// Replace the user-level MCP server config, then stop Talk's cached
/// connection to every server whose entry changed or was removed, so the next
/// call spawns it from the saved config (a call in flight on the old process
/// fails), and tell the Companion. A remote entry's bridge is rebuilt from
/// its choices first, and secret values move to the login Keychain
/// (`mcp::save_user_servers`). `secrets` holds the values Settings' secret
/// fields were given (server → env name → value; never written to
/// `mcp.json`; an empty value keeps the saved one), `renamed` maps a new
/// server name to the old one so its Keychain items move with it, and
/// conversations that had the old name switched off get the new one. Returns
/// the entries as saved, without any secret value.
#[tauri::command]
pub async fn save_mcp_config(
    app: AppHandle,
    state: State<'_, AppState>,
    servers: std::collections::HashMap<String, crate::mcp::McpServerConfig>,
    secrets: Option<std::collections::HashMap<String, std::collections::HashMap<String, String>>>,
    renamed: Option<std::collections::HashMap<String, String>>,
) -> AppResult<std::collections::HashMap<String, crate::mcp::McpServerConfig>> {
    let registry = Arc::clone(&state.chat.mcp);
    let db = Arc::clone(&state.db);
    // `npx` lookup, Keychain and file I/O, kill + reap: off the runtime thread.
    let saved = tokio::task::spawn_blocking(
        move || -> AppResult<std::collections::HashMap<String, crate::mcp::McpServerConfig>> {
            let store = crate::mcp::secrets::keychain();
            let renamed = renamed.unwrap_or_default();
            let (old, saved, touched) =
                crate::mcp::save_user_servers(servers, secrets.unwrap_or_default(), &renamed, &*store)
                    .map_err(crate::error::AppError::Other)?;
            // The file is written: from here on nothing fails the save.
            let renames = crate::mcp::real_renames(&old, &saved, &renamed);
            let keeps_old = |worktree: &str, name: &str| {
                crate::mcp::project_config(std::path::Path::new(worktree)).contains_key(name)
            };
            if let Err(e) = db.lock().rename_thread_mcp_servers(&renames, keeps_old) {
                tracing::warn!(error = %e, "couldn't carry an MCP server rename over to conversations' off lists");
            }
            // A new secret value leaves the entry as it reads: restart it too.
            registry.apply_save(&old, &saved, &touched);
            // Trust given to an entry that changed or went lapses (#1243).
            if let Err(e) = crate::mcp::trust::prune(&db.lock(), &crate::mcp::load_user_config()) {
                tracing::warn!(error = %e, "couldn't drop the MCP trust of a changed server");
            }
            Ok(saved)
        },
    )
    .await
    .map_err(|e| crate::error::AppError::Other(e.to_string()))??;
    let _ = app.emit(crate::mcp::scope::CONFIG_CHANGED_EVENT, ()); // Companion "can use" reloads
    let _ = app.emit(crate::mcp::trust::CHANGED_EVENT, ());
    Ok(saved)
}

/// Smoke-test a single server config: spawn it, run the handshake, and return
/// its tools (or an error). The connection is dropped immediately after.
#[tauri::command]
pub async fn test_mcp_server(
    name: String,
    config: crate::mcp::McpServerConfig,
) -> AppResult<Vec<crate::mcp::McpToolInfo>> {
    smoke_test_mcp_server(name, config).await
}

/// Settings' "Clear sign-in" for a Browser (OAuth) remote server: delete
/// mcp-remote's saved sign-in for its URL (`mcp::remote::clear_sign_in`),
/// then stop Talk's connection to it, which holds its tokens in memory.
/// Returns how many files went.
#[tauri::command]
pub async fn clear_mcp_sign_in(
    app: AppHandle,
    state: State<'_, AppState>,
    name: String,
    config: crate::mcp::McpServerConfig,
) -> AppResult<usize> {
    let registry = Arc::clone(&state.chat.mcp);
    let removed = tokio::task::spawn_blocking(move || -> AppResult<usize> {
        let removed = crate::mcp::remote::clear_sign_in(&config).map_err(crate::error::AppError::Other)?;
        registry.reset_server(&name);
        Ok(removed)
    })
    .await
    .map_err(|e| crate::error::AppError::Other(e.to_string()))??;
    let _ = app.emit(crate::mcp::scope::STATUS_CHANGED_EVENT, ()); // Companion "can use" reloads
    Ok(removed)
}

/// Settings' Reconnect: stop Talk's cached connection to the server (a call
/// in flight on it fails, and a remembered start failure is forgotten), then
/// run the same smoke test as Test. Talk's next call spawns it afresh.
#[tauri::command]
pub async fn reconnect_mcp_server(
    app: AppHandle,
    state: State<'_, AppState>,
    name: String,
    config: crate::mcp::McpServerConfig,
) -> AppResult<Vec<crate::mcp::McpToolInfo>> {
    let registry = Arc::clone(&state.chat.mcp);
    let server = name.clone();
    tokio::task::spawn_blocking(move || registry.reset_server(&server))
        .await
        .map_err(|e| crate::error::AppError::Other(e.to_string()))?;
    let _ = app.emit(crate::mcp::scope::STATUS_CHANGED_EVENT, ()); // Companion "can use" reloads
    smoke_test_mcp_server(name, config).await
}

async fn smoke_test_mcp_server(
    name: String,
    config: crate::mcp::McpServerConfig,
) -> AppResult<Vec<crate::mcp::McpToolInfo>> {
    // The server's own env values are redacted wherever its output echoes them.
    let known = crate::mcp::known_secrets(&config);
    let fut = tokio::task::spawn_blocking(move || {
        // A remote entry runs the bridge its choices describe.
        let mut config = config;
        if config.remote.is_some() {
            crate::mcp::remote::apply_bridge(&mut config, &crate::mcp::remote::resolve_npx());
        }
        // Which Keychain items it may read is the saved entry's say, never
        // the caller's.
        config.secret_env = crate::mcp::load_user_config().get(&name).map(|c| c.secret_env.clone()).unwrap_or_default();
        crate::mcp::McpRegistry::test_connect(&name, &config)
    });
    let failed =
        |reason: &str| crate::error::AppError::McpFailure(crate::mcp::classify_failure_with(reason, &known));
    // 120s: OAuth bridge tools (e.g. mcp-remote) may need to open a browser
    // and wait for the user to authenticate. 15s was too short for that flow.
    match tokio::time::timeout(std::time::Duration::from_secs(120), fut).await {
        Ok(join) => join
            .map_err(|e| crate::error::AppError::Other(e.to_string()))?
            .map_err(|reason| failed(&reason)),
        Err(_) => Err(failed(
            "Connection timed out after 120s. If this server requires OAuth, complete \
             the authentication in the browser that opened, then test again.",
        )),
    }
}

/// Identify a supported image type from its leading bytes, or None.
fn sniff_image_media_type(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
        Some("image/png")
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF8") {
        Some("image/gif")
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

// ─── Direct-mode orchestration commands ──────────────────────────

#[tauri::command]
pub async fn list_pipelines(
    state: State<'_, AppState>,
) -> AppResult<Vec<serde_json::Value>> {
    let db = state.db.lock();
    let pipelines = db.list_pipelines()?;
    let mut out = Vec::new();
    for p in pipelines {
        let stages = db.get_pipeline_stages(&p.id)?;
        out.push(serde_json::json!({ "pipeline": p, "stages": stages }));
    }
    Ok(out)
}

#[tauri::command]
pub async fn get_pipeline(
    state: State<'_, AppState>,
    pipeline_id: String,
) -> AppResult<serde_json::Value> {
    let db = state.db.lock();
    let stages = db.get_pipeline_stages(&pipeline_id)?;
    Ok(serde_json::json!({ "stages": stages }))
}

/// The stages of a crew being drawn that won't run at the same time though
/// nothing orders them, and why (#1944): the builder's line. Saves nothing.
#[tauri::command]
pub async fn crew_turns(
    state: State<'_, AppState>,
    stages: Vec<crate::db::StageDraft>,
) -> AppResult<Vec<crate::orchestrator::parallel::Turns>> {
    Ok(crate::orchestrator::parallel::turns(&state.db.lock(), &stages))
}

#[tauri::command]
pub async fn save_pipeline(
    state: State<'_, AppState>,
    pipeline_id: Option<String>,
    name: String,
    description: String,
    stages: Vec<crate::db::StageDraft>,
) -> AppResult<String> {
    let saved_id = state.db.lock().save_pipeline(pipeline_id, &name, &description, &stages)?;
    // Library sync (Pro): fire-and-forget the edited item to the cloud so it
    // follows the user to their other machines. Never affects the save.
    if crate::sync::sync_active(crate::sync::SyncKind::Library) {
        // Best-effort from here: the save already COMMITTED — a bookkeeping
        // read failure must never turn a successful save into an error.
        let item = {
            let db = state.db.lock();
            db.list_custom_pipelines_for_sync()
                .unwrap_or_default()
                .into_iter()
                .find(|p| p.id == saved_id)
                .map(|sp| crate::sync::SyncLibraryItem::pipeline(&sp))
        };
        if let Some(item) = item {
            tokio::spawn(async move {
                let client = crate::chat_engine::shared_http_client();
                crate::sync::push_library_items(client, vec![item]).await;
            });
        }
    }
    Ok(saved_id)
}

#[tauri::command]
pub async fn delete_pipeline(
    state: State<'_, AppState>,
    pipeline_id: String,
) -> AppResult<()> {
    state.db.lock().delete_pipeline(&pipeline_id)?;
    // Tombstone so the deletion follows the user (an edit made LATER on
    // another machine revives the item — newest intent wins).
    if crate::sync::sync_active(crate::sync::SyncKind::Library) {
        let item = crate::sync::SyncLibraryItem::tombstone("pipeline", &pipeline_id);
        tokio::spawn(async move {
            let client = crate::chat_engine::shared_http_client();
            crate::sync::push_library_items(client, vec![item]).await;
        });
    }
    Ok(())
}

// ─── Portable crews (`crew.rs`) ───────────────────────────────────

/// A saved pipeline as `.octocrew.json` text (Copy crew as JSON).
#[tauri::command]
pub async fn export_crew(state: State<'_, AppState>, pipeline_id: String) -> AppResult<String> {
    let crew = crate::crew::export(&state.db.lock(), &pipeline_id)?;
    crate::crew::to_json(&crew)
}

/// Export crew…: a native save dialog, then the file. `None` when cancelled.
/// The dialog opens from Rust, so the webview needs no file-write permission.
#[tauri::command]
pub async fn save_crew_file(
    app: AppHandle,
    state: State<'_, AppState>,
    pipeline_id: String,
) -> AppResult<Option<String>> {
    use tauri_plugin_dialog::DialogExt;
    let crew = crate::crew::export(&state.db.lock(), &pipeline_id)?;
    let text = crate::crew::to_json(&crew)?;
    let file_name = crate::crew::file_name(&crew.pipeline.name);
    let picked = tokio::task::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_file_name(file_name)
            .add_filter("Octopush crew", &["json"])
            .blocking_save_file()
    })
    .await
    .map_err(|e| AppError::Other(format!("save dialog failed: {e}")))?;
    let Some(picked) = picked else { return Ok(None) };
    let path = picked
        .into_path()
        .map_err(|e| AppError::Other(format!("can't save there: {e}")))?;
    std::fs::write(&path, text)?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// Save a settled run's provenance (#1425) as an in-toto Statement through
/// the native save dialog. Resolves to the path, or `None` if cancelled.
/// Refused, before the dialog, for a run that hasn't settled or whose stages
/// made no commits (`attestation::exportable`). Nothing is uploaded.
#[tauri::command]
pub async fn save_run_attestation(
    app: AppHandle,
    state: State<'_, AppState>,
    run_id: String,
) -> AppResult<Option<String>> {
    use tauri_plugin_dialog::DialogExt;
    // The catalog is read before the database lock is taken; telling a free
    // model from its entry doesn't touch the database.
    let router = crate::token_engine::catalog();
    let free = |model: &str| {
        crate::token_engine::prices_in(router.as_deref(), model) == Some(crate::token_engine::ModelPrices::FREE)
    };
    let text = crate::attestation::statement_text(&state.db.lock(), &run_id, &free)?;
    let file_name = crate::attestation::file_name(&run_id);
    let picked = tokio::task::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_file_name(file_name)
            .add_filter("in-toto statement", &["json"])
            .blocking_save_file()
    })
    .await
    .map_err(|e| AppError::Other(format!("save dialog failed: {e}")))?;
    let Some(picked) = picked else { return Ok(None) };
    let path = picked
        .into_path()
        .map_err(|e| AppError::Other(format!("can't save there: {e}")))?;
    std::fs::write(&path, text)?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// The text of a crew file the user picked to import (size-bounded, never
/// blocking; the user's own pick may be a symlink).
#[tauri::command]
pub async fn read_crew_file(path: String) -> AppResult<String> {
    crate::crew::read_file(std::path::Path::new(&path), true)
}

/// The text of one repo crew (`.octopush/crews/<file>`), read on Fork without
/// following symlinks.
#[tauri::command]
pub async fn read_repo_crew(workspace_path: String, file: String) -> AppResult<String> {
    crate::crew::read_repo_crew(std::path::Path::new(&workspace_path), &file)
}

/// The import review sheet's content. Writes nothing.
#[tauri::command]
pub async fn preview_crew(
    state: State<'_, AppState>,
    text: String,
    model_swaps: Option<Vec<(String, String)>>,
) -> AppResult<crate::crew::CrewPreview> {
    let crew = crate::crew::parse(&text)?;
    crate::crew::preview(&state.db.lock(), &crew, &model_swaps.unwrap_or_default())
}

/// Save a reviewed crew as a new custom pipeline. Never starts a run.
#[tauri::command]
pub async fn import_crew(
    state: State<'_, AppState>,
    text: String,
    model_swaps: Option<Vec<(String, String)>>,
) -> AppResult<String> {
    let crew = crate::crew::parse(&text)?;
    crate::crew::import(&state.db.lock(), &crew, &model_swaps.unwrap_or_default())
}

/// Crews committed in the workspace under `.octopush/crews/`: names and
/// counts only (the text is read on Fork by `read_repo_crew`).
#[tauri::command]
pub async fn list_repo_crews(workspace_path: String) -> AppResult<Vec<crate::crew::RepoCrew>> {
    Ok(crate::crew::scan_repo(std::path::Path::new(&workspace_path)))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn create_run(
    state: State<'_, AppState>,
    workspace_id: String,
    pipeline_id: String,
    task: String,
    reference_model: Option<String>,
    linked_issue_key: Option<String>,
    stage_overrides: Option<Vec<(i64, String)>>,
    stage_substrates: Option<Vec<(i64, String)>>,
    posture: Option<String>,
) -> AppResult<String> {
    let overrides = stage_overrides.unwrap_or_default();
    // A connection's lineup (#1319): per-position `api` | `cli`, checked
    // before the run is written (`db::validate_substrate_overrides`).
    let substrates = stage_substrates.unwrap_or_default();
    // The stages' chosen MCP servers run with their Settings configs as
    // they are now (#1134), never a worktree's `.claude/mcp.json`.
    let user_servers = tokio::task::spawn_blocking(crate::mcp::load_user_servers).await.unwrap_or_default();
    let db = state.db.lock();
    let run_id = match posture.as_deref() {
        None => db.create_run_on(
            &workspace_id,
            &pipeline_id,
            &task,
            reference_model.as_deref(),
            linked_issue_key.as_deref(),
            &overrides,
            &substrates,
        )?,
        // A First build (#1318): made only when every fact of its posture
        // but the budget (given at start) holds; otherwise the reason is the
        // error and nothing is stored, so the caller falls back to
        // Greenfield.
        Some(crate::orchestrator::first_build::POSTURE) => {
            let run_id = db.create_first_build_run(&workspace_id, &pipeline_id, &task, reference_model.as_deref(), &overrides, &substrates)?;
            match crate::orchestrator::first_build::refusal_for_run(&db, &run_id, false, None) {
                Ok(None) => run_id,
                Ok(Some(why)) => {
                    db.delete_run(&run_id)?;
                    return Err(AppError::Other(why));
                }
                Err(e) => {
                    db.delete_run(&run_id)?;
                    return Err(e);
                }
            }
        }
        Some(other) => return Err(AppError::Other(format!("unknown posture: {other}"))),
    };
    db.pin_run_mcp_servers(&run_id, &user_servers)?;
    Ok(run_id)
}

/// End the First build posture of every run of workspace `workspace_id`
/// that still carries it (#1318), with `reason` in each one's journal.
fn end_first_builds_in(orch: &Arc<Orchestrator>, db: &parking_lot::Mutex<crate::db::Db>, workspace_id: &str, reason: &str) -> AppResult<()> {
    let runs = db.lock().list_runs(workspace_id)?;
    for run in runs {
        let carries = db.lock().run_posture(&run.id)?.is_some();
        if carries {
            orch.end_first_build(&run.id, None, reason)?;
        }
    }
    Ok(())
}

/// End a First build's posture for good (#1318): the director's "Take it
/// step by step". Every stage left waits for the director from then on; a
/// stage that is running finishes inside the boundary it started in, and
/// the drive parks before the next one.
#[tauri::command]
pub async fn end_first_build(orch: State<'_, Arc<Orchestrator>>, run_id: String) -> AppResult<bool> {
    orch.end_first_build(&run_id, None, crate::orchestrator::first_build::STEP_BY_STEP)
}

/// Raise a run's budget (#1318, B4: the budget park's **Raise it to … and
/// continue**). The caller then approves the parked stage, as any budget
/// park continues.
#[tauri::command]
pub async fn raise_run_budget(state: State<'_, AppState>, run_id: String, budget_usd: f64) -> AppResult<()> {
    let db = state.db.lock();
    raise_run_budget_in(&db, &run_id, budget_usd)
}

/// [`raise_run_budget`]'s rule: only upward, to an amount above zero, and
/// never on a run that ended. The reason is the error.
pub(crate) fn raise_run_budget_in(db: &crate::db::Db, run_id: &str, budget_usd: f64) -> AppResult<()> {
    let run = db.get_run(run_id)?.ok_or_else(|| AppError::Other("The run wasn't found.".into()))?;
    if matches!(run.status.as_str(), "completed" | "aborted") {
        return Err(AppError::Other("This run has ended, so its budget stays as it was.".into()));
    }
    if !budget_usd.is_finite() || budget_usd <= 0.0 {
        return Err(AppError::Other("A budget is an amount above zero.".into()));
    }
    if let Some(current) = run.budget_usd {
        if budget_usd <= current {
            return Err(AppError::Other(format!(
                "The new budget has to be more than {}.",
                crate::token_engine::format_usd(current)
            )));
        }
    }
    db.set_run_budget(run_id, Some(budget_usd))
}

#[tauri::command]
pub async fn start_run(
    state: State<'_, AppState>,
    orch: State<'_, Arc<Orchestrator>>,
    run_id: String,
    budget_usd: Option<f64>,
    hooks_off: Option<crate::repo_hooks::UserOff>,
) -> AppResult<()> {
    // What the launcher said won't run in this crew, since the user's own
    // Claude Code settings turn it off (#1822): every stage keeps it off,
    // whatever becomes of those settings.
    state.db.lock().pin_run_off(&run_id, hooks_off.unwrap_or_default())?;
    // All start-time guards + the detached-spawn/fallback discipline live in
    // one shared path so the routines scheduler applies exactly the same gates.
    crate::orchestrator::launch::launch_run(&orch, &state.db, &run_id, budget_usd).await
}

#[tauri::command]
pub async fn get_run(
    state: State<'_, AppState>,
    run_id: String,
) -> AppResult<serde_json::Value> {
    run_detail(&state.db, &run_id).await
}

/// What [`get_run`] answers, from the store alone.
pub(crate) async fn run_detail(store: &parking_lot::Mutex<crate::db::Db>, run_id: &str) -> AppResult<serde_json::Value> {
    let (run, stages, unreported, ran, (refused, evidence), (contexts, compacts), (posture, by_routine), first_build, journal, ends_with, earlier_loops) = {
        let db = store.lock();
        let run = db.get_run(run_id)?;
        let first_build = match &run {
            Some(r) => db.is_first_build_pipeline(&r.pipeline_id)?,
            None => false,
        };
        // A First build's promise (#1318, B3): how its template ends, when
        // its project came from one.
        let ends_with = match &run {
            Some(r) if first_build => db
                .meta_get(&crate::run_recipe::expected_key(&r.workspace_id))?
                .and_then(|row| crate::run_recipe::promised_ends_with(&row)),
            _ => None,
        };
        (
            run,
            db.list_run_stages(run_id)?,
            db.usage_unreported_stage_ids(run_id)?,
            db.ran_models(run_id)?,
            (db.refused_call_counts(run_id)?, db.stage_evidence(run_id)?),
            (db.stage_contexts(run_id)?, db.stage_compact_points(run_id)?),
            (db.run_posture(run_id)?, db.run_routine_id(run_id)?.is_some()),
            first_build,
            if first_build { db.first_build_journal(run_id)? } else { Vec::new() },
            ends_with,
            if first_build { crate::orchestrator::first_build::earlier_loops(&db, run_id) } else { 0 },
        )
    };
    // Flag stages whose model has no price (resolved after the DB lock), and
    // stages whose CLI stopped before reporting usage: the ledger shows them
    // as unpriced / usage not reported and says the budget cannot see them.
    let router = crate::token_engine::catalog();
    let mut priced: std::collections::HashMap<String, bool> = std::collections::HashMap::new();
    let mut stages_json = serde_json::to_value(&stages)?;
    if let Some(arr) = stages_json.as_array_mut() {
        for (v, s) in arr.iter_mut().zip(stages.iter()) {
            // A stage that ran on another model is priced as what ran.
            let model = ran.get(&s.id).unwrap_or(&s.agent_model);
            let ok = *priced
                .entry(model.clone())
                .or_insert_with(|| crate::token_engine::prices_in(router.as_deref(), model).is_some());
            if let Some(obj) = v.as_object_mut() {
                obj.insert("unpricedModel".into(), serde_json::Value::Bool(!ok));
                obj.insert("usageUnreported".into(), serde_json::Value::Bool(unreported.contains(&s.id)));
                obj.insert(
                    "ranModel".into(),
                    ran.get(&s.id).map_or(serde_json::Value::Null, |m| serde_json::Value::String(m.clone())),
                );
                obj.insert("refusedCalls".into(), serde_json::Value::from(refused.get(&s.id).copied().unwrap_or(0)));
                // The checks its last attempt ran and the claims they don't
                // back (#1483); null when it ran none and claimed none.
                let ev = evidence.get(&s.id).and_then(|e| serde_json::from_str::<serde_json::Value>(e).ok());
                obj.insert("evidence".into(), ev.unwrap_or(serde_json::Value::Null));
                // A Claude CLI stage's latest context reading (#895); null
                // before its first message, for Codex/API stages, and (window)
                // for a model the catalog doesn't list.
                let ctx = contexts.get(&s.id);
                obj.insert("contextTokens".into(), ctx.map_or(serde_json::Value::Null, |c| c.0.into()));
                obj.insert("contextWindow".into(), ctx.and_then(|c| c.1).map_or(serde_json::Value::Null, Into::into));
                // Where Claude Code will compact it (#1422); null when that
                // is the window's end.
                let compact = compacts.get(&s.id);
                obj.insert("compactAt".into(), compact.map_or(serde_json::Value::Null, |c| c.0.into()));
                obj.insert("compactCertain".into(), compact.map_or(serde_json::Value::Null, |c| c.1.into()));
            }
        }
    }
    // A First build (#1318): its posture (null once it ended), the
    // decisions it made on its own and its boundary's refusals (each
    // counted once), its latest boundary proof, and, when a stage halted,
    // how many files the project holds.
    let tally = crate::orchestrator::first_build::tally(&journal);
    let halted = first_build && stages.iter().any(|s| s.status == "failed");
    let workspace = run.as_ref().map(|r| r.workspace_id.clone());
    let project_files = match (halted, workspace) {
        (true, Some(ws)) => {
            let path = store.lock().conn_ref_path(&ws)?;
            match path {
                Some(path) => tokio::task::spawn_blocking(move || {
                    crate::orchestrator::first_build::project_files(std::path::Path::new(&path), 10_000)
                })
                .await
                .ok()
                .flatten(),
                None => None,
            }
        }
        _ => None,
    };
    // How many commits a provenance export would name (#1425): the export
    // is offered only on a settled run with at least one.
    // Never fails the view: a read error only hides the export.
    let provenance_subjects = store
        .lock()
        .list_stage_commits(run_id)
        .map(|commits| crate::attestation::subjects(&commits).len())
        .unwrap_or(0);
    Ok(serde_json::json!({
        "run": run,
        "stages": stages_json,
        "sameFiles": crate::orchestrator::parallel::same_files(&store.lock(), run_id)?,
        "provenanceSubjects": provenance_subjects,
        "firstBuild": first_build,
        "posture": posture,
        "byRoutine": by_routine,
        "autoDecisions": tally.auto_decisions,
        "boundaryRefusals": tally.boundary_refusals,
        "boundaryProof": tally.proof,
        "projectFiles": project_files,
        "endsWith": ends_with,
        "earlierLoops": earlier_loops,
    }))
}

#[tauri::command]
pub async fn list_runs(
    state: State<'_, AppState>,
    workspace_id: String,
) -> AppResult<Vec<crate::db::RunRow>> {
    state.db.lock().list_runs(&workspace_id)
}

/// All active (`running`/`paused`) runs across every workspace — drives the
/// global "Runs in progress" tray (incl. background runs in unopened workspaces).
#[tauri::command]
pub async fn list_active_runs(
    state: State<'_, AppState>,
) -> AppResult<Vec<crate::db::RunRow>> {
    state.db.lock().list_active_runs()
}

/// Runs that settled (`completed`/`aborted`) after `since` — by default after
/// the app was last quit (`last_quit_at`, falling back to 24 h ago). Read-only;
/// seeds Mission Control's Settled band with what finished while you were away.
#[tauri::command]
pub async fn list_runs_settled_since(
    state: State<'_, AppState>,
    since: Option<String>,
) -> AppResult<Vec<crate::db::RunRow>> {
    let db = state.db.lock();
    let since = match since {
        Some(s) => s,
        None => db.away_since(chrono::Utc::now())?,
    };
    db.list_runs_settled_since(&since)
}

/// What outside agents handed over through `octopush-mcp` that nobody has
/// begun (#1686), and the hand-offs from Epiku a project receives (#1698):
/// Mission Control's "Waiting to begin". Read-only.
#[tauri::command]
pub async fn list_handoffs(state: State<'_, AppState>) -> AppResult<crate::handoff::Handoffs> {
    let settings = crate::epiku_handoffs::ReaderSettings::load();
    crate::handoff::list_all(&state.db.lock(), &settings)
}

/// Open a hand-off from Epiku in `projectId` (#1698): the workspace is
/// created the way `create_workspace` with a brief does, and the brief
/// waits in its Talk composer, unsent. Nothing is sent, started or approved,
/// and nothing is written to Epiku.
#[tauri::command]
pub async fn open_epiku_handoff(
    state: State<'_, AppState>,
    key: crate::epiku_handoffs::HandoffKey,
    project_id: String,
) -> AppResult<crate::epiku_handoffs::OpenedHandoff> {
    let settings = crate::epiku_handoffs::ReaderSettings::load();
    let (opened, ws) = crate::epiku_handoffs::open(&state.db, &settings, &key, &project_id)?;
    install_claude_hooks_later(state.inner(), ws);
    Ok(opened)
}

/// Dismiss a hand-off from Epiku (#1698): its text is removed from this Mac and only
/// its key stays, so it never lands again. Epiku is not told. True when one
/// waited.
#[tauri::command]
pub async fn dismiss_epiku_handoff(
    state: State<'_, AppState>,
    key: crate::epiku_handoffs::HandoffKey,
) -> AppResult<bool> {
    state.db.lock().dismiss_epiku_handoff(&key)
}

/// The window got focus: read hand-offs from Epiku now (#1698), at most once
/// in `FOCUS_GAP` per Epiku project.
#[tauri::command]
pub fn poke_epiku_handoffs() {
    crate::epiku_handoffs::poke(true);
}

/// The brief an outside agent left on a workspace and its stamp (#1686),
/// read without clearing it: the composer it seeds clears it once the draft
/// holding it is sent or emptied. `None` when there is none. It
/// is never sent from here.
#[tauri::command]
pub async fn get_workspace_handoff(
    state: State<'_, AppState>,
    workspace_id: String,
) -> AppResult<Option<crate::handoff::WorkspaceBrief>> {
    let db = state.db.lock();
    let Some((brief, handoff_at)) = db.workspace_handoff(&workspace_id)? else {
        return Ok(None);
    };
    // An Epiku hand-off opened into it says so (#1698).
    let via = db.workspace_handoff_via(&workspace_id, &handoff_at)?;
    Ok(Some(crate::handoff::WorkspaceBrief { brief, handoff_at, via }))
}

/// Clear the brief stamped `handoffAt` (#1686): the draft holding it was
/// sent or emptied. A newer brief stays. True when one was cleared.
#[tauri::command]
pub async fn clear_workspace_handoff(
    state: State<'_, AppState>,
    workspace_id: String,
    handoff_at: String,
) -> AppResult<bool> {
    state.db.lock().clear_workspace_handoff(&workspace_id, &handoff_at)
}

/// The current entitlement (derived from the signed-in user's Clerk plan). The
/// frontend mirrors this for UX; the meaningful gates live in the Rust core.
#[tauri::command]
pub async fn get_entitlement() -> AppResult<crate::entitlement::Entitlement> {
    Ok(crate::entitlement::Entitlement::current())
}

/// Monthly Direct-run usage for the launcher meter (`{used, limit, remaining}`).
/// `limit == null` when the plan is uncapped (Pro).
#[tauri::command]
pub async fn direct_run_usage(
    state: State<'_, AppState>,
) -> AppResult<crate::entitlement::DirectRunUsage> {
    let ent = crate::entitlement::Entitlement::current();
    let used = state.db.lock().count_started_runs_this_month()?;
    Ok(crate::entitlement::DirectRunUsage {
        used,
        limit: ent.direct_runs_per_month,
        remaining: ent.direct_runs_remaining(used),
    })
}

/// "Has this user ever started a Direct run?" — drives the one-shot "put a
/// crew on it" first-run invite. Durable (app_meta marker OR surviving rows).
#[tauri::command]
pub async fn has_ever_started_run(state: State<'_, AppState>) -> AppResult<bool> {
    state.db.lock().has_ever_started_run()
}

// ─── Routines (scheduled crews — Pro `routines.scheduled`) ─────────────────

/// Compute a routine's next fire from its schedule + the clock, validating the
/// spec. Shared by create/update/enable so the stored `next_due_at` is always
/// consistent with the schedule.
fn routine_next_due(kind: &str, spec: &str) -> AppResult<Option<String>> {
    crate::routines::validate_schedule(kind, spec).map_err(AppError::Other)?;
    Ok(crate::routines::next_due(kind, spec, chrono::Local::now()))
}

/// Full input validation, shared by create and update, and with the MCP server
/// (`routines::validate_input`). Its next due time.
pub(crate) fn validate_routine_input(input: &crate::db::RoutineInput) -> AppResult<Option<String>> {
    crate::routines::validate_input(input).map_err(AppError::Other)
}

/// Preview the next `count` fire times (UTC RFC3339) for a schedule, for the
/// editor's live "next runs" list. Pure/read-only — no entitlement gate, no side
/// effects. An invalid spec yields an empty list (the editor shows its own error).
#[tauri::command]
pub async fn preview_routine_schedule(
    kind: String,
    spec: String,
    count: u32,
) -> AppResult<Vec<String>> {
    Ok(crate::routines::next_n_due(
        &kind,
        &spec,
        chrono::Local::now(),
        count.min(20) as usize,
    ))
}

#[tauri::command]
pub async fn list_routines(state: State<'_, AppState>) -> AppResult<Vec<crate::db::RoutineRow>> {
    state.db.lock().list_routines()
}

#[tauri::command]
pub async fn create_routine(
    state: State<'_, AppState>,
    input: crate::db::RoutineInput,
) -> AppResult<String> {
    require_feature_gate(crate::entitlement::feature::ROUTINES_SCHEDULED)?;
    let next_due = validate_routine_input(&input)?;
    let id = uuid::Uuid::new_v4().to_string();
    // The app creates routines ENABLED (the command is Pro-gated above); the
    // enabled flag is written in the same insert so there's no toggle window.
    state.db.lock().insert_routine(&id, &input, next_due.as_deref(), true)?;
    Ok(id)
}

#[tauri::command]
pub async fn update_routine(
    state: State<'_, AppState>,
    routine_id: String,
    input: crate::db::RoutineInput,
) -> AppResult<()> {
    require_feature_gate(crate::entitlement::feature::ROUTINES_SCHEDULED)?;
    let next_due = validate_routine_input(&input)?;
    state.db.lock().update_routine(&routine_id, &input, next_due.as_deref())
}

#[tauri::command]
pub async fn delete_routine(state: State<'_, AppState>, routine_id: String) -> AppResult<()> {
    // Deletion is ungated — a downgraded user must always be able to remove a
    // routine they can no longer run.
    state.db.lock().delete_routine(&routine_id)
}

#[tauri::command]
pub async fn set_routine_enabled(
    state: State<'_, AppState>,
    routine_id: String,
    enabled: bool,
) -> AppResult<()> {
    // Enabling requires entitlement; disabling never does.
    if enabled {
        require_feature_gate(crate::entitlement::feature::ROUTINES_SCHEDULED)?;
    }
    // Read the routine once (its own lock, released before the write below —
    // parking_lot's mutex is NOT re-entrant, so the receiver-and-argument must
    // never both take the lock in one statement).
    let routine = state
        .db
        .lock()
        .get_routine(&routine_id)?
        .ok_or_else(|| AppError::Other("routine not found".into()))?;
    // Enabling re-seats the schedule from now; disabling preserves the stored
    // next_due (re-enabling from the UI is then instant) — the scheduler
    // ignores disabled rows regardless.
    let next_due = if enabled {
        routine_next_due(&routine.schedule_kind, &routine.schedule_spec)?
    } else {
        routine.next_due_at
    };
    state.db.lock().set_routine_enabled(&routine_id, enabled, next_due.as_deref())
}

/// Fire a routine immediately (the "run now" test affordance), independent of
/// its schedule and its enabled state. Reuses the exact scheduled fire path —
/// same workspace resolution, same guarded launch — so nothing is bypassed but
/// the schedule itself.
#[tauri::command]
pub async fn run_routine_now(
    orch: State<'_, Arc<Orchestrator>>,
    routine_id: String,
) -> AppResult<crate::routines::FireOutcomeView> {
    require_feature_gate(crate::entitlement::feature::ROUTINES_SCHEDULED)?;
    // Run the identical guarded fire path (condition gate included), then hand
    // the frontend the flattened `{ outcome, reason? }` so "Run now" reports
    // exactly what a scheduled fire would do.
    let outcome = Arc::clone(&*orch).run_routine_now(&routine_id).await?;
    Ok(outcome.view())
}

// ─── Cross-machine run history (Pro-real Part B / B1) ──────────────

/// Pro-gate for the sync commands — mirrors the `start_run` concurrency gate so a
/// non-entitled call surfaces the upgrade sheet.
fn require_feature_gate(feature: &str) -> AppResult<()> {
    feature_gate(&crate::entitlement::Entitlement::current(), feature)
}

fn feature_gate(entitlement: &crate::entitlement::Entitlement, feature: &str) -> AppResult<()> {
    if entitlement.has_feature(feature) {
        Ok(())
    } else {
        Err(AppError::UpgradeRequired { feature: feature.into(), used: 0, limit: 0 })
    }
}

/// Gate for a sync pull/fetch: Pro first (so a Free user still gets the
/// upgrade sheet), then the user's opt-in — off ⇒ an error and **no network**.
fn require_sync(kind: crate::sync::SyncKind) -> AppResult<()> {
    require_feature_gate(kind.feature())?;
    if crate::sync::opted_in(kind) {
        Ok(())
    } else {
        Err(crate::sync::sync_off_error(kind))
    }
}

fn require_history_sync() -> AppResult<()> {
    require_sync(crate::sync::SyncKind::History)
}

/// The signed-in user's two cloud-sync opt-ins (both default **off**; both
/// read OFF for anyone but the account that granted them). Local read only.
#[tauri::command]
pub async fn get_sync_prefs() -> AppResult<crate::settings::SyncPrefs> {
    crate::settings::current_sync_prefs()
}

/// The last push attempt per sync kind (time, outcome, count, HTTP status) for
/// the status line under each Settings › Account › Sync toggle. A kind whose
/// opt-in doesn't apply to the signed-in user answers `None`. With library sync
/// on, it also lists the library items still unsent because the sync service
/// refused them (#799), each with its local name; an item no longer in the
/// local library is left out. With history sync on, it also lists the runs and
/// run details the service refused, and the account's run cap (#1603; kept in
/// memory only). A kind that is off answers none of its fields. Local read only.
#[tauri::command]
pub async fn get_sync_status(state: State<'_, AppState>) -> AppResult<crate::sync::SyncStatus> {
    let prefs = crate::settings::current_sync_prefs()?;
    let mut status = sync_status_for(crate::sync::status::snapshot(), &prefs);
    if !status.library_rejected.is_empty() {
        name_library_rejections(&state.db.lock(), &mut status.library_rejected);
    }
    Ok(status)
}

/// What Octopush's sync service holds for the signed-in account (#1633): its
/// runs, how many of them with details, the newest run's own time, the Macs
/// they came from with this one marked (#1940), and its custom pipelines and
/// roles. Settings › Account › Sync reads it when it opens and after a sync,
/// while run-history or library sync is on. `None`
/// (the pane shows nothing) with both off or when signed out, with no request
/// made, on an older service (404), or on any error. Not gated on Pro: an
/// account whose Pro lapsed with a sync still on reads it too.
#[tauri::command]
pub async fn get_sync_summary(state: State<'_, AppState>) -> AppResult<Option<crate::sync::SyncSummary>> {
    Ok(sync_summary(crate::chat_engine::shared_http_client(), &state.db).await)
}

/// [`get_sync_summary`] on the database it is given, so a test can hold the
/// mark on this Mac to the id its runs are sent with.
pub(crate) async fn sync_summary(
    client: &reqwest::Client,
    db: &parking_lot::Mutex<crate::db::Db>,
) -> Option<crate::sync::SyncSummary> {
    let summary = crate::sync::fetch_sync_summary(client).await?;
    // Read, not made: a Mac without an id has sent no run.
    let id = db.lock().meta_get("machine_id").ok().flatten();
    Some(summary.with_this_mac(id.as_deref()))
}

/// What `get_sync_status` answers of a record: a kind that is off answers
/// none of its fields (its last attempt, what was refused, the run cap).
pub(crate) fn sync_status_for(
    mut status: crate::sync::SyncStatus,
    prefs: &crate::settings::SyncPrefs,
) -> crate::sync::SyncStatus {
    if !prefs.history_sync {
        status.clear(crate::sync::SyncKind::History);
    }
    if !prefs.library_sync {
        status.clear(crate::sync::SyncKind::Library);
    }
    status
}

/// Give each unsent library item its local display name (a pipeline's name, a
/// role's label), and drop the ones no longer in the local library.
pub(crate) fn name_library_rejections(
    db: &crate::db::Db,
    rejected: &mut Vec<crate::sync::LibraryRejection>,
) {
    let pipelines = db.list_pipelines().unwrap_or_default();
    rejected.retain_mut(|r| {
        r.name = match r.kind.as_str() {
            "pipeline" => pipelines.iter().find(|p| p.id == r.id && !p.is_builtin).map(|p| p.name.clone()),
            "role" => db
                .get_role(&r.id)
                .ok()
                .flatten()
                .filter(|role| !role.is_builtin)
                .map(|role| role.label),
            _ => None,
        };
        r.name.is_some()
    });
}

/// Turn one cloud sync (`kind`: `"history"` | `"library"`) on or off and return
/// the new pair. The opt-in is bound to the signed-in Clerk user. Turning ON
/// requires the matching Pro feature (the UI disables
/// the toggle for Free; this is the backstop). Turning OFF is always allowed and
/// only stops future uploads/downloads — nothing is deleted server-side. The
/// frontend runs the existing one-shot backfill after a successful turn-on.
#[tauri::command]
pub async fn set_sync_pref(kind: String, enabled: bool) -> AppResult<crate::settings::SyncPrefs> {
    let kind = crate::sync::SyncKind::parse(&kind)
        .ok_or_else(|| AppError::Other(format!("unknown sync kind: {kind}")))?;
    if enabled {
        require_feature_gate(kind.feature())?;
    }
    crate::settings::set_sync_opted_in(kind, enabled)
}

/// Cross-mission Logbook rollups + export are Pro; per-mission is free.
fn require_logbook_reports() -> AppResult<()> {
    require_feature_gate(crate::entitlement::feature::LOGBOOK_REPORTS)
}

/// The local read-only history mirror (instant, no network). The History view
/// paints this first, then refreshes via `history_sync_pull`. **Entitlement-gated
/// on read** (not just on pull): the mirror can hold runs pulled by a *previous*
/// signed-in Pro user, so a signed-out / Free user (e.g. the next person on a
/// shared machine) must not be able to read it — return empty for them. (The
/// mirror is also cleared on sign-out; this is the belt to that suspenders.)
#[tauri::command]
pub async fn history_list(state: State<'_, AppState>) -> AppResult<Vec<crate::sync::SyncRun>> {
    if !crate::entitlement::Entitlement::current()
        .has_feature(crate::entitlement::feature::HISTORY_SYNC)
    {
        return Ok(Vec::new());
    }
    state.db.lock().list_synced_runs()
}

/// Pull the signed-in Pro user's run history from the cloud into the local
/// mirror, and return the mirror. Pro-gated (`history.sync`). A full pull
/// replaces the mirror; an incremental one (#1613, once a full pull has
/// stored its `next_since`) merges the runs pushed since into it by run id.
/// Best-effort refresh: on a network/transient error it falls back to the
/// current local mirror rather than failing (so opening History offline still
/// shows the last-known data). `pull_runs` answers only once it has every
/// page, so the mirror is never written from a partial set: a failed page
/// lands in the fallback (#799), and the stored `next_since` is kept. It is
/// moved on only once the mirror is written ([`crate::sync::commit_run_pull`]).
///
/// With `heal_details` (the launch backfill, after `history_sync_push_all`;
/// never the History sheet's refresh), a successful pull then heals run
/// details (#1624, [`crate::sync::heal_run_details`]): among this Mac's 10
/// newest terminal runs, it re-sends the details the pull says the account
/// lacks, reusing this pull rather than making another. A failed pull heals
/// nothing; the next launch does.
#[tauri::command]
pub async fn history_sync_pull(
    state: State<'_, AppState>,
    heal_details: Option<bool>,
) -> AppResult<Vec<crate::sync::SyncRun>> {
    require_history_sync()?;
    pull_history(crate::chat_engine::shared_http_client(), &state.db, heal_details).await
}

/// [`history_sync_pull`] past its entitlement check, on the database it is
/// given, so a test can hold the command to its gate (#1638): only
/// `heal_details: Some(true)` heals, never a plain pull.
pub(crate) async fn pull_history(
    client: &reqwest::Client,
    db: &parking_lot::Mutex<crate::db::Db>,
    heal_details: Option<bool>,
) -> AppResult<Vec<crate::sync::SyncRun>> {
    // An empty mirror (lost or reset apart from settings.json) has nothing to
    // merge into: a stored `next_since` isn't resumed from.
    let resume = db.lock().has_synced_runs().unwrap_or(false);
    match crate::sync::pull_runs(client, resume).await {
        Ok(pull) => {
            {
                let db = db.lock();
                if pull.incremental {
                    db.merge_synced_runs(&pull.runs)?;
                } else {
                    db.replace_synced_runs(&pull.runs)?;
                }
            }
            crate::sync::commit_run_pull(&pull);
            if heal_details == Some(true) {
                crate::sync::heal_run_details(client, &pull, &DbRunDetails { db, saved: Default::default() }).await;
            }
            if pull.incremental {
                db.lock().list_synced_runs()
            } else {
                Ok(pull.runs)
            }
        }
        Err(_) => db.lock().list_synced_runs(),
    }
}

/// This Mac's runs for the detail heal, read from the local database with
/// one short lock per read and all string work outside: the lock is on the
/// hot path of every live run's journal.
struct DbRunDetails<'a> {
    db: &'a parking_lot::Mutex<crate::db::Db>,
    /// The credentials saved in Octopush, read with the first detail.
    saved: std::sync::OnceLock<crate::sync::SavedCredentials>,
}

impl crate::sync::LocalRunDetails for DbRunDetails<'_> {
    fn detail(&self, run_id: &str) -> Option<crate::sync::TrimmedDetail> {
        let run = self.db.lock().get_run(run_id).ok().flatten()?;
        if !matches!(run.status.as_str(), "completed" | "aborted") {
            return None; // only a terminal run is synced
        }
        let stage_rows = self.db.lock().list_run_stages(&run.id).unwrap_or_default();
        let log = |stage: &str| self.db.lock().list_stage_log(stage).unwrap_or_default();
        let saved = self.saved.get_or_init(crate::sync::saved_credentials);
        Some(crate::sync::build_run_detail(run.id, &stage_rows, log, saved))
    }

    fn newest_terminal(&self, n: usize) -> Vec<String> {
        let limit = u32::try_from(n).unwrap_or(u32::MAX);
        let runs = self.db.lock().list_terminal_runs(limit).unwrap_or_default();
        runs.into_iter().map(|r| r.id).collect()
    }
}

/// One-shot backfill: push this machine's terminal runs (newest first, capped at
/// [`crate::sync::MAX_PUSH`]) so a Pro user's existing history is populated
/// immediately — not only from the next run onward. Runs when the user turns
/// history sync ON (and on launch while it stays on). No-op unless opted in
/// AND Pro; the server
/// upserts by run id so re-running it is idempotent. Returns how many runs the
/// service stored (a run it refused isn't counted, #1603); errors when the
/// metadata push itself failed or was held
/// ([`crate::sync::PushOutcome::Held`]). Run details are healed after the pull
/// that follows (`history_sync_pull` with `heal_details`, #1624), once the pull
/// says which ones the account lacks. After an error the app makes no pull, so
/// a held push puts the details that heal would have looked at on the list of
/// those that wait ([`crate::sync::SyncStatus::history_held_details`]).
#[tauri::command]
pub async fn history_sync_push_all(state: State<'_, AppState>) -> AppResult<usize> {
    if !crate::sync::sync_active(crate::sync::SyncKind::History) {
        return Ok(0);
    }
    push_history(crate::chat_engine::shared_http_client(), &state.db).await
}

/// [`history_sync_push_all`] past its gate, on the database it is given.
pub(crate) async fn push_history(client: &reqwest::Client, db: &parking_lot::Mutex<crate::db::Db>) -> AppResult<usize> {
    let runs = {
        let db = db.lock();
        let machine_id = match db.get_or_create_machine_id() {
            Ok(id) if !id.is_empty() => id,
            _ => return Ok(0), // can't mint an id → skip (empty would mis-attribute)
        };
        let terminal = db.list_terminal_runs(crate::sync::MAX_PUSH as u32)?;
        terminal
            .iter()
            .map(|r| crate::sync::build_run_payload(&db, r, &machine_id))
            .collect::<Vec<_>>()
    };
    // The heal's window, oldest first.
    let newest: Vec<String> = runs.iter().take(crate::sync::DETAIL_HEAL_RECENT).rev().map(|r| r.run_id.clone()).collect();
    // Report a failed metadata push (offline / 5xx / no session) so the first
    // backfill after turning sync on can say so; the launch caller ignores it.
    let pushed = crate::sync::push_runs_report(client, runs).await;
    if pushed.outcome == crate::sync::PushOutcome::Held {
        crate::sync::hold_details(&newest);
        return Err(AppError::Other("A credential you saved couldn't be read, so your runs wait.".into()));
    }
    if pushed.outcome.is_failure() {
        return Err(AppError::Other("Couldn't reach Octopush's sync service".into()));
    }
    Ok(pushed.stored)
}

/// Fetch one synced run's full story — per-stage journals, artifact texts, and
/// diff snapshots — from the cloud, on demand (B2). `None` when the server has
/// no detail for that run (synced before B2, or its detail push failed); the
/// History view says so honestly. Pro-gated (`history.sync`); the local run's
/// detail never goes through here (DIRECT reads the local DB directly).
#[tauri::command]
pub async fn history_run_detail(
    run_id: String,
) -> AppResult<Option<crate::sync::SyncRunDetail>> {
    require_history_sync()?;
    crate::sync::pull_run_detail(crate::chat_engine::shared_http_client(), &run_id).await
}

/// The models among `models` this Mac can't price (`prices_in` is `None`),
/// deduplicated, in first-seen order. The History sheet asks this for synced
/// stages so an unknown or gateway model reads "unpriced", never "$0.00".
#[tauri::command]
pub async fn unpriced_models(models: Vec<String>) -> AppResult<Vec<String>> {
    Ok(unpriced_models_in(crate::token_engine::catalog().as_deref(), &models))
}

pub(crate) fn unpriced_models_in(
    router: Option<&crate::provider_router::ProviderRouter>,
    models: &[String],
) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    models
        .iter()
        .filter(|m| seen.insert(m.as_str()))
        .filter(|m| crate::token_engine::prices_in(router, m).is_none())
        .cloned()
        .collect()
}

/// Push the WHOLE custom library (pipelines + roles) to the cloud — the launch
/// heal for edits made offline or whose fire-and-forget push failed. The server
/// does per-item LWW, so re-pushing is idempotent and never regresses a newer
/// edit from another machine. No-op unless library sync is turned on AND Pro.
/// Returns the count pushed.
#[tauri::command]
pub async fn library_sync_push_all(state: State<'_, AppState>) -> AppResult<usize> {
    if !crate::sync::sync_active(crate::sync::SyncKind::Library) {
        return Ok(0);
    }
    let items: Vec<crate::sync::SyncLibraryItem> = {
        let db = state.db.lock();
        let mut items: Vec<crate::sync::SyncLibraryItem> = db
            .list_custom_pipelines_for_sync()?
            .iter()
            .map(crate::sync::SyncLibraryItem::pipeline)
            .collect();
        items.extend(
            db.list_custom_roles_for_sync()?
                .iter()
                .map(|(role, updated_at)| crate::sync::SyncLibraryItem::role(role, updated_at)),
        );
        items
    };
    let count = items.len();
    if crate::sync::push_library_items(crate::chat_engine::shared_http_client(), items)
        .await
        .is_failure()
    {
        return Err(AppError::Other("Couldn't reach Octopush's sync service".into()));
    }
    Ok(count)
}

/// Pull the user's library and merge it per-item LWW into the local DB —
/// roles FIRST (pipelines reference role keys), then pipelines; tombstones
/// delete locally only when NEWER than the local edit (and tolerantly: an
/// in-use role or unknown id is skipped, never an error). Pro-gated. Returns
/// the number of items applied.
#[tauri::command]
pub async fn library_sync_pull(state: State<'_, AppState>) -> AppResult<usize> {
    require_sync(crate::sync::SyncKind::Library)?;
    let pull = crate::sync::pull_library(crate::chat_engine::shared_http_client()).await?;
    let outcome = apply_pulled_library(&state.db, &pull.items);
    // Only once the items are applied: the next pull asks for what changed
    // after this one (#823). An item skipped for a parse or DB error makes the
    // next pull a full one instead, so it comes back once it can be applied.
    crate::sync::commit_library_pull(&pull, outcome.skipped);
    Ok(outcome.applied)
}

/// What [`apply_pulled_library`] did.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct LibraryApply {
    /// Items written to the local library.
    pub applied: usize,
    /// Items not applied because their data couldn't be read or the local
    /// write failed. Not counted: LWW losses (the local edit is newer), an
    /// envelope/data id mismatch, a builtin id, a role kept because it is in
    /// use — none of those would change on a later pull.
    pub skipped: usize,
}

/// Merge pulled library items into the local DB by per-item LWW (the body of
/// [`library_sync_pull`]). Only the items given are touched: after an
/// incremental pull, an item that isn't among them is unchanged, never
/// deleted — only a tombstone deletes. Returns how many were applied and how
/// many were skipped for a parse or DB error.
pub(crate) fn apply_pulled_library(
    store: &parking_lot::Mutex<crate::db::Db>,
    items: &[crate::sync::SyncLibraryItem],
) -> LibraryApply {
    let mut applied = 0usize;
    let mut skipped = 0usize;

    // Apply order matters (and each step takes its own SHORT lock — this is a
    // launch-time merge, but the mutex is shared with every live surface):
    //   1. role UPSERTS — pipelines validate against roles;
    //   2. pipelines (upserts + tombstones);
    //   3. role TOMBSTONES LAST — so a role referenced by a pipeline pulled in
    //      this very merge counts as in-use and survives its own tombstone.
    for item in items.iter().filter(|i| i.kind == "role" && !i.deleted) {
        let Some(data) = &item.data else {
            skipped += 1; // an edit with no data: unreadable
            continue;
        };
        let Ok(mut role) =
            serde_json::from_value::<crate::orchestrator::roles::RoleDef>(data.clone())
        else {
            skipped += 1; // unparseable → skip, never fatal
            continue;
        };
        if role.key != item.item_id {
            continue; // envelope/data identity mismatch — refuse quietly
        }
        role.is_builtin = false; // the wire never carries builtin authority
        match store.lock().upsert_role_from_sync(&role, &item.updated_at) {
            Ok(true) => applied += 1,
            Ok(false) => {}
            Err(e) => {
                skipped += 1;
                tracing::warn!(role = %role.key, "library pull: role skipped: {e}");
            }
        }
    }

    for item in items.iter().filter(|i| i.kind == "pipeline") {
        if item.deleted {
            let db = store.lock();
            match db.pipeline_sync_state(&item.item_id) {
                Ok(Some((local, false))) if local.as_str() < item.updated_at.as_str() => {
                    if db.delete_pipeline(&item.item_id).is_ok() {
                        applied += 1;
                    } else {
                        skipped += 1;
                    }
                }
                Err(_) => skipped += 1,
                _ => {}
            }
            continue;
        }
        let Some(data) = &item.data else {
            skipped += 1;
            continue;
        };
        let Ok(sp) = serde_json::from_value::<crate::sync::SyncPipeline>(data.clone()) else {
            skipped += 1;
            continue;
        };
        if sp.id != item.item_id {
            continue; // envelope/data mismatch — refuse quietly
        }
        match store.lock().upsert_pipeline_from_sync(&sp) {
            Ok(true) => applied += 1,
            Ok(false) => {}
            Err(e) => {
                skipped += 1;
                tracing::warn!(pipeline = %sp.id, "library pull: pipeline skipped: {e}");
            }
        }
    }

    for item in items.iter().filter(|i| i.kind == "role" && i.deleted) {
        let db = store.lock();
        match db.role_sync_state(&item.item_id) {
            Ok(Some((local, false))) if local.as_str() < item.updated_at.as_str() => {
                if db.role_in_use(&item.item_id).unwrap_or(true) {
                    // Still referenced here: KEEPING it is a genuine local
                    // decision — bump its stamp so the next push beats the
                    // tombstone and the keep propagates (revives cloud-side).
                    let _ = db.touch_role(&item.item_id);
                    continue;
                }
                if db.delete_role(&item.item_id).is_ok() {
                    applied += 1;
                } else {
                    skipped += 1;
                }
            }
            Err(_) => skipped += 1,
            _ => {}
        }
    }
    LibraryApply { applied, skipped }
}

// ─── Accounts (P1) ─────────────────────────────────────────────
/// Run the interactive Clerk sign-in: opens the system browser, captures the
/// loopback redirect, exchanges the code (PKCE, no secret), and stores the
/// session in the OS keychain. Returns the resulting auth status.
#[tauri::command]
pub async fn auth_begin_sign_in() -> AppResult<crate::auth::AuthStatus> {
    let status = crate::auth::begin_sign_in().await?;
    // Fetch this user's signed entitlement token in the background (no-op
    // while no entitlement public key is compiled in).
    crate::entitlement_token::spawn_refresh();
    Ok(status)
}

/// Clear the stored session (sign out locally). Also drops the local run-history
/// mirror — it may hold history pulled by this user from their OTHER machines, so
/// it must not linger for whoever uses this machine next (privacy on shared
/// machines). Best-effort: a mirror-clear failure never blocks the sign-out.
#[tauri::command]
pub async fn auth_sign_out(state: State<'_, AppState>) -> AppResult<()> {
    crate::auth::sign_out()?;
    // The sync opt-ins belong to the account that granted them — forget them
    // so whoever signs in next starts with sync OFF.
    let _ = crate::settings::clear_sync_opt_ins();
    let _ = state.db.lock().clear_synced_runs();
    Ok(())
}

/// Abort an in-flight interactive sign-in (the loopback returns ~immediately).
#[tauri::command]
pub async fn auth_cancel_sign_in() -> AppResult<()> {
    crate::auth::cancel_sign_in();
    Ok(())
}

/// Current sign-in status (signed in + identity, or signed out). Refreshes the
/// token silently if it has expired.
#[tauri::command]
pub async fn auth_status() -> AppResult<crate::auth::AuthStatus> {
    Ok(crate::auth::status().await)
}

/// Re-fetch identity from Clerk (incl. the plan in public_metadata), refreshing
/// the token if needed. Used to pick up a plan change after the user subscribes.
#[tauri::command]
pub async fn auth_refresh() -> AppResult<crate::auth::AuthStatus> {
    let status = crate::auth::refresh_identity().await?;
    // The post-checkout poll (`awaitPro.ts`) calls this every few seconds. Once
    // the webhook lands, Clerk's plan moves but the signed token still holds
    // the old one; fetch a new token then, so the poll sees Pro without a
    // focus change or a relaunch. No-op while no key is compiled in.
    use crate::entitlement::Entitlement;
    if crate::entitlement_token::token_lags_session(
        crate::entitlement_token::compiled_key().is_some(),
        Entitlement::for_plan(crate::auth::current_plan().as_deref()).plan,
        Entitlement::current().plan,
    ) {
        let _ = crate::entitlement_token::refresh().await;
    }
    Ok(status)
}

/// Force a token refresh and return the current plan. Called right after the user
/// returns from checkout so a freshly-minted access token reflects the new plan —
/// lets Pro appear without a manual sign-out / sign-in.
///
/// Also re-fetches the signed entitlement token (awaited, so the plan is right
/// by the time the frontend re-reads the entitlement) and then returns the
/// token-derived plan. No-op while no entitlement public key is compiled in;
/// a failure keeps the cached token.
#[tauri::command]
pub async fn auth_sync_plan() -> AppResult<Option<String>> {
    let plan = crate::auth::sync_plan().await?;
    if crate::entitlement_token::compiled_key().is_none() {
        return Ok(plan);
    }
    // With a key compiled in, report the plan the gates will actually use, so
    // the frontend never shows Pro while the token still says Free.
    let _ = crate::entitlement_token::refresh().await;
    use crate::entitlement::{Entitlement, Plan};
    Ok(Some(match Entitlement::current().plan {
        Plan::Pro => "pro".to_string(),
        _ => "free".to_string(),
    }))
}

/// URL of Clerk's hosted account portal (sign-up / profile / MFA). The frontend
/// opens it in the browser via `open_file_in_system`.
#[tauri::command]
pub async fn auth_account_portal_url() -> AppResult<String> {
    Ok(crate::auth::account_portal_url())
}

/// Dodo checkout link for the signed-in user to subscribe to Pro. Opened in the
/// browser; carries the user's email + Clerk id so the webhook maps it back.
#[tauri::command]
pub async fn billing_checkout_url() -> AppResult<String> {
    crate::billing::checkout_url_for_current_user()
}

#[tauri::command]
pub async fn resolve_checkpoint(
    orch: State<'_, Arc<Orchestrator>>,
    run_id: String,
    action: String,
    feedback: Option<String>,
    model_override: Option<String>,
    max_turns_override: Option<i64>,
    stage_id: Option<String>,
) -> AppResult<()> {
    let action = match action.as_str() {
        "approve" => CheckpointAction::Approve,
        "edit" => CheckpointAction::Edit,
        "abort" => CheckpointAction::Abort,
        "reject" => CheckpointAction::Reject { feedback, model_override, max_turns_override },
        "resume" => CheckpointAction::Resume { max_turns_override },
        "drop_call" => CheckpointAction::DropDeferredCall { max_turns_override },
        "continue_on_account" => CheckpointAction::ContinueOnThisAccount { max_turns_override },
        "start_fresh" => CheckpointAction::StartFresh { max_turns_override },
        "send_back" => CheckpointAction::SendBack { feedback },
        "discard" => CheckpointAction::Discard,
        other => return Err(crate::error::AppError::Other(format!("unknown action: {other}"))),
    };
    // A run an expired Claude sign-in parked resumes only once Readiness's
    // sign-in check doesn't fail (#1501): a resume while still signed out
    // would stop again at once. A check that can't tell lets it go.
    if matches!(action, CheckpointAction::Resume { .. }) && orch.run_holds_sign_in_stop(&run_id) {
        let db = Arc::clone(orch.db());
        let ok = tokio::task::spawn_blocking(move || crate::claude_login::recheck(&db))
            .await
            .unwrap_or(None);
        if ok == Some(false) {
            return Err(crate::error::AppError::Other(
                crate::orchestrator::sign_in::STILL_SIGNED_OUT.into(),
            ));
        }
    }
    // `stage_id` names the stage the director decided on (the Direct canvas
    // passes the one its decision bar shows), so a run holding several
    // stages never resolves a different one. A named stage that was already
    // decided is refused ("This stage was already decided — refresh…"), never
    // redirected to another; `None` = the single-parked rule.
    dispatch_checkpoint(&orch, run_id, stage_id, action)
}

/// Resolve a checkpoint decision and resume the drive, choosing the detached
/// (Pro) or in-process path. Shared by `resolve_checkpoint` and
/// `answer_blocker` so the escape valve reuses the exact resume substrate.
/// `stage_id` scopes which parked/failed stage the action targets — the escape
/// valve passes its validated id, the checkpoint path the stage its caller
/// named (or `None`).
fn dispatch_checkpoint(
    orch: &Arc<Orchestrator>,
    run_id: String,
    stage_id: Option<String>,
    action: CheckpointAction,
) -> AppResult<()> {
    // A decision on a stage that was decided elsewhere meanwhile is refused
    // here, synchronously, so the caller sees it (and refreshes) on both paths.
    // A decision on a run that has ended (aborted from another surface, say)
    // is refused the same way, before anything changes.
    orch.check_run_open(&run_id, &action)?;
    orch.check_named_stage(&run_id, stage_id.as_deref(), &action)?;
    orch.check_stages_at_work(&run_id, stage_id.as_deref(), &action)?;
    // The director acted: a fresh allowance of automatic plan resumes.
    orch.db().lock().reset_plan_resume_count(&run_id)?;
    // Pro (`runs.detached`): apply the decision's mutations here — they're
    // synchronous and cheap — then hand the re-drive to a detached worker.
    // Guard rejections ("run is already executing") surface immediately
    // instead of via run://error, which is strictly better feedback.
    if crate::entitlement::Entitlement::current()
        .has_feature(crate::entitlement::feature::RUNS_DETACHED)
    {
        if let Some(budget_override) =
            orch.resolve_checkpoint_apply_only(&run_id, stage_id.as_deref(), action)?
        {
            if let Err(e) = orch.spawn_detached_segment(&run_id, budget_override) {
                tracing::warn!(run_id = %run_id, error = %e, "detached spawn failed — driving in-process");
                Arc::clone(orch).spawn_drive(run_id, budget_override);
            }
        }
        return Ok(());
    }
    // Drive in the background; the frontend reacts to run:// events.
    Arc::clone(orch).spawn_resolve_checkpoint(run_id, stage_id, action);
    Ok(())
}

/// Answer a stage that parked itself via the `ask_director` escape valve. The
/// `answers` are positional — one per question the stage asked (a missing or
/// empty entry falls back to that question's recommended default; extras are
/// ignored, so the frontend's "Accept all defaults" just sends the defaults).
/// The decisions become the stage's re-run feedback and the stage re-runs with
/// them injected — reusing the checkpoint resume substrate wholesale.
/// `source` names the surface that answered (`"mission_control"`) for the
/// journal; absent = the Direct answer form.
#[tauri::command]
pub async fn answer_blocker(
    state: State<'_, AppState>,
    orch: State<'_, Arc<Orchestrator>>,
    run_id: String,
    stage_id: String,
    answers: Vec<String>,
    source: Option<String>,
) -> AppResult<()> {
    // `stage_id` scopes the answer to the intended block (defensive: only one
    // stage is ever awaiting a decision at a time, but the frontend passes it
    // and a stale click must not answer a different stage). Reject clearly if
    // the stage is not actually blocked awaiting the director.
    let is_blocked = state.db.lock().list_run_stages(&run_id)?.into_iter().any(|s| {
        s.id == stage_id && s.status == "awaiting_checkpoint" && s.blocked_questions.is_some()
    });
    if !is_blocked {
        return Err(crate::error::AppError::Other(
            "this stage is not awaiting a director decision".into(),
        ));
    }
    // Thread the validated `stage_id` through so the resolution acts on exactly
    // the stage we just checked, not merely "the parked stage".
    dispatch_checkpoint(&orch, run_id, Some(stage_id), CheckpointAction::AnswerBlocker { answers, source })
}

/// Turn off the automatic resume of a run parked by a Claude plan limit: it
/// stays parked and waits for a manual Resume (#731). "Resume now" is the
/// ordinary `resolve_checkpoint("resume")`.
#[tauri::command]
pub async fn cancel_plan_resume(orch: State<'_, Arc<Orchestrator>>, run_id: String) -> AppResult<()> {
    orch.cancel_plan_resume(&run_id)
}

/// Settings › General: "Resume after a plan limit", the default of every
/// crew that hasn't chosen (#831). On unless turned off.
#[tauri::command]
pub async fn plan_auto_resume_default(state: State<'_, AppState>) -> AppResult<bool> {
    state.db.lock().plan_auto_resume_default()
}

#[tauri::command]
pub async fn set_plan_auto_resume_default(state: State<'_, AppState>, on: bool) -> AppResult<()> {
    state.db.lock().set_plan_auto_resume_default(on)
}

/// Direct launcher: "Resume after a plan limit" for one crew (#831); `None`
/// follows the default again. Read when a plan limit parks one of its runs,
/// by the app and a detached worker alike.
#[tauri::command]
pub async fn set_pipeline_plan_auto_resume(state: State<'_, AppState>, pipeline_id: String, on: Option<bool>) -> AppResult<()> {
    state.db.lock().set_pipeline_plan_auto_resume(&pipeline_id, on)
}

#[tauri::command]
pub async fn abort_run(
    orch: State<'_, Arc<Orchestrator>>,
    run_id: String,
) -> AppResult<()> {
    Arc::clone(&*orch).abort_run(&run_id).await
}

/// Stop the run's in-flight stage without aborting the run: the stage halts
/// and lands in the normal failed/decision-strip recovery flow, and the run
/// starts nothing more until the person decides (`Orchestrator::stop_run`).
#[tauri::command]
pub async fn stop_stage(orch: State<'_, Arc<Orchestrator>>, run_id: String) -> AppResult<()> {
    orch.stop_run(&run_id).await
}

/// Ask a running run to pause at its next stage boundary. The next pending stage
/// is parked awaiting the director; approving it resumes the run. Safe no-op if
/// the run isn't currently driving.
#[tauri::command]
pub async fn request_run_pause(
    state: State<'_, AppState>,
    orch: State<'_, Arc<Orchestrator>>,
    run_id: String,
) -> AppResult<()> {
    orch.request_pause(&run_id);
    // Detached: mirror the request cross-process, and remember it was the
    // director's own hand so the bridge's checkpoint stays silent (reason
    // "director", exactly like the in-process pause_for_director).
    if state.db.lock().worker_lease_fresh(&run_id)? {
        state.db.lock().set_pause_requested(&run_id, true)?;
        orch.note_director_pause(&run_id);
    }
    Ok(())
}

/// Hot-edit a pending, not-yet-started run stage: gate, instructions, model,
/// max turns, and (for a looping review stage) loop mode. `None` for any
/// field leaves it unchanged. Only the run's own `run_stages` row is written
/// — the pipeline template is never touched. Rejects synchronously (a clear
/// English error) if the run has finished or the stage has already started.
#[tauri::command]
pub async fn update_run_stage(
    state: State<'_, AppState>,
    run_id: String,
    stage_id: String,
    checkpoint: Option<bool>,
    instructions: Option<String>,
    agent_model: Option<String>,
    max_iterations: Option<i64>,
    loop_mode: Option<String>,
) -> AppResult<()> {
    // A model that runs on Codex in a Routine's run that ships nothing (#1275).
    crate::orchestrator::launch::refuse_edit_in_ship_nothing(&state.db, &run_id, &stage_id, agent_model.as_deref())?;
    // A First build keeps its last gate (#1318).
    if checkpoint == Some(false) {
        crate::orchestrator::first_build::refuse_ungating(&state.db, &run_id, &stage_id)?;
    }
    state.db.lock().update_run_stage(
        &run_id,
        &stage_id,
        checkpoint,
        instructions.as_deref(),
        agent_model.as_deref(),
        max_iterations,
        loop_mode.as_deref(),
    )
}

/// Re-run a finished (done/failed) stage and everything downstream of it, in
/// place: same pipeline row, same run. Validates + resets synchronously (a
/// guard rejection — e.g. the stage hasn't finished, or the run is currently
/// driving — surfaces immediately), then resumes the drive in the background;
/// the frontend follows progress via the existing `run://` events.
///
/// The optional patch fields let the director re-run *after changes* — the
/// edit is validated before anything resets and applied before the drive
/// resumes, atomically under the run's exclusion claim.
#[tauri::command]
pub async fn rerun_from_stage(
    orch: State<'_, Arc<Orchestrator>>,
    run_id: String,
    stage_id: String,
    checkpoint: Option<bool>,
    instructions: Option<String>,
    agent_model: Option<String>,
    max_iterations: Option<i64>,
    loop_mode: Option<String>,
) -> AppResult<()> {
    // An all-None patch is a plain "re-run as-is": validation passes
    // vacuously and the applier is a per-field no-op, so no emptiness
    // special-case is needed.
    let patch = crate::orchestrator::types::StageRerunPatch {
        checkpoint,
        instructions,
        agent_model,
        max_iterations,
        loop_mode,
    };
    orch.prepare_rerun(&run_id, &stage_id, Some(&patch))?;
    // Pro (`runs.detached`): the reset is done — hand the resumed drive to a
    // detached worker. The in-process claim `prepare_rerun` kept is released
    // first; the worker's lease takes over as the cross-process claim.
    if crate::entitlement::Entitlement::current()
        .has_feature(crate::entitlement::feature::RUNS_DETACHED)
    {
        orch.release_active(&run_id);
        if let Err(e) = orch.spawn_detached_segment(&run_id, false) {
            tracing::warn!(run_id = %run_id, error = %e, "detached spawn failed — driving in-process");
            Arc::clone(&*orch).spawn_drive(run_id, false);
        }
        return Ok(());
    }
    Arc::clone(&*orch).resume_claimed_drive(run_id);
    Ok(())
}

/// The persisted live journal for a stage, oldest first. Rows that fail to
/// parse (shouldn't happen — we wrote them) are skipped rather than erroring.
#[tauri::command]
pub async fn get_stage_log(
    state: State<'_, AppState>,
    stage_id: String,
) -> AppResult<Vec<serde_json::Value>> {
    let rows = state.db.lock().list_stage_log(&stage_id)?;
    Ok(rows
        .iter()
        .filter_map(|r| serde_json::from_str(r).ok())
        .collect())
}

/// Persisted live journal of one TALK sub-agent (`Agent` tool call), oldest
/// first — the crew card rehydrates from this after a reload.
#[tauri::command]
pub async fn get_chat_agent_log(
    state: State<'_, AppState>,
    call_id: String,
) -> AppResult<Vec<serde_json::Value>> {
    let rows = state.db.lock().list_chat_agent_log(&call_id)?;
    Ok(rows
        .iter()
        .filter_map(|r| serde_json::from_str(r).ok())
        .collect())
}

/// Archived attempts for a stage (snapshots taken before loop-back / reject
/// resets), oldest first.
#[tauri::command]
pub async fn list_stage_iterations(
    state: State<'_, AppState>,
    stage_id: String,
) -> AppResult<Vec<crate::db::StageIterationRow>> {
    state.db.lock().list_stage_iterations(&stage_id)
}

#[tauri::command]
pub async fn estimate_run_cost(
    state: State<'_, AppState>,
    pipeline_id: String,
    stage_overrides: Option<Vec<(i64, String)>>,
    stage_substrates: Option<Vec<(i64, String)>>,
) -> AppResult<serde_json::Value> {
    let overrides = stage_overrides.unwrap_or_default();
    // The substrates a connection's lineup runs (#1319), so the estimate
    // prices what will run; one that isn't `api` | `cli` is ignored here
    // (`create_run` refuses it).
    let substrates = stage_substrates.unwrap_or_default();
    // An organization's lock or cap on Claude Code's effort (#1502): a
    // Claude Code stage's history is read at the level it will really run at.
    let managed_effort = tokio::task::spawn_blocking(crate::agent_adapter::read_managed_effort)
        .await
        .unwrap_or_default();
    let cli_version = crate::agent_adapter::claude_cli_version_cached().and_then(|v| v.version);
    // Gather each stage's model, this Mac's token history for its
    // (role, effort) and the role's prior under the DB lock, then price
    // them without it.
    let plan: Vec<crate::orchestrator::cost::StagePlan> = {
        let db = state.db.lock();
        let stages = db.get_pipeline_stages(&pipeline_id)?;
        let mut plan = Vec::with_capacity(stages.len());
        for s in &stages {
            // The cold-start prior comes from the role's definition in the DB;
            // fall back to (4000, 1000) when the role is absent (custom/deleted roles).
            let (tok_in, tok_out) = db
                .get_role(&s.role)?
                .map(|r| (r.token_est_in.max(0) as u64, r.token_est_out.max(0) as u64))
                .unwrap_or((
                    crate::crew::DEFAULT_TOKEN_EST_IN as u64,
                    crate::crew::DEFAULT_TOKEN_EST_OUT as u64,
                ));
            let model = overrides
                .iter()
                .find(|(pos, _)| *pos == s.position)
                .map(|(_, m)| m.clone())
                .unwrap_or_else(|| s.agent_model.clone());
            let substrate = substrates
                .iter()
                .find(|(pos, v)| *pos == s.position && crate::orchestrator::AgentSubstrate::from_db(v).is_some())
                .map_or(s.substrate.as_str(), |(_, v)| v.as_str());
            // Effort keys the history only where it reaches the agent (API, or
            // a CLI stage: Claude Code's `--effort`, Codex's `-c` override).
            let effort = crate::orchestrator::managed_stage_effort(substrate, &model, s.effort, &managed_effort, cli_version.as_deref())
                .filter(|_| crate::orchestrator::cli_runner::effort_applies(substrate, &model))
                .map(|e| e.as_str().to_string());
            let samples = db.stage_token_samples(
                &s.role,
                effort.as_deref(),
                crate::orchestrator::cost::MAX_HISTORY_SAMPLES,
            )?;
            plan.push(crate::orchestrator::cost::StagePlan {
                position: s.position,
                role: s.role.clone(),
                effort,
                model,
                samples,
                prior: crate::orchestrator::cost::TokenSample { input: tok_in, output: tok_out, ..Default::default() },
            });
        }
        plan
    };
    let router = crate::token_engine::catalog();
    let price = |m: &str| crate::token_engine::prices_in(router.as_deref(), m);
    let reference = crate::orchestrator::cost::pick_reference_model().and_then(|m| price(&m));
    let est = crate::orchestrator::cost::estimate_run(&plan, &price, reference);
    Ok(serde_json::to_value(est)?)
}

/// The crew report card (#983): each stage's first-pass, loop-back,
/// escalation and halt rates and median cost over this Mac's latest runs of
/// the pipeline, and the right-sizing suggestions they support. Read-only
/// and local; applying a suggestion is a separate, confirmed pipeline save.
#[tauri::command]
pub async fn get_crew_report(
    state: State<'_, AppState>,
    pipeline_id: String,
) -> AppResult<crate::orchestrator::crew_report::CrewReport> {
    use crate::orchestrator::crew_report::{build_report, next_lighter_tier, CurrentStage};
    let (current, samples) = {
        let db = state.db.lock();
        let current: Vec<CurrentStage> = db
            .get_pipeline_stages(&pipeline_id)?
            .into_iter()
            .map(|s| CurrentStage {
                position: s.position,
                role: s.role,
                agent_model: s.agent_model,
                escalate_model: s.escalate_model.filter(|m| !m.trim().is_empty()),
            })
            .collect();
        (current, db.stage_outcomes(&pipeline_id)?)
    };
    let router = crate::token_engine::catalog();
    let price = |m: &str| crate::token_engine::prices_in(router.as_deref(), m);
    let lighter = |m: &str| router.as_deref().and_then(|r| next_lighter_tier(r, m));
    let label = |m: &str| {
        router
            .as_deref()
            .and_then(|r| r.find_model(m).map(|(_, mi)| mi.display_name.clone()))
            .filter(|n| !n.trim().is_empty())
            .map(|n| n.trim_start_matches("Claude ").to_string())
            .unwrap_or_else(|| m.to_string())
    };
    Ok(build_report(&current, &samples, &price, &lighter, &label))
}

// ─── File operations ──────────────────────────────────────────────

#[tauri::command]
pub async fn open_file_in_system(path: String) -> AppResult<()> {
    let path = expand_tilde(&path);
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&path)
            .spawn()
            .map_err(|e| AppError::Other(format!("Failed to open: {e}")))?;
    }
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(&path)
            .spawn()
            .map_err(|e| AppError::Other(format!("Failed to open: {e}")))?;
    }
    Ok(())
}

#[tauri::command]
pub async fn reveal_in_finder(path: String) -> AppResult<()> {
    let path = expand_tilde(&path);
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("-R")
            .arg(&path)
            .spawn()
            .map_err(|e| AppError::Other(format!("Failed to reveal: {e}")))?;
    }
    #[cfg(target_os = "windows")]
    {
        // `/select,` needs a plain path (no `\\?\` prefix) and one argument.
        std::process::Command::new("explorer")
            .arg(format!("/select,{}", path.replace('/', "\\")))
            .spawn()
            .map_err(|e| AppError::Other(format!("Failed to reveal: {e}")))?;
    }
    #[cfg(target_os = "linux")]
    {
        // No portable "select this file" on Linux: open the containing folder.
        let p = std::path::Path::new(&path);
        let dir = if p.is_dir() { p } else { p.parent().unwrap_or(p) };
        std::process::Command::new("xdg-open")
            .arg(dir)
            .spawn()
            .map_err(|e| AppError::Other(format!("Failed to reveal: {e}")))?;
    }
    Ok(())
}

// ─── Editor detection + open in editor/terminal ───────────────────

/// One detected editor available on the user's PATH.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorChoice {
    pub id: String,
    pub name: String,
    pub command: String,
}

/// An editor we know how to launch.
struct KnownEditor {
    id: &'static str,
    name: &'static str,
    /// Its CLI binary, looked for on PATH.
    bin: &'static str,
    /// (app bundle, display name) to look in, in order, when `bin` isn't on
    /// PATH or links to nothing. The CLI sits at `Contents/Resources/app/bin/<bin>`.
    bundles: &'static [(&'static str, &'static str)],
}

const KNOWN_EDITORS: &[KnownEditor] = &[
    KnownEditor { id: "vscode", name: "VS Code", bin: "code", bundles: &[] },
    // Cursor became Grok Build (Nov 30, 2026); its update renames the app,
    // which leaves the `cursor` link on PATH pointing at nothing (#1993).
    KnownEditor {
        id: "cursor",
        name: "Cursor",
        bin: "cursor",
        bundles: &[("Grok Build.app", "Grok Build"), ("Cursor.app", "Cursor")],
    },
    KnownEditor { id: "zed", name: "Zed", bin: "zed", bundles: &[] },
    KnownEditor { id: "sublime", name: "Sublime Text", bin: "subl", bundles: &[] },
    KnownEditor { id: "intellij", name: "IntelliJ IDEA", bin: "idea", bundles: &[] },
];

/// The first file named `bin` in `path_var`'s directories. A link to nothing
/// doesn't count: `is_file` follows links, so a dangling one is skipped.
fn find_on_path(bin: &str, path_var: Option<&std::ffi::OsStr>) -> Option<std::path::PathBuf> {
    for dir in std::env::split_paths(path_var?) {
        let candidate = dir.join(bin);
        if candidate.is_file() {
            return Some(candidate);
        }
        #[cfg(target_os = "windows")]
        for ext in ["exe", "cmd", "bat"] {
            let candidate = dir.join(format!("{bin}.{ext}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// True if `bin` is an executable found on PATH.
pub(crate) fn binary_on_path(bin: &str) -> bool {
    find_on_path(bin, std::env::var_os("PATH").as_deref()).is_some()
}

/// The Applications folders an editor's app bundle may sit in: the system's,
/// then the user's.
fn editor_app_dirs() -> Vec<std::path::PathBuf> {
    let mut out = vec![std::path::PathBuf::from("/Applications")];
    if let Some(home) = dirs::home_dir() {
        out.push(home.join("Applications"));
    }
    out
}

/// Where `editor`'s CLI is, and the name to show for it: on PATH first, else
/// inside one of its app bundles in `app_dirs`. The name follows the bundle
/// the CLI belongs to, so a `cursor` link into Grok Build reads "Grok Build".
fn locate_editor(
    editor: &KnownEditor,
    path_var: Option<&std::ffi::OsStr>,
    app_dirs: &[std::path::PathBuf],
) -> Option<(String, std::path::PathBuf)> {
    if let Some(found) = find_on_path(editor.bin, path_var) {
        let real = std::fs::canonicalize(&found).unwrap_or_else(|_| found.clone());
        let name = editor
            .bundles
            .iter()
            .find(|(bundle, _)| real.components().any(|c| c.as_os_str() == *bundle))
            .map_or(editor.name, |(_, name)| *name);
        return Some((name.to_string(), found));
    }
    for (bundle, name) in editor.bundles {
        for dir in app_dirs {
            let cli = dir
                .join(bundle)
                .join("Contents/Resources/app/bin")
                .join(editor.bin);
            if cli.is_file() {
                return Some((name.to_string(), cli));
            }
        }
    }
    None
}

/// The editors found with this PATH and these Applications folders.
pub(crate) fn detect_editors_in(
    path_var: Option<&std::ffi::OsStr>,
    app_dirs: &[std::path::PathBuf],
) -> Vec<EditorChoice> {
    KNOWN_EDITORS
        .iter()
        .filter_map(|e| {
            let (name, program) = locate_editor(e, path_var, app_dirs)?;
            // On PATH the command stays the bare binary, as the user would type it.
            let command = if find_on_path(e.bin, path_var).is_some() {
                e.bin.to_string()
            } else {
                program.to_string_lossy().into_owned()
            };
            Some(EditorChoice { id: e.id.to_string(), name, command })
        })
        .collect()
}

/// The program to run for a configured editor command's first word: a known
/// editor's bare binary resolves through `locate_editor` (so a saved `cursor`
/// still opens after the app was renamed); anything else runs as written.
pub(crate) fn resolve_editor_program(
    program: &str,
    path_var: Option<&std::ffi::OsStr>,
    app_dirs: &[std::path::PathBuf],
) -> std::path::PathBuf {
    KNOWN_EDITORS
        .iter()
        .find(|e| e.bin == program)
        .and_then(|e| locate_editor(e, path_var, app_dirs))
        .map_or_else(|| std::path::PathBuf::from(program), |(_, p)| p)
}

/// The error shown when an editor command couldn't start: it names the command.
pub(crate) fn editor_spawn_error(program: &str, e: &std::io::Error) -> String {
    if e.kind() == std::io::ErrorKind::NotFound {
        format!(
            "Couldn't open the editor: `{program}` wasn't found. It isn't on PATH, \
             or it links to an app that was moved or renamed."
        )
    } else {
        format!("Couldn't open the editor: `{program}` didn't start ({e}).")
    }
}

/// Split an editor command string into (program, args). Returns None if empty.
pub(crate) fn split_editor_command(cmd: &str) -> Option<(String, Vec<String>)> {
    let mut parts = cmd.split_whitespace();
    let program = parts.next()?.to_string();
    let args = parts.map(|s| s.to_string()).collect();
    Some((program, args))
}

/// Resolve which editor to run, as (program, args): the configured override,
/// else the first autodetected editor.
fn resolve_editor() -> Option<(std::path::PathBuf, Vec<String>)> {
    let path_var = std::env::var_os("PATH");
    let app_dirs = editor_app_dirs();
    if let Ok(settings) = crate::settings::load_settings() {
        if let Some((program, args)) = settings
            .editor_command
            .as_deref()
            .and_then(split_editor_command)
        {
            let program = resolve_editor_program(&program, path_var.as_deref(), &app_dirs);
            return Some((program, args));
        }
    }
    KNOWN_EDITORS
        .iter()
        .find_map(|e| locate_editor(e, path_var.as_deref(), &app_dirs))
        .map(|(_, program)| (program, Vec::new()))
}

#[tauri::command]
pub async fn detect_editors() -> AppResult<Vec<EditorChoice>> {
    Ok(detect_editors_in(
        std::env::var_os("PATH").as_deref(),
        &editor_app_dirs(),
    ))
}

#[tauri::command]
pub async fn open_in_editor(path: String) -> AppResult<()> {
    let path = expand_tilde(&path);
    if let Some((program, args)) = resolve_editor() {
        let shown = program.display().to_string();
        let mut child = std::process::Command::new(&program)
            .args(&args)
            .arg(&path)
            .spawn()
            .map_err(|e| AppError::Other(editor_spawn_error(&shown, &e)))?;
        // An editor CLI hands the path to its app and exits. One that fails
        // straight away (its app gone) is reported, not swallowed.
        for _ in 0..15 {
            match child.try_wait() {
                Ok(Some(status)) if !status.success() => {
                    return Err(AppError::Other(format!(
                        "Couldn't open the editor: `{shown}` failed ({status})."
                    )));
                }
                Ok(Some(_)) | Err(_) => return Ok(()),
                Ok(None) => tokio::time::sleep(std::time::Duration::from_millis(100)).await,
            }
        }
        return Ok(());
    }
    // No editor configured or detected — fall back to the OS default.
    open_file_in_system(path).await
}

#[tauri::command]
pub async fn open_in_terminal(path: String) -> AppResult<()> {
    let path = expand_tilde(&path);
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("-a")
            .arg("Terminal")
            .arg(&path)
            .spawn()
            .map_err(|e| AppError::Other(format!("Failed to open terminal: {e}")))?;
    }
    #[cfg(target_os = "linux")]
    {
        let mut candidates: Vec<String> = Vec::new();
        if let Ok(t) = std::env::var("TERMINAL") {
            if !t.is_empty() {
                candidates.push(t);
            }
        }
        for t in ["x-terminal-emulator", "gnome-terminal", "konsole", "xterm"] {
            candidates.push(t.to_string());
        }
        let mut spawned = false;
        for t in candidates {
            if std::process::Command::new(&t)
                .current_dir(&path)
                .spawn()
                .is_ok()
            {
                spawned = true;
                break;
            }
        }
        if !spawned {
            return Err(AppError::Other("No terminal emulator found".into()));
        }
    }
    Ok(())
}

// ─── PTY daemon commands ──────────────────────────────────────────

/// Describes a single PTY session known to the daemon.
///
/// Used by the frontend on startup to reconcile DB-persisted terminal records
/// with live daemon state: records whose id appears here as `running: true`
/// can be reattached; others are shown as Stopped.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PtySession {
    pub id: String,
    pub running: bool,
    pub started_at: i64,
}

/// Result of calling `spawn_or_attach_terminal`.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase", tag = "mode")]
pub enum SpawnOrAttachResult {
    /// A fresh shell was started for this terminal id.
    Spawned {
        pid: u32,
        /// The daemon reports this session's foreground job (see below).
        #[serde(rename = "foregroundJob")]
        foreground_job: bool,
    },
    /// The terminal was already alive in the daemon; scrollback replayed.
    Reattached {
        /// The daemon's `pty://foreground` events carry the foreground job
        /// (`DaemonClient::reports_foreground_job`); false for a daemon left
        /// running from a build that predates it, which the session header
        /// then stays off for.
        #[serde(rename = "foregroundJob")]
        foreground_job: bool,
    },
}

/// Spawn a PTY for the given terminal record id, or reattach if one is already
/// running in the daemon (e.g. from before an Octopush restart).
///
/// The `id` must match the terminal record's id stored in the DB — it is used
/// as the PTY session id end-to-end so the reattach check works across restarts.
#[tauri::command]
pub async fn spawn_or_attach_terminal(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    cwd: String,
    label: String,
) -> AppResult<SpawnOrAttachResult> {
    use crate::pty_manager::SpawnMode;

    // A Run terminal reports Claude Code's usage to Octopush on 127.0.0.1
    // when the user turned that on and has no telemetry preference of their
    // own (#1304); otherwise this is empty. Off the async runtime: it may
    // wait for the login-shell probe and run `plutil`.
    let telemetry = {
        let (db, terminal) = (std::sync::Arc::clone(&state.db), id.clone());
        tokio::task::spawn_blocking(move || crate::otel_run_cost::run_terminal_env(&db, &terminal)).await.unwrap_or_default()
    };
    let mode = spawn_terminal_session(app, state.inner(), id, cwd, label, telemetry, None)?;
    // Asked outside the manager's lock: at most one `version` round trip per
    // daemon connection (`DaemonClient::daemon_features` keeps the answer).
    let client = std::sync::Arc::clone(&state.pty.lock().client);
    let foreground_job = client.reports_foreground_job();
    Ok(match mode {
        SpawnMode::Spawned { pid } => SpawnOrAttachResult::Spawned { pid, foreground_job },
        SpawnMode::Reattached => SpawnOrAttachResult::Reattached { foreground_job },
    })
}

/// Spawn-or-attach the PTY for terminal record `id` (shared by the Run pane and
/// the setup terminal). `shell` replaces the user's login shell — the setup
/// terminal starts the setup runner there (`workspace_setup::RUNNER`).
fn spawn_terminal_session(
    app: AppHandle,
    state: &AppState,
    id: String,
    cwd: String,
    label: String,
    env: std::collections::HashMap<String, String>,
    shell: Option<String>,
) -> AppResult<crate::pty_manager::SpawnMode> {
    let opts = terminal_session_options(state, id, cwd, label, env, shell)?;
    // Behind the barrier, one the daemon runs from before the posture
    // changed is restarted rather than reattached (#1275).
    state.pty.lock().restart_or_attach(app, opts)
}

/// What [`spawn_terminal_session`] starts terminal record `id` with: its
/// workspace's port block and, when the mission ships nothing, the barrier
/// (or an error: it doesn't start), and the output hook.
fn terminal_session_options(
    state: &AppState,
    id: String,
    cwd: String,
    label: String,
    mut env: std::collections::HashMap<String, String>,
    shell: Option<String>,
) -> AppResult<crate::pty_manager::SpawnOptions> {
    use crate::pty_manager::SpawnOptions;

    // Names the terminal to `octopush-mcp hook` (Claude Code hooks, #287).
    env.insert(crate::claude_hooks::TERMINAL_ENV.to_string(), id.clone());

    // One engine for the hook's life: a disk-log replay's chunks all reach
    // the same one, which holds its usage lines until the last (#1799).
    let engine = crate::token_engine::TokenEngine::new(std::sync::Arc::clone(&state.db));
    // Logbook: resolve the terminal's workspace once, then beat coalesced PTY
    // activity from the output hook — throttled to ≤1 write/min per terminal
    // (record_activity coalesces into one span, so a beat a minute keeps a live
    // terminal's span growing while output flows, with negligible cost during
    // heavy output; the span closes on its own after the idle window).
    let ws_for_activity = state.db.lock().workspace_for_terminal(&id).ok().flatten();
    // The workspace's port block (#1219); a value the caller set wins.
    if let Some(ws) = &ws_for_activity {
        let ports = crate::workspace_ports::ensure(&state.db.lock(), ws);
        if let Some(block) = ports {
            block.apply_env(&mut env);
        }
        // A workspace whose mission ships nothing (#1238): its terminals,
        // the setup terminal included, start behind the process barrier,
        // or not at all. An agent CLI started in one is an agent too.
        let barrier = crate::ship_barrier::terminal_env_for(&state.db, ws)
            .map_err(|why| AppError::Other(crate::ship_barrier::terminal_refusal(&why)))?;
        // The setup runner puts the barrier's finish step in front of the
        // script when its shell is bash, sh or dash (#1788); the runner
        // hands over to the login wrapper the barrier names itself.
        if crate::ship_barrier::spawns_runner(shell.as_deref()) {
            if let Some(prelude) = crate::ship_barrier::setup_prelude(&barrier) {
                env.insert(crate::workspace_setup::PRELUDE_ENV.to_string(), prelude);
            }
        }
        env.extend(barrier);
    }
    let db_for_activity = std::sync::Arc::clone(&state.db);
    let last_beat = std::sync::Arc::new(std::sync::atomic::AtomicI64::new(0));
    let scanner_hook: crate::pty_manager::OutputHook = Box::new(move |sid, out| {
        engine.scan_output(sid, out);
        let chunk = matches!(out, crate::pty_manager::Output::Data { .. });
        if let Some(ws) = ws_for_activity.as_ref().filter(|_| chunk) {
            let now = chrono::Utc::now().timestamp();
            let prev = last_beat.load(std::sync::atomic::Ordering::Relaxed);
            if now - prev >= 60 {
                last_beat.store(now, std::sync::atomic::Ordering::Relaxed);
                let _ = db_for_activity.lock().record_activity(ws, "terminal", "pty");
            }
        }
    });

    Ok(SpawnOptions {
        id,
        session_name: label,
        cwd,
        env,
        rows: 24,
        cols: 80,
        shell,
        on_output: Some(scanner_hook),
    })
}

/// Restart every Run and setup terminal, and every Run session, of a
/// workspace whose mission ships nothing that the PTY daemon runs from
/// before the posture changed (#1275), as the Talk shell is: nothing is
/// typed into the old shell, a fresh one starts behind the barrier where the
/// OS says the old one sat (`PtyManager::restart_judged`), and the pane
/// says so. Called every few seconds (`lib.rs`), so a mission that comes to
/// ship nothing, in the app or through `octopush-mcp`, reaches terminals
/// already open, attached or not. A terminal whose barrier can't be set up
/// is stopped rather than left running outside it; one whose mission the
/// database can't say this time is left as it is until the next round.
/// Talk's own shells and background commands keep their own rules. Then each
/// terminal's proof is
/// judged (#1787, `PtyManager::judge_proofs`): a shell that hasn't reported
/// after its startup files, or that an exec replaced, gets its pane's line,
/// and nothing more. Only while its mission still ships nothing: a terminal
/// whose mission came to deliver keeps its proof but isn't judged, so its
/// pane gets no barrier line there.
pub(crate) fn restart_unheld_terminals(app: &AppHandle) {
    use tauri::Manager;
    let state = app.state::<AppState>();
    let Ok(live) = state.pty.lock().list_live_sessions() else { return };
    let mut judged = std::collections::HashSet::new();
    let talk = |id: &str| id.starts_with("talk-") || id.starts_with("talkproc-");
    for t in live.into_iter().filter(|t| t.running && !talk(&t.id)) {
        let ws = state.db.lock().workspace_for_terminal(&t.id).ok().flatten();
        let outcome = match ws {
            Some(ws) => restart_terminal_if_unheld(app, state.inner(), &t, &ws),
            None => {
                let session = state.db.lock().get_session(&t.id).ok().flatten();
                match session {
                    Some(session) => restart_session_if_unheld(app, state.inner(), &t, &session),
                    None => continue,
                }
            }
        };
        match outcome {
            Ok(false) => {}
            Ok(true) => {
                judged.insert(t.id);
            }
            Err(e) => {
                tracing::warn!(terminal = %t.id, error = %e, "a terminal opened before its mission came to ship nothing wasn't restarted");
                judged.insert(t.id);
            }
        }
    }
    state.pty.lock().judge_proofs(app.clone(), &judged);
}

/// The barrier environment a live terminal of workspace `ws` must be
/// restarted with, or `None` when it needn't be: the mission delivers, its
/// shell started behind the barrier, or it was restarted behind it once
/// already (`PtyManager::must_restart`, #1713). One left behind the barrier
/// has its pane told when its shell has no wrapper of the barrier's
/// (`PtyManager::tell_unwrapped`, #1786). Stops the terminal and errs when
/// the barrier can't be set up.
fn unheld_barrier(
    app: &AppHandle,
    state: &AppState,
    t: &crate::pty_client::TerminalInfo,
    barrier: Result<std::collections::HashMap<String, String>, String>,
) -> AppResult<Option<std::collections::HashMap<String, String>>> {
    let env = match barrier {
        Ok(env) => env,
        Err(why) => {
            state.pty.lock().kill(&t.id)?;
            return Err(AppError::Other(crate::ship_barrier::terminal_refusal(&why)));
        }
    };
    let Some(bin) = crate::ship_barrier::terminal_bin(&env) else { return Ok(None) };
    let pty = state.pty.lock();
    if !pty.must_restart(&t.id, t.pid, bin) {
        pty.tell_unwrapped(app.clone(), &t.id, t.pid);
        return Ok(None);
    }
    Ok(Some(env))
}

/// [`restart_unheld_terminals`] for a Run or setup terminal of workspace
/// `ws`: started again with what [`spawn_terminal_session`] gives one and
/// the user's login shell, so a setup terminal's script isn't run a second
/// time (the app's own setup terminal isn't judged while its runner still
/// leads the session, `ship_barrier::ShellRead::Setup`, and only until it
/// first hands over). The sweep's verdict
/// stands: the shell isn't read again, nor restarted twice for a posture
/// (`PtyManager::restart_judged`, #1725). `Ok(true)` while the mission
/// ships nothing (`ship_barrier::sweep_env_for`).
fn restart_terminal_if_unheld(app: &AppHandle, state: &AppState, t: &crate::pty_client::TerminalInfo, ws: &str) -> AppResult<bool> {
    let Some(barrier) = crate::ship_barrier::sweep_env_for(&state.db, ws) else { return Ok(false) };
    if unheld_barrier(app, state, t, barrier)?.is_none() {
        return Ok(true);
    }
    let (label, cwd) = {
        let db = state.db.lock();
        let label = db.list_terminals(ws)?.into_iter().find(|r| r.id == t.id).map(|r| r.label).unwrap_or_default();
        let cwd = db.get_workspace(ws)?.and_then(|w| w.worktree_path).unwrap_or_else(|| t.cwd.clone());
        (label, cwd)
    };
    // On the restart loop's own thread, so the blocking telemetry check is fine here.
    let telemetry = crate::otel_run_cost::run_terminal_env(&state.db, &t.id);
    let opts = terminal_session_options(state, t.id.clone(), cwd, label, telemetry, None)?;
    state.pty.lock().restart_judged(app.clone(), opts, t.pid)?;
    Ok(true)
}

/// [`restart_unheld_terminals`] for a Run session opened on a workspace's
/// worktree, with the environment `create_session` gives one. `Ok(true)`
/// while a mission there ships nothing (`ship_barrier::sweep_env_at`).
fn restart_session_if_unheld(
    app: &AppHandle,
    state: &AppState,
    t: &crate::pty_client::TerminalInfo,
    session: &Session,
) -> AppResult<bool> {
    let Some(barrier) = crate::ship_barrier::sweep_env_at(&state.db, &session.project_root) else { return Ok(false) };
    let Some(barrier) = unheld_barrier(app, state, t, barrier)? else { return Ok(true) };
    let mut guard = ContextGuard::auto_configure(&session.id, Path::new(&session.project_root));
    if let Some(block) = crate::workspace_ports::ensure_for_root(&state.db, &session.project_root) {
        guard.set_ports(block);
    }
    let mut env = run_terminal_env(&guard, &session.agent.model);
    env.extend(barrier);
    // One engine for the hook's life (#1799).
    let engine = crate::token_engine::TokenEngine::new(std::sync::Arc::clone(&state.db));
    let scanner_hook: crate::pty_manager::OutputHook = Box::new(move |sid, out| {
        engine.scan_output(sid, out);
    });
    state.pty.lock().restart_judged(
        app.clone(),
        crate::pty_manager::SpawnOptions {
            id: session.id.clone(),
            session_name: session.name.clone(),
            cwd: session.project_root.clone(),
            env,
            rows: 24,
            cols: 80,
            shell: None,
            on_output: Some(scanner_hook),
        },
        t.pid,
    )?;
    Ok(true)
}

/// List all PTY sessions currently known to the daemon.
///
/// Returns an empty list if the daemon is unavailable — callers should treat
/// that identically to "no surviving PTYs" rather than surfacing an error.
#[tauri::command]
pub async fn list_pty_sessions(
    state: State<'_, AppState>,
) -> AppResult<Vec<PtySession>> {
    // If the daemon client is a stub (daemon unavailable), list_terminals will
    // return an error; we swallow it and return an empty list so the frontend
    // degrades gracefully.
    let sessions = state
        .pty
        .lock()
        .list_live_sessions()
        .unwrap_or_default()
        .into_iter()
        .map(|info| PtySession {
            id: info.id,
            running: info.running,
            started_at: info.started_at,
        })
        .collect();
    Ok(sessions)
}

// ─── Terminal commands ────────────────────────────────────────────

#[tauri::command]
pub async fn list_terminals(
    state: State<'_, AppState>,
    workspace_id: String,
) -> AppResult<Vec<crate::db::TerminalRow>> {
    state.db.lock().list_terminals(&workspace_id)
}

#[tauri::command]
pub async fn create_terminal(
    state: State<'_, AppState>,
    workspace_id: String,
    label: String,
) -> AppResult<crate::db::TerminalRow> {
    insert_terminal(state.inner(), workspace_id, label)
}

/// Add a terminal record at the end of the workspace's sessions.
fn insert_terminal(
    state: &AppState,
    workspace_id: String,
    label: String,
) -> AppResult<crate::db::TerminalRow> {
    let id = Uuid::new_v4().to_string();
    let position = state
        .db
        .lock()
        .max_terminal_position(&workspace_id)?
        .map(|p| p + 1)
        .unwrap_or(0);
    let created_at = chrono::Utc::now().timestamp();
    state
        .db
        .lock()
        .create_terminal(&id, &workspace_id, &label, position, created_at)?;
    Ok(crate::db::TerminalRow {
        id,
        workspace_id,
        label,
        position,
        created_at,
    })
}

#[tauri::command]
pub async fn rename_terminal(
    state: State<'_, AppState>,
    id: String,
    label: String,
) -> AppResult<()> {
    state.db.lock().rename_terminal(&id, &label)
}

/// Persist the order of a workspace's sessions (the session line's drag).
#[tauri::command]
pub async fn reorder_terminals(
    state: State<'_, AppState>,
    workspace_id: String,
    ids: Vec<String>,
) -> AppResult<()> {
    state.db.lock().set_terminal_order(&workspace_id, &ids)
}

#[tauri::command]
pub async fn delete_terminal(
    state: State<'_, AppState>,
    id: String,
) -> AppResult<()> {
    // DB delete first: it is the only step that can fail meaningfully, and
    // if it does the terminal must stay fully intact (shell + scrollback) so
    // the user can retry. The daemon-side removal (kill shell, release fds,
    // delete scrollback log) is destructive, so it goes last; "not found"
    // and daemon errors are ignored.
    state.db.lock().delete_terminal(&id)?;
    let _ = state.pty.lock().remove(&id);
    Ok(())
}

// ─── Clone command ────────────────────────────────────────────────

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloneCredentials {
    pub username: String,
    pub token: String,
    /// The panel's "Remember for {host}": when set, a successful clone hands
    /// the credential to git's own helpers (the keychain) as well as to
    /// Octopush's settings. Unset, nothing is persisted anywhere.
    #[serde(default = "default_remember")]
    pub remember: bool,
}

fn default_remember() -> bool {
    true
}

/// The `GIT_ASKPASS` helper handed to `git clone` when the user typed
/// credentials into the Add Project panel. Git runs it once per prompt with
/// the prompt text as `$1` — `Username for 'https://host': ` or, when the URL
/// already carries `user@` (Azure DevOps does this), straight to
/// `Password for 'https://user@host': ` — and reads the answer from stdout.
/// The patterns are anchored to the start because the password prompt embeds
/// the username, which may itself contain "username". The values travel
/// through env vars so no secret is written to disk. Answering the password
/// prompt also creates the file named by `OCTOPUSH_GIT_ASKPASS_USED`, so the
/// caller stores the credential only if git actually used it. The marker
/// write sits in a subshell: `:` is a special builtin, and a failed
/// redirection on one would end the script before the token is printed.
pub const ASKPASS_SCRIPT: &str = "#!/bin/sh\ncase \"$1\" in\n  [Uu]sername*) printf '%s' \"$OCTOPUSH_GIT_USERNAME\" ;;\n  [Pp]assword*) ( : > \"${OCTOPUSH_GIT_ASKPASS_USED:-/dev/null}\" ) 2>/dev/null; printf '%s' \"$OCTOPUSH_GIT_TOKEN\" ;;\nesac\n";

/// `url` with `username@` inserted in front of the host, for an HTTP(S) URL
/// that names no user. The origin remote of a clone made this way carries the
/// account, so every later credential lookup is exact even when the keychain
/// holds another account for the same host — the multi-account case the
/// helper bypass in `build_clone_command` exists for. `None` when the URL
/// already has a user or isn't HTTP(S).
pub fn url_with_user(url: &str, username: &str) -> Option<String> {
    let scheme_end = url.find("://")?;
    if !matches!(url[..scheme_end].to_ascii_lowercase().as_str(), "http" | "https") {
        return None;
    }
    let authority_start = scheme_end + 3;
    let authority_end = url[authority_start..]
        .find('/')
        .map(|i| authority_start + i)
        .unwrap_or(url.len());
    if url[authority_start..authority_end].contains('@') || username.is_empty() {
        return None;
    }
    Some(format!(
        "{}{}@{}",
        &url[..authority_start],
        urlencoding::encode(username),
        &url[authority_start..]
    ))
}

/// The shell command `clone_via_shell` runs. `env LC_ALL=C` keeps git's
/// messages in English so `classify_clone_failure` can read them whatever the
/// user's locale (`env` rather than a bare `VAR=… cmd` prefix so it also
/// works under older fish); `-c credential.helper=` makes a retry with typed
/// credentials use exactly those instead of whatever a keychain helper still
/// holds for the host (a valid token for the wrong account is never rejected
/// by the server, so the askpass would otherwise never be consulted). The
/// success path then stores the credentials itself — see
/// `credential_approve_payload`. The URL and target path travel in the
/// returned environment, never in the command (see `login_shell_output`).
pub fn build_clone_command(
    url: &str,
    target: &str,
    with_typed_credentials: bool,
) -> (String, Vec<(&'static str, String)>) {
    let helper = if with_typed_credentials { " -c credential.helper=" } else { "" };
    (
        format!(
            "env LC_ALL=C git{helper} clone --progress -- \"$OCTOPUSH_CLONE_URL\" \"$OCTOPUSH_CLONE_TARGET\""
        ),
        vec![
            ("OCTOPUSH_CLONE_URL", url.to_string()),
            ("OCTOPUSH_CLONE_TARGET", target.to_string()),
        ],
    )
}

/// What `git credential approve` reads on stdin after a clone that used typed
/// credentials succeeded. Bypassing the helpers for the clone also skipped
/// git's own store step, so without this the keychain stays in the state that
/// made the first attempt fail and the new project can't fetch or push.
/// `username` must be the one later lookups will carry — the URL's `user@`
/// when it has one, else what was typed — or the stored entry is never found.
/// `None` when a value can't travel in the line-based credential format.
pub fn credential_approve_payload(
    protocol: &str,
    host: &str,
    username: &str,
    token: &str,
) -> Option<String> {
    let fields = [protocol, host, username, token];
    if fields.iter().any(|f| f.is_empty() || f.contains(['\n', '\r', '\0'])) {
        return None;
    }
    Some(format!(
        "protocol={protocol}\nhost={host}\nusername={username}\npassword={token}\n"
    ))
}

/// Split off the parts of git's stderr stream it has finished writing. A
/// progress update ends in `\r` (git redraws one line in place); everything
/// else ends in `\n`. Both count as a boundary so the progress bar moves
/// while a phase is still in flight. Returns `(segment, ended_with_newline)`
/// and leaves the unfinished tail in `buf`. Bytes that aren't UTF-8 are
/// replaced rather than ending the read.
pub fn take_terminal_segments(buf: &mut Vec<u8>) -> Vec<(String, bool)> {
    let mut out = Vec::new();
    let mut start = 0;
    let mut i = 0;
    while i < buf.len() {
        match buf[i] {
            b'\n' => {
                out.push((String::from_utf8_lossy(&buf[start..i]).into_owned(), true));
                i += 1;
                start = i;
            }
            b'\r' => {
                // `\r\n` (ssh writes its lines that way) is one line ending;
                // a `\r` at the very end can't be told apart yet — keep it.
                if i + 1 == buf.len() {
                    break;
                }
                let crlf = buf[i + 1] == b'\n';
                out.push((String::from_utf8_lossy(&buf[start..i]).into_owned(), crlf));
                i += if crlf { 2 } else { 1 };
                start = i;
            }
            _ => i += 1,
        }
    }
    buf.drain(..start);
    out
}

/// The progress redraw `take_terminal_segments` is still holding back: git
/// writes each redraw as one chunk ending in `\r`, so without this the bar
/// would show each percentage only when the next one arrived. The bytes stay
/// in `buf`; the same fragment is surfaced again once its terminator is
/// known, which the progress bar doesn't mind.
pub fn held_back_redraw(buf: &[u8]) -> Option<String> {
    match buf.split_last() {
        Some((b'\r', fragment)) => Some(String::from_utf8_lossy(fragment).into_owned()),
        _ => None,
    }
}

/// Turn a failed `git clone`'s stderr into the error the Add Project panel
/// keys on: `SshKeyMissing` when the agent has no key for the host,
/// `AuthRequired` for anything git would have asked credentials for — a 401
/// after credentials surfaces as git's own `Authentication failed for` on
/// GitHub, GitLab, Bitbucket, Azure DevOps and the Gitea family alike — and
/// otherwise the last few lines verbatim.
pub fn classify_clone_failure(stderr_lines: &[String], host: &str, is_ssh: bool) -> AppError {
    let full_stderr = stderr_lines.join("\n");

    if full_stderr.contains("Permission denied (publickey)")
        || full_stderr.contains("Could not read from remote repository")
        || (full_stderr.contains("Permission denied") && is_ssh)
    {
        return AppError::SshKeyMissing { host: host.to_string() };
    }

    if full_stderr.contains("Authentication failed")
        || full_stderr.contains("terminal prompts disabled")
        || full_stderr.contains("could not read Username")
        || full_stderr.contains("could not read Password")
        || (full_stderr.contains("Repository not found") && !is_ssh)
    {
        return AppError::AuthRequired { host: host.to_string() };
    }

    // Build a context string from the last few non-empty stderr lines.
    let context: String = stderr_lines
        .iter()
        .rev()
        .filter(|l| !l.trim().is_empty())
        .take(3)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .cloned()
        .collect::<Vec<_>>()
        .join("\n");

    AppError::Other(format!("git clone failed:\n{context}"))
}

/// Parse a single stderr line from `git clone --progress` into structured
/// progress data.  Returns `None` for lines that don't match.
///
/// Git progress lines look like:
///   `Receiving objects:  47% (118/250), 1.23 MiB | 512.00 KiB/s`
///   `Resolving deltas: 100% (50/50), done.`
///   `Counting objects: 100% (250/250), done.`
pub fn parse_clone_progress(line: &str) -> Option<serde_json::Value> {
    use regex::Regex;
    // Compile once per parse call — acceptable for non-hot-loop usage.
    let re = Regex::new(
        r"^(?P<phase>[A-Za-z][A-Za-z ]+):\s+(?P<pct>\d+)%\s+\((?P<cur>\d+)/(?P<total>\d+)\)",
    )
    .ok()?;

    let caps = re.captures(line.trim())?;
    let phase = caps["phase"].trim().to_string();
    let percent: u32 = caps["pct"].parse().ok()?;
    let current: u32 = caps["cur"].parse().ok()?;
    let total: u32 = caps["total"].parse().ok()?;

    Some(serde_json::json!({
        "phase": phase,
        "percent": percent,
        "current": current,
        "total": total,
    }))
}

/// Clone `url` into `target` by shelling out to the user's login shell.
///
/// This ensures the child process inherits SSH_AUTH_SOCK, ~/.ssh/config,
/// credential helpers (osxkeychain), gitconfig — exactly as if the user
/// ran `git clone` in their own terminal.
async fn clone_via_shell(
    app: &tauri::AppHandle,
    url: &str,
    target: &std::path::Path,
    host: &str,
    url_user: Option<&str>,
    is_ssh: bool,
    credentials: Option<&CloneCredentials>,
) -> Result<(), AppError> {
    use std::os::unix::fs::PermissionsExt;
    use tokio::io::AsyncReadExt;
    use tokio::process::Command;
    use std::process::Stdio;

    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into());

    // Typed credentials only mean something over HTTP(S); the UI never offers
    // them for SSH, but don't let a stray pair disturb an SSH clone.
    let credentials = if is_ssh { None } else { credentials };

    // With typed credentials and a URL that names no user, clone from the URL
    // with the username embedded (see `url_with_user`); git then asks only
    // for the password, and the account is on record in the origin remote.
    let clone_url: String = match (credentials, url_user) {
        (Some(creds), None) => {
            url_with_user(url, creds.username.trim()).unwrap_or_else(|| url.to_string())
        }
        _ => url.to_string(),
    };
    let (git_cmd, clone_env) =
        build_clone_command(&clone_url, &target.to_string_lossy(), credentials.is_some());

    // Build environment overrides.
    let mut env_overrides: Vec<(String, String)> = vec![
        // Prevent git from blocking on tty prompts.
        ("GIT_TERMINAL_PROMPT".into(), "0".into()),
    ];
    env_overrides.extend(clone_env.into_iter().map(|(k, v)| (k.to_string(), v)));

    // Askpass script path — only created when credentials are provided.
    // We hold an `Option<tempfile::TempPath>` so the file lives until after
    // `child.wait()` completes, then is auto-deleted on drop. The write
    // handle is closed first: Linux refuses to exec a file that is still open
    // for writing (ETXTBSY).
    let _askpass_tmp: Option<tempfile::TempPath>;
    // Created by the askpass script when git actually asked it for the
    // password — the only case in which storing the credential makes sense.
    let mut askpass_marker: Option<std::path::PathBuf> = None;

    if let Some(creds) = credentials {
        let mut tmp = tempfile::Builder::new()
            .prefix("octopush-askpass-")
            .suffix(".sh")
            .tempfile()
            .map_err(|e| AppError::Other(format!("failed to create askpass tempfile: {e}")))?;

        use std::io::Write as _;
        tmp.write_all(ASKPASS_SCRIPT.as_bytes())
            .map_err(|e| AppError::Other(format!("failed to write askpass script: {e}")))?;

        // Make executable.
        std::fs::set_permissions(tmp.path(), std::fs::Permissions::from_mode(0o755))
            .map_err(|e| AppError::Other(format!("failed to chmod askpass: {e}")))?;

        let tmp = tmp.into_temp_path();
        let askpass_path = tmp.to_string_lossy().to_string();
        let marker = std::path::PathBuf::from(format!("{askpass_path}.used"));
        env_overrides.push(("OCTOPUSH_GIT_USERNAME".into(), creds.username.trim().to_string()));
        env_overrides.push(("OCTOPUSH_GIT_TOKEN".into(), creds.token.clone()));
        env_overrides.push(("GIT_ASKPASS".into(), askpass_path));
        env_overrides.push((
            "OCTOPUSH_GIT_ASKPASS_USED".into(),
            marker.to_string_lossy().to_string(),
        ));

        askpass_marker = Some(marker);
        _askpass_tmp = Some(tmp);
    } else {
        _askpass_tmp = None;
    }

    let mut cmd = Command::new(&shell);
    cmd.arg("-l").arg("-c").arg(&git_cmd);
    cmd.envs(env_overrides);
    cmd.stdout(Stdio::null());
    cmd.stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| AppError::Other(format!("failed to spawn shell for git clone: {e}")))?;

    // Stream stderr line-by-line: parse progress, collect for error context.
    let stderr_handle = child
        .stderr
        .take()
        .ok_or_else(|| AppError::Other("no stderr handle".into()))?;

    let mut stderr = stderr_handle;
    let mut chunk = [0u8; 4096];
    let mut pending: Vec<u8> = Vec::new();
    let mut stderr_lines: Vec<String> = Vec::new();

    loop {
        let n = match stderr.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        pending.extend_from_slice(&chunk[..n]);
        for (segment, ended_line) in take_terminal_segments(&mut pending) {
            if let Some(payload) = parse_clone_progress(&segment) {
                let _ = app.emit("clone://progress", payload);
            }
            // Keep whole lines for the failure classifier; the `\r`-redrawn
            // progress fragments would only bury the message that matters.
            if ended_line {
                stderr_lines.push(segment);
            }
        }
        if let Some(fragment) = held_back_redraw(&pending) {
            if let Some(payload) = parse_clone_progress(&fragment) {
                let _ = app.emit("clone://progress", payload);
            }
        }
    }
    if !pending.is_empty() {
        let tail = String::from_utf8_lossy(&pending);
        stderr_lines.push(tail.trim_end_matches('\r').to_string());
    }

    let status = child
        .wait()
        .await
        .map_err(|e| AppError::Other(format!("git clone wait failed: {e}")))?;

    let askpass_answered = askpass_marker
        .as_deref()
        .map(|m| {
            let used = m.exists();
            let _ = std::fs::remove_file(m);
            used
        })
        .unwrap_or(false);

    if status.success() {
        if let Some(creds) = credentials {
            if creds.remember && askpass_answered {
                let protocol = if url.to_ascii_lowercase().starts_with("http://") { "http" } else { "https" };
                let username = url_user.unwrap_or(creds.username.trim());
                if let Some(payload) = credential_approve_payload(protocol, host, username, &creds.token) {
                    approve_credentials_via_shell(&shell, &payload).await;
                }
            }
        }
        return Ok(());
    }

    // Classify the error so the frontend can show the right panel.
    Err(classify_clone_failure(&stderr_lines, host, is_ssh))
}

/// Hand credentials to the user's own git helpers (the keychain on macOS)
/// through the login shell, exactly as git does after a clone that prompted.
/// Best effort, as git's own store step is: a helper that fails or hangs
/// (a locked keychain dialog, say) must not hold the finished clone hostage.
async fn approve_credentials_via_shell(shell: &str, payload: &str) {
    use std::process::Stdio;
    use tokio::io::AsyncWriteExt;
    use tokio::process::Command;

    let run = async {
        let mut child = Command::new(shell)
            .arg("-l")
            .arg("-c")
            .arg("git credential approve")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        if let Some(mut stdin) = child.stdin.take() {
            stdin.write_all(payload.as_bytes()).await?;
            stdin.shutdown().await?;
        }
        child.wait().await
    };
    match tokio::time::timeout(std::time::Duration::from_secs(15), run).await {
        Ok(Ok(status)) if status.success() => {}
        Ok(Ok(status)) => tracing::warn!("git credential approve exited with {status}"),
        Ok(Err(e)) => tracing::warn!("git credential approve could not run: {e}"),
        Err(_) => tracing::warn!("git credential approve timed out; credential not stored"),
    }
}

#[tauri::command]
pub async fn clone_project(
    state: State<'_, AppState>,
    app: AppHandle,
    path: String,
    url: String,
    name_override: Option<String>,
    credentials: Option<CloneCredentials>,
) -> AppResult<ProjectInfo> {
    use crate::git_url::parse_git_url;

    let parsed = parse_git_url(&url)
        .ok_or_else(|| AppError::Other(format!("Could not parse git URL: {url}")))?;

    let target_name = name_override
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| parsed.repo.clone());

    let base_path = expand_tilde(&path);
    let target_path = std::path::Path::new(&base_path).join(&target_name);

    if target_path.exists() {
        return Err(AppError::Other(format!(
            "Directory already exists: {}",
            target_path.display()
        )));
    }

    clone_via_shell(
        &app,
        &url,
        &target_path,
        &parsed.host,
        parsed.user.as_deref(),
        parsed.is_ssh,
        credentials.as_ref(),
    )
    .await?;

    // Insert into DB and return ProjectInfo.
    let id = uuid::Uuid::new_v4().to_string();
    let path_str = target_path.to_string_lossy().to_string();
    {
        let db = state.db.lock();
        db.insert_project(&id, &target_name, &path_str)?;
        // Auto-create a workspace for the cloned repo's default branch, so the
        // user lands on a usable "main"/"master" workspace instead of the empty
        // state — same as open_project/create_project.
        ensure_main_workspace(&db, &id, &path_str, None)?;
    }

    Ok(ProjectInfo {
        id,
        name: target_name,
        path: path_str,
        jira_project_key: None,
        pinned: false,
        tint: None,
        group_id: None,
        sketch: false,
    })
}

#[tauri::command]
pub async fn update_project_customization(
    state: State<'_, AppState>,
    project_id: String,
    name: Option<String>,
    tint: Option<String>,
) -> AppResult<()> {
    update_project_customization_in(&state.db.lock(), &project_id, name.as_deref(), tint.as_deref())
}

/// `None` leaves a field as it is: a caller that only renames (the genesis
/// "Rename to …", the legacy customization migration) never touches the tint.
/// Clearing a tint is its own command, `clear_project_tint`.
pub(crate) fn update_project_customization_in(
    db: &crate::db::Db,
    project_id: &str,
    name: Option<&str>,
    tint: Option<&str>,
) -> AppResult<()> {
    db.update_project(project_id, name, tint)
}

/// The Customize menu's No tint (#1352): the project's stored tint goes back to
/// NULL, so its hexagon reads in mute ink. Nothing else calls it.
#[tauri::command]
pub async fn clear_project_tint(state: State<'_, AppState>, project_id: String) -> AppResult<()> {
    clear_project_tint_in(&state.db.lock(), &project_id)
}

pub(crate) fn clear_project_tint_in(db: &crate::db::Db, project_id: &str) -> AppResult<()> {
    db.clear_project_tint(project_id)
}

#[tauri::command]
pub async fn set_project_pinned(
    state: State<'_, AppState>,
    project_id: String,
    pinned: bool,
) -> AppResult<()> {
    state.db.lock().set_project_pinned(&project_id, pinned)
}

#[tauri::command]
pub async fn set_project_order(state: State<'_, AppState>, ids: Vec<String>) -> AppResult<()> {
    state.db.lock().set_project_order(&ids)
}

// ─── Rail groups ──────────────────────────────────────────────────
//
// A group is a named, optionally tinted, one-level container in the rail:
// `project` scope holds projects, `workspace` scope holds one project's
// workspaces. Membership is `group_id` on the project / workspace row, which
// `list_recent_projects` and `list_workspaces` already return.

/// Every group, both scopes.
#[tauri::command]
pub async fn list_groups(state: State<'_, AppState>) -> AppResult<Vec<crate::db::GroupRow>> {
    state.db.lock().list_groups()
}

/// Create a group and move `member_ids` into it. It takes the place of its
/// first member (in rail order), or goes last when it has none.
#[tauri::command]
pub async fn create_group(
    state: State<'_, AppState>,
    scope: String,
    project_id: Option<String>,
    name: String,
    tint: Option<String>,
    member_ids: Option<Vec<String>>,
) -> AppResult<crate::db::GroupRow> {
    state.db.lock().create_group(
        &scope,
        project_id.as_deref(),
        &name,
        tint.as_deref(),
        &member_ids.unwrap_or_default(),
    )
}

#[tauri::command]
pub async fn rename_group(state: State<'_, AppState>, group_id: String, name: String) -> AppResult<()> {
    state.db.lock().rename_group(&group_id, &name)
}

/// Set a group's tint (one of the monogram tints), or clear it with `null`.
#[tauri::command]
pub async fn set_group_tint(
    state: State<'_, AppState>,
    group_id: String,
    tint: Option<String>,
) -> AppResult<()> {
    state.db.lock().set_group_tint(&group_id, tint.as_deref())
}

/// Persist the order of sibling groups, like `set_project_order`.
#[tauri::command]
pub async fn set_group_order(state: State<'_, AppState>, ids: Vec<String>) -> AppResult<()> {
    state.db.lock().set_group_order(&ids)
}

/// Delete a group. Its members stay, ungrouped.
#[tauri::command]
pub async fn delete_group(state: State<'_, AppState>, group_id: String) -> AppResult<()> {
    state.db.lock().delete_group(&group_id)
}

/// Move a project or workspace (`kind`) into a group, or out of any group
/// (`group_id` null).
#[tauri::command]
pub async fn set_item_group(
    state: State<'_, AppState>,
    kind: String,
    item_id: String,
    group_id: Option<String>,
) -> AppResult<()> {
    state.db.lock().set_item_group(&kind, &item_id, group_id.as_deref())
}

/// Move several items of one `kind` into a group, or out of any group
/// (`group_id` null), all or none.
#[tauri::command]
pub async fn set_items_group(
    state: State<'_, AppState>,
    kind: String,
    item_ids: Vec<String>,
    group_id: Option<String>,
) -> AppResult<()> {
    state.db.lock().set_items_group(&kind, &item_ids, group_id.as_deref())
}

// ─── Prerequisites ("Starts after", #960) ─────────────────────────
//
// A mission (workspace) can wait on another mission of its project until
// that one's run finishes (`run_finished`) or its PR merges (`pr_merged`).

/// Make `workspace_id` wait on `after_workspace_id`. Refuses cycles, links
/// across projects and archived prerequisites.
#[tauri::command]
pub async fn set_workspace_prerequisite(
    state: State<'_, AppState>,
    workspace_id: String,
    after_workspace_id: String,
    condition: String,
    branch_from_prerequisite: bool,
    auto_start: Option<bool>,
) -> AppResult<crate::db::PrerequisiteRow> {
    state.db.lock().set_workspace_prerequisite(
        &workspace_id,
        &after_workspace_id,
        &condition,
        branch_from_prerequisite,
        auto_start.unwrap_or(false),
    )
}

/// The links of `project_id`'s active missions.
#[tauri::command]
pub async fn list_workspace_prerequisites(
    state: State<'_, AppState>,
    project_id: String,
) -> AppResult<Vec<crate::db::PrerequisiteRow>> {
    state.db.lock().list_workspace_prerequisites(&project_id)
}

/// Stop `workspace_id` waiting on another mission.
#[tauri::command]
pub async fn clear_workspace_prerequisite(
    state: State<'_, AppState>,
    workspace_id: String,
) -> AppResult<()> {
    state.db.lock().clear_workspace_prerequisite(&workspace_id)
}

/// Start `workspace_id` from its prerequisite's branch (#1595): fast-forward
/// only, under the waiting worktree's git lock. Both missions come from the
/// database. Returns the record, or why the mission stays where it is.
#[tauri::command]
pub async fn start_from_prerequisite_branch(
    state: State<'_, AppState>,
    workspace_id: String,
) -> AppResult<crate::start_from::StartOutcome> {
    let worktree = crate::start_from::resolve(&state.db.lock(), &workspace_id)?.worktree;
    let _guard = crate::git_lock::git_lock(&worktree).await;
    crate::start_from::run(&state.db, &workspace_id)
}

/// What `workspace_id` started from, when it started from another mission's
/// branch.
#[tauri::command]
pub async fn get_started_from(
    state: State<'_, AppState>,
    workspace_id: String,
) -> AppResult<Option<crate::start_from::StartedFrom>> {
    crate::start_from::read(&state.db.lock(), &workspace_id)
}

/// The stack of a mission that started from another's branch (#1767): the
/// mission it is stacked on while that one is live and its PR hasn't merged,
/// the branch it started from and its own base. `None` for any other mission.
#[tauri::command]
pub async fn get_stack(
    state: State<'_, AppState>,
    workspace_id: String,
) -> AppResult<Option<crate::start_from::Stack>> {
    let (row, project_path, record, on, landed) = {
        let db = state.db.lock();
        let Some(record) = crate::start_from::read(&db, &workspace_id)? else { return Ok(None) };
        let Some(row) = db.get_workspace(&workspace_id)? else { return Ok(None) };
        let project_path = db.get_project(&row.project_id)?.map(|p| p.path);
        let on = crate::start_from::stack_base(&db, &workspace_id)?;
        let landed = crate::start_from::landed(&db, &workspace_id)?;
        (row, project_path, record, on, landed)
    };
    let default_base = project_path
        .as_deref()
        .and_then(|p| crate::git_ops::repo_default_branch(std::path::Path::new(&expand_tilde(p))));
    Ok(Some(crate::start_from::Stack {
        on,
        landed,
        started_from: record.branch,
        own_base: crate::collisions::workspace_base(None, row.from_branch, default_base.as_deref()),
    }))
}

/// The PR of the mission `workspace_id` is stacked on merged: it goes back
/// to its own base everywhere that reads `collisions::workspace_base`.
#[tauri::command]
pub async fn mark_stack_landed(state: State<'_, AppState>, workspace_id: String) -> AppResult<()> {
    crate::start_from::mark_landed(&state.db.lock(), &workspace_id)
}

/// Move PR `number` of the branch at `workspace_path` onto `base` with
/// `gh pr edit --base` (#1767). Never pushes, rebases or touches the branch.
#[tauri::command]
pub async fn retarget_pull_request(workspace_path: String, number: u64, base: String) -> AppResult<()> {
    if !crate::git_ops::is_git_ref_arg(&base) {
        return Err(AppError::Other(format!("{base} isn't a branch name.")));
    }
    let (cmd, env) = crate::github::pr_retarget_command(number, &base);
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into());
    let output = tokio::process::Command::new(&shell)
        .arg("-l").arg("-c").arg(&cmd)
        .envs(env)
        .current_dir(expand_tilde(&workspace_path))
        .output()
        .await
        .map_err(|e| AppError::Other(format!("GitHub CLI not available: {e}")))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(AppError::Other(format!("gh pr edit failed: {}", crate::error::kept_output(&stderr))));
    }
    Ok(())
}

#[tauri::command]
pub async fn close_project(
    state: State<'_, AppState>,
    project_id: String,
) -> AppResult<()> {
    // Soft-close: the row, its workspaces, terminals and chats are preserved
    // so the project can be reopened from "Recently closed" (B1).
    state.db.lock().close_project(&project_id)
}

#[tauri::command]
pub async fn delete_project(
    app: AppHandle,
    state: State<'_, AppState>,
    project_id: String,
) -> AppResult<()> {
    // Look up the project to get its path and list all workspaces
    let (path, workspaces) = {
        let db = state.db.lock();
        let (_, _, path) = db
            .get_project_by_id(&project_id)?
            .ok_or_else(|| AppError::Other(format!("project not found: {}", project_id)))?;

        // Get all workspaces for this project
        let workspaces = db.list_workspaces(&project_id)?;
        (path, workspaces)
    }; // Lock is released here
    // A path that can't be looked at stops it here, with nothing deleted yet.
    std::path::Path::new(&path).try_exists().map_err(|e| AppError::Other(format!("couldn't look at '{path}': {e}")))?;

    // Delete all workspaces and their associated worktrees
    for workspace in workspaces {
        // Call the existing delete_workspace logic to properly clean up worktrees
        let _ = delete_workspace(
            app.clone(),
            state.clone(),
            workspace.id,
            path.clone(),
            workspace.branch,
            workspace.worktree_path,
        )
        .await;
    }

    // Delete the project directory from disk: what the dialog said goes.
    crate::project_contents::remove_folder(&path)?;

    // Remove from database. Workspaces not listed above (archived ones) and
    // their runs cascade with the project, so refresh the Dock badge too.
    // Their Talk images go too, unless another row names them (#1159).
    let freed = state.db.lock().delete_project(&project_id)?;
    crate::chat_attachments::remove(&freed);
    crate::fleet_status::refresh_later(&app);
    Ok(())
}

// ─── Budget commands ──────────────────────────────────────────────

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpendSnapshot {
    pub cost_usd: f64,
    pub tokens: i64,
}

#[tauri::command]
pub async fn list_budgets(
    state: State<'_, AppState>,
) -> AppResult<Vec<crate::db::BudgetRow>> {
    state.db.lock().list_budgets()
}

#[tauri::command]
pub async fn set_budget(
    state: State<'_, AppState>,
    scope_type: String,
    scope_id: String,
    period: String,
    limit_usd: f64,
) -> AppResult<()> {
    state.db.lock().upsert_budget(&scope_type, &scope_id, &period, limit_usd)
}

#[tauri::command]
pub async fn clear_budget(
    state: State<'_, AppState>,
    scope_type: String,
    scope_id: String,
    period: String,
) -> AppResult<()> {
    state.db.lock().delete_budget(&scope_type, &scope_id, &period)
}

#[tauri::command]
pub async fn current_spend(
    state: State<'_, AppState>,
    scope_type: String,
    scope_id: String,
    period: String,
) -> AppResult<SpendSnapshot> {
    let (cost_usd, tokens) = state.db.lock().period_spend(&scope_type, &scope_id, &period)?;
    Ok(SpendSnapshot { cost_usd, tokens })
}

#[tauri::command]
pub async fn export_token_events_csv(
    state: State<'_, AppState>,
    start_iso: String,
    end_iso: String,
) -> AppResult<String> {
    state.db.lock().export_token_events_csv(&start_iso, &end_iso)
}

// ─── Usage breakdown (cloud vs local) ────────────────────────────

#[tauri::command]
pub async fn get_usage_breakdown(
    state: State<'_, AppState>,
    start_iso: String,
    end_iso: String,
) -> AppResult<crate::db::UsageBreakdown> {
    let router = crate::provider_router::ProviderRouter::load()?;
    state.db.lock().usage_breakdown(&router, &start_iso, &end_iso)
}

/// The Claude plan windows CLI stages last reported (`claude_plan`); empty
/// until a subscription-authenticated stage streamed a `rate_limit_event`.
#[tauri::command]
pub async fn get_claude_plan(state: State<'_, AppState>) -> AppResult<Vec<crate::claude_plan::PlanSnapshot>> {
    crate::claude_plan::load(&state.db.lock())
}

/// When the claude.ai sign-in ends, as CLI stages last reported it
/// (`claude_login`); `None` until a stage on Claude Code 2.1.318+ said, and
/// again once a stage ran as an API-key session or Readiness's Check again
/// found Claude Code signed out. An Anthropic key doesn't
/// hide it: the Settings key never signs Claude Code in.
#[tauri::command]
pub async fn get_claude_login(state: State<'_, AppState>) -> AppResult<Option<crate::claude_login::LoginExpiry>> {
    crate::claude_login::shown(&state.db.lock())
}

// ─── Pricing refresh from LiteLLM ────────────────────────────────

/// Shape of a single entry in the LiteLLM pricing dataset.
#[derive(Deserialize, Debug, Default)]
#[serde(rename_all = "snake_case", default)]
pub(crate) struct LiteLlmEntry {
    pub input_cost_per_token: f64,
    pub output_cost_per_token: f64,
    pub cache_read_input_token_cost: f64,
    pub cache_creation_input_token_cost: f64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RefreshPricingResult {
    pub models_updated: u32,
    pub models_total: u32,
    pub fetched_at: String,
    /// Ledger rows whose price this refresh changed: ones recorded at $0
    /// because their model had no price yet, and ones priced on Claude Code's
    /// canonical name whose own model has a price now.
    #[serde(default)]
    pub events_repriced: u32,
}

/// Parse the LiteLLM pricing JSON into a map of model_id → entry.
/// Extracted for unit testing without network.
pub(crate) fn parse_litellm_pricing(json_str: &str) -> HashMap<String, LiteLlmEntry> {
    let raw: HashMap<String, serde_json::Value> =
        serde_json::from_str(json_str).unwrap_or_default();
    raw.into_iter()
        .filter_map(|(k, v)| {
            let entry: LiteLlmEntry = serde_json::from_value(v).ok()?;
            // Only keep entries that have at least an input cost set.
            if entry.input_cost_per_token > 0.0 {
                Some((k, entry))
            } else {
                None
            }
        })
        .collect()
}

#[tauri::command]
pub async fn refresh_pricing(state: State<'_, AppState>) -> AppResult<RefreshPricingResult> {
    const LITELLM_URL: &str =
        "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

    let client = crate::tls::client_builder()
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|e| AppError::Other(format!("failed to build http client: {e}")))?;

    let body = client
        .get(LITELLM_URL)
        .send()
        .await
        .map_err(|e| AppError::Other(format!("pricing fetch failed: {}", crate::tls::describe_request_error(&e))))?
        .text()
        .await
        .map_err(|e| AppError::Other(format!("pricing read failed: {e}")))?;

    let prices = parse_litellm_pricing(&body);
    let fetched_at = Utc::now().to_rfc3339();

    // Load the current provider config, update matching models, save.
    let providers_path = crate::provider_router::config_path();

    let mut providers: Vec<crate::provider_router::ProviderConfig> = if providers_path.exists() {
        let content = std::fs::read_to_string(&providers_path)
            .map_err(|e| AppError::Other(format!("read providers.json: {e}")))?;
        serde_json::from_str(&content)
            .map_err(|e| AppError::Other(format!("parse providers.json: {e}")))?
    } else {
        // Fall back to builtins — ProviderRouter::load() will persist them.
        crate::provider_router::ProviderRouter::load()?;
        let content = std::fs::read_to_string(&providers_path)
            .map_err(|e| AppError::Other(format!("read providers.json after init: {e}")))?;
        serde_json::from_str(&content)
            .map_err(|e| AppError::Other(format!("parse providers.json after init: {e}")))?
    };

    let mut models_total: u32 = 0;
    let mut models_updated: u32 = 0;

    for provider in &mut providers {
        for model in &mut provider.models {
            models_total += 1;
            if let Some(entry) = prices.get(&model.id) {
                model.input_cost_per_m = entry.input_cost_per_token * 1_000_000.0;
                model.output_cost_per_m = entry.output_cost_per_token * 1_000_000.0;
                // A price now set: a model the connect panel left unpriced has one.
                model.unpriced = false;
                if entry.cache_read_input_token_cost > 0.0 {
                    model.cache_read_cost_per_m = entry.cache_read_input_token_cost * 1_000_000.0;
                }
                if entry.cache_creation_input_token_cost > 0.0 {
                    model.cache_creation_cost_per_m =
                        entry.cache_creation_input_token_cost * 1_000_000.0;
                }
                tracing::info!(
                    model = %model.id,
                    input_per_m = model.input_cost_per_m,
                    output_per_m = model.output_cost_per_m,
                    "pricing updated from LiteLLM"
                );
                models_updated += 1;
            } else {
                tracing::debug!(model = %model.id, "no LiteLLM price match — skipping");
            }
        }
    }

    // Persist updated providers.json.
    let json = serde_json::to_string_pretty(&providers)
        .map_err(|e| AppError::Other(format!("serialize providers: {e}")))?;
    std::fs::write(&providers_path, json)
        .map_err(|e| AppError::Other(format!("write providers.json: {e}")))?;

    // Reload router in state so in-memory pricing is immediately up to date.
    let updated_router = crate::provider_router::ProviderRouter::load()?;
    *state.router.lock() = updated_router;

    // Persist the refresh timestamp to settings.
    let _ = crate::settings::update_settings(|s| s.last_pricing_refresh = Some(fetched_at.clone()));

    // A model that had no price when its spend was recorded left $0 rows in
    // the ledger; now that it may have one, price them.
    let events_repriced = reprice_ledger(&state.db)? as u32;

    Ok(RefreshPricingResult {
        models_updated,
        models_total,
        fetched_at,
        events_repriced,
    })
}

/// `app_meta` flag: legacy `'computed'` $0 rows have been classified once.
const LEDGER_UNPRICED_CLASSIFIED: &str = "ledger_unpriced_classify_v1";
/// `app_meta` flag: rows billed at a known-wrong builtin price were fixed.
const LEDGER_STALE_PRICES_FIXED: &str = "ledger_stale_price_fix_2026_10_v1";
/// `app_meta` flag: rows billed with GPT-4o / GPT-4o mini cached input at the
/// full input price were fixed. Separate from [`LEDGER_STALE_PRICES_FIXED`]
/// because installs upgraded from v0.4.89+ already carry that flag.
const LEDGER_STALE_PRICES_FIXED_GPT4O: &str = "ledger_stale_price_fix_2026_11_gpt4o_v1";
/// The models the GPT-4o cached-input correction covers.
const GPT4O_STALE_IDS: &[&str] = &["gpt-4o", "gpt-4o-mini"];
/// Held for a whole [`reprice_ledger`] call. Startup, Refresh pricing and
/// Price them now can overlap; without it two calls could both see a
/// one-time flag unset and run its pass twice (the October pass would then
/// scale DIRECT stages twice). A dedicated lock rather than claiming the
/// flag first, so a pass that fails is retried on the next call.
static REPRICE_LEDGER_LOCK: parking_lot::Mutex<()> = parking_lot::const_mutex(());

/// Price every unpriced ledger row with the catalog as it stands now (rows
/// whose model is still unpriced stay at $0, marked `'unpriced'`; an
/// explicit $0 marks them `'computed'`), and every row priced on Claude
/// Code's canonical name whose own model has a price by now. Runs once at
/// startup, after a pricing refresh, and on demand — one call at a time
/// ([`REPRICE_LEDGER_LOCK`]). Prices are resolved WITHOUT the DB lock
/// (one cached catalog load), each write batch is one transaction, and the
/// two one-time passes — classifying legacy $0 rows and correcting spend
/// billed at a known-wrong builtin price — are gated by `app_meta` flags so
/// a launch does not rescan the whole ledger. Returns the rows whose price
/// changed, whichever pass changed it.
pub(crate) fn reprice_ledger(db: &Arc<parking_lot::Mutex<crate::db::Db>>) -> AppResult<usize> {
    // Taken before any DB lock, never while holding one.
    let _pass = REPRICE_LEDGER_LOCK.lock();
    let router = crate::token_engine::catalog();
    let price = |m: &str| crate::token_engine::lookup_in(router.as_deref(), m);

    let mut n = 0usize;
    if db.lock().meta_get(LEDGER_STALE_PRICES_FIXED)?.is_none() {
        // Fresh pass over every stale id: covers the GPT-4o fix too.
        let mut ids: Vec<&str> = crate::provider_router::STALE_BUILTIN_PRICES.iter().map(|(id, _)| *id).collect();
        ids.dedup();
        n += fix_stale_prices(db, &price, &ids, true)?;
        let d = db.lock();
        d.meta_set(LEDGER_STALE_PRICES_FIXED, "done")?;
        d.meta_set(LEDGER_STALE_PRICES_FIXED_GPT4O, "done")?;
    } else if db.lock().meta_get(LEDGER_STALE_PRICES_FIXED_GPT4O)?.is_none() {
        // Upgraded past the October pass: correct the GPT-4o rows only. Its
        // change is not a uniform rescale, so DIRECT stages are never scaled.
        n += fix_stale_prices(db, &price, GPT4O_STALE_IDS, false)?;
        db.lock().meta_set(LEDGER_STALE_PRICES_FIXED_GPT4O, "done")?;
    }

    let classify_legacy = db.lock().meta_get(LEDGER_UNPRICED_CLASSIFIED)?.is_none();
    let candidates = db.lock().reprice_candidates(classify_legacy)?;
    let plan = crate::db::plan_reprice(&candidates, &price);
    let d = db.lock();
    n += d.apply_reprice(&plan)?;
    if classify_legacy {
        d.meta_set(LEDGER_UNPRICED_CLASSIFIED, "done")?;
    }
    Ok(n)
}

/// One-time: re-price `'computed'` ledger rows of `ids` — models an earlier
/// release priced wrong (Opus 4.6 at $15/$75, Sonnet 5 at $3/$15, GPT-4o and
/// GPT-4o mini with cached input at $0 — `provider_router::STALE_BUILTIN_PRICES`)
/// — at today's price, and with `scale_direct` their DIRECT run figures too.
/// Ledger rows are recomputed from their tokens (idempotent: a re-run lands
/// on the same cost); run stages (no cache split persisted) are scaled by the
/// uniform correction factor, which is only applied when today's price is a
/// uniform rescale of the stale one (so the GPT-4o entries, whose input and
/// output prices didn't change, correct ledger rows only). The caller gates
/// each pass with its `app_meta` flag: `ledger_stale_price_fix_2026_10_v1`
/// runs every id; installs that already had it get a GPT-4o-only pass under
/// `ledger_stale_price_fix_2026_11_gpt4o_v1`, with no stage scaling. Returns
/// the ledger rows whose cost changed.
fn fix_stale_prices(
    db: &Arc<parking_lot::Mutex<crate::db::Db>>,
    price: &dyn Fn(&str) -> crate::token_engine::PriceLookup,
    ids: &[&str],
    scale_direct: bool,
) -> AppResult<usize> {
    let mut ratios: Vec<(String, f64)> = Vec::new();
    for id in ids.iter().filter(|_| scale_direct) {
        // The first listed tuple is the full stale default.
        let Some((_, stale)) = crate::provider_router::STALE_BUILTIN_PRICES.iter().find(|(i, _)| i == id) else { continue };
        let Some(now) = price(id).prices() else { continue };
        let cols = [now.input_per_m, now.output_per_m, now.cache_read_per_m, now.cache_creation_per_m];
        let r = cols[0] / stale[0];
        if cols.iter().zip(stale.iter()).all(|(n, s)| (n / s - r).abs() < 1e-9) && r < 1.0 {
            ratios.push((id.to_string(), r));
        }
    }
    let patterns: Vec<String> = ids.iter().map(|id| format!("%{id}%")).collect();
    let pattern_refs: Vec<&str> = patterns.iter().map(String::as_str).collect();
    let rows: Vec<crate::db::RepriceCandidate> = db
        .lock()
        .stale_price_candidates(&pattern_refs)?
        .into_iter()
        .filter(|r| ids.contains(&crate::token_engine::normalize_model_id(&r.model).as_str()))
        .collect();
    let plan = crate::db::plan_reprice(&rows, price);
    let d = db.lock();
    let repriced = d.apply_reprice(&plan)?;
    let stages = d.fix_stale_direct_prices(&ratios)?;
    if repriced + stages > 0 {
        tracing::info!(rows = repriced, stages, "corrected spend billed at a stale builtin price");
    }
    Ok(repriced)
}

/// Re-price the ledger's unpriced rows on demand (Settings › Usage, next to
/// the "unpriced" notice). Returns how many rows changed price.
#[tauri::command]
pub async fn reprice_spend(state: State<'_, AppState>) -> AppResult<u32> {
    Ok(reprice_ledger(&state.db)? as u32)
}

/// What one Talk conversation has cost so far, from the ledger: the
/// director's rounds and its sub-agents' runs, cache-aware, plus the same
/// tokens priced on the strong tier (what the conversation would have cost
/// with no delegation) for the Companion's "saved" figure.
#[tauri::command]
pub async fn get_thread_cost(
    state: State<'_, AppState>,
    thread_id: String,
) -> AppResult<crate::db::ThreadCost> {
    let strong = crate::settings::load_settings()
        .ok()
        .and_then(|s| s.model_tiers.get("strong").cloned())
        .and_then(|m| crate::token_engine::prices_for(&m));
    state.db.lock().thread_cost(&thread_id, strong.as_ref())
}

/// What the Claude Code session in one Run terminal has used: its last
/// prompt against the model's context window, its spend and cache share from
/// the ledger, and its model. For the Run Companion's Context section.
/// `None` for a terminal with no current Claude Code session (a shell, a dev
/// server, another agent CLI, a session that ended, hooks off), one the
/// ledger holds no row for yet, and while another session may have taken its
/// place (`transcripts::session_usage`). Read-only; the transcript is read on
/// a blocking thread.
#[tauri::command]
pub async fn get_session_usage(
    state: State<'_, AppState>,
    terminal_id: String,
) -> AppResult<Option<crate::transcripts::SessionUsage>> {
    let db = Arc::clone(&state.db);
    tauri::async_runtime::spawn_blocking(move || {
        if !crate::claude_hooks::sessions_known() {
            return Ok(None);
        }
        crate::transcripts::terminal_usage(&db, &crate::transcripts::projects_root(), &terminal_id)
    })
    .await
    .map_err(|e| AppError::Other(format!("session usage: {e}")))?
}

/// What every request of one project carries (#959): the fixed context
/// measured from its recent transcripts (its root and its workspaces'
/// worktrees; Direct stages' CLI sessions left out), priced at its usual
/// model and cache rate, and the CLAUDE.md chain, skills and agents that
/// make it up as estimates (`request_context`). Read-only: no file is
/// edited, no MCP server contacted, nothing leaves the Mac.
#[tauri::command]
pub async fn get_request_context(
    state: State<'_, AppState>,
    project_id: String,
) -> AppResult<crate::request_context::RequestContext> {
    let db = Arc::clone(&state.db);
    tauri::async_runtime::spawn_blocking(move || {
        let (path, cwds, direct) = {
            let db = db.lock();
            let Some(project) = db.get_project(&project_id)? else {
                return Err(AppError::Other(format!("project not found: {project_id}")));
            };
            let mut cwds = vec![project.path.clone()];
            for (_, pid, worktree) in db.list_workspace_paths()? {
                if pid == project_id && !cwds.contains(&worktree) {
                    cwds.push(worktree);
                }
            }
            (project.path, cwds, db.direct_cli_session_ids()?)
        };
        let home = dirs::home_dir();
        Ok(crate::request_context::request_context(
            &crate::transcripts::projects_root(),
            home.as_deref(),
            std::path::Path::new(&path),
            &cwds,
            &direct,
        ))
    })
    .await
    .map_err(|e| AppError::Other(format!("request context: {e}")))?
}

/// Answer a turn-limit card: the extra turns to give the paused writing
/// sub-agent, or none to accept its partial report and let the director go on.
#[tauri::command]
pub async fn respond_subagent_cap(
    state: State<'_, AppState>,
    call_id: String,
    extra_turns: Option<u32>,
) -> AppResult<()> {
    state.chat.cap_gate.respond(&call_id, extra_turns.map(|n| n as usize));
    Ok(())
}

/// The turn-limit cards still waiting on a thread — a reloaded webview asks
/// for them when it opens the thread (the parked turn outlives the view).
#[tauri::command]
pub async fn pending_subagent_caps(
    state: State<'_, AppState>,
    thread_id: String,
) -> AppResult<Vec<crate::chat_engine::SubagentCapEvent>> {
    Ok(state.chat.cap_gate.pending_for_thread(&thread_id))
}

/// The approval cards still waiting on a thread, oldest first — a reloaded
/// webview asks for them when it opens the thread (the parked turn outlives
/// the view, and a card no longer times out on its own).
#[tauri::command]
pub async fn pending_approvals(
    state: State<'_, AppState>,
    thread_id: String,
) -> AppResult<Vec<crate::chat_engine::ApprovalRequestEvent>> {
    Ok(state.chat.approvals().pending_for_thread(&thread_id))
}

/// Give a finished sub-agent more turns (`extra_turns` `None` = no limit),
/// optionally with a message from the user (an answer to the question it
/// stopped on, or a steer). Runs to completion; the report row is rewritten
/// via `chat://message-updated`.
#[tauri::command]
pub async fn continue_subagent(
    app: AppHandle,
    state: State<'_, AppState>,
    call_id: String,
    instruction: Option<String>,
    extra_turns: Option<u32>,
) -> AppResult<()> {
    state
        .chat
        .continue_subagent(app, call_id, instruction, extra_turns.map(|n| n as usize))
        .await
}

// ─── Settings ─────────────────────────────────────────────────────

#[tauri::command]
pub async fn get_settings() -> AppResult<crate::settings::AppSettings> {
    crate::settings::load_settings()
}

/// The path of `settings.json` when it exists but can't be parsed (the app
/// then shows defaults and refuses every save), else `None`. Path only —
/// never the file's contents.
#[tauri::command]
pub async fn unreadable_settings_path() -> AppResult<Option<String>> {
    Ok(crate::settings::unreadable_settings_path())
}

#[tauri::command]
pub async fn save_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    settings: crate::settings::AppSettings,
) -> AppResult<()> {
    // The sync opt-ins are owned by `set_sync_pref`; a stale read-modify-write
    // from a settings pane must never flip them — carried over from disk.
    let hooks_before = crate::settings::load_settings().ok().and_then(|s| s.claude_hooks_enabled);
    let hooks_flipped = crate::claude_hooks::toggled(hooks_before, settings.claude_hooks_enabled);
    let menu_bar = crate::menu_bar::enabled(&settings);
    crate::settings::save_settings_from_ui(settings)?;
    // A key or base URL may have changed: re-detect gateways on the next read.
    state.gateways.invalidate();
    if hooks_flipped {
        sync_claude_hooks_later(&state.db);
    }
    // "Show in menu bar" takes effect at once.
    crate::menu_bar::apply_setting(&app, menu_bar);
    Ok(())
}

/// "Notify me elsewhere" (#964): the saved switch and webhook URL (off, with
/// no URL, by default).
#[tauri::command]
pub async fn get_notify_elsewhere() -> AppResult<crate::notify_elsewhere::NotifySettings> {
    Ok(crate::notify_elsewhere::current())
}

/// Save "Notify me elsewhere" — the only writer of its two settings. The URL
/// is validated first (https, or http to this Mac only); turning on needs one.
#[tauri::command]
pub async fn set_notify_elsewhere(enabled: bool, url: String) -> AppResult<crate::notify_elsewhere::NotifySettings> {
    crate::notify_elsewhere::save(enabled, &url)
}

/// "Read Run cost from Claude Code's telemetry" (#1304): the saved switch,
/// the user's own telemetry preference or a source that couldn't be read
/// (either keeps the switch from doing anything) and whether the receiver
/// listens. Off the async runtime: the configuration profile is read
/// through `plutil`.
#[tauri::command]
pub async fn get_run_cost_telemetry() -> AppResult<crate::otel_run_cost::RunCostTelemetryStatus> {
    tokio::task::spawn_blocking(crate::otel_run_cost::status)
        .await
        .map_err(|e| AppError::Other(format!("telemetry status task failed: {e}")))
}

/// Save "Read Run cost from Claude Code's telemetry", its only writer.
/// Turning it on probes the login shell again and saves "on" only without a
/// telemetry preference of the user's own; it starts nothing until a Run
/// terminal opens. Turning it off stops the receiver at once.
#[tauri::command]
pub async fn set_run_cost_telemetry(enabled: bool) -> AppResult<crate::otel_run_cost::RunCostTelemetryStatus> {
    tokio::task::spawn_blocking(move || crate::otel_run_cost::set(enabled))
        .await
        .map_err(|e| AppError::Other(format!("telemetry switch task failed: {e}")))?
}

/// "Send a test": the test message to `url` (the field's value, saved or
/// not), once, without retrying. The error names the cause, never the URL.
#[tauri::command]
pub async fn notify_elsewhere_test(url: String) -> AppResult<()> {
    crate::notify_elsewhere::send_test(&url).await.map_err(AppError::Other)
}

/// The read-only preview in Settings: the body's fields for a checkpoint gate
/// and every `event` value.
#[tauri::command]
pub async fn notify_elsewhere_preview() -> AppResult<crate::notify_elsewhere::Preview> {
    Ok(crate::notify_elsewhere::preview())
}

/// Install or strip the Claude Code hooks in every active managed worktree
/// to match the setting (#533), off the caller's path (CLI version probe).
pub fn sync_claude_hooks_later(db: &std::sync::Arc<parking_lot::Mutex<crate::db::Db>>) {
    let db = std::sync::Arc::clone(db);
    tauri::async_runtime::spawn_blocking(move || {
        let bin = crate::mcp_setup::resolve_mcp_binary().ok();
        crate::claude_hooks::sync_all_workspaces(&db, bin.as_deref());
    });
}

// ─── Updater (channels + launch alert) ────────────────────────────

/// The persisted update channel: `"stable"` (default) or `"beta"`.
#[tauri::command]
pub async fn get_update_channel() -> AppResult<String> {
    Ok(crate::settings::update_channel().as_str().to_string())
}

/// Persist the update channel. Only writer of `updateChannel`.
#[tauri::command]
pub async fn set_update_channel(
    channel: String,
    pending: State<'_, crate::updater::PendingUpdate>,
) -> AppResult<String> {
    let parsed = crate::updater::UpdateChannel::parse(&channel)
        .ok_or_else(|| AppError::Other(format!("unknown update channel: {channel}")))?;
    crate::settings::set_update_channel(parsed)?;
    *pending.0.lock().map_err(|e| AppError::Other(e.to_string()))? = None;
    Ok(parsed.as_str().to_string())
}

/// The version the user chose to skip in the launch alert, if any.
#[tauri::command]
pub async fn get_skipped_update_version() -> AppResult<Option<String>> {
    Ok(crate::settings::skipped_update_version())
}

/// Persist (or clear) the skipped version. Only writer of `skippedUpdateVersion`.
#[tauri::command]
pub async fn set_skipped_update_version(version: Option<String>) -> AppResult<()> {
    crate::settings::set_skipped_update_version(version)
}

/// Check the current channel's manifest. Stable reads the endpoints in
/// `tauri.conf.json`; beta overrides them with `updater::BETA_ENDPOINTS`.
/// The pubkey always comes from the plugin config. The found update is
/// kept for `updater_install`.
#[tauri::command]
pub async fn updater_check(
    app: AppHandle,
    pending: State<'_, crate::updater::PendingUpdate>,
) -> AppResult<Option<crate::updater::UpdateInfo>> {
    use tauri_plugin_updater::UpdaterExt;
    let channel = crate::settings::update_channel();
    let mut builder = app.updater_builder();
    if let Some(eps) = crate::updater::endpoint_override(channel) {
        let urls = eps
            .into_iter()
            .map(|e| tauri::Url::parse(e).map_err(|err| AppError::Other(err.to_string())))
            .collect::<AppResult<Vec<_>>>()?;
        builder = builder
            .endpoints(urls)
            .map_err(|e| AppError::Other(e.to_string()))?;
    }
    let updater = builder.build().map_err(|e| AppError::Other(e.to_string()))?;
    let found = updater.check().await.map_err(|e| AppError::Other(e.to_string()))?;
    let info = found.as_ref().map(|u| crate::updater::UpdateInfo {
        version: u.version.clone(),
        current_version: u.current_version.clone(),
        date: crate::updater::manifest_date(&u.raw_json),
        body: u.body.clone(),
        channel,
    });
    // The channel may have changed while the check was in flight: drop a
    // result that no longer matches, so it can't be shown or installed.
    if crate::settings::update_channel() != channel {
        return Ok(None);
    }
    *pending.0.lock().map_err(|e| AppError::Other(e.to_string()))? = found.map(|u| (channel, u));
    Ok(info)
}

/// Download + install the update found by the last `updater_check`,
/// streaming progress on `on_event`. The frontend relaunches afterwards.
#[tauri::command]
pub async fn updater_install(
    pending: State<'_, crate::updater::PendingUpdate>,
    on_event: tauri::ipc::Channel<crate::updater::DownloadEvent>,
) -> AppResult<()> {
    use crate::updater::DownloadEvent;
    let update = pending
        .0
        .lock()
        .map_err(|e| AppError::Other(e.to_string()))?
        .clone()
        .ok_or_else(|| AppError::Other("No update to install — check again".into()))?;
    let (found_on, update) = update;
    if found_on != crate::settings::update_channel() {
        return Err(AppError::Other("The update channel changed — check again".into()));
    }
    let mut started = false;
    let progress = on_event.clone();
    update
        .download_and_install(
            move |chunk_length, content_length| {
                if !started {
                    started = true;
                    let _ = progress.send(DownloadEvent::Started { content_length });
                }
                let _ = progress.send(DownloadEvent::Progress { chunk_length });
            },
            move || {
                let _ = on_event.send(DownloadEvent::Finished);
            },
        )
        .await
        .map_err(|e| AppError::Other(e.to_string()))?;
    Ok(())
}

#[tauri::command]
pub async fn save_git_credentials(host: String, username: String, token: String) -> AppResult<()> {
    crate::settings::save_git_credentials(&host, &username, &token)
}

/// Persist the full provider catalog to ~/.octopush/providers.json.
#[tauri::command]
pub async fn save_providers(
    state: State<'_, AppState>,
    providers: Vec<crate::provider_router::ProviderConfig>,
) -> AppResult<()> {
    apply_provider_catalog(&state, &providers)
}

/// Validate and write the provider catalog, then reload the in-memory router
/// so `list_providers`/`list_models` reflect the write immediately (else a
/// just-enabled provider stays invisible until an app restart — which
/// strands genesis's inline-key readiness check). `save_providers` and the
/// backend key writer ([`store_provider_key`]) share it.
fn apply_provider_catalog(state: &AppState, providers: &[crate::provider_router::ProviderConfig]) -> AppResult<()> {
    crate::provider_router::validate_providers(providers).map_err(crate::error::AppError::Other)?;
    // A model added under a builtin id is refused; one stored before is kept (#1337).
    let stored: Vec<crate::provider_router::ProviderConfig> =
        state.router.lock().list_providers().into_iter().cloned().collect();
    crate::provider_router::refuse_new_builtin_duplicates(&stored, providers).map_err(crate::error::AppError::Other)?;
    crate::provider_router::write_providers(providers)?;
    let updated = crate::provider_router::ProviderRouter::load()?;
    *state.router.lock() = updated;
    state.gateways.invalidate();
    Ok(())
}

/// The backend half of the one key writer, for a key read in the backend
/// (an environment key, `connect_env_key`), so its value doesn't pass
/// through the webview on the way in: the same two writes the genesis key
/// field makes through `lib/providerKey.ts` — the provider turned on in the
/// catalog (`save_providers`' path), then the key merged into
/// `settings.providerKeys` under the settings write lock. Once stored it is
/// a key like any other (`get_settings` returns `providerKeys`). The value
/// is never logged or returned by this path.
fn store_provider_key(state: &AppState, provider: &str, key: &str) -> AppResult<()> {
    let mut list: Vec<crate::provider_router::ProviderConfig> =
        state.router.lock().list_providers().into_iter().cloned().collect();
    if crate::provider_router::enable_provider(&mut list, provider).map_err(AppError::Other)? {
        apply_provider_catalog(state, &list)?;
    }
    crate::settings::set_provider_key(provider, key)?;
    state.gateways.invalidate();
    Ok(())
}

// ─── First-run connections (#1319) ────────────────────────────────

/// The connect panel's rows: what this Mac already has to run a crew on. It
/// asks each CLI for its version, asks Ollama for its models on its loopback
/// address, checks the app's and the login shell's environment for key
/// variables (presence only) and reads which keys Octopush's settings hold.
/// No sign-in check, no other application's files or Keychain items, nothing
/// sent off the Mac, never a key's value (`connection::detect`). Never
/// cached: each call probes again.
#[tauri::command]
pub async fn detect_connections(state: State<'_, AppState>) -> AppResult<crate::connection::Connections> {
    let providers: Vec<crate::provider_router::ProviderConfig> =
        state.router.lock().list_providers().into_iter().cloned().collect();
    let (keys, base_urls, preferred) = {
        let s = crate::settings::load_settings().unwrap_or_default();
        (s.provider_keys, s.provider_base_urls, s.preferred_connection)
    };
    Ok(crate::connection::detect(providers, keys, base_urls, preferred).await)
}

/// What the model server behind `provider_name` has: each model's size,
/// quantisation, contexts, tools and vision, asked of the server itself
/// (`local_models::discover`). Only the builtin `ollama` and the person's own
/// providers, and only on a base URL on this Mac; any other is never asked.
/// No key is sent, no redirect followed, all of it within 3 s. Never cached.
#[tauri::command]
pub async fn discover_local_models(state: State<'_, AppState>, provider_name: String) -> AppResult<crate::local_models::LocalModels> {
    let providers: Vec<crate::provider_router::ProviderConfig> =
        state.router.lock().list_providers().into_iter().cloned().collect();
    let base_urls = crate::settings::load_settings().unwrap_or_default().provider_base_urls;
    crate::local_models::discover(&providers, &base_urls, &provider_name, crate::local_models::DISCOVERY_BUDGET).await
}

/// "Use Claude Code": `claude auth status --json` (only on this click; up to
/// 15 s, since it may refresh the sign-in) and `claude --version`. The
/// sign-in end it reports is stored like Readiness's Check again; signed in,
/// the choice is remembered (`settings.preferredConnection`).
#[tauri::command]
pub async fn connect_claude_cli(app: AppHandle, state: State<'_, AppState>) -> AppResult<crate::connection::CliConnect> {
    let (sign_in, version) = tokio::task::spawn_blocking(crate::connection::probe_claude_connect)
        .await
        .map_err(|e| AppError::Other(format!("sign-in check failed: {e}")))?;
    let now = chrono::Utc::now().to_rfc3339();
    if let Ok(Some(expires_at)) = crate::claude_login::apply_probe(&state.db.lock(), sign_in.login, &now) {
        let _ = app.emit(crate::claude_login::LOGIN_EVENT, serde_json::json!({ "expiresAt": expires_at }));
    }
    let result = crate::connection::claude_connect(&sign_in, version);
    if result.sign_in == crate::connection::SignIn::SignedIn {
        crate::connection::remember(crate::connection::ConnectionId::ClaudeCode, None)?;
    }
    Ok(result)
}

/// "Use Codex": `codex login status` (only on this click; its exit code only,
/// what it prints is never read) and `codex --version`. Signed in, the
/// choice is remembered.
#[tauri::command]
pub async fn connect_codex_cli() -> AppResult<crate::connection::CliConnect> {
    let (login, version) = tokio::task::spawn_blocking(crate::connection::probe_codex_connect)
        .await
        .map_err(|e| AppError::Other(format!("sign-in check failed: {e}")))?;
    let result = crate::connection::codex_connect(login, version);
    if result.sign_in == crate::connection::SignIn::SignedIn {
        crate::connection::remember(crate::connection::ConnectionId::Codex, None)?;
    }
    Ok(result)
}

/// "Use that key": read `provider`'s key variable (only on this click), check
/// it against the provider's model list, and unless the provider refused it,
/// copy it into Octopush's settings through the key writer
/// ([`store_provider_key`]) and remember the choice. Returns the check, never
/// the value.
#[tauri::command]
pub async fn connect_env_key(state: State<'_, AppState>, provider: String) -> AppResult<crate::connection::KeyCheck> {
    let providers: Vec<crate::provider_router::ProviderConfig> =
        state.router.lock().list_providers().into_iter().cloned().collect();
    let base_urls = crate::settings::load_settings().map(|s| s.provider_base_urls).unwrap_or_default();
    let target = crate::connection::key_target(&providers, &base_urls, &provider)?;
    let check = move |key: String| async move {
        crate::connection::check_key(&target, &key, crate::connection::KEY_CHECK_TIMEOUT).await
    };
    let write = |p: &str, k: &str| store_provider_key(&state, p, k);
    let result = crate::connection::copy_env_key(&provider, crate::connection::env_value, check, write).await?;
    if result.saved {
        if let Some(id) = crate::connection::ConnectionId::for_key_provider(&provider) {
            crate::connection::remember(id, None)?;
        }
    }
    Ok(result)
}

/// Check a key against the provider's model list (a `GET`: no tokens, no
/// ledger row), on the base URL the calls use. `key` is a key the user just
/// typed, checked before it is saved; `None` checks the one Octopush holds.
/// The one request first-run setup sends off the Mac, and only on a click.
#[tauri::command]
pub async fn check_provider_key(
    state: State<'_, AppState>,
    provider: String,
    key: Option<String>,
) -> AppResult<crate::connection::KeyCheck> {
    let providers: Vec<crate::provider_router::ProviderConfig> =
        state.router.lock().list_providers().into_iter().cloned().collect();
    let (target, key) = {
        let s = crate::settings::load_settings().unwrap_or_default();
        let target = crate::connection::key_target(&providers, &s.provider_base_urls, &provider)?;
        let key = match key.map(|k| k.trim().to_string()).filter(|k| !k.is_empty()) {
            Some(k) => k,
            None => s
                .provider_keys
                .get(&provider)
                .map(|k| k.trim().to_string())
                .filter(|k| !k.is_empty())
                .ok_or_else(|| AppError::Other(format!("No key is saved for {provider}.")))?,
        };
        (target, key)
    };
    Ok(crate::connection::check_key(&target, &key, crate::connection::KEY_CHECK_TIMEOUT).await)
}

/// Remember (or, with `None`, forget) the connection crews run on, with the
/// one model a single-model connection runs. A CLI is remembered only by its
/// sign-in check (`connect_claude_cli`, `connect_codex_cli`), and a key
/// connection only once Octopush holds that key.
///
/// Ollama with a model the catalog can't place on it gets that model added
/// to Ollama's entry (`connection::list_model`), so the crew's stages route
/// to it; never one another provider lists by that id.
#[tauri::command]
pub async fn choose_connection(state: State<'_, AppState>, connection: Option<String>, model: Option<String>) -> AppResult<()> {
    use crate::connection::ConnectionId;
    let Some(raw) = connection else {
        return crate::settings::set_preferred_connection(None);
    };
    let id = ConnectionId::parse(&raw).ok_or_else(|| AppError::Other(format!("Unknown connection '{raw}'.")))?;
    if id.is_cli() {
        return Err(AppError::Other("A CLI connects through its sign-in check.".into()));
    }
    if let Some(provider) = id.key_provider() {
        if crate::settings::get_provider_key(provider).is_none() {
            return Err(AppError::Other(format!("Octopush holds no {provider} key yet.")));
        }
    }
    let model = model.map(|m| m.trim().to_string()).filter(|m| !m.is_empty());
    if matches!(id, ConnectionId::Ollama | ConnectionId::Compatible) && model.is_none() {
        return Err(AppError::Other("Pick a model for this connection first.".into()));
    }
    if let (ConnectionId::Ollama, Some(m)) = (id, model.as_deref()) {
        let mut list: Vec<crate::provider_router::ProviderConfig> =
            state.router.lock().list_providers().into_iter().cloned().collect();
        let placed = state.router.lock().find_model(m).is_some_and(|(p, _)| p.name == "ollama");
        if !placed && crate::connection::list_model(&mut list, "ollama", m).map_err(AppError::Other)? {
            apply_provider_catalog(&state, &list)?;
        }
    }
    crate::connection::remember(id, model.as_deref())
}

/// The connect panel's OpenAI-compatible form: add a provider for the server
/// at `base_url` that runs `model`, with `key` when it takes one
/// (`connection::compatible_plan`: a key only over https or to this Mac, no
/// key only for a server on this Mac; `compatible_model_free`: a model id no
/// provider lists yet). A key is checked against the
/// server's model list first (`check_key`, built from the provider being
/// added, so it goes only where its calls will); refused, nothing is added.
/// Otherwise the provider is added through `save_providers`' path, the key
/// stored through the key writer and the connection chosen. Returns the
/// provider's name and the check, never the key.
#[tauri::command]
pub async fn add_compatible_connection(
    state: State<'_, AppState>,
    base_url: String,
    key: Option<String>,
    model: String,
) -> AppResult<crate::connection::CompatibleAdded> {
    use crate::connection::{CompatibleAdded, ConnectionId, KeyVerdict};
    let key = key.map(|k| k.trim().to_string()).filter(|k| !k.is_empty());
    let providers = || -> Vec<crate::provider_router::ProviderConfig> {
        state.router.lock().list_providers().into_iter().cloned().collect()
    };
    let settings = crate::settings::load_settings().unwrap_or_default();
    let taken = |list: &[crate::provider_router::ProviderConfig]| -> Vec<String> {
        list.iter()
            .map(|p| p.name.clone())
            .chain(settings.provider_keys.keys().cloned())
            .chain(settings.provider_base_urls.keys().cloned())
            .collect()
    };
    let plan = crate::connection::compatible_plan(&base_url, key.is_some(), &model, &taken(&providers())).map_err(AppError::Other)?;
    // Never an id another provider lists: the added server would take its
    // calls and prices (an OpenAI key's `gpt-4o` stages, at no price).
    crate::connection::compatible_model_free(&providers(), &plan.model).map_err(AppError::Other)?;
    let provider = crate::connection::compatible_provider(&plan);
    let check = match &key {
        Some(k) => {
            let target = crate::connection::key_target(std::slice::from_ref(&provider), &HashMap::new(), &plan.name)?;
            let check = crate::connection::check_key(&target, k, crate::connection::KEY_CHECK_TIMEOUT).await;
            if check.verdict == KeyVerdict::Refused {
                return Ok(CompatibleAdded { name: plan.name, check: Some(check), saved: false });
            }
            Some(check)
        }
        None => None,
    };
    // The catalog as it is now (the check took a moment): the name must still be free.
    let mut list = providers();
    if list.iter().any(|p| p.name.eq_ignore_ascii_case(&plan.name)) {
        return Err(AppError::Other(format!("A provider named {} was just added. Try again.", plan.name)));
    }
    crate::connection::compatible_model_free(&list, &plan.model).map_err(AppError::Other)?;
    list.push(provider);
    apply_provider_catalog(&state, &list)?;
    if let Some(k) = &key {
        crate::settings::set_provider_key(&plan.name, k)?;
        state.gateways.invalidate();
    }
    crate::connection::remember(ConnectionId::Compatible, Some(plan.model.as_str()))?;
    Ok(CompatibleAdded { name: plan.name, check: check.map(|c| crate::connection::KeyCheck { saved: true, ..c }), saved: true })
}

/// What each stage of a crew runs on under a connection: the model and
/// substrate overrides for `create_run` (`stage_overrides`,
/// `stage_substrates`) and `estimate_run_cost`. `model` is the one model a
/// single-model connection runs (or a tier's last fallback).
#[tauri::command]
pub async fn connection_lineup(
    state: State<'_, AppState>,
    connection: String,
    pipeline_id: String,
    model: Option<String>,
) -> AppResult<Vec<crate::connection::StageChoice>> {
    use crate::connection::{lineup, ConnectionId, LineupStage, LiveCatalog};
    let id = ConnectionId::parse(&connection).ok_or_else(|| AppError::Other(format!("Unknown connection '{connection}'.")))?;
    let stages: Vec<LineupStage> = state
        .db
        .lock()
        .get_pipeline_stages(&pipeline_id)?
        .into_iter()
        .map(|s| LineupStage { position: s.position, model: s.agent_model })
        .collect();
    if stages.is_empty() {
        return Err(AppError::Other(format!("pipeline '{pipeline_id}' not found or has no stages")));
    }
    let tiers = crate::settings::load_settings().map(|s| s.model_tiers).unwrap_or_default();
    lineup(id, &stages, &LiveCatalog::load(), &tiers, model.as_deref()).map_err(|e| AppError::Other(e.message()))
}

/// Return the built-in provider defaults (for "reset to defaults" in the UI).
#[tauri::command]
pub fn get_default_providers() -> Vec<crate::provider_router::ProviderConfig> {
    crate::provider_router::default_providers_list()
}

// ─── Issue tracker commands ───────────────────────────────────────

/// Build a Jira client from saved settings, or a clear error if unconfigured.
fn jira_client() -> AppResult<crate::issue_tracker::jira::JiraClient> {
    let cfg = crate::settings::get_issue_tracker_config()
        .ok_or_else(|| AppError::Other("Issue tracker not configured".into()))?;
    Ok(crate::issue_tracker::jira::JiraClient::new(cfg))
}

/// The tracker a project reads, ready to call (#1127).
enum ProjectTracker {
    Jira(crate::issue_tracker::jira::JiraClient),
    Epiku(crate::issue_tracker::epiku::EpikuClient),
}

/// Whether Jira and Epiku each have a saved connection
/// (`issue_tracker::configured`).
fn trackers_configured(settings: &crate::settings::AppSettings) -> (bool, bool) {
    crate::issue_tracker::configured(settings)
}

/// The client for `project_id`'s tracker (`resolve_tracker`). Without a
/// project, Jira, as before projects could choose.
fn project_tracker(state: &AppState, project_id: Option<&str>) -> AppResult<ProjectTracker> {
    use crate::issue_tracker::TrackerKind;
    let Some(project_id) = project_id else {
        return Ok(ProjectTracker::Jira(jira_client()?));
    };
    let (choice, epiku_project) = state.db.lock().project_issue_tracker(project_id)?;
    let settings = crate::settings::load_settings()?;
    let (jira, epiku) = trackers_configured(&settings);
    match crate::issue_tracker::resolve_tracker(choice.as_deref(), jira, epiku) {
        Some(TrackerKind::Jira) => Ok(ProjectTracker::Jira(jira_client()?)),
        Some(TrackerKind::Epiku) => {
            let mut cfg = settings.epiku.unwrap_or_default();
            if let Some(project) = epiku_project {
                cfg.project = project;
            }
            let store = crate::issue_tracker::epiku::token_store();
            Ok(ProjectTracker::Epiku(crate::issue_tracker::epiku::client_from(&cfg, &*store)?))
        }
        None => Err(AppError::Other("This project has no issue tracker.".into())),
    }
}

/// The backlog: the user's assigned, not-done Jira issues, or the Epiku
/// project's stories that aren't done (Epiku has no assignee filter yet).
#[tauri::command]
pub async fn list_my_issues(
    state: State<'_, AppState>,
    project_id: Option<String>,
) -> AppResult<Vec<crate::issue_tracker::Issue>> {
    use crate::issue_tracker::IssueTracker;
    match project_tracker(&state, project_id.as_deref())? {
        ProjectTracker::Jira(c) => c.list_my_issues().await,
        ProjectTracker::Epiku(c) => c.list_my_issues().await,
    }
}

/// A single issue by key (for the active workspace's linked ticket).
#[tauri::command]
pub async fn get_issue(
    state: State<'_, AppState>,
    key: String,
    project_id: Option<String>,
) -> AppResult<crate::issue_tracker::Issue> {
    use crate::issue_tracker::IssueTracker;
    match project_tracker(&state, project_id.as_deref())? {
        ProjectTracker::Jira(c) => c.get_issue(&key).await,
        ProjectTracker::Epiku(c) => c.get_issue(&key).await,
    }
}

/// All open tickets under `epic_key` (regardless of assignee). Backs the
/// WorkContext "Epic" pill.
#[tauri::command]
pub async fn list_issues_in_epic(
    state: State<'_, AppState>,
    epic_key: String,
    project_id: Option<String>,
) -> AppResult<Vec<crate::issue_tracker::Issue>> {
    use crate::issue_tracker::IssueTracker;
    match project_tracker(&state, project_id.as_deref())? {
        ProjectTracker::Jira(c) => c.list_issues_in_epic(&epic_key).await,
        ProjectTracker::Epiku(c) => c.list_issues_in_epic(&epic_key).await,
    }
}

/// A project's issue-tracker choice (#1127) and the tracker it reads now.
#[derive(serde::Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectIssueTracker {
    /// `jira`, `epiku`, `none`, or `None` for the default.
    pub choice: Option<String>,
    /// The Epiku project it reads; `None` = the one in Settings.
    pub epiku_project: Option<String>,
    /// The choice resolved against what is configured; `None` = no tracker.
    pub active: Option<crate::issue_tracker::TrackerKind>,
    /// "Receive hand-offs from Epiku" (#1698): off unless turned on.
    pub epiku_handoffs: bool,
}

#[tauri::command]
pub async fn get_project_issue_tracker(
    state: State<'_, AppState>,
    project_id: String,
) -> AppResult<ProjectIssueTracker> {
    let (choice, epiku_project, epiku_handoffs) = {
        let db = state.db.lock();
        let (choice, epiku_project) = db.project_issue_tracker(&project_id)?;
        (choice, epiku_project, db.project_epiku_handoffs(&project_id)?)
    };
    let (jira, epiku) = trackers_configured(&crate::settings::load_settings()?);
    let active = crate::issue_tracker::resolve_tracker(choice.as_deref(), jira, epiku);
    Ok(ProjectIssueTracker { choice, epiku_project, active, epiku_handoffs })
}

#[tauri::command]
pub async fn set_project_issue_tracker(
    state: State<'_, AppState>,
    project_id: String,
    choice: Option<String>,
    epiku_project: Option<String>,
) -> AppResult<()> {
    let (choice, epiku_project) =
        crate::issue_tracker::validate_project_choice(choice.as_deref(), epiku_project.as_deref())
            .map_err(AppError::Other)?;
    state
        .db
        .lock()
        .update_project_issue_tracker(&project_id, choice.as_deref(), epiku_project.as_deref())?;
    // A new tracker or Epiku project is a new route for hand-offs.
    crate::epiku_handoffs::poke(false);
    Ok(())
}

/// Turn a project's "Receive hand-offs from Epiku" on or off (#1698). On, the
/// reader asks Epiku at once.
#[tauri::command]
pub async fn set_project_epiku_handoffs(
    state: State<'_, AppState>,
    project_id: String,
    on: bool,
) -> AppResult<()> {
    state.db.lock().set_project_epiku_handoffs(&project_id, on)?;
    crate::epiku_handoffs::poke(false);
    Ok(())
}

/// The quiet status line of a project's hand-offs from Epiku (#1698): when
/// they were last read, why a read failed and when it is tried again, how
/// many were kept out and why, and whether Epiku refused a pick-up because
/// the token can only read (#1784).
#[tauri::command]
pub async fn get_epiku_handoff_status(
    state: State<'_, AppState>,
    project_id: String,
) -> AppResult<crate::epiku_handoffs::ReadStatus> {
    let settings = crate::epiku_handoffs::ReaderSettings::load();
    crate::epiku_handoffs::status_for(&state.db.lock(), &settings, &project_id)
}

/// Settings' view of the Epiku connection: base URL, project, and whether a
/// token is kept in the Keychain. The token itself never comes back.
#[tauri::command]
pub async fn get_epiku_config() -> AppResult<Option<crate::issue_tracker::epiku::EpikuSettingsView>> {
    let cfg = crate::settings::load_settings()?.epiku;
    crate::issue_tracker::epiku::settings_view(cfg, &*crate::issue_tracker::epiku::token_store())
}

/// Keep the Epiku connection: the token (when given) in the Keychain, the
/// base URL and project in settings.json. No token keeps the saved one, for
/// the same base URL only. Nothing is sent to Epiku here.
#[tauri::command]
pub async fn save_epiku_config(
    state: State<'_, AppState>,
    base_url: String,
    project: String,
    token: Option<String>,
) -> AppResult<crate::issue_tracker::epiku::EpikuSettingsView> {
    use crate::issue_tracker::epiku;
    let prev = crate::settings::load_settings()?.epiku;
    let store = epiku::token_store();
    let cfg = epiku::save_connection(prev.as_ref(), &base_url, &project, token.as_deref(), &*store)
        .map_err(AppError::Other)?;
    crate::settings::save_epiku_config(Some(cfg.clone()))?;
    // A new token: what the old one could do no longer says anything (#1794).
    if token.as_deref().is_some_and(|t| !t.trim().is_empty()) {
        crate::epiku_handoffs::token_saved(&state.db.lock(), &cfg.base_url)?;
    }
    Ok(epiku::EpikuSettingsView { base_url: cfg.base_url, project: cfg.project, has_token: true })
}

/// Forget the Epiku connection and its token.
#[tauri::command]
pub async fn remove_epiku_config() -> AppResult<()> {
    let prev = crate::settings::load_settings()?.epiku;
    let store = crate::issue_tracker::epiku::token_store();
    crate::issue_tracker::epiku::remove_connection(prev.as_ref(), &*store).map_err(AppError::Other)?;
    crate::settings::save_epiku_config(None)
}

/// Settings' "Connected" gate: one read of the configured project's stories
/// with the kept token. Returns how many stories the project has.
#[tauri::command]
pub async fn check_epiku_connection() -> AppResult<usize> {
    let cfg = crate::settings::load_settings()?
        .epiku
        .ok_or_else(|| AppError::Other("Epiku isn't set up yet.".into()))?;
    let client = crate::issue_tracker::epiku::client_from(&cfg, &*crate::issue_tracker::epiku::token_store())?;
    client.check_connection().await
}

/// Read the saved tracker config (token included so the Settings form can
/// show it — same trust model as provider keys, on-device only).
#[tauri::command]
pub fn get_issue_tracker_config() -> Option<crate::issue_tracker::jira::JiraConfig> {
    crate::settings::get_issue_tracker_config()
}

/// Persist the tracker config to ~/.octopush/settings.json.
#[tauri::command]
pub fn save_issue_tracker_config(config: crate::issue_tracker::jira::JiraConfig) -> AppResult<()> {
    crate::settings::save_issue_tracker_config(config)
}

// ─── Directory listing ────────────────────────────────────────────

#[derive(serde::Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_ignored: bool,
}

/// The one workspace walker. Shared by `walk_one_level` (read_directory),
/// `list_workspace_files` and `search_workspace_text`:
///  - `apply_ignore_filters = true` turns the standard ignore sources on
///    (`.gitignore`, `.ignore`, global excludes); `false` disables them all
///    so gitignored entries appear too,
///  - `.gitignore` rules apply even outside a git checkout (`require_git(false)`),
///  - dot-files like `.gitignore` itself are included (`hidden(false)`),
///  - `.git` directories are pruned at every depth — the single place this
///    exclusion is implemented.
/// Callers keep their own depth-0 skip and file-type filtering.
pub(crate) fn workspace_walker(
    base: &std::path::Path,
    max_depth: Option<usize>,
    apply_ignore_filters: bool,
) -> ignore::Walk {
    workspace_walk_builder(base, max_depth, apply_ignore_filters).build()
}

/// The builder behind `workspace_walker`, for callers that want
/// `build_parallel()` instead (`search_workspace_text`).
pub(crate) fn workspace_walk_builder(
    base: &std::path::Path,
    max_depth: Option<usize>,
    apply_ignore_filters: bool,
) -> ignore::WalkBuilder {
    let mut builder = ignore::WalkBuilder::new(base);
    builder
        .max_depth(max_depth)
        .standard_filters(apply_ignore_filters)
        .require_git(false)
        .hidden(false)
        .filter_entry(|entry| entry.file_name() != ".git");
    builder
}

/// One level of `base`: entry paths only (root itself and `.git` excluded).
/// `apply_ignore_filters = true` is today's behavior (gitignore rules on);
/// `false` disables every ignore source so gitignored entries appear too.
fn walk_one_level(base: &std::path::Path, apply_ignore_filters: bool) -> Vec<std::path::PathBuf> {
    workspace_walker(base, Some(1), apply_ignore_filters)
        .filter_map(|result| result.ok())
        .filter(|entry| entry.depth() > 0)
        .map(|entry| entry.path().to_path_buf())
        .collect()
}

/// Build a gitignore matcher for `base`, honoring every `.gitignore` from the
/// repository root (nearest ancestor containing `.git`, or `base` itself when
/// outside a repo) down to `base`, plus `.git/info/exclude`. Used by
/// `read_directory`'s show-ignored mode to flag entries without a second walk.
fn build_ignore_matcher(base: &std::path::Path) -> ignore::gitignore::Gitignore {
    // Find the repo root: nearest ancestor (including base) containing `.git`
    // (a dir in normal checkouts, a file in linked worktrees).
    let root = base
        .ancestors()
        .find(|a| a.join(".git").exists())
        .unwrap_or(base);

    let mut builder = ignore::gitignore::GitignoreBuilder::new(root);
    // Add .gitignore files from root down to base (outermost first; deeper
    // files take precedence, matching git's semantics).
    let dirs: Vec<&std::path::Path> = base
        .ancestors()
        .take_while(|a| a.starts_with(root))
        .collect();
    for dir in dirs.iter().rev() {
        let gi = dir.join(".gitignore");
        if gi.is_file() {
            builder.add(gi);
        }
    }
    let exclude = root.join(".git").join("info").join("exclude");
    if exclude.is_file() {
        builder.add(exclude);
    }
    builder.build().unwrap_or_else(|_| ignore::gitignore::Gitignore::empty())
}

/// Read one level of a directory. By default `.gitignore` rules apply (today's
/// behavior). With `show_ignored = Some(true)`, a single unfiltered walk runs
/// and each entry is flagged `is_ignored` via a gitignore matcher that honors
/// every `.gitignore` from the repo root down to `base` (so children of an
/// ignored directory are flagged too, and there is no two-walk race).
/// Directories are returned first (alphabetical), then files (alphabetical).
/// `.git` is always excluded.
#[tauri::command]
pub async fn read_directory(
    path: String,
    show_ignored: Option<bool>,
) -> AppResult<Vec<DirectoryEntry>> {
    let path = expand_tilde(&path);
    let base = std::path::Path::new(&path);

    if !base.exists() {
        return Err(AppError::Other(format!("Path does not exist: {}", path)));
    }
    if !base.is_dir() {
        return Err(AppError::Other(format!("Not a directory: {}", path)));
    }

    // (path, is_ignored) pairs for this level.
    let entries: Vec<(std::path::PathBuf, bool)> = if show_ignored.unwrap_or(false) {
        let matcher = build_ignore_matcher(base);
        walk_one_level(base, false)
            .into_iter()
            .map(|p| {
                let is_dir = p.is_dir();
                let ignored = matcher
                    .matched_path_or_any_parents(&p, is_dir)
                    .is_ignore();
                (p, ignored)
            })
            .collect()
    } else {
        walk_one_level(base, true)
            .into_iter()
            .map(|p| (p, false))
            .collect()
    };

    let mut dirs: Vec<DirectoryEntry> = Vec::new();
    let mut files: Vec<DirectoryEntry> = Vec::new();
    for (entry_path, is_ignored) in entries {
        let name = entry_path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let is_dir = entry_path.is_dir();
        let de = DirectoryEntry {
            name,
            path: entry_path.to_string_lossy().into_owned(),
            is_dir,
            is_ignored,
        };
        if is_dir {
            dirs.push(de);
        } else {
            files.push(de);
        }
    }

    // Sort each group alphabetically, case-insensitive.
    dirs.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    files.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));

    dirs.extend(files);
    Ok(dirs)
}

// ─── File I/O ─────────────────────────────────────────────────────

const BINARY_SNIFF_BYTES: usize = 8192;
/// Hard cap above which `read_file_checked` refuses to load (avoids OOM).
const READ_CAP_BYTES: u64 = 50 * 1024 * 1024;

/// File modification time as epoch milliseconds, or 0 if unavailable.
fn mtime_millis(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Debug, serde::Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum FileReadResult {
    Text { content: String, size: u64, mtime: i64 },
    Binary { size: u64, mtime: i64 },
    UnsupportedEncoding { size: u64, mtime: i64 },
    TooLarge { size: u64 },
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteResult {
    pub mtime: i64,
}

/// Sync core of `read_file_checked` (testable without a tokio runtime). A
/// named pipe, socket or device is refused, never read (`fs_safe`, #1190).
pub(crate) fn read_file_checked_inner(path: &str, max_bytes: u64) -> AppResult<FileReadResult> {
    let (bytes, meta) = match crate::fs_safe::read_regular(std::path::Path::new(path), max_bytes)? {
        crate::fs_safe::Capped::TooLarge { size } => return Ok(FileReadResult::TooLarge { size }),
        crate::fs_safe::Capped::Read { bytes, meta } => (bytes, meta),
    };
    let size = meta.len();
    let mtime = mtime_millis(&meta);
    if bytes.iter().take(BINARY_SNIFF_BYTES).any(|&b| b == 0) {
        return Ok(FileReadResult::Binary { size, mtime });
    }
    match String::from_utf8(bytes) {
        Ok(content) => Ok(FileReadResult::Text { content, size, mtime }),
        Err(_) => Ok(FileReadResult::UnsupportedEncoding { size, mtime }),
    }
}

#[tauri::command]
pub async fn read_file_checked(path: String, max_bytes: Option<u64>) -> AppResult<FileReadResult> {
    let path = expand_tilde(&path);
    tokio::task::spawn_blocking(move || read_file_checked_inner(&path, max_bytes.unwrap_or(READ_CAP_BYTES)))
        .await
        .map_err(|e| AppError::Other(format!("read_file_checked: {e}")))?
}

/// Lines `start..=end` of a file, for Talk's `@path#L10-40` (#1046).
#[derive(Debug, serde::Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum LineRangeResult {
    /// `start`/`end` are the lines kept (clamped to the file; `start > end`
    /// when the file ends before `start`). `total` is the file's line count
    /// when the read reached its end, `None` when it stopped at `end`.
    /// `cut`: the range was longer than `max_bytes`.
    Text { content: String, start: u32, end: u32, total: Option<u32>, cut: bool },
    Binary,
    UnsupportedEncoding,
}

/// Sync core of `read_file_lines`: streams the file and stops after line
/// `end`, so a range of a large file never reads (or holds) the whole file.
/// Keeps at most `max_bytes` of the range; lines are counted as `split('\n')`
/// counts them.
pub(crate) fn read_file_lines_inner(path: &str, start: u32, end: u32, max_bytes: usize) -> AppResult<LineRangeResult> {
    use std::io::BufRead;
    let io = |e: std::io::Error| AppError::Other(format!("read_file_lines({path}): {e}"));
    let start = start.max(1);
    let end = end.max(start);
    let (file, _) = crate::fs_safe::open_regular(std::path::Path::new(path))?;
    let mut reader = std::io::BufReader::new(file);
    if reader.fill_buf().map_err(io)?.iter().take(BINARY_SNIFF_BYTES).any(|&b| b == 0) {
        return Ok(LineRangeResult::Binary);
    }
    let mut out: Vec<u8> = Vec::new();
    let mut cut = false;
    let mut line: u32 = 1;
    let mut done = false;
    while !done {
        let chunk = reader.fill_buf().map_err(io)?;
        if chunk.is_empty() {
            break;
        }
        let mut used = chunk.len();
        let mut i = 0;
        while i < chunk.len() {
            let nl = chunk[i..].iter().position(|&b| b == b'\n').map(|p| i + p);
            let seg_end = nl.unwrap_or(chunk.len());
            if line >= start {
                let room = max_bytes.saturating_sub(out.len());
                let take = (seg_end - i).min(room);
                out.extend_from_slice(&chunk[i..i + take]);
                cut |= take < seg_end - i;
            }
            let Some(nl) = nl else { break };
            if line >= end {
                used = nl + 1;
                done = true;
                break;
            }
            if line >= start {
                if out.len() < max_bytes {
                    out.push(b'\n');
                } else {
                    cut = true;
                }
            }
            line += 1;
            i = nl + 1;
        }
        reader.consume(used);
    }
    // Stopped at `end` with nothing after it: the file has exactly `end` lines
    // plus the empty one after its final newline.
    let total = if !done {
        Some(line)
    } else if reader.fill_buf().map_err(io)?.is_empty() {
        Some(line + 1)
    } else {
        None
    };
    let content = match String::from_utf8(out) {
        Ok(s) => s,
        // A cut that split a character: keep what precedes it.
        Err(e) if cut && e.utf8_error().error_len().is_none() => {
            let valid = e.utf8_error().valid_up_to();
            let mut bytes = e.into_bytes();
            bytes.truncate(valid);
            String::from_utf8(bytes).unwrap_or_default()
        }
        Err(_) => return Ok(LineRangeResult::UnsupportedEncoding),
    };
    let last = total.map_or(end, |t| end.min(t));
    Ok(LineRangeResult::Text { content, start, end: last, total, cut })
}

#[tauri::command]
pub async fn read_file_lines(path: String, start: u32, end: u32, max_bytes: usize) -> AppResult<LineRangeResult> {
    let path = expand_tilde(&path);
    tokio::task::spawn_blocking(move || read_file_lines_inner(&path, start, end, max_bytes))
        .await
        .map_err(|e| AppError::Other(format!("read_file_lines: {e}")))?
}

/// What one version of a binary file is (#1890): its kind and size, and an
/// image's width and height, for Review's file card and the Editor
/// ([`crate::file_version`]). `None` when the file is no longer the one the
/// diff read.
#[tauri::command]
pub async fn describe_file_version(
    workspace_path: String,
    version: crate::file_version::VersionRef,
) -> AppResult<Option<crate::file_version::FileVersion>> {
    let workspace = std::path::PathBuf::from(expand_tilde(&workspace_path));
    tokio::task::spawn_blocking(move || crate::file_version::describe(&workspace, &version))
        .await
        .map_err(|e| AppError::Other(format!("describe_file_version: {e}")))?
}

/// The bytes of an image `describe_file_version` said can be shown. Raw, not
/// JSON: the webview gets an `ArrayBuffer`, and makes a `blob:` URL of it.
#[tauri::command]
pub async fn file_version_image(
    workspace_path: String,
    version: crate::file_version::VersionRef,
) -> AppResult<tauri::ipc::Response> {
    let workspace = std::path::PathBuf::from(expand_tilde(&workspace_path));
    tokio::task::spawn_blocking(move || crate::file_version::image_bytes(&workspace, &version))
        .await
        .map_err(|e| AppError::Other(format!("file_version_image: {e}")))?
        .map(tauri::ipc::Response::new)
}

/// Kept for any non-editor callers that want a plain string read. Capped
/// like `read_file_checked`; a named pipe, socket or device is refused.
#[tauri::command]
pub async fn read_file(path: String) -> AppResult<String> {
    let path = expand_tilde(&path);
    tokio::task::spawn_blocking(move || crate::fs_safe::read_regular_text(std::path::Path::new(&path), READ_CAP_BYTES))
        .await
        .map_err(|e| AppError::Other(format!("read_file: {e}")))?
}

/// Sync core of `write_file` (testable; returns the post-write mtime).
pub(crate) fn write_file_inner(path: &str, content: &str) -> AppResult<WriteResult> {
    std::fs::write(path, content)
        .map_err(|e| AppError::Other(format!("write_file({path}): {e}")))?;
    let mtime = std::fs::metadata(path).map(|m| mtime_millis(&m)).unwrap_or(0);
    Ok(WriteResult { mtime })
}

#[tauri::command]
pub async fn write_file(path: String, content: String) -> AppResult<WriteResult> {
    let path = expand_tilde(&path);
    write_file_inner(&path, &content)
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileMeta {
    pub mtime_ms: i64,
    pub size: u64,
}

/// Sync core of `file_meta` (testable without a tokio runtime).
/// `Ok(None)` means the file does not exist (deleted under an open buffer).
pub(crate) fn file_meta_inner(path: &str) -> AppResult<Option<FileMeta>> {
    match std::fs::metadata(path) {
        Ok(meta) => Ok(Some(FileMeta {
            mtime_ms: mtime_millis(&meta),
            size: meta.len(),
        })),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(AppError::Other(format!("file_meta({path}): {e}"))),
    }
}

/// Cheap stat for external-change detection: the editor compares this against
/// the mtime tracked at open/save time before overwriting and on window focus.
#[tauri::command]
pub async fn file_meta(path: String) -> AppResult<Option<FileMeta>> {
    let path = expand_tilde(&path);
    file_meta_inner(&path)
}

// ─── File edits (Review canvas) ───────────────────────────────────

#[tauri::command]
pub async fn list_file_edits(
    state: State<'_, AppState>,
    workspace_id: String,
) -> AppResult<Vec<crate::db::FileEditRow>> {
    state.db.lock().list_file_edits_for_workspace(&workspace_id)
}

#[tauri::command]
pub async fn get_message(
    state: State<'_, AppState>,
    message_id: i64,
) -> AppResult<crate::db::ChatMessageRow> {
    state
        .db
        .lock()
        .get_chat_message(message_id)?
        .ok_or_else(|| AppError::Other(format!("message {message_id} not found")))
}

// ─── Hunk operations ──────────────────────────────────────────────

/// Map common `git apply` stderr to a plain-English message; fall back to the
/// trimmed stderr for anything unrecognized.
pub fn friendly_git_error(stderr: &str) -> String {
    let s = stderr.to_lowercase();
    if s.contains("patch does not apply") || s.contains("while searching for") {
        "This change no longer matches the file — it may have changed since. Refresh the diff and try again.".to_string()
    } else if s.contains("already exists in working directory") {
        "That file already exists — can't apply the change.".to_string()
    } else {
        stderr.trim().to_string()
    }
}

/// Apply a unified-diff hunk in reverse (undo a change).
#[tauri::command]
pub async fn revert_hunk(workspace_path: String, hunk_text: String) -> AppResult<()> {
    use std::io::Write as _;
    use tempfile::NamedTempFile;

    let workspace_path = expand_tilde(&workspace_path);
    let mut tmp = NamedTempFile::new()
        .map_err(|e| AppError::Other(format!("failed to create tempfile: {e}")))?;
    tmp.write_all(hunk_text.as_bytes())
        .map_err(|e| AppError::Other(format!("failed to write hunk: {e}")))?;
    tmp.flush()
        .map_err(|e| AppError::Other(format!("failed to flush hunk: {e}")))?;

    let output = crate::own_git::own_git(&workspace_path)
        .args(["apply", "--reverse", "-p1", tmp.path().to_str().unwrap_or("")])
        .output()
        .map_err(|e| AppError::Other(format!("failed to run git apply: {e}")))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(AppError::Other(friendly_git_error(&stderr)));
    }
    Ok(())
}

/// Apply a unified-diff hunk (re-apply a previously reverted change).
#[tauri::command]
pub async fn apply_hunk(workspace_path: String, hunk_text: String) -> AppResult<()> {
    use std::io::Write as _;
    use tempfile::NamedTempFile;

    let workspace_path = expand_tilde(&workspace_path);
    let mut tmp = NamedTempFile::new()
        .map_err(|e| AppError::Other(format!("failed to create tempfile: {e}")))?;
    tmp.write_all(hunk_text.as_bytes())
        .map_err(|e| AppError::Other(format!("failed to write hunk: {e}")))?;
    tmp.flush()
        .map_err(|e| AppError::Other(format!("failed to flush hunk: {e}")))?;

    let output = crate::own_git::own_git(&workspace_path)
        .args(["apply", "-p1", tmp.path().to_str().unwrap_or("")])
        .output()
        .map_err(|e| AppError::Other(format!("failed to run git apply: {e}")))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(AppError::Other(friendly_git_error(&stderr)));
    }
    Ok(())
}

/// Stage a single unified-diff hunk (partial staging).
#[tauri::command]
pub async fn stage_hunk(workspace_path: String, hunk_text: String) -> AppResult<()> {
    use std::io::Write as _;
    use tempfile::NamedTempFile;

    let workspace_path = expand_tilde(&workspace_path);
    let mut tmp = NamedTempFile::new()
        .map_err(|e| AppError::Other(format!("failed to create tempfile: {e}")))?;
    tmp.write_all(hunk_text.as_bytes())
        .map_err(|e| AppError::Other(format!("failed to write hunk: {e}")))?;
    tmp.flush()
        .map_err(|e| AppError::Other(format!("failed to flush hunk: {e}")))?;

    let output = crate::own_git::on_index(&workspace_path)
        .args(["apply", "--cached", "-p1", tmp.path().to_str().unwrap_or("")])
        .output()
        .map_err(|e| AppError::Other(format!("failed to run git apply: {e}")))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(AppError::Other(friendly_git_error(&stderr)));
    }
    Ok(())
}

/// Stage all changes (git add -A).
#[tauri::command]
pub async fn stage_all_changes(workspace_path: String) -> AppResult<()> {
    let workspace_path = expand_tilde(&workspace_path);
    let output = crate::own_git::on_index(&workspace_path)
        .args(["add", "-A"])
        .output()
        .map_err(|e| AppError::Other(format!("failed to run git add: {e}")))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(AppError::Other(format!("git add -A failed: {stderr}")));
    }
    Ok(())
}

/// Stage a single file. `file_path` is relative to `workspace_path`.
#[tauri::command]
pub async fn stage_file(workspace_path: String, file_path: String) -> AppResult<()> {
    let workspace_path = expand_tilde(&workspace_path);
    let output = crate::own_git::on_index(&workspace_path)
        .args(["add", "--", &file_path])
        .output()
        .map_err(|e| AppError::Other(format!("failed to run git add: {e}")))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(AppError::Other(format!("git add failed: {stderr}")));
    }
    Ok(())
}

/// Unstage every staged change in the workspace (`git reset HEAD --`).
/// Idempotent: running it with an empty index is a no-op success.
#[tauri::command]
pub async fn unstage_all_changes(workspace_path: String) -> AppResult<()> {
    let workspace_path = expand_tilde(&workspace_path);
    let output = crate::own_git::on_index(&workspace_path)
        .args(["reset", "HEAD", "--"])
        .output()
        .map_err(|e| AppError::Other(format!("failed to run git reset: {e}")))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(AppError::Other(format!("git reset failed: {stderr}")));
    }
    Ok(())
}

/// Unstage a single file (`git restore --staged <path>` semantics, with a
/// fall-back to `git reset HEAD --` for repos that have no commits yet).
#[tauri::command]
pub async fn unstage_file(workspace_path: String, file_path: String) -> AppResult<()> {
    let workspace_path = expand_tilde(&workspace_path);
    // Try `git restore --staged` first (Git 2.23+).
    let output = crate::own_git::on_index(&workspace_path)
        .args(["restore", "--staged", "--", &file_path])
        .output()
        .map_err(|e| AppError::Other(format!("failed to run git restore: {e}")))?;
    if output.status.success() {
        return Ok(());
    }
    // Fall back to `git reset HEAD -- <path>` for older git or empty repos.
    let output = crate::own_git::on_index(&workspace_path)
        .args(["reset", "HEAD", "--", &file_path])
        .output()
        .map_err(|e| AppError::Other(format!("failed to run git reset: {e}")))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(AppError::Other(format!("unstage failed: {stderr}")));
    }
    Ok(())
}

// ─── Conflict resolution (G7 slice II) ────────────────────────────

/// Resolve a conflicted file by taking one side wholesale:
/// `git checkout --ours|--theirs -- <file>` then `git add -- <file>`.
/// The git_lock is held across BOTH steps so no other mutating command can
/// interleave between the checkout and the add.
#[tauri::command]
pub async fn resolve_conflict_take(
    workspace_path: String,
    file: String,
    side: String,
) -> AppResult<()> {
    let flag = match side.as_str() {
        "ours" => "--ours",
        "theirs" => "--theirs",
        other => return Err(AppError::Other(format!(
            "invalid side '{other}' — expected \"ours\" or \"theirs\""
        ))),
    };
    let workspace_path = expand_tilde(&workspace_path);
    let _guard = crate::git_lock::git_lock(&workspace_path).await;

    let output = crate::own_git::with_hooks(&workspace_path)
        .args(["checkout", flag, "--"])
        .arg(&file)
        .output()
        .map_err(|e| AppError::Other(format!("failed to run git checkout: {e}")))?;
    if !output.status.success() {
        // e.g. delete/modify conflict where the chosen side has no version.
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(AppError::Other(friendly_git_error(&stderr)));
    }

    let output = crate::own_git::with_hooks(&workspace_path)
        .args(["add", "--"])
        .arg(&file)
        .output()
        .map_err(|e| AppError::Other(format!("failed to run git add: {e}")))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(AppError::Other(friendly_git_error(&stderr)));
    }
    Ok(())
}

/// Mark a hand-merged (or AI-merged) file as resolved: `git add -- <file>`
/// clears the unmerged index state.
#[tauri::command]
pub async fn mark_conflict_resolved(workspace_path: String, file: String) -> AppResult<()> {
    let workspace_path = expand_tilde(&workspace_path);
    let _guard = crate::git_lock::git_lock(&workspace_path).await;
    let output = crate::own_git::on_index(&workspace_path)
        .args(["add", "--"])
        .arg(&file)
        .output()
        .map_err(|e| AppError::Other(format!("failed to run git add: {e}")))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(AppError::Other(friendly_git_error(&stderr)));
    }
    Ok(())
}

/// Continue the in-progress merge/rebase once conflicts are staged. Runs via
/// the user's login shell (gitconfig identity, signing) with
/// `-c core.editor=true` so git never opens an interactive editor for the
/// merge/rebase commit message. MoreConflicts = a later rebase step conflicted.
#[tauri::command]
pub async fn continue_operation(state: State<'_, AppState>, workspace_path: String) -> AppResult<crate::git_ops::ContinueOutcome> {
    continue_operation_in(&state.db, workspace_path).await
}

/// [`continue_operation`] against `db`: behind the process barrier in a
/// workspace whose mission ships nothing (#1853, [`review_barrier`]).
pub async fn continue_operation_in(
    db: &parking_lot::Mutex<crate::db::Db>,
    workspace_path: String,
) -> AppResult<crate::git_ops::ContinueOutcome> {
    let workspace_path = expand_tilde(&workspace_path);
    let _guard = crate::git_lock::git_lock(&workspace_path).await;
    let op = crate::git_ops::operation_state(std::path::Path::new(&workspace_path))?
        .ok_or_else(|| AppError::Other("no merge or rebase in progress".into()))?;
    let barrier = review_barrier(db, &workspace_path)?;

    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into());
    let cmd = format!("git {}{op} --continue 2>&1", no_editor(barrier.as_ref()));
    let output = git_shell_output(barrier.as_ref(), &shell, &workspace_path, &cmd, &[])
        .map_err(|e| AppError::Other(format!("failed to spawn git {op} --continue: {e}")))?;
    let combined = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let kind = crate::git_ops::classify_continue(output.status.success(), &combined);
    Ok(crate::git_ops::ContinueOutcome { kind, output: combined })
}

/// Abort the in-progress merge/rebase, restoring the pre-operation state.
/// Returns the trimmed combined output.
#[tauri::command]
pub async fn abort_operation(state: State<'_, AppState>, workspace_path: String) -> AppResult<String> {
    abort_operation_in(&state.db, workspace_path).await
}

/// [`abort_operation`] against `db`: behind the process barrier in a
/// workspace whose mission ships nothing (#1853, [`review_barrier`]).
pub async fn abort_operation_in(db: &parking_lot::Mutex<crate::db::Db>, workspace_path: String) -> AppResult<String> {
    let workspace_path = expand_tilde(&workspace_path);
    let _guard = crate::git_lock::git_lock(&workspace_path).await;
    let op = crate::git_ops::operation_state(std::path::Path::new(&workspace_path))?
        .ok_or_else(|| AppError::Other("no merge or rebase in progress".into()))?;
    let barrier = review_barrier(db, &workspace_path)?;

    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into());
    let cmd = format!("git {op} --abort 2>&1");
    let output = git_shell_output(barrier.as_ref(), &shell, &workspace_path, &cmd, &[])
        .map_err(|e| AppError::Other(format!("failed to spawn git {op} --abort: {e}")))?;
    let combined = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if !output.status.success() {
        return Err(AppError::Other(format!("git {op} --abort failed: {combined}")));
    }
    Ok(combined)
}

/// The secret guard's view of the staged diff — what Commit would check — for
/// the Review Companion's verdict (#835). `None` when the guard is off.
/// Read-only: it never blocks anything, and Commit rescans on its own.
#[tauri::command]
pub async fn secret_scan_staged(workspace_path: String) -> AppResult<Option<crate::secret_scan::ScanPreview>> {
    let p = expand_tilde(&workspace_path);
    crate::secret_scan::preview(move || crate::secret_scan::staged_files(std::path::Path::new(&p))).await
}

/// The secret guard's rules over the context blocks a Talk message is about
/// to attach (#1046). `None` when the guard is off. The composer asks before
/// it sends; nothing leaves the Mac to scan them.
#[tauri::command]
pub async fn secret_scan_text(blocks: Vec<crate::secret_scan::TextBlock>) -> AppResult<Option<crate::secret_scan::ScanPreview>> {
    crate::secret_scan::preview(move || Ok(crate::secret_scan::text_files(blocks))).await
}

/// `text` with what `secret_scan_text` finds in it replaced (#1950): a brief
/// made from a conversation is offered to a crew without its secrets.
#[tauri::command]
pub async fn secret_redact_text(text: String) -> AppResult<String> {
    let known = crate::secret_scan::known_secrets_from(&crate::settings::load_settings().unwrap_or_default());
    tokio::task::spawn_blocking(move || crate::secret_scan::redact_text(&text, &known))
        .await
        .map_err(|e| AppError::Other(format!("taking the secrets out failed: {e}")))
}

/// "Scan this branch's commits" in Review (#820): the secret guard's rules
/// over every commit since the merge base with `base`, on demand only, with
/// the guard's switch on or off. Read-only: it changes and blocks nothing.
#[tauri::command]
pub async fn secret_scan_branch(workspace_path: String, base: String) -> AppResult<crate::secret_scan::ScanPreview> {
    let p = expand_tilde(&workspace_path);
    crate::secret_scan::scan_now(move || crate::secret_scan::branch_files(std::path::Path::new(&p), &base)).await
}

/// Commit the staged changes with `message`. Uses the user's login shell so
/// `user.name`/`user.email` from gitconfig and any commit signing setup
/// behave as if the user ran `git commit` in their own terminal.
///
/// The secret guard (#730) rescans the staged diff first and refuses with
/// `AppError::SecretsFound` on a finding (or a partial scan), unless
/// `allow_findings` is the fingerprint of exactly the findings the dialog
/// showed — the user's "commit regardless" for this one commit.
#[tauri::command]
pub async fn commit_changes(
    state: State<'_, AppState>,
    workspace_path: String,
    message: String,
    allow_findings: Option<String>,
    trailers: Option<Vec<String>>,
) -> AppResult<String> {
    commit_changes_in(&state.db, workspace_path, message, allow_findings, trailers, false).await
}

/// [`commit_changes`] (or, with `amend`, [`amend_commit`]) against `db`. In a
/// workspace whose mission ships nothing git runs behind the process barrier
/// (#1853, [`review_barrier`]), so a hook planted there doesn't run.
pub async fn commit_changes_in(
    db: &parking_lot::Mutex<crate::db::Db>,
    workspace_path: String,
    message: String,
    allow_findings: Option<String>,
    trailers: Option<Vec<String>>,
    amend: bool,
) -> AppResult<String> {
    if message.trim().is_empty() {
        return Err(AppError::Other("commit message cannot be empty".into()));
    }
    let trailers = checked_trailers(&trailers.unwrap_or_default())?;
    let workspace_path = expand_tilde(&workspace_path);
    let _guard = crate::git_lock::git_lock(&workspace_path).await;
    // The amend records the staged diff too, so both get the guard.
    {
        let p = workspace_path.clone();
        crate::secret_scan::guard(allow_findings, move || {
            crate::secret_scan::staged_files(std::path::Path::new(&p))
        })
        .await?;
    }
    let barrier = review_barrier(db, &workspace_path)?;

    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into());
    commit_with_trailers(barrier.as_ref(), &shell, &workspace_path, &message, amend, &trailers)
}

/// Environment variable naming the file `git commit -F` reads the message from.
pub const COMMIT_MSG_FILE_ENV: &str = "OCTOPUSH_COMMIT_MSG_FILE";

/// Prefix of the environment variables carrying provenance trailers
/// (`OCTOPUSH_TRAILER_0`, `_1`, …) to `git interpret-trailers` (#1262).
pub const TRAILER_ENV_PREFIX: &str = "OCTOPUSH_TRAILER_";

/// The provenance trailers Review passes with a commit (#1262), each one
/// `Key: value` line, normalised. Refuses a multi-line value, a key git
/// wouldn't read as a trailer token, and `Signed-off-by` in any case: only
/// the human certifies the DCO, so Octopush never adds one for an agent.
pub(crate) fn checked_trailers(trailers: &[String]) -> AppResult<Vec<String>> {
    trailers
        .iter()
        .map(|t| {
            let bad = || AppError::Other(format!("not a commit trailer: {t:?}"));
            if t.contains(|c| c == '\n' || c == '\r') {
                return Err(bad());
            }
            let (key, value) = t.split_once(':').ok_or_else(|| bad())?;
            let (key, value) = (key.trim(), value.trim());
            if key.is_empty() || value.is_empty() || !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
                return Err(bad());
            }
            if key.eq_ignore_ascii_case("signed-off-by") {
                return Err(AppError::Other(
                    "Octopush never adds Signed-off-by for an agent; add your own sign-off".into(),
                ));
            }
            Ok(format!("{key}: {value}"))
        })
        .collect()
}

/// `git_commit_command`, preceded by `git interpret-trailers` appending
/// `count` trailers to the message file when there are any. Only variable
/// names go into the command; the trailers travel in `OCTOPUSH_TRAILER_<i>`.
pub fn git_commit_command_with_trailers(amend: bool, count: usize) -> String {
    if count == 0 {
        return git_commit_command(amend).to_string();
    }
    let args: String = (0..count).map(|i| format!(" --trailer \"${TRAILER_ENV_PREFIX}{i}\"")).collect();
    format!(
        "git interpret-trailers --in-place{args} \"${COMMIT_MSG_FILE_ENV}\" && {}",
        git_commit_command(amend)
    )
}

/// The login-shell command that commits (or amends) with the message in the
/// file named by `COMMIT_MSG_FILE_ENV`. Constant, so no message text is ever
/// spliced into it — see `login_shell_output`.
pub fn git_commit_command(amend: bool) -> &'static str {
    if amend {
        "git commit --amend -F \"$OCTOPUSH_COMMIT_MSG_FILE\""
    } else {
        "git commit -F \"$OCTOPUSH_COMMIT_MSG_FILE\""
    }
}

/// Run `cmd` in `shell` as a login shell in `cwd`, with `env` added. User
/// values never go into `cmd`: they travel in `env` and `cmd` names them as
/// `"$VAR"`, which sh, bash, zsh and fish all expand as one untouched
/// argument. Single-quoting with `'\''` is not safe under fish, where `\'`
/// inside single quotes is an escape (so `a\'; touch x` would run `touch x`);
/// it is kept only for refs and SHAs, which git forbids backslashes in
/// (`git_ops::quote_git_ref`).
pub(crate) fn login_shell_output(
    shell: &str,
    cwd: &str,
    cmd: &str,
    env: &[(&str, String)],
) -> std::io::Result<std::process::Output> {
    std::process::Command::new(shell)
        .arg("-l").arg("-c").arg(cmd)
        .envs(env.iter().map(|(k, v)| (*k, v.as_str())))
        .current_dir(cwd)
        .output()
}

/// [`login_shell_output`] for one of Review's git actions (#1853): behind
/// `barrier` when its workspace's mission ships nothing
/// (`ship_barrier::review_git_barrier`, `Barrier::git_line`), so no hook
/// runs; in the user's login shell otherwise, as before.
pub(crate) fn git_shell_output(
    barrier: Option<&crate::ship_barrier::Barrier>,
    shell: &str,
    cwd: &str,
    cmd: &str,
    env: &[(&str, String)],
) -> std::io::Result<std::process::Output> {
    match barrier {
        Some(barrier) => barrier
            .git_line(cmd)
            .envs(env.iter().map(|(k, v)| (*k, v.as_str())))
            .current_dir(cwd)
            .output(),
        None => login_shell_output(shell, cwd, cmd, env),
    }
}

/// `-c core.editor=true ` for a git line in the login shell, so git never
/// opens an editor; behind the barrier the git shim sets it and refuses it
/// from the caller.
pub(crate) fn no_editor(barrier: Option<&crate::ship_barrier::Barrier>) -> &'static str {
    if barrier.is_some() { "" } else { "-c core.editor=true " }
}

/// The barrier Review's git actions in `workspace_path` run behind
/// (`ship_barrier::review_git_barrier`), as an `AppError` when it can't be
/// set up.
fn review_barrier(
    db: &parking_lot::Mutex<crate::db::Db>,
    workspace_path: &str,
) -> AppResult<Option<crate::ship_barrier::Barrier>> {
    crate::ship_barrier::review_git_barrier(db, workspace_path)
        .map_err(|why| AppError::Other(crate::ship_barrier::git_refusal(&why)))
}

/// `git commit` (or `--amend`) with `message` in `shell`, the shared core of
/// `commit_changes` and `amend_commit`. The message goes to a temp file passed
/// with `-F` through the environment, deleted once git is done; `-F` keeps the
/// same whitespace cleanup as `-m`. Returns the new HEAD's short SHA.
pub(crate) fn commit_in_login_shell(
    shell: &str,
    workspace_path: &str,
    message: &str,
    amend: bool,
) -> AppResult<String> {
    commit_with_trailers_in_login_shell(shell, workspace_path, message, amend, &[])
}

/// `commit_in_login_shell` with provenance trailers (already
/// `checked_trailers`) appended by `git interpret-trailers`, which leaves an
/// existing trailer block, `Signed-off-by` included, where it is.
pub(crate) fn commit_with_trailers_in_login_shell(
    shell: &str,
    workspace_path: &str,
    message: &str,
    amend: bool,
    trailers: &[String],
) -> AppResult<String> {
    commit_with_trailers(None, shell, workspace_path, message, amend, trailers)
}

/// [`commit_with_trailers_in_login_shell`], behind `barrier` when there is
/// one ([`git_shell_output`]): then no hook of the repository runs and the
/// commit isn't signed, as everywhere else in a ship-nothing workspace.
pub(crate) fn commit_with_trailers(
    barrier: Option<&crate::ship_barrier::Barrier>,
    shell: &str,
    workspace_path: &str,
    message: &str,
    amend: bool,
    trailers: &[String],
) -> AppResult<String> {
    let what = if amend { "git commit --amend" } else { "git commit" };
    let mut msg_file = tempfile::Builder::new()
        .prefix("octopush-commit-msg-")
        .tempfile()
        .map_err(|e| AppError::Other(format!("couldn't write the commit message: {e}")))?;
    // `git interpret-trailers` copies the text before the trailer block as
    // is, so a last line without its newline would run into the first
    // trailer; `git commit -F` strips the extra newline again.
    let message = if trailers.is_empty() || message.ends_with('\n') {
        std::borrow::Cow::Borrowed(message)
    } else {
        std::borrow::Cow::Owned(format!("{message}\n"))
    };
    std::io::Write::write_all(&mut msg_file, message.as_bytes())
        .map_err(|e| AppError::Other(format!("couldn't write the commit message: {e}")))?;
    let names: Vec<String> = (0..trailers.len()).map(|i| format!("{TRAILER_ENV_PREFIX}{i}")).collect();
    let mut env: Vec<(&str, String)> = vec![(COMMIT_MSG_FILE_ENV, msg_file.path().to_string_lossy().into_owned())];
    env.extend(names.iter().map(String::as_str).zip(trailers.iter().cloned()));

    let cmd = git_commit_command_with_trailers(amend, trailers.len());
    let output = git_shell_output(barrier, shell, workspace_path, &cmd, &env)
        .map_err(|e| AppError::Other(format!("failed to spawn {what}: {e}")))?;
    drop(msg_file);

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stdout = String::from_utf8_lossy(&output.stdout);
        let detail = if !stderr.trim().is_empty() { stderr } else { stdout };
        return Err(AppError::Other(format!("{what} failed: {}", detail.trim())));
    }

    // Return the new HEAD short SHA so the frontend can show a confirmation.
    let head = crate::own_git::own_git(workspace_path)
        .args(["rev-parse", "--short", "HEAD"])
        .output()
        .map_err(|e| AppError::Other(format!("failed to read HEAD: {e}")))?;
    Ok(String::from_utf8_lossy(&head.stdout).trim().to_string())
}

/// A branch and its open PR, for the rail's per-workspace PR indicator.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchPr {
    pub branch: String,
    pub pr: crate::github::Pr,
}

/// Parse `gh pr list --json number,title,url,state,isDraft,headRefName` output
/// (a JSON array) into branch→PR pairs. Pure (no IO), unit-testable. Skips
/// entries without a headRefName; normalises gh's UPPERCASE `state`.
pub(crate) fn parse_open_pr_list(values: &[serde_json::Value]) -> Vec<BranchPr> {
    values
        .iter()
        .filter_map(|v| {
            let branch = v.get("headRefName")?.as_str()?.to_string();
            let mut pr_val = v.clone();
            if let Some(s) = pr_val.get("state").and_then(|x| x.as_str()) {
                pr_val["state"] = serde_json::Value::String(s.to_lowercase());
            }
            Some(BranchPr {
                branch,
                pr: crate::github::pr_from_json(&pr_val),
            })
        })
        .collect()
}

/// List open pull requests for the repo at `path`, for the workspace
/// creator's "start from a pull request" menu. Runs `gh pr list` in the
/// user's login shell (same pattern as `try_gh_cli`) so PATH and keychain
/// credentials behave like in a terminal.
///
/// `gh` missing, unauthenticated, or pointed at a non-GitHub remote all
/// surface as a friendly error — the UI maps any failure to a quiet
/// "GitHub CLI not available" empty state.
#[tauri::command]
pub async fn list_prs(path: String) -> AppResult<Vec<crate::github::PrInfo>> {
    let path = expand_tilde(&path);
    let stdout = run_gh_in(&path, "gh pr list --json number,title,headRefName,author --limit 30").await?;
    crate::github::pr_infos_from_json(&stdout)
        .map_err(|e| AppError::Other(format!("GitHub CLI returned unexpected output: {e}")))
}

/// Run a `gh …` invocation in the user's login shell (PATH + keychain behave
/// like a terminal) and return stdout, mapping any failure to a friendly
/// "GitHub CLI not available" error with what `gh` printed. Shared by
/// `list_prs`-style callers so the spawn/status/snippet block lives once.
async fn run_gh_in(path: &str, gh_cmd: &str) -> AppResult<String> {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into());
    let output = tokio::process::Command::new(&shell)
        .arg("-l").arg("-c")
        .arg(gh_cmd)
        .current_dir(path)
        .output()
        .await
        .map_err(|e| AppError::Other(format!("GitHub CLI not available: {e}")))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(AppError::Other(format!("GitHub CLI not available: {}", crate::error::kept_output(&stderr))));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// True when `host` is GitHub-the-service, incl. the documented SSH-over-HTTPS
/// firewall fallback (`ssh.github.com`, with or without an explicit port).
fn is_github_host(host: &str) -> bool {
    let host = host.split(':').next().unwrap_or(host);
    host == "github.com" || host == "ssh.github.com"
}

/// Whether any remote of the repo at `path` points at GitHub.
fn has_github_remote(path: &Path) -> bool {
    crate::git_ops::remotes(path).iter().any(|r| is_github_host(&r.host))
}

/// Open GitHub issues for the project — the "Ship it" picker's source. Any
/// failure maps to a friendly error the picker renders as an honest state.
#[tauri::command]
pub async fn list_github_issues(path: String) -> AppResult<Vec<crate::github::GhIssue>> {
    let path = expand_tilde(&path);
    let stdout = run_gh_in(&path, "gh issue list --state open --json number,title,body,url --limit 30").await?;
    crate::github::issues_from_json(&stdout)
        .map_err(|e| AppError::Other(format!("GitHub CLI returned unexpected output: {e}")))
}

/// Preflight for "Ship it": the crew's `pull_request` stage needs BOTH a
/// GitHub remote and a `gh` authenticated FOR GITHUB.COM — discovering that
/// mid-run, after the crew already built the change, is the failure mode this
/// check exists to prevent. ANY remote pointing at GitHub counts (not just
/// "origin" — `gh` resolves the repo itself), incl. the ssh.github.com:443
/// fallback. The auth probe is skipped when there's no GitHub remote (the
/// picker dead-ends on that first), and is host-scoped so an unrelated broken
/// GHE login can't fail it — nor a GHE-only login pass it.
#[tauri::command]
pub async fn github_ship_readiness(path: String) -> AppResult<crate::github::ShipReadiness> {
    let path = expand_tilde(&path);
    let github_remote = has_github_remote(Path::new(&path));

    let gh_authenticated = if github_remote {
        run_gh_in(&path, "gh auth status --hostname github.com").await.is_ok()
    } else {
        false // moot — the picker dead-ends on the missing remote
    };

    Ok(crate::github::ShipReadiness { github_remote, gh_authenticated })
}

/// Everything the PR composer drafts from: the branch's diff and commits
/// against `base`, plus the repo's pull-request template. Read-only.
#[tauri::command]
pub async fn pr_draft_context(
    workspace_path: String,
    base: String,
) -> AppResult<crate::github::PrDraftContext> {
    let path = expand_tilde(&workspace_path);
    let root = std::path::Path::new(&path);
    let branch = {
        let repo = crate::git_ops::open_repo(root)?;
        crate::git_ops::current_branch(&repo)
            .ok_or_else(|| AppError::Other("not on a named branch".into()))?
    };
    let (diff, commits) = crate::git_ops::branch_pr_context(root, &base)?;
    Ok(crate::github::PrDraftContext {
        branch,
        diff,
        commits,
        template: crate::github::find_pr_template(root),
    })
}

/// Open a pull request from the current branch onto `base` with `gh pr
/// create` in the login shell. The body is written to a temp file and passed
/// with `--body-file`; base, head and title reach `gh` through environment
/// variables, so no user text is ever shell-interpolated. Never pushes — the caller publishes
/// the branch first.
#[tauri::command]
pub async fn create_pull_request(
    state: State<'_, AppState>,
    workspace_path: String,
    base: String,
    title: String,
    body: String,
    draft: bool,
    allow_findings: Option<String>,
) -> AppResult<crate::github::Pr> {
    create_pull_request_in(&state.db, workspace_path, base, title, body, draft, allow_findings).await
}

/// [`create_pull_request`] against `db`. In a workspace whose mission ships
/// nothing it refuses (#1592) before the secret scan and before any git or
/// gh process starts (`ship_barrier::refuse_publish`).
pub async fn create_pull_request_in(
    db: &parking_lot::Mutex<crate::db::Db>,
    workspace_path: String,
    base: String,
    title: String,
    body: String,
    draft: bool,
    allow_findings: Option<String>,
) -> AppResult<crate::github::Pr> {
    let path = expand_tilde(&workspace_path);
    crate::ship_barrier::refuse_publish(db, &path).map_err(AppError::Other)?;
    if title.trim().is_empty() {
        return Err(AppError::Other("A pull request needs a title.".into()));
    }
    // Secret guard (#730): the commits this PR would contain.
    {
        let (p, b) = (path.clone(), base.clone());
        crate::secret_scan::guard(allow_findings, move || {
            crate::secret_scan::pr_files(std::path::Path::new(&p), &b)
        })
        .await?;
    }
    // The base repo and head owner come from the remotes, so a fork, a base
    // picked as `upstream/main` and `gh repo set-default` all open the PR the
    // draft was written against. Scoped: `Repository` is !Send.
    let (branch, base_branch, repo_arg, head) = {
        let repo = crate::git_ops::open_repo(std::path::Path::new(&path))?;
        let branch = crate::git_ops::current_branch(&repo)
            .ok_or_else(|| AppError::Other("not on a named branch".into()))?;
        let target = crate::git_ops::pr_target(&repo, &base, &branch);
        let slug = |r: &Option<String>| r.as_deref().and_then(|r| crate::git_ops::remote_slug(&repo, r));
        let base_url = slug(&target.base_remote);
        let head_url = slug(&target.head_remote);
        let repo_arg = base_url.as_ref().map(|u| crate::github::gh_repo_arg(&u.host, &u.owner, &u.repo));
        let head = crate::github::pr_head_label(
            &branch,
            head_url.as_ref().map(|u| u.owner.as_str()),
            base_url.as_ref().map(|u| u.owner.as_str()),
        );
        (branch, target.base_branch, repo_arg, head)
    };
    if !crate::github::pr_head_is_valid(&base_branch, &branch) {
        return Err(AppError::Other(format!(
            "A pull request needs a branch other than its base ({branch})."
        )));
    }
    let mut body_file = tempfile::Builder::new()
        .prefix("octopush-pr-body-")
        .suffix(".md")
        .tempfile()
        .map_err(|e| AppError::Other(format!("couldn't write the PR body: {e}")))?;
    std::io::Write::write_all(&mut body_file, body.as_bytes())
        .map_err(|e| AppError::Other(format!("couldn't write the PR body: {e}")))?;
    let (cmd, cmd_env) = crate::github::pr_create_command(
        repo_arg.as_deref(),
        &base_branch,
        &head,
        &title,
        &body_file.path().to_string_lossy(),
        draft,
    );

    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into());
    let output = tokio::process::Command::new(&shell)
        .arg("-l").arg("-c").arg(&cmd)
        .envs(cmd_env)
        .current_dir(&path)
        .output()
        .await
        .map_err(|e| AppError::Other(format!("GitHub CLI not available: {e}")))?;
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(AppError::Other(format!("gh pr create failed: {}", crate::error::kept_output(&stderr))));
    }
    let mut pr = crate::github::pr_from_create_output(&stdout, &title, draft).ok_or_else(|| {
        AppError::Other("gh pr create finished but printed no pull request URL".into())
    })?;
    pr.base = Some(base_branch);
    Ok(pr)
}

/// Make a PR's head ref available as a local branch so it can serve as a
/// workspace base. No-op when the branch already exists locally; otherwise
/// `git fetch origin pull/<n>/head:<headRefName>` in the login shell (works
/// for same-repo and fork PRs alike — GitHub exposes every PR head under
/// `pull/<n>/head` regardless of where the branch lives).
#[tauri::command]
pub async fn ensure_pr_branch(
    path: String,
    number: u64,
    head_ref_name: String,
) -> AppResult<()> {
    let path = expand_tilde(&path);

    // Already fetched (or it's a same-repo branch the user has locally)?
    // Scoped so the !Send `Repository` handle drops before any await.
    {
        if let Ok(repo) = crate::git_ops::open_repo(std::path::Path::new(&path)) {
            if repo
                .find_reference(&format!("refs/heads/{head_ref_name}"))
                .is_ok()
            {
                return Ok(());
            }
        }
    }

    let _guard = crate::git_lock::git_lock(&path).await;
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into());
    let cmd = crate::github::pr_fetch_command(number, &head_ref_name)?;
    let output = std::process::Command::new(&shell)
        .arg("-l").arg("-c").arg(&cmd)
        .current_dir(&path)
        .output()
        .map_err(|e| AppError::Other(format!("failed to spawn git fetch: {e}")))?;

    if !output.status.success() {
        let combined = String::from_utf8_lossy(&output.stdout).trim().to_string();
        return Err(AppError::Other(format!(
            "fetching the head of PR #{number} failed: {combined}"
        )));
    }
    Ok(())
}

/// Ask the `gh` CLI for the most recent PR on `branch` (any state). Returns
/// `None` if gh isn't installed, isn't authed, or there's no matching PR.
/// Runs in the user's login shell so PATH and keychain credentials behave
/// like in a terminal.
async fn try_gh_cli(workspace_path: &str, branch: &str, owner: &str, repo: &str) -> Option<crate::github::Pr> {
    if !crate::git_ops::is_git_ref_arg(branch) {
        return None;
    }
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into());
    // `gh pr list --json …` returns a JSON array. `--state all` covers
    // open, draft, merged, and closed PRs. `--limit 1` gives the most recent.
    let cmd = format!(
        "gh pr list --state all --head {} --json number,title,url,state,isDraft,mergedAt,headRefOid,baseRefName,statusCheckRollup --limit 1",
        crate::git_ops::quote_git_ref(branch),
    );

    let output = tokio::process::Command::new(&shell)
        .arg("-l").arg("-c").arg(&cmd)
        .current_dir(workspace_path)
        .output()
        .await
        .ok()?;

    if !output.status.success() {
        tracing::info!(
            stderr = %String::from_utf8_lossy(&output.stderr).chars().take(200).collect::<String>(),
            "find_pr_for_branch: gh cli not usable, falling back to API",
        );
        return None;
    }

    let prs: Vec<serde_json::Value> = serde_json::from_slice(&output.stdout).ok()?;
    // gh cli returns "state" as "OPEN"/"CLOSED"/"MERGED" (uppercase), and a
    // separate "isDraft" bool. Normalise to lowercase for pr_from_json.
    let mut pr = prs.into_iter().next()?;
    if let Some(s) = pr.get("state").and_then(|v| v.as_str()) {
        let lower = s.to_lowercase();
        pr["state"] = serde_json::Value::String(lower);
    }
    // gh cli uses "mergedAt" (camelCase); map it to "merged_at" for pr_from_json.
    if let Some(merged_at) = pr.get("mergedAt").cloned() {
        pr["merged_at"] = merged_at;
    }
    let mut out = crate::github::pr_from_json(&pr);
    if pr_wants_checks(&out) {
        let rollup = &pr["statusCheckRollup"];
        out.checks = crate::github::checks_from_gh_rollup(rollup);
        // A full rollup may hide checks past gh's cap: re-read every check
        // run on the head commit, keeping the rollup's answer if that fails.
        if crate::github::gh_rollup_may_be_capped(rollup) {
            if let Some(runs) = gh_check_runs(&shell, workspace_path, owner, repo, pr["headRefOid"].as_str()).await {
                if let Some(checks) = crate::github::checks_from_gh_rollup_and_runs(rollup, &runs) {
                    out.checks = Some(checks);
                }
            }
        }
    }
    Some(out)
}

/// Every check run on `sha` through `gh api --paginate`. `None` without a
/// sha, when gh fails or when the first page can't be read.
async fn gh_check_runs(
    shell: &str,
    workspace_path: &str,
    owner: &str,
    repo: &str,
    sha: Option<&str>,
) -> Option<Vec<serde_json::Value>> {
    let (cmd, path) = crate::github::gh_check_runs_command(owner, repo, sha?)?;
    let output = tokio::process::Command::new(shell)
        .arg("-l").arg("-c").arg(cmd)
        .env(crate::github::GH_API_PATH_ENV, path)
        .current_dir(workspace_path)
        .output()
        .await
        .ok()?;
    if !output.status.success() {
        tracing::info!(
            stderr = %String::from_utf8_lossy(&output.stderr).chars().take(200).collect::<String>(),
            "find_pr_for_branch: gh api check-runs failed, keeping the rollup",
        );
        return None;
    }
    crate::github::check_runs_from_gh_pages(&output.stdout)
}

/// Only a live PR's checks are worth a glyph; a merged or closed one is done.
fn pr_wants_checks(pr: &crate::github::Pr) -> bool {
    matches!(pr.state, crate::github::PrState::Open | crate::github::PrState::Draft)
}

/// Look up the most recent pull request for the current branch on GitHub
/// (any state: open, draft, merged, or closed).
///
/// Returns `None` (encoded as null on the JS side) when:
///   - the workspace is not a git repo
///   - the `origin` remote is missing or not on GitHub
///   - the branch has no PR at all
///
/// Uses the saved GitHub PAT (Settings → Git credentials → github.com) if
/// available; otherwise hits the API unauthenticated, which is fine for
/// public repos but rate-limited to 60 requests/hour per IP.
#[tauri::command]
pub async fn find_pr_for_branch(workspace_path: String) -> AppResult<Option<crate::github::Pr>> {
    let workspace_path = expand_tilde(&workspace_path);
    let path = std::path::Path::new(&workspace_path);

    // Read everything we need from libgit2 into owned Strings, then drop
    // the Repository handle before any `.await`. `git2::Repository` is not
    // Send, so holding it across an await would mark the future !Send and
    // refuse to compile.
    let (branch, owner, repo_name) = {
        let repo = match crate::git_ops::open_repo(path) {
            Ok(r) => r,
            Err(e) => {
                tracing::info!(error = %e, "find_pr_for_branch: cannot open repo");
                return Ok(None);
            }
        };
        let branch = match crate::git_ops::current_branch(&repo) {
            Some(b) => b,
            None => {
                tracing::info!("find_pr_for_branch: detached HEAD");
                return Ok(None);
            }
        };
        let remote = match repo.find_remote("origin") {
            Ok(r) => r,
            Err(e) => {
                tracing::info!(error = %e, "find_pr_for_branch: no `origin` remote");
                return Ok(None);
            }
        };
        let url = match remote.url() {
            Ok(u) => u.to_string(),
            Err(_) => {
                tracing::info!("find_pr_for_branch: remote `origin` has no url");
                return Ok(None);
            }
        };
        let parsed = match crate::git_url::parse_git_url(&url) {
            Some(p) => p,
            None => {
                tracing::info!(url = %url, "find_pr_for_branch: could not parse remote url");
                return Ok(None);
            }
        };
        if parsed.host != "github.com" {
            tracing::info!(host = %parsed.host, "find_pr_for_branch: non-github host");
            return Ok(None);
        }
        (branch, parsed.owner, parsed.repo)
    };

    // 1. Try the `gh` CLI first — most users who ran `gh pr create` already
    //    have an authed `gh`, no extra setup required. Runs in their login
    //    shell so PATH and macOS keychain credential storage work as if
    //    they invoked `gh` from a terminal.
    if let Some(pr) = try_gh_cli(&workspace_path, &branch, &owner, &repo_name).await {
        tracing::info!(number = pr.number, "find_pr_for_branch: resolved via gh cli");
        return Ok(Some(pr));
    }

    // 2. Fall back to a direct GitHub API call, optionally authenticated
    //    with a saved Octopush PAT or a GITHUB_TOKEN / GH_TOKEN env var.
    //    `state=all` returns open, draft, merged, and closed PRs; sorted by
    //    most recently updated so the first result is the most relevant PR.
    let token = crate::settings::get_git_credentials("github.com")
        .map(|c| c.token)
        .or_else(|| std::env::var("GITHUB_TOKEN").ok())
        .or_else(|| std::env::var("GH_TOKEN").ok());
    let has_token = token.is_some();

    let api = format!(
        "https://api.github.com/repos/{}/{}/pulls?head={}:{}&state=all&sort=updated&direction=desc&per_page=1",
        owner,
        repo_name,
        owner,
        // The branch passes through a URL — keep the path-encoded form so
        // branch names containing `/` (e.g. `feat/foo`) survive.
        urlencoding::encode(&branch),
    );

    tracing::info!(
        owner = %owner,
        repo = %repo_name,
        branch = %branch,
        authenticated = has_token,
        "find_pr_for_branch: querying github",
    );

    let client = crate::tls::client_builder()
        .user_agent("octopush/0.1")
        .build()
        .map_err(|e| AppError::Other(format!("http client: {e}")))?;

    let mut req = client.get(&api).header("Accept", "application/vnd.github+json");
    if let Some(tok) = &token {
        req = req.header("Authorization", format!("Bearer {}", tok));
    }

    let resp = req
        .send()
        .await
        .map_err(|e| {
            tracing::warn!(error = %crate::tls::describe_request_error(&e), "find_pr_for_branch: network error");
            AppError::Other(format!("github request failed: {}", crate::tls::describe_request_error(&e)))
        })?;

    let status = resp.status();
    if !status.is_success() {
        // 404 happens for private repos accessed without a token. Surface
        // it in logs so the user can diagnose, but keep the chip hidden
        // gracefully.
        let body = resp.text().await.unwrap_or_default();
        tracing::info!(
            status = %status,
            authenticated = has_token,
            body = %body.chars().take(200).collect::<String>(),
            "find_pr_for_branch: non-success response",
        );
        return Ok(None);
    }

    let prs: Vec<serde_json::Value> = resp
        .json()
        .await
        .map_err(|e| AppError::Other(format!("github response parse: {e}")))?;

    tracing::info!(count = prs.len(), "find_pr_for_branch: github returned");
    let Some(pr) = prs.into_iter().next() else {
        return Ok(None);
    };

    let mut out = crate::github::pr_from_json(&pr);
    // Checks cost a second request, so only with a token: unauthenticated,
    // the 60/hour limit is already spent by the 60s poll above.
    if let (true, Some(tok), Some(sha)) = (pr_wants_checks(&out), &token, pr["head"]["sha"].as_str()) {
        out.checks = rest_check_runs(&client, tok, &owner, &repo_name, sha).await;
    }
    Ok(Some(out))
}

/// The check runs on `sha` through REST, every page up to
/// `CHECK_RUNS_MAX_PAGES`, rolled up. `None` when the first page can't be
/// read — the chip then just shows no checks glyph; a later page that fails
/// keeps the runs read so far.
async fn rest_check_runs(
    client: &reqwest::Client,
    token: &str,
    owner: &str,
    repo: &str,
    sha: &str,
) -> Option<crate::github::PrChecks> {
    let mut runs: Vec<serde_json::Value> = Vec::new();
    for page in 1..=crate::github::CHECK_RUNS_MAX_PAGES {
        let url = format!(
            "https://api.github.com/repos/{owner}/{repo}/commits/{sha}/check-runs?per_page={}&page={page}",
            crate::github::CHECK_RUNS_PER_PAGE,
        );
        let resp = match client
            .get(&url)
            .header("Accept", "application/vnd.github+json")
            .header("Authorization", format!("Bearer {token}"))
            .send()
            .await
        {
            Ok(r) if r.status().is_success() => r,
            Ok(r) => {
                tracing::info!(status = %r.status(), page, "find_pr_for_branch: check-runs not readable");
                if page == 1 { return None; }
                break;
            }
            Err(_) if page == 1 => return None,
            Err(_) => break,
        };
        let Ok(body) = resp.json::<serde_json::Value>().await else {
            if page == 1 { return None; }
            break;
        };
        let Some(page_runs) = body["check_runs"].as_array() else {
            if page == 1 { return None; }
            break;
        };
        let page_len = page_runs.len();
        runs.extend(page_runs.iter().cloned());
        if !crate::github::more_check_run_pages(body["total_count"].as_u64(), runs.len(), page_len) {
            break;
        }
    }
    crate::github::checks_from_rest_check_runs(&serde_json::json!({ "check_runs": runs }))
}

/// The tail of the failed steps' logs of these GitHub Actions runs
/// (`gh run view <id> --log-failed`), joined and capped at
/// `FAILED_LOG_MAX_CHARS`, for the "Fix failing checks…" brief. Empty — never
/// an error — without `gh` or when a log can't be read.
#[tauri::command]
pub async fn pr_failed_check_logs(workspace_path: String, run_ids: Vec<u64>) -> AppResult<String> {
    let workspace_path = expand_tilde(&workspace_path);
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into());
    let mut logs: Vec<(u64, String)> = Vec::new();
    // At most three runs: the budget split further would leave each too little.
    for id in run_ids.into_iter().take(3) {
        // `id` is a number, so it is safe in the command line.
        let run = tokio::process::Command::new(&shell)
            .arg("-l")
            .arg("-c")
            .arg(format!("gh run view {id} --log-failed"))
            .current_dir(&workspace_path)
            .kill_on_drop(true)
            .output();
        match tokio::time::timeout(std::time::Duration::from_secs(30), run).await {
            Ok(Ok(out)) if out.status.success() => {
                logs.push((id, String::from_utf8_lossy(&out.stdout).into_owned()));
            }
            _ => tracing::info!(run_id = id, "pr_failed_check_logs: log not readable"),
        }
    }
    Ok(crate::github::join_failed_logs(&logs, crate::github::FAILED_LOG_MAX_CHARS))
}

/// Batch: all OPEN pull requests for the project's GitHub repo, keyed by head
/// branch, for the rail's PR indicator. Uses `gh` in the user's login shell
/// (gh resolves owner/repo from origin). Returns an empty list — never an
/// error — when gh is missing/unauthed, the repo isn't on GitHub, or there are
/// no open PRs.
#[tauri::command]
pub async fn open_prs_for_project(project_path: String) -> AppResult<Vec<BranchPr>> {
    let project_path = expand_tilde(&project_path);
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into());
    let cmd = "gh pr list --state open --json number,title,url,state,isDraft,headRefName --limit 200";
    let output = match tokio::process::Command::new(&shell)
        .arg("-l")
        .arg("-c")
        .arg(cmd)
        .current_dir(&project_path)
        .output()
        .await
    {
        Ok(o) => o,
        Err(_) => return Ok(Vec::new()),
    };
    if !output.status.success() {
        return Ok(Vec::new());
    }
    let values: Vec<serde_json::Value> = match serde_json::from_slice(&output.stdout) {
        Ok(v) => v,
        Err(_) => return Ok(Vec::new()),
    };
    Ok(parse_open_pr_list(&values))
}

/// A mission whose pull request was merged at its worktree's HEAD, with no
/// changes left in the worktree: the rail offers to archive it (#963).
/// `local_files` are its `git_ops::local_ignored_files`, which archiving
/// deletes and Undo can't bring back.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergedWorkspace {
    pub workspace_id: String,
    pub pr: crate::github::Pr,
    pub local_files: Vec<String>,
}

/// Branch → (merged PR's head commit, PR), from `parse_merged_heads`.
pub(crate) type MergedHeads = HashMap<String, (String, crate::github::Pr)>;

/// Parse `gh pr list --state merged --json …,headRefName,headRefOid` output
/// into branch → (head commit, PR). Pure. The first entry of a branch wins:
/// gh lists the most recent first. Entries without a branch or a head commit
/// are skipped.
pub(crate) fn parse_merged_heads(values: &[serde_json::Value]) -> MergedHeads {
    let mut out = HashMap::new();
    for v in values {
        let Some(oid) = v.get("headRefOid").and_then(|x| x.as_str()) else { continue };
        if oid.is_empty() {
            continue;
        }
        let Some(BranchPr { branch, pr }) = parse_open_pr_list(std::slice::from_ref(v)).pop() else {
            continue;
        };
        out.entry(branch).or_insert((oid.to_string(), pr));
    }
    out
}

/// The repo's most recent merged PRs (`parse_merged_heads`), read with `gh`
/// in the login shell: 300 of them (three API pages), so a busy repo keeps
/// its offers for a while; an older merge is just not offered. None when gh
/// is missing, unauthed or fails, or the repo isn't on GitHub. Every read
/// also dates the merges of the project's missions
/// (`production::merges::read_recent`, #1869).
async fn merged_heads_in(
    db: &parking_lot::Mutex<crate::db::Db>,
    project_id: &str,
    project_path: &str,
) -> Option<MergedHeads> {
    let repo = Path::new(project_path);
    let values = crate::production::merges::read_recent(db, project_id, repo, &|c| ask_gh(repo, c)).await?;
    Some(parse_merged_heads(&values))
}

/// Whether a worktree is merged and clean: the merged PR's head commit is
/// exactly the worktree's HEAD (no commits came after the merge, and a reused
/// branch name never matches) and nothing is changed or untracked. Pure.
pub(crate) fn is_merged_and_clean(head: Option<&str>, merged_head: &str, dirty: bool) -> bool {
    !dirty && head == Some(merged_head)
}

/// Why a merged mission checked out at `worktree` can't be archived now, or
/// None. Checked for the rail's offer and again by `archive_merged_workspaces`
/// at the moment it acts: "busy" while a Talk turn or a Direct run is active
/// there; "moved" unless HEAD is exactly `merged_head`, the merged PR's head
/// commit (None: the branch has no merged PR); then `changed_since_named`.
/// `named` None (the offer) lists local files rather than skipping for them.
pub(crate) fn merged_archive_skip(
    worktree: &Path,
    merged_head: Option<&str>,
    busy: bool,
    named: Option<&[String]>,
) -> Option<&'static str> {
    if busy {
        return Some("busy");
    }
    let head = crate::git_ops::head_sha(worktree);
    if !merged_head.is_some_and(|oid| is_merged_and_clean(head.as_deref(), oid, false)) {
        return Some("moved");
    }
    changed_since_named(worktree, named)
}

/// "changed" with changes or untracked files (an unreadable status counts);
/// "local-files" when, with `named` given, the worktree holds a
/// `local_ignored_files` path the user wasn't shown (an unreadable list
/// counts). Run again just before the worktree is deleted.
pub(crate) fn changed_since_named(worktree: &Path, named: Option<&[String]>) -> Option<&'static str> {
    if crate::git_ops::is_dirty(worktree).unwrap_or(true) {
        return Some("changed");
    }
    let named = named?;
    match crate::git_ops::local_ignored_files(worktree) {
        Ok(files) if files.iter().all(|f| named.contains(f)) => None,
        _ => Some("local-files"),
    }
}

/// Whether a Talk turn (`running` asks the chat engine about thread ids) or a
/// Direct run is active in a workspace checked out at `worktree`. A failed
/// read counts as busy.
pub(crate) fn worktree_busy(db: &crate::db::Db, running: impl Fn(&[String]) -> bool, worktree: &str) -> bool {
    let Ok(threads) = db.chat_threads_at_worktree(worktree) else { return true };
    db.has_active_run_at(worktree).unwrap_or(true) || running(&threads)
}

/// Batch: the project's missions that are merged and clean
/// (`merged_archive_skip`, local files allowed and listed), for the rail's
/// "Merged · archive?" and the project menu's "Archive merged missions…".
/// The project root (its main workspace) is never listed. Errs when the
/// merged PRs can't be read (gh missing/unauthed, not a GitHub repo), so the
/// app can try again later.
#[tauri::command]
pub async fn merged_workspaces(
    state: State<'_, AppState>,
    project_id: String,
    project_path: String,
) -> AppResult<Vec<MergedWorkspace>> {
    let project_path = expand_tilde(&project_path);
    let Some(mut merged) = merged_heads_in(&state.db, &project_id, &project_path).await else {
        return Err(AppError::Other("merged pull requests unreadable".into()));
    };
    if merged.is_empty() {
        return Ok(Vec::new());
    }
    let rows = state.db.lock().list_workspaces(&project_id)?;
    let root = Path::new(&project_path);
    let mut out = Vec::new();
    for row in rows {
        let Some(wt) = row.worktree_path else { continue };
        let path = Path::new(&wt);
        if path == root || !crate::git_ops::is_git_repo(path) {
            continue;
        }
        let head = merged.get(&row.branch).map(|(oid, _)| oid.as_str());
        if head.is_none() || merged_archive_skip(path, head, false, None).is_some() {
            continue;
        }
        let local_files = crate::git_ops::local_ignored_files(path).unwrap_or_default();
        if let Some((_, pr)) = merged.remove(&row.branch) {
            out.push(MergedWorkspace { workspace_id: row.id, pr, local_files });
        }
    }
    Ok(out)
}

/// A mission `archive_merged_workspaces` left in place, and why: a
/// `merged_archive_skip` reason, "unverified" (the merged PRs couldn't be
/// read), "gone" (no longer an active mission of the project) or "failed"
/// (the archive itself failed).
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveSkip {
    pub workspace_id: String,
    pub reason: String,
}

#[derive(serde::Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct MergedArchive {
    pub archived: Vec<String>,
    pub skipped: Vec<ArchiveSkip>,
}

/// The worktree of a mission `archive_merged_workspaces` may archive now, or
/// the reason it may not (see `ArchiveSkip`).
fn merged_archive_check(
    state: &AppState,
    project_id: &str,
    root: &Path,
    workspace_id: &str,
    merged: Option<&MergedHeads>,
    named: &[String],
) -> Result<String, &'static str> {
    let merged = merged.ok_or("unverified")?;
    let row = state.db.lock().get_workspace(workspace_id).ok().flatten().ok_or("gone")?;
    if row.project_id != project_id || row.status == "archived" {
        return Err("gone");
    }
    let wt = row.worktree_path.ok_or("gone")?;
    let path = Path::new(&wt);
    if path == root || !crate::git_ops::is_git_repo(path) {
        return Err("gone");
    }
    let busy = worktree_busy(&state.db.lock(), |t| state.chat.any_running(t), &wt);
    let head = merged.get(&row.branch).map(|(oid, _)| oid.as_str());
    match merged_archive_skip(path, head, busy, Some(named)) {
        Some(reason) => Err(reason),
        None => Ok(wt),
    }
}

/// "merged · archive?" and "Archive merged missions…" (#963): archive each of
/// `workspace_ids` only if it still passes at this moment, against a fresh
/// read of the merged PRs (`merged_archive_check`). `local_files_ok` holds,
/// per mission, the local files the confirm named: one that holds any other
/// is skipped. Dirt and local files are checked once more just before the
/// worktree is deleted. Branches are kept.
#[tauri::command]
pub async fn archive_merged_workspaces(
    state: State<'_, AppState>,
    project_id: String,
    project_path: String,
    workspace_ids: Vec<String>,
    local_files_ok: HashMap<String, Vec<String>>,
) -> AppResult<MergedArchive> {
    let project_path = expand_tilde(&project_path);
    let merged = merged_heads_in(&state.db, &project_id, &project_path).await;
    let mut out = MergedArchive::default();
    for id in workspace_ids {
        let named = local_files_ok.get(&id).map(Vec::as_slice).unwrap_or_default();
        let checked = merged_archive_check(&state, &project_id, Path::new(&project_path), &id, merged.as_ref(), named);
        let reason = match checked {
            Ok(wt) => {
                let running = |t: &[String]| state.chat.any_running(t);
                let archived = archive_workspace_at(&state.db, running, &id, &project_path, Some(&wt), Some(named)).await;
                match archived {
                    Ok(None) => {
                        close_workspace_procs(&state, &id).await;
                        out.archived.push(id);
                        continue;
                    }
                    Ok(Some(reason)) => reason,
                    Err(_) => "failed",
                }
            }
            Err(reason) => reason,
        };
        out.skipped.push(ArchiveSkip { workspace_id: id, reason: reason.into() });
    }
    Ok(out)
}

/// The login-shell command `push_branch` runs for `branch`. The branch is
/// single-quoted with `git_ops::quote_git_ref`, so it must pass
/// `git_ops::is_git_ref_arg` first (a branch git lets exist, like `-x`, is
/// refused before a shell runs, without echoing the name).
pub fn push_command(branch: &str) -> AppResult<String> {
    if !crate::git_ops::is_git_ref_arg(branch) {
        return Err(AppError::Other(
            "cannot push: the current branch isn't a valid branch name.".into(),
        ));
    }
    Ok(format!(
        "git push --set-upstream {} {} 2>&1",
        crate::secret_scan::PUSH_REMOTE,
        crate::git_ops::quote_git_ref(branch)
    ))
}

/// Push the current branch to `origin` (creating it on the remote if needed,
/// and tracking it, via `--set-upstream`). Uses the login shell so SSH agents, the
/// macOS credential helper, and `~/.gitconfig` work like they do in the
/// user's terminal. Returns the trimmed final stderr line, which usually
/// includes either the new remote refs or the error reason.
///
/// The secret guard (#730) rescans the commits the push would send — those
/// not yet on `origin/<branch>`, the ref this push updates (#859) — and
/// refuses with `AppError::SecretsFound` unless `allow_findings` matches the
/// fresh scan's fingerprint.
#[tauri::command]
pub async fn push_branch(state: State<'_, AppState>, workspace_path: String, allow_findings: Option<String>) -> AppResult<String> {
    push_branch_in(&state.db, workspace_path, allow_findings).await
}

/// [`push_branch`] against `db`. In a workspace whose mission ships nothing
/// it refuses (#1592) before the secret scan and before any git process
/// starts (`ship_barrier::refuse_publish`).
pub async fn push_branch_in(
    db: &parking_lot::Mutex<crate::db::Db>,
    workspace_path: String,
    allow_findings: Option<String>,
) -> AppResult<String> {
    let workspace_path = expand_tilde(&workspace_path);
    crate::ship_barrier::refuse_publish(db, &workspace_path).map_err(AppError::Other)?;
    {
        let p = workspace_path.clone();
        crate::secret_scan::guard(allow_findings, move || {
            crate::secret_scan::push_files(std::path::Path::new(&p))
        })
        .await?;
    }

    // Read current branch shorthand to pass as upstream target.
    let branch_out = crate::own_git::own_git(&workspace_path)
        .args(["rev-parse", "--abbrev-ref", "HEAD"])
        .output()
        .map_err(|e| AppError::Other(format!("failed to read branch: {e}")))?;
    let branch = String::from_utf8_lossy(&branch_out.stdout).trim().to_string();
    if branch.is_empty() || branch == "HEAD" {
        return Err(AppError::Other(
            "cannot push: not on a named branch".into(),
        ));
    }

    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into());
    let cmd = push_command(&branch)?;

    let output = std::process::Command::new(&shell)
        .arg("-l").arg("-c").arg(&cmd)
        .current_dir(&workspace_path)
        .output()
        .map_err(|e| AppError::Other(format!("failed to spawn git push: {e}")))?;

    let combined = String::from_utf8_lossy(&output.stdout).to_string();
    if !output.status.success() {
        return Err(AppError::Other(format!("git push failed: {}", combined.trim())));
    }
    Ok(combined.trim().to_string())
}

/// `git fetch` in the login shell, or behind the process barrier in a
/// workspace whose mission ships nothing (#1853, [`review_barrier`]).
#[tauri::command]
pub async fn fetch_changes(state: State<'_, AppState>, workspace_path: String) -> AppResult<String> {
    let workspace_path = expand_tilde(&workspace_path);
    let _guard = crate::git_lock::git_lock(&workspace_path).await;
    let barrier = review_barrier(&state.db, &workspace_path)?;
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into());
    let output = git_shell_output(barrier.as_ref(), &shell, &workspace_path, "git fetch 2>&1", &[])
        .map_err(|e| AppError::Other(format!("failed to spawn git fetch: {e}")))?;
    let combined = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if !output.status.success() {
        return Err(AppError::Other(format!("git fetch failed: {combined}")));
    }
    Ok(combined)
}

#[tauri::command]
pub async fn pull(state: State<'_, AppState>, workspace_path: String, strategy: String) -> AppResult<crate::git_ops::PullOutcome> {
    pull_in(&state.db, workspace_path, strategy).await
}

/// [`pull`] against `db`: behind the process barrier in a workspace whose
/// mission ships nothing (#1853, [`review_barrier`]).
pub async fn pull_in(
    db: &parking_lot::Mutex<crate::db::Db>,
    workspace_path: String,
    strategy: String,
) -> AppResult<crate::git_ops::PullOutcome> {
    let workspace_path = expand_tilde(&workspace_path);
    let _guard = crate::git_lock::git_lock(&workspace_path).await;
    let flag = match strategy.as_str() {
        "ffOnly" => "--ff-only",
        "rebase" => "--rebase",
        "merge" => "--no-rebase",
        other => return Err(AppError::Other(format!("unknown pull strategy: {other}"))),
    };
    let barrier = review_barrier(db, &workspace_path)?;
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into());
    let cmd = format!("git pull {flag} 2>&1");
    let output = git_shell_output(barrier.as_ref(), &shell, &workspace_path, &cmd, &[])
        .map_err(|e| AppError::Other(format!("failed to spawn git pull: {e}")))?;
    let combined = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let kind = crate::git_ops::classify_pull(output.status.success(), &combined);
    Ok(crate::git_ops::PullOutcome { kind, output: combined })
}

// ─── G7 slice IV: branch ops ──────────────────────────────────────

/// Switch the workspace to an existing local branch. Worktree-aware: a
/// branch checked out in another workspace errors with a friendly message
/// (workspaces are worktrees — git forbids double checkouts).
#[tauri::command]
pub async fn switch_branch(state: State<'_, AppState>, workspace_path: String, name: String) -> AppResult<String> {
    let workspace_path = expand_tilde(&workspace_path);
    let _guard = crate::git_lock::git_lock(&workspace_path).await;
    let barrier = review_barrier(&state.db, &workspace_path)?;
    crate::git_ops::switch_branch_behind(barrier.as_ref(), std::path::Path::new(&workspace_path), &name)
}

/// Create `name` off `base` and switch to it, under one git_lock guard.
#[tauri::command]
pub async fn create_and_switch_branch(
    state: State<'_, AppState>,
    workspace_path: String,
    name: String,
    base: String,
) -> AppResult<String> {
    let workspace_path = expand_tilde(&workspace_path);
    let _guard = crate::git_lock::git_lock(&workspace_path).await;
    let barrier = review_barrier(&state.db, &workspace_path)?;
    let path = std::path::Path::new(&workspace_path);
    crate::git_ops::create_branch(path, &name, &base)?;
    crate::git_ops::switch_branch_behind(barrier.as_ref(), path, &name)
}

// ─── G7 slice IV: stash ───────────────────────────────────────────

/// Stash the working tree (untracked included) with an optional message.
#[tauri::command]
pub async fn stash_push(workspace_path: String, message: String) -> AppResult<()> {
    let workspace_path = expand_tilde(&workspace_path);
    let _guard = crate::git_lock::git_lock(&workspace_path).await;
    crate::git_ops::stash_push(std::path::Path::new(&workspace_path), &message)
}

/// The stash stack, most recent first. Read-only — no git_lock needed.
#[tauri::command]
pub async fn stash_list(workspace_path: String) -> AppResult<Vec<crate::git_ops::StashInfo>> {
    let workspace_path = expand_tilde(&workspace_path);
    crate::git_ops::stash_list(std::path::Path::new(&workspace_path))
}

/// Apply + drop one stash entry.
#[tauri::command]
pub async fn stash_pop(workspace_path: String, index: usize) -> AppResult<()> {
    let workspace_path = expand_tilde(&workspace_path);
    let _guard = crate::git_lock::git_lock(&workspace_path).await;
    crate::git_ops::stash_pop(std::path::Path::new(&workspace_path), index)
}

/// Discard one stash entry without applying it.
#[tauri::command]
pub async fn stash_drop(workspace_path: String, index: usize) -> AppResult<()> {
    let workspace_path = expand_tilde(&workspace_path);
    let _guard = crate::git_lock::git_lock(&workspace_path).await;
    crate::git_ops::stash_drop(std::path::Path::new(&workspace_path), index)
}

// ─── G7 slice V: advanced ops ─────────────────────────────────────

/// `git reset --soft|--mixed|--hard [target]` (target defaults to HEAD;
/// typically a SHA from the history browser). Mode is validated; the UI
/// confirm-gates hard resets.
#[tauri::command]
pub async fn reset_head(
    workspace_path: String,
    mode: String,
    target: Option<String>,
) -> AppResult<String> {
    let workspace_path = expand_tilde(&workspace_path);
    let _guard = crate::git_lock::git_lock(&workspace_path).await;
    crate::git_ops::reset_head(
        std::path::Path::new(&workspace_path),
        &mode,
        target.as_deref(),
    )
}

/// `git clean -fd` — returns the removed paths for the confirmation toast.
#[tauri::command]
pub async fn clean_untracked(workspace_path: String) -> AppResult<Vec<String>> {
    let workspace_path = expand_tilde(&workspace_path);
    let _guard = crate::git_lock::git_lock(&workspace_path).await;
    crate::git_ops::clean_untracked(std::path::Path::new(&workspace_path))
}

/// Cherry-pick one commit onto HEAD. Conflict is a tagged outcome (the
/// conflict section takes over), never an Err.
#[tauri::command]
pub async fn cherry_pick(
    state: State<'_, AppState>,
    workspace_path: String,
    sha: String,
) -> AppResult<crate::git_ops::PullOutcome> {
    let workspace_path = expand_tilde(&workspace_path);
    let _guard = crate::git_lock::git_lock(&workspace_path).await;
    let barrier = review_barrier(&state.db, &workspace_path)?;
    crate::git_ops::cherry_pick_behind(barrier.as_ref(), std::path::Path::new(&workspace_path), &sha)
}

/// Create a lightweight tag at `sha` (or HEAD when omitted).
#[tauri::command]
pub async fn create_tag(
    workspace_path: String,
    name: String,
    sha: Option<String>,
) -> AppResult<()> {
    let workspace_path = expand_tilde(&workspace_path);
    let _guard = crate::git_lock::git_lock(&workspace_path).await;
    crate::git_ops::create_tag(
        std::path::Path::new(&workspace_path),
        &name,
        sha.as_deref(),
    )
}

/// All tag names. Read-only — no git_lock needed.
#[tauri::command]
pub async fn list_tags(workspace_path: String) -> AppResult<Vec<String>> {
    let workspace_path = expand_tilde(&workspace_path);
    crate::git_ops::list_tags(std::path::Path::new(&workspace_path))
}

// ─── Test runner ──────────────────────────────────────────────────

#[derive(serde::Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TestRunResult {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
}

/// Run a test command via the user's login shell (inherits SSH_AUTH_SOCK,
/// PATH, etc.) in the given workspace directory. Times out after 60 seconds.
#[tauri::command]
pub async fn run_test_command(state: State<'_, AppState>, workspace_path: String, command: String) -> AppResult<TestRunResult> {
    run_test_command_in(&state.db, workspace_path, command).await
}

/// [`run_test_command`] against `db`. The command starts as a Run terminal
/// of the workspace does (#1592): with its port block and, when its mission
/// ships nothing, behind the process barrier, or not at all
/// (`ship_barrier::test_command_env`); under bash, sh or dash the barrier's
/// prelude runs first, after the profile (#1842,
/// `ship_barrier::test_command_script`).
pub async fn run_test_command_in(
    db: &parking_lot::Mutex<crate::db::Db>,
    workspace_path: String,
    command: String,
) -> AppResult<TestRunResult> {
    use tokio::process::Command as TokioCommand;
    use tokio::time::{timeout, Duration};

    let workspace_path = expand_tilde(&workspace_path);
    let env = crate::ship_barrier::test_command_env(db, &workspace_path)
        .map_err(|why| AppError::Other(crate::ship_barrier::terminal_refusal(&why)))?;
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into());
    let script = crate::ship_barrier::test_command_script(&env, &shell, &command);

    let run = async {
        TokioCommand::new(&shell)
            .arg("-lc")
            .arg(&script)
            .envs(&env)
            .current_dir(&workspace_path)
            .output()
            .await
            .map_err(|e| AppError::Other(format!("failed to spawn test command: {e}")))
    };

    let output = timeout(Duration::from_secs(60), run)
        .await
        .map_err(|_| AppError::Other("test command timed out after 60s".into()))??;

    Ok(TestRunResult {
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        exit_code: output.status.code().unwrap_or(-1),
    })
}

// ─── Workspace test command ───────────────────────────────────────

#[tauri::command]
pub async fn set_workspace_test_command(
    state: State<'_, AppState>,
    workspace_id: String,
    command: String,
) -> AppResult<()> {
    state.db.lock().set_workspace_test_command(&workspace_id, &command)
}

/// Detect a sensible default test command by looking for project files.
#[tauri::command]
pub async fn detect_default_test_command(workspace_path: String) -> AppResult<Option<String>> {
    let path = std::path::Path::new(&workspace_path);
    if path.join("package.json").exists() {
        return Ok(Some("npm test".into()));
    }
    if path.join("Cargo.toml").exists() {
        return Ok(Some("cargo test".into()));
    }
    if path.join("pytest.ini").exists() || path.join("pyproject.toml").exists() {
        return Ok(Some("pytest".into()));
    }
    Ok(None)
}

// ─── Run recipes (#1310) ──────────────────────────────────────────

/// A workspace's folder, by id: its worktree, else its project's checkout.
/// The recipe commands read it from the database, never from the caller.
fn recipe_folder(db: &crate::db::Db, workspace_id: &str) -> AppResult<std::path::PathBuf> {
    let row = db.get_workspace(workspace_id)?.ok_or_else(|| AppError::Other("That workspace no longer exists.".into()))?;
    let project = db.get_project(&row.project_id)?.map(|p| p.path);
    let path = expand_tilde(row.worktree_path.as_deref().or(project.as_deref()).unwrap_or(""));
    if path.is_empty() || !Path::new(&path).is_dir() {
        return Err(AppError::Other("That workspace's folder isn't there.".into()));
    }
    Ok(std::path::PathBuf::from(path))
}

/// What the "Open it" dialog shows: the workspace's saved recipe, the ones
/// inferred from its tree, its ports, a preview it serves now, and, with a
/// conversation, the posture a recipe would run under. Reads, runs nothing.
#[tauri::command]
pub async fn run_recipes(
    state: State<'_, AppState>,
    workspace_id: String,
    thread_id: Option<String>,
) -> AppResult<crate::run_recipe::Report> {
    let root = recipe_folder(&state.db.lock(), &workspace_id)?;
    let ports = crate::workspace_ports::ensure(&state.db.lock(), &workspace_id);
    // Only a conversation of this workspace says how a recipe would run here.
    let owner = match thread_id.as_deref() {
        Some(t) => state.db.lock().chat_thread_workspace(t)?,
        None => None,
    };
    let posture = match thread_id.as_deref() {
        Some(t) if owner.as_deref() == Some(workspace_id.as_str()) => Some(crate::chat_engine::thread_posture(&state.db, t)),
        _ => None,
    };
    // The recipe the user chose here, by its fingerprint, kept by the app
    // and never in the repo: a `run.json` the repo carries is a suggestion.
    let confirmed = state.db.lock().meta_get(&crate::run_recipe::confirmed_key(&workspace_id))?;
    // The recipe its project's template promised (#1320), kept by the app:
    // offered only when the tree as built runs it that way, never as chosen.
    let promised = state.db.lock().meta_get(&crate::run_recipe::expected_key(&workspace_id))?;
    tokio::task::spawn_blocking(move || {
        let report = crate::run_recipe::report(&root, &workspace_id, ports, posture, confirmed.as_deref());
        crate::run_recipe::with_expected(report, &root, promised.as_deref())
    })
    .await
    .map_err(|e| AppError::Other(format!("reading the workspace failed: {e}")))
}

/// The user chose a recipe in "Open it": save it as the workspace's
/// `.octopush/run.json`, and keep its confirmation in the app's database, so
/// only this choice, with nothing it runs changed, reads as saved (a
/// `run.json` the repo carries, or one whose scripts or settings changed
/// since, is a suggestion).
#[tauri::command]
pub async fn save_run_recipe(
    state: State<'_, AppState>,
    workspace_id: String,
    recipe: crate::run_recipe::Recipe,
) -> AppResult<()> {
    let root = recipe_folder(&state.db.lock(), &workspace_id)?;
    // What is remembered is what the dialog showed: the project unchanged
    // since (`confirm_shown`). Bound to everything that decides what it runs
    // (its scripts, followed, the files they run, the package manager's
    // settings), kept with the lines themselves so a later change can be
    // shown. None when a file in scope is a link or odd: such a recipe is
    // never kept as chosen, and an older choice is forgotten.
    let kept = {
        let (root, recipe) = (root.clone(), recipe.clone());
        tokio::task::spawn_blocking(move || {
            // Computed once, and its print compared with the one shown.
            let kept = crate::run_recipe::confirm_shown(&root, &recipe)?;
            crate::run_recipe::save(&root, &recipe)?;
            Ok::<_, String>(kept)
        })
        .await
        .map_err(|e| AppError::Other(format!("reading the workspace failed: {e}")))?
        .map_err(AppError::Other)?
    };
    let key = crate::run_recipe::confirmed_key(&workspace_id);
    let at_key = crate::run_recipe::kept_at_key(&workspace_id);
    let Some(kept) = kept else {
        let db = state.db.lock();
        let _ = db.meta_delete(&at_key);
        return db.meta_delete(&key);
    };
    let kept = serde_json::to_string(&kept).map_err(|e| AppError::Other(e.to_string()))?;
    // When it was chosen, for the Welcome screen's Recent line (#1321).
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    state.db.lock().meta_set_many(&[(key, kept), (at_key, now.to_string())])
}

/// Run a recipe the user confirmed: a static site on the preview server, a
/// dev server on the background path (#1160) in `thread_id`, a CLI or test
/// run on the normal command path. Every command meets the conversation's
/// mode, the mission's sandbox and ship-nothing rules, the secret guard and
/// the command check first (`run_recipe::exec`).
#[tauri::command]
pub async fn start_run_recipe(
    app: AppHandle,
    state: State<'_, AppState>,
    workspace_id: String,
    thread_id: Option<String>,
    recipe: crate::run_recipe::Recipe,
) -> AppResult<crate::run_recipe::exec::Outcome> {
    let root = recipe_folder(&state.db.lock(), &workspace_id)?;
    Ok(crate::run_recipe::exec::start(&app, state.inner(), &workspace_id, &root, thread_id.as_deref(), &recipe).await)
}

/// Stop the workspace's CLI or test recipe run. Whether one was running.
#[tauri::command]
pub async fn stop_run_recipe(workspace_id: String) -> AppResult<bool> {
    Ok(crate::run_recipe::exec::stop(&workspace_id))
}

/// Stop the workspace's static preview. Whether one was serving.
#[tauri::command]
pub async fn stop_static_preview(workspace_id: String) -> AppResult<bool> {
    Ok(crate::run_recipe::preview::stop(&workspace_id))
}

/// Why the result card's window won't show the page at `path` (a URL path)
/// of the workspace's preview, or `None` when it will (#1330): the same check
/// the preview makes before it serves the page into the window. Reads only.
#[tauri::command]
pub async fn preview_window_refusal(workspace_id: String, path: String) -> AppResult<Option<String>> {
    tokio::task::spawn_blocking(move || crate::run_recipe::preview::window_refusal(&workspace_id, &path).map(str::to_string))
        .await
        .map_err(|e| AppError::Other(format!("checking the page failed: {e}")))
}

/// Whether something answers on a local port (a dev server that came up
/// without printing its URL). Loopback only, and never a privileged port.
#[tauri::command]
pub async fn recipe_port_answers(port: u16) -> AppResult<bool> {
    if port < 1024 {
        return Ok(false);
    }
    tokio::task::spawn_blocking(move || crate::run_recipe::preview::answers(port))
        .await
        .map_err(|e| AppError::Other(format!("port check failed: {e}")))
}

// ─── Workspace-wide file & text search ────────────────────────────

/// A single text-search hit, relative to the workspace root.
#[derive(serde::Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    /// File path relative to the workspace root.
    pub file: String,
    /// 1-based line number.
    pub line: u32,
    /// 1-based column of the first character of the match.
    pub col: u32,
    /// The full source line containing the match, trimmed for transport.
    /// Useful as a preview in the UI.
    pub preview: String,
}

/// Hard limits so a giant repo or pathological query can't lock the UI.
const FILE_LIST_CAP: usize = 20_000;
const FILE_SIZE_CAP_BYTES: u64 = 1_000_000; // skip files > 1 MB
const SEARCH_RESULT_CAP: usize = 500;
const PREVIEW_LEN_CAP: usize = 200;

/// List every non-ignored file in the workspace. Honors `.gitignore`,
/// `.ignore`, `core.excludesFile`, and skips `.git`. Returns file paths
/// relative to `workspace_path` so the frontend can display them cleanly
/// and pass them to `openFile`.
#[tauri::command]
pub async fn list_workspace_files(workspace_path: String) -> AppResult<Vec<String>> {
    let workspace_path = expand_tilde(&workspace_path);
    let base = std::path::PathBuf::from(&workspace_path);
    if !base.is_dir() {
        return Err(AppError::Other(format!("not a directory: {workspace_path}")));
    }

    // Walking + collecting can take seconds on huge repos. Move it to a
    // blocking task so we don't park the tokio runtime.
    let result = tokio::task::spawn_blocking(move || {
        let mut files = Vec::with_capacity(1024);
        // workspace_walker prunes `.git` at every depth.
        for entry in workspace_walker(&base, None, true) {
            let Ok(entry) = entry else { continue };
            if entry.depth() == 0 {
                continue;
            }
            // Skip directories — only real files are listed.
            let path = entry.path();
            if entry.file_type().map(|t| !t.is_file()).unwrap_or(true) {
                continue;
            }
            if let Ok(rel) = path.strip_prefix(&base) {
                files.push(rel.to_string_lossy().into_owned());
            }
            if files.len() >= FILE_LIST_CAP {
                break;
            }
        }
        files.sort();
        files
    })
    .await
    .map_err(|e| AppError::Other(format!("file walk join error: {e}")))?;

    Ok(result)
}

/// Is this byte part of an identifier, for whole-word matching?
///
/// ASCII on purpose: the frontend's own word scan (`wordOccurrences` in
/// `components/editor/symbolIndex.ts`) uses `[A-Za-z0-9_$]`, and a boundary
/// rule that disagreed with it would let go-to-definition rank a hit the
/// editor then refuses to recognise as the same symbol.
fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$'
}

/// First occurrence of `needle` in `haystack` at or after `from`, honouring
/// identifier boundaries when `whole_word` is set.
///
/// Substring search is right for a human typing into ⌘⇧F, and wrong for
/// go-to-definition: looking up `run` would spend the result cap on `running`,
/// `runtime` and `rerun` long before reaching the declaration. So the caller
/// picks. Note this keeps scanning past a boundary-failing match rather than
/// giving up on the line — `rerun(run)` has a real match after a false one.
pub fn find_match(haystack: &str, needle: &str, from: usize, whole_word: bool) -> Option<usize> {
    if needle.is_empty() {
        return None;
    }
    let bytes = haystack.as_bytes();
    let mut start = from;
    loop {
        let rest = haystack.get(start..)?;
        let at = start + rest.find(needle)?;
        if !whole_word {
            return Some(at);
        }
        let before_ok = at == 0 || !is_word_byte(bytes[at - 1]);
        let after = at + needle.len();
        let after_ok = after >= bytes.len() || !is_word_byte(bytes[after]);
        if before_ok && after_ok {
            return Some(at);
        }
        // Advance one char, not one byte: `get(start..)` yields None off a
        // boundary, which would end the scan early on a non-ASCII line.
        start = at + 1;
        while start < haystack.len() && !haystack.is_char_boundary(start) {
            start += 1;
        }
        if start >= haystack.len() {
            return None;
        }
    }
}

/// Widen `[start, end)` outwards to the nearest char boundaries of `s`.
///
/// The match column is found in a lowercased copy of the line, whose byte
/// length can differ from the original, so an index derived from it is not
/// guaranteed to land on a boundary of the line being sliced for the preview.
/// Slicing off one panics — this is what keeps a single non-ASCII source line
/// from taking down the search.
fn char_boundary_range(s: &str, start: usize, end: usize) -> (usize, usize) {
    let mut start = start.min(s.len());
    let mut end = end.clamp(start, s.len());
    while start > 0 && !s.is_char_boundary(start) {
        start -= 1;
    }
    while end < s.len() && !s.is_char_boundary(end) {
        end += 1;
    }
    (start, end)
}

/// Search every non-ignored text file for `query`. Always literal (not
/// regex); case-insensitive when `case_sensitive` is false, and matching only
/// on identifier boundaries when `whole_word` is set (go-to-definition asks for
/// this; the ⌘⇧F palette does not). Skips binary files (defined as files
/// containing a NUL in the first 8 KiB) and any file larger than 1 MB. Returns
/// up to 500 hits.
#[tauri::command]
pub async fn search_workspace_text(
    workspace_path: String,
    query: String,
    case_sensitive: bool,
    whole_word: Option<bool>,
) -> AppResult<Vec<SearchHit>> {
    let whole_word = whole_word.unwrap_or(false);
    let workspace_path = expand_tilde(&workspace_path);
    let base = std::path::PathBuf::from(&workspace_path);
    if !base.is_dir() {
        return Err(AppError::Other(format!("not a directory: {workspace_path}")));
    }
    if query.trim().is_empty() {
        return Ok(Vec::new());
    }

    let needle_owned = if case_sensitive {
        query.clone()
    } else {
        query.to_lowercase()
    };

    let hits = tokio::task::spawn_blocking(move || {
        search_tree(&base, &needle_owned, case_sensitive, whole_word)
    })
    .await
    .map_err(|e| AppError::Other(format!("search join error: {e}")))?;

    Ok(hits)
}

/// The walk behind `search_workspace_text`, on every core: ⌘-click runs it, and
/// a single-threaded walk of a large worktree made go-to-definition feel slow.
///
/// Hits come back sorted by file, then line, and the cap always cuts at the
/// same place: the files are listed and sorted first, then read in that order,
/// one batch at a time across the cores. A batch is read in full before the
/// cap is checked, so the hits kept are the first ones in path order — never
/// whichever files the threads reached first. That matters when a common
/// symbol fills the cap: the target go-to-definition picks must not change
/// from one run to the next.
pub fn search_tree(
    base: &std::path::Path,
    needle: &str,
    case_sensitive: bool,
    whole_word: bool,
) -> Vec<SearchHit> {
    use ignore::WalkState;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;

    let listed: Mutex<Vec<(String, std::path::PathBuf)>> = Mutex::new(Vec::new());
    // workspace_walk_builder prunes `.git` at every depth.
    workspace_walk_builder(base, None, true)
        .build_parallel()
        .run(|| {
            let listed = &listed;
            Box::new(move |entry: Result<ignore::DirEntry, ignore::Error>| {
                let Ok(entry) = entry else {
                    return WalkState::Continue;
                };
                if entry.depth() == 0 || entry.file_type().map(|t| !t.is_file()).unwrap_or(true) {
                    return WalkState::Continue;
                }
                let path = entry.path();
                if let Ok(rel) = path.strip_prefix(base) {
                    let rel = rel.to_string_lossy().into_owned();
                    listed
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .push((rel, path.to_path_buf()));
                }
                WalkState::Continue
            })
        });
    let mut files = listed.into_inner().unwrap_or_else(|e| e.into_inner());
    files.sort_unstable_by(|a, b| a.0.cmp(&b.0));

    let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4);
    let mut hits: Vec<SearchHit> = Vec::new();
    for batch in files.chunks(threads * 64) {
        let next = AtomicUsize::new(0);
        let mut found: Vec<(usize, Vec<SearchHit>)> = std::thread::scope(|s| {
            let mut workers = Vec::with_capacity(threads);
            for _ in 0..threads {
                workers.push(s.spawn(|| {
                    let mut mine = Vec::new();
                    loop {
                        let i = next.fetch_add(1, Ordering::Relaxed);
                        let Some((rel, path)) = batch.get(i) else { break };
                        let file_hits = search_file(path, rel, needle, case_sensitive, whole_word);
                        if !file_hits.is_empty() {
                            mine.push((i, file_hits));
                        }
                    }
                    mine
                }));
            }
            workers
                .into_iter()
                .flat_map(|w| w.join().unwrap_or_default())
                .collect()
        });
        found.sort_unstable_by_key(|(i, _)| *i);
        hits.extend(found.into_iter().flat_map(|(_, file_hits)| file_hits));
        if hits.len() >= SEARCH_RESULT_CAP {
            break;
        }
    }
    hits.sort_by(|a, b| a.file.cmp(&b.file).then(a.line.cmp(&b.line)));
    hits.truncate(SEARCH_RESULT_CAP);
    hits
}

/// Every matching line of one file (at most `SEARCH_RESULT_CAP`). Empty for a
/// file the search skips: over 1 MB, binary (a NUL in the first 8 KiB), or
/// not UTF-8.
fn search_file(
    path: &std::path::Path,
    rel: &str,
    needle_owned: &str,
    case_sensitive: bool,
    whole_word: bool,
) -> Vec<SearchHit> {
    let mut hits: Vec<SearchHit> = Vec::new();
    // Skip oversized files outright.
    let size = match std::fs::metadata(path).map(|m| m.len()) {
        Ok(s) => s,
        Err(_) => return hits,
    };
    if size > FILE_SIZE_CAP_BYTES {
        return hits;
    }
    // Read in bytes; bail on binary files.
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(_) => return hits,
    };
    if bytes.iter().take(8192).any(|&b| b == 0) {
        return hits;
    }
    let text = match std::str::from_utf8(&bytes) {
        Ok(s) => s,
        Err(_) => return hits,
    };

    for (idx, line) in text.lines().enumerate() {
        let haystack = if case_sensitive {
            line.to_string()
        } else {
            line.to_lowercase()
        };
        if let Some(col) = find_match(&haystack, needle_owned, 0, whole_word) {
            // Trim very long lines for transport.
            let preview = if line.len() > PREVIEW_LEN_CAP {
                let (start, end) = char_boundary_range(
                    line,
                    col.saturating_sub(40),
                    col + needle_owned.len() + 60,
                );
                let snippet = &line[start..end];
                if start > 0 {
                    format!("…{snippet}")
                } else {
                    snippet.to_string()
                }
            } else {
                line.to_string()
            };
            hits.push(SearchHit {
                file: rel.to_string(),
                line: (idx as u32) + 1,
                // A CHARACTER column, not a byte one: `col` indexes
                // `haystack`, which on the case-insensitive path is a
                // lowercased copy whose byte length can differ from the
                // line. Shipping the byte offset would put any consumer
                // that placed a cursor from it mid-line on the first
                // accented source line. (Residual: a character whose
                // lowercase form is a different NUMBER of characters —
                // `İ` → `i̇` — still shifts this by one; no consumer
                // reads `col` today, and `line` is what navigation uses.)
                col: (haystack[..col].chars().count() as u32) + 1,
                preview,
            });
            if hits.len() >= SEARCH_RESULT_CAP {
                break;
            }
        }
    }
    hits
}

// ─── Performance monitor ──────────────────────────────────────────

/// Sample current RAM (RSS) + CPU% for Octopush's process groups.
/// Async so the per-poll process scan runs off the UI thread.
#[tauri::command]
pub async fn get_perf_stats(perf: tauri::State<'_, crate::perf::PerfState>) -> Result<crate::perf::PerfStats, String> {
    // Hold the System lock only across the refresh+sample, not the FFI loop below.
    let samples = {
        let mut sys = perf.0.lock();
        let Some(sys) = sys.as_mut() else {
            return Err("process sampling is unavailable on this system".into());
        };
        crate::perf::sample_system(sys)
    };
    let app_pid = std::process::id();
    let daemon_pid = crate::perf::daemon_pid();
    let responsible = crate::perf::responsible_map(&samples);
    let app_pids = crate::perf::compute_app_pids(&samples, app_pid, daemon_pid, &responsible);
    let ts = chrono::Utc::now().timestamp();
    let disk = crate::perf::home_disk();
    Ok(crate::perf::compute_stats(&samples, &app_pids, daemon_pid, disk, ts))
}

/// On-demand sizes of common build/cache dirs in a workspace. Async so the
/// directory walk runs off the UI thread.
#[tauri::command]
pub async fn get_workspace_cache_sizes(workspace_path: String) -> crate::perf::WorkspaceCacheSizes {
    let root = std::path::PathBuf::from(&workspace_path);
    let scanned = crate::perf::scan_caches(&root);
    let total_bytes = scanned.iter().map(|(_, b)| *b).sum();
    crate::perf::WorkspaceCacheSizes {
        entries: scanned.into_iter().map(|(name, bytes)| crate::perf::CacheEntry { name, bytes }).collect(),
        total_bytes,
    }
}

// ─── AI primitive ─────────────────────────────────────────────────

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiCompleteResult {
    pub text: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cost_usd: f64,
}

/// Name of the forced tool used for guaranteed-shape (JSON-schema) output.
pub(crate) const AI_RESULT_TOOL: &str = "emit_result";

/// Pure request builder — one user/text message. With `json_schema` the
/// request carries a single forced tool whose input IS the schema, so the
/// provider returns guaranteed-shape JSON instead of prose to scrape (on
/// models that reject forced tool use, `anthropic::build_request` sends the
/// schema as structured outputs instead).
/// Unit-testable.
pub fn build_ai_request(
    model: &str,
    system: String,
    prompt: String,
    max_tokens: u32,
    json_schema: Option<serde_json::Value>,
) -> LlmRequest {
    let (tools, tool_choice) = match json_schema {
        Some(schema) => (
            vec![crate::providers::LlmTool {
                name: AI_RESULT_TOOL.to_string(),
                description: "Return the final result. Call this tool exactly once with the complete answer.".to_string(),
                input_schema: schema,
            }],
            Some(AI_RESULT_TOOL.to_string()),
        ),
        None => (vec![], None),
    };
    LlmRequest {
        model: model.to_string(),
        max_tokens,
        system,
        messages: vec![LlmMessage { role: LlmRole::User, content: LlmContent::Text(prompt) }],
        tools,
        tool_choice,
        // AI-command calls (structured/prose one-shots) don't request thinking.
        effort: None,
        // One-shot: the prefix is never re-sent, so a cache write would just be a
        // wasted 1.25× surcharge with no read to repay it. Keep caching off.
        cache: false,
        cache_key: None,
    }
}

/// Pick the caller-visible text out of an LLM response: a forced-tool call
/// yields its input serialized as JSON (the guaranteed-shape path); anything
/// else falls back to the prose text, which callers may still scrape.
/// Unit-testable.
pub(crate) fn ai_response_text(resp: crate::providers::LlmResponse) -> String {
    match resp.tool_uses.into_iter().next() {
        Some(u) => u.input.to_string(),
        None => resp.text,
    }
}

/// Guard against responses truncated at the max_tokens cap. Truncated output is
/// unusable for callers expecting structured (JSON) replies — surface a clear
/// error instead of returning broken partial text. Unit-testable.
pub fn ensure_not_truncated(stop_reason: &crate::providers::LlmStopReason) -> AppResult<()> {
    if matches!(stop_reason, crate::providers::LlmStopReason::MaxTokens) {
        return Err(AppError::Other(
            "AI output hit the token limit before completing — try a smaller diff or raise max tokens.".into(),
        ));
    }
    Ok(())
}

/// Build the `token_events` row for a one-shot AI call. Session attribution
/// reuses the workspace id (the same convention ChatEngine uses); callers
/// without a workspace (e.g. commit drafting from a bare project path) land
/// in a shared "ai-adhoc" bucket so the spend still shows up in Usage.
/// `timestamp` stays empty — `TokenEngine::record` stamps now(). Unit-testable.
pub(crate) fn ai_token_event(
    workspace_id: Option<&str>,
    model: &str,
    resp: &crate::providers::LlmResponse,
    cost_usd: f64,
) -> TokenEvent {
    TokenEvent {
        id: None,
        session_id: workspace_id.unwrap_or("ai-adhoc").to_string(),
        timestamp: String::new(),
        input_tokens: resp.input_tokens,
        output_tokens: resp.output_tokens,
        cache_read_tokens: resp.cache_read_tokens,
        cache_creation_tokens: resp.cache_creation_tokens,
        model: model.to_string(),
        cost_usd,
    }
}

/// Generic one-shot model call — the shared G5 AI primitive. Returns text +
/// token counts + computed cost, and records the usage to `token_events`
/// (attributed to `workspace_id` when given) so Usage dashboards see
/// AI-review / draft / conflict spend. With `json_schema` the model is
/// forced through a schema'd tool call (structured outputs on models that
/// reject forcing), so `text` is guaranteed-shape JSON (callers keep their
/// prose-scrape parser as a fallback).
#[tauri::command]
pub async fn ai_complete(
    state: State<'_, AppState>,
    model: String,
    system: String,
    prompt: String,
    max_tokens: Option<u32>,
    workspace_id: Option<String>,
    json_schema: Option<serde_json::Value>,
) -> AppResult<AiCompleteResult> {
    // Phase 3 — backend budget enforcement. AI review / conflict / commit-draft
    // go through this primitive and were previously ungated; block the spend up
    // front when a configured budget is already at/over its limit.
    if let crate::db::BudgetVerdict::Block { scope, spent, limit } =
        state.db.lock().check_budget(workspace_id.as_deref())?
    {
        return Err(AppError::BudgetExceeded { scope, spent, limit });
    }
    let (provider, api_base, api_key) = crate::chat_engine::resolve_provider(&model)?;
    let req = build_ai_request(&model, system, prompt, max_tokens.unwrap_or(8192), json_schema);
    let client = crate::chat_engine::shared_http_client();
    let resp = provider.complete(&api_base, api_key.as_deref(), &req, client).await?;
    ensure_not_truncated(&resp.stop_reason)?;
    // Same pricing authority `record` uses, so the cost we return to the UI is
    // exactly the one persisted to the ledger (no hardcoded-vs-router drift).
    // One response = one request: per-request price tiers and its inference
    // geo apply. A geo Octopush can't price returns $0 here and records the
    // row unpriced, never at the standard rate.
    let geo = resp.inference_geo.clone();
    let cost = one_shot_cost(&model, &resp);
    if resp.input_tokens > 0 || resp.output_tokens > 0 {
        // AI review / conflict / commit-draft go through this primitive. With a
        // workspace it's REVIEW-surface spend; without one it's the adhoc bucket.
        let surface = if workspace_id.is_some() { "review" } else { "adhoc" };
        // Best-effort: a recording failure must not fail the AI call itself.
        let event = ai_token_event(workspace_id.as_deref(), &model, &resp, cost);
        if let Err(e) = state.tokens.record_request_in_thread(event, surface, None, None, geo.as_deref()) {
            tracing::warn!(error = %e, "failed to record ai_complete token event");
        }
        // Logbook: AI review on a workspace is review work on its mission.
        if let Some(ws) = workspace_id.as_deref() {
            let _ = state.db.lock().record_activity(ws, "review", "ai");
        }
    }
    let (input_tokens, output_tokens) = (resp.input_tokens, resp.output_tokens);
    Ok(AiCompleteResult {
        text: ai_response_text(resp),
        input_tokens,
        output_tokens,
        cost_usd: cost,
    })
}

/// Ledger origin of a Talk thread's generated title (#1137).
pub const TITLE_ORIGIN: &str = "title";

/// The fast tier on the provider of `model` (a Talk conversation's model;
/// `auto` reads as the strong tier's), so a thread's title goes to the
/// provider the conversation already uses: the tier map's `fast` when it is
/// one of that provider's models, else that provider's current model named
/// like `haiku`. `None` when the provider has no fast tier.
pub fn fast_model_on_provider(
    router: &crate::provider_router::ProviderRouter,
    model: &str,
    tiers: &HashMap<String, String>,
) -> Option<String> {
    let model = if model == crate::chat_agents::AUTO_MODEL { tiers.get("strong")?.as_str() } else { model };
    let (provider, _) = router.find_model(model)?;
    if let Some(mapped) = tiers.get("fast") {
        if provider.models.iter().any(|m| m.id == *mapped) {
            return Some(mapped.clone());
        }
    }
    provider
        .models
        .iter()
        .find(|m| !m.tags.is_empty() && m.superseded_by.is_none() && m.id.to_ascii_lowercase().contains("haiku"))
        .map(|m| m.id.clone())
}

/// Record a title call's spend on its thread, as origin [`TITLE_ORIGIN`];
/// `geo` is the reply's `inference_geo`.
pub(crate) fn record_title_spend(
    tokens: &crate::token_engine::TokenEngine,
    thread_id: &str,
    event: TokenEvent,
    geo: Option<&str>,
) -> AppResult<()> {
    record_one_shot_spend(tokens, thread_id, event, geo, TITLE_ORIGIN)
}

/// Record a one-shot Talk call's spend on its thread, as `origin`.
pub(crate) fn record_one_shot_spend(
    tokens: &crate::token_engine::TokenEngine,
    thread_id: &str,
    event: TokenEvent,
    geo: Option<&str>,
    origin: &str,
) -> AppResult<()> {
    tokens.record_request_in_thread(event, "talk", Some(thread_id), Some(origin), geo)
}

/// What a one-shot call's reply cost: one request, with its per-request
/// tier and inference geo. `0.0` when it has no price (an unpriced model,
/// or a geo Octopush doesn't know); the ledger row says which.
pub(crate) fn one_shot_cost(model: &str, resp: &crate::providers::LlmResponse) -> f64 {
    crate::token_engine::request_cost_for_geo(
        model,
        resp.inference_geo.as_deref(),
        resp.input_tokens,
        resp.output_tokens,
        resp.cache_read_tokens,
        resp.cache_creation_tokens,
    )
    .unwrap_or(0.0)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedTitle {
    pub text: String,
    pub model: String,
    pub cost_usd: f64,
}

/// Talk: one short call that titles a thread after its first answer (or on
/// "Regenerate title"), on the fast tier of the conversation's own provider
/// so nothing goes anywhere new. `None` when that provider has no fast tier;
/// an error when the call fails or takes over 10 s. The frontend writes the
/// prompt and keeps the derived title on anything but a clean answer.
#[tauri::command]
pub async fn generate_chat_title(
    state: State<'_, AppState>,
    thread_id: String,
    workspace_id: String,
    model: String,
    system: String,
    prompt: String,
) -> AppResult<Option<GeneratedTitle>> {
    fast_one_shot(&state, &thread_id, &workspace_id, &model, system, prompt, 64, TITLE_ORIGIN, "The title took too long.")
        .await
}

/// One short call on the fast tier of the conversation's own provider (the
/// title, a remembered rule's draft), billed to its thread as `origin`.
/// `None` when that provider has no fast tier; an error when a budget blocks
/// it, or the call fails or takes over 10 s (`late` says so).
#[allow(clippy::too_many_arguments)]
async fn fast_one_shot(
    state: &AppState,
    thread_id: &str,
    workspace_id: &str,
    model: &str,
    system: String,
    prompt: String,
    max_tokens: u32,
    origin: &str,
    late: &str,
) -> AppResult<Option<GeneratedTitle>> {
    if let crate::db::BudgetVerdict::Block { scope, spent, limit } =
        state.db.lock().check_budget(Some(workspace_id))?
    {
        return Err(AppError::BudgetExceeded { scope, spent, limit });
    }
    let tiers = crate::settings::load_settings().map(|s| s.model_tiers).unwrap_or_default();
    let fast = {
        let router = crate::provider_router::ProviderRouter::load()?;
        fast_model_on_provider(&router, model, &tiers)
    };
    let Some(fast) = fast else {
        return Ok(None);
    };
    let (provider, api_base, api_key) = crate::chat_engine::resolve_provider(&fast)?;
    let req = build_ai_request(&fast, system, prompt, max_tokens, None);
    let client = crate::chat_engine::shared_http_client();
    let resp = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        provider.complete(&api_base, api_key.as_deref(), &req, client),
    )
    .await
    .map_err(|_| AppError::Other(late.into()))??;
    Ok(Some(bill_one_shot_reply(&state.tokens, thread_id, workspace_id, fast, resp, origin)))
}

/// Bill a title reply to its thread and keep its text. Every reply that came
/// back is paid for, so this runs on all of them, a truncated one too: it is
/// not rejected, because the frontend keeps only the first line and an empty
/// cleanup keeps the derived title. Unit-testable.
pub(crate) fn bill_title_reply(
    tokens: &crate::token_engine::TokenEngine,
    thread_id: &str,
    workspace_id: &str,
    model: String,
    resp: crate::providers::LlmResponse,
) -> GeneratedTitle {
    bill_one_shot_reply(tokens, thread_id, workspace_id, model, resp, TITLE_ORIGIN)
}

/// Bill a one-shot reply to its thread as `origin` and keep its text,
/// whatever its stop reason: every reply that came back is paid for.
pub(crate) fn bill_one_shot_reply(
    tokens: &crate::token_engine::TokenEngine,
    thread_id: &str,
    workspace_id: &str,
    model: String,
    resp: crate::providers::LlmResponse,
    origin: &str,
) -> GeneratedTitle {
    let cost = one_shot_cost(&model, &resp);
    if resp.input_tokens > 0 || resp.output_tokens > 0 {
        // Best-effort: a recording failure must not lose the reply.
        let event = ai_token_event(Some(workspace_id), &model, &resp, cost);
        if let Err(e) = record_one_shot_spend(tokens, thread_id, event, resp.inference_geo.as_deref(), origin) {
            tracing::warn!(error = %e, origin, "failed to record a one-shot call's spend");
        }
    }
    GeneratedTitle { text: ai_response_text(resp), model, cost_usd: cost }
}

/// Talk's "Remember this" (#1164): a one-line rule drafted from an exchange,
/// on the fast tier of the conversation's own provider (nothing goes
/// anywhere new), billed to the thread as origin `memory`. `None` when that
/// provider has no fast tier. The frontend writes the prompt.
#[tauri::command]
pub async fn draft_instruction_rule(
    state: State<'_, AppState>,
    thread_id: String,
    workspace_id: String,
    model: String,
    system: String,
    prompt: String,
) -> AppResult<Option<GeneratedTitle>> {
    fast_one_shot(
        &state,
        &thread_id,
        &workspace_id,
        &model,
        system,
        prompt,
        160,
        crate::instruction_memory::MEMORY_ORIGIN,
        "The draft took too long.",
    )
    .await
}

/// Append a rule under `## Remembered in Talk` in the worktree's
/// `CLAUDE.local.md` or `CLAUDE.md`, creating the file when needed; answers
/// the previous content for Undo. Refuses a git-ignored `CLAUDE.md`.
#[tauri::command]
pub async fn append_instruction(
    worktree: String,
    target: crate::instruction_memory::InstructionTarget,
    text: String,
) -> AppResult<crate::instruction_memory::AppendedInstruction> {
    let worktree = expand_tilde(&worktree);
    tauri::async_runtime::spawn_blocking(move || {
        crate::instruction_memory::append(std::path::Path::new(&worktree), target, &text)
    })
    .await
    .map_err(|e| AppError::Other(format!("remember: {e}")))?
}

/// Undo an `append_instruction`, while the file still holds what it wrote.
#[tauri::command]
pub async fn undo_append_instruction(
    worktree: String,
    target: crate::instruction_memory::InstructionTarget,
    previous: Option<String>,
    written: String,
) -> AppResult<()> {
    let worktree = expand_tilde(&worktree);
    tauri::async_runtime::spawn_blocking(move || {
        crate::instruction_memory::undo(std::path::Path::new(&worktree), target, previous.as_deref(), &written)
    })
    .await
    .map_err(|e| AppError::Other(format!("remember: {e}")))?
}

// ─── G4 staging commands ──────────────────────────────────────────

#[tauri::command]
pub async fn get_staged_diff(path: String) -> AppResult<String> {
    let path = expand_tilde(&path);
    crate::git_ops::get_staged_diff_text(std::path::Path::new(&path))
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LastCommit { pub short_sha: String, pub subject: String, pub body: String }

#[tauri::command]
pub async fn get_last_commit(workspace_path: String) -> AppResult<Option<LastCommit>> {
    let workspace_path = expand_tilde(&workspace_path);
    Ok(crate::git_ops::last_commit(std::path::Path::new(&workspace_path))?
        .map(|(short_sha, subject, body)| LastCommit { short_sha, subject, body }))
}

// ─── G7 slice III: history ────────────────────────────────────────

#[tauri::command]
pub async fn git_log(
    path: String,
    limit: usize,
    skip: usize,
) -> AppResult<Vec<crate::git_ops::CommitInfo>> {
    let path = expand_tilde(&path);
    crate::git_ops::git_log(std::path::Path::new(&path), limit, skip)
}

#[tauri::command]
pub async fn commit_diff(path: String, sha: String) -> AppResult<String> {
    let path = expand_tilde(&path);
    crate::git_ops::commit_diff_text(std::path::Path::new(&path), &sha)
}

#[tauri::command]
pub async fn blame_file(path: String, file: String) -> AppResult<Vec<crate::git_ops::BlameLine>> {
    let path = expand_tilde(&path);
    crate::git_ops::blame_file(std::path::Path::new(&path), &file)
}

#[tauri::command]
pub async fn amend_commit(
    state: State<'_, AppState>,
    workspace_path: String,
    message: String,
    allow_findings: Option<String>,
    trailers: Option<Vec<String>>,
) -> AppResult<String> {
    commit_changes_in(&state.db, workspace_path, message, allow_findings, trailers, true).await
}

/// Sync core of `discard_file` (testable). Tracked → restore to HEAD; untracked → delete.
pub(crate) fn discard_file_inner(workspace_path: &str, file_path: &str) -> AppResult<()> {
    let ws = std::path::Path::new(workspace_path);
    let full = ws.join(file_path);

    // Containment guard: refuse to act on a path that resolves outside the workspace.
    let ws_canon = ws.canonicalize().unwrap_or_else(|_| ws.to_path_buf());
    let full_canon = full.canonicalize().unwrap_or_else(|_| full.clone());
    if !full_canon.starts_with(&ws_canon) {
        return Err(AppError::Other("refusing to discard a path outside the workspace".into()));
    }

    // Is the file tracked (exists in HEAD)?
    let tracked = crate::own_git::own_git(workspace_path)
        .args(["cat-file", "-e", &format!("HEAD:{file_path}")])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);
    if tracked {
        let output = crate::own_git::with_hooks(workspace_path)
            .args(["restore", "--staged", "--worktree", "--", file_path])
            .output()
            .map_err(|e| AppError::Other(format!("failed to run git restore: {e}")))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(AppError::Other(format!("discard failed: {}", stderr.trim())));
        }
    } else {
        // Not in HEAD. It may still be staged as a new file — drain that index
        // entry first (best-effort), then delete the worktree copy (file or dir).
        let _ = crate::own_git::with_hooks(workspace_path)
            .args(["restore", "--staged", "--", file_path])
            .output();
        if full.is_dir() {
            std::fs::remove_dir_all(&full)
                .map_err(|e| AppError::Other(format!("discard (delete dir) failed: {e}")))?;
        } else if full.exists() {
            std::fs::remove_file(&full)
                .map_err(|e| AppError::Other(format!("discard (delete) failed: {e}")))?;
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn discard_file(workspace_path: String, file_path: String) -> AppResult<()> {
    let workspace_path = expand_tilde(&workspace_path);
    discard_file_inner(&workspace_path, &file_path)
}

// ─── File operations (G6 slice II) ────────────────────────────────

/// Resolve `target` (relative to the workspace, or absolute) and verify it is
/// contained inside the workspace. Canonicalizes the workspace root and the
/// target's PARENT (the leaf may not exist yet for creates), mirrors the
/// `starts_with` guard used by `discard_file_inner`, and refuses any path with
/// a `.git` component as well as the workspace root itself.
pub(crate) fn contained_path(workspace_path: &str, target: &str) -> AppResult<std::path::PathBuf> {
    let ws = expand_tilde(workspace_path);
    let ws_canon = std::path::Path::new(&ws)
        .canonicalize()
        .map_err(|e| AppError::Other(format!("workspace not found: {e}")))?;

    let target = expand_tilde(target);
    let target_path = std::path::Path::new(&target);
    let joined = if target_path.is_absolute() {
        target_path.to_path_buf()
    } else {
        ws_canon.join(target_path)
    };

    let parent = joined
        .parent()
        .ok_or_else(|| AppError::Other("invalid path: no parent".into()))?;
    let leaf = joined
        .file_name()
        .ok_or_else(|| AppError::Other("invalid path: no file name".into()))?
        .to_os_string();
    let parent_canon = parent
        .canonicalize()
        .map_err(|e| AppError::Other(format!("parent directory not found: {e}")))?;
    let resolved = parent_canon.join(&leaf);

    if !resolved.starts_with(&ws_canon) {
        return Err(AppError::Other("refusing to touch a path outside the workspace".into()));
    }
    if resolved == ws_canon {
        return Err(AppError::Other("refusing to operate on the workspace root".into()));
    }
    if resolved.components().any(|c| c.as_os_str() == ".git") {
        return Err(AppError::Other("refusing to touch .git".into()));
    }
    Ok(resolved)
}

/// A new entry's name must be a single path component.
fn validate_simple_name(name: &str) -> AppResult<()> {
    if name.trim().is_empty() || name == "." || name == ".." || name.contains('/') || name.contains('\\') {
        return Err(AppError::Other(format!("invalid name: {name:?}")));
    }
    Ok(())
}

pub(crate) fn fs_rename_inner(workspace_path: &str, from: &str, to: &str) -> AppResult<()> {
    let from_p = contained_path(workspace_path, from)?;
    let to_p = contained_path(workspace_path, to)?;
    if let Ok(to_meta) = to_p.symlink_metadata() {
        // On case-insensitive filesystems (e.g. macOS APFS) a case-only rename
        // makes the destination stat to the source itself — allow that.
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let same_entry = from_p
                .symlink_metadata()
                .map(|m| m.dev() == to_meta.dev() && m.ino() == to_meta.ino())
                .unwrap_or(false);
            if !same_entry {
                return Err(AppError::Other("destination already exists".into()));
            }
        }
        #[cfg(not(unix))]
        {
            let _ = to_meta;
            return Err(AppError::Other("destination already exists".into()));
        }
    }
    std::fs::rename(&from_p, &to_p).map_err(|e| AppError::Other(format!("rename failed: {e}")))
}

pub(crate) fn fs_create_file_inner(workspace_path: &str, parent: &str, name: &str) -> AppResult<()> {
    validate_simple_name(name)?;
    let target = std::path::Path::new(parent).join(name);
    let p = contained_path(workspace_path, &target.to_string_lossy())?;
    if p.symlink_metadata().is_ok() {
        return Err(AppError::Other("an entry with that name already exists".into()));
    }
    std::fs::write(&p, "").map_err(|e| AppError::Other(format!("create file failed: {e}")))
}

pub(crate) fn fs_create_dir_inner(workspace_path: &str, parent: &str, name: &str) -> AppResult<()> {
    validate_simple_name(name)?;
    let target = std::path::Path::new(parent).join(name);
    let p = contained_path(workspace_path, &target.to_string_lossy())?;
    if p.symlink_metadata().is_ok() {
        return Err(AppError::Other("an entry with that name already exists".into()));
    }
    std::fs::create_dir(&p).map_err(|e| AppError::Other(format!("create folder failed: {e}")))
}

pub(crate) fn fs_delete_inner(workspace_path: &str, target: &str) -> AppResult<()> {
    let p = contained_path(workspace_path, target)?;
    let meta = p
        .symlink_metadata()
        .map_err(|e| AppError::Other(format!("nothing to delete: {e}")))?;
    if meta.is_dir() {
        std::fs::remove_dir_all(&p).map_err(|e| AppError::Other(format!("delete failed: {e}")))
    } else {
        std::fs::remove_file(&p).map_err(|e| AppError::Other(format!("delete failed: {e}")))
    }
}

#[tauri::command]
pub async fn fs_rename(workspace_path: String, from: String, to: String) -> AppResult<()> {
    fs_rename_inner(&workspace_path, &from, &to)
}

#[tauri::command]
pub async fn fs_create_file(workspace_path: String, parent: String, name: String) -> AppResult<()> {
    fs_create_file_inner(&workspace_path, &parent, &name)
}

#[tauri::command]
pub async fn fs_create_dir(workspace_path: String, parent: String, name: String) -> AppResult<()> {
    fs_create_dir_inner(&workspace_path, &parent, &name)
}

#[tauri::command]
pub async fn fs_delete(workspace_path: String, target: String) -> AppResult<()> {
    fs_delete_inner(&workspace_path, &target)
}

// ─── Helpers ──────────────────────────────────────────────────────

/// Expand `~/...` to the user's home directory.
pub(crate) fn expand_tilde(path: &str) -> String {
    if path == "~" {
        dirs::home_dir()
            .map(|h| h.to_string_lossy().into_owned())
            .unwrap_or_else(|| path.to_string())
    } else if let Some(rest) = path.strip_prefix("~/") {
        dirs::home_dir()
            .map(|h| h.join(rest).to_string_lossy().into_owned())
            .unwrap_or_else(|| path.to_string())
    } else {
        path.to_string()
    }
}

// ── MCP server integration (Connect to Claude Code) ───────────────────────

/// Current state of the bundled `octopush-mcp` server and its Claude Code
/// registration — drives the Integrations settings card.
#[tauri::command]
pub async fn mcp_connection_status() -> AppResult<crate::mcp_setup::McpStatus> {
    // `status()` shells out to the `claude` CLI; run it off the async runtime
    // so a slow CLI can't stall other IPC handlers.
    tokio::task::spawn_blocking(crate::mcp_setup::status)
        .await
        .map_err(|e| AppError::Other(format!("status task failed: {e}")))
}

/// The installed Claude Code CLI's version against the tested floor (probed
/// once per app session) — drives the Integrations card's update row.
#[tauri::command]
pub async fn claude_cli_version() -> AppResult<crate::agent_adapter::ClaudeCliVersion> {
    // The first call runs `claude --version` (and may resolve the login
    // shell); keep it off the async runtime.
    tokio::task::spawn_blocking(crate::agent_adapter::claude_cli_version)
        .await
        .map_err(|e| AppError::Other(format!("version task failed: {e}")))
}

/// Settings › Usage: the `modelPricing` table an organization set in Claude
/// Code's managed settings on this Mac (read-only), or `None`. Nothing is
/// re-priced: finished Claude Code stages are booked at Claude Code's own
/// figure (its rates), everything else at list prices.
#[tauri::command]
pub async fn managed_model_pricing() -> AppResult<Option<crate::agent_adapter::ModelPricing>> {
    // The configuration profile is read through `plutil`; keep it off the
    // async runtime.
    tokio::task::spawn_blocking(crate::agent_adapter::read_managed_model_pricing)
        .await
        .map_err(|e| AppError::Other(format!("pricing task failed: {e}")))
}

/// Pipeline builder and Direct launcher: the effort an organization locked or
/// capped in Claude Code's managed settings on this Mac (read-only, #1502),
/// for the note on a Claude Code stage's effort. The lock is left out on a
/// known Claude Code older than the release that honours it.
#[tauri::command]
pub async fn managed_claude_effort() -> AppResult<crate::agent_adapter::ManagedEffort> {
    let mut managed = tokio::task::spawn_blocking(crate::agent_adapter::read_managed_effort)
        .await
        .map_err(|e| AppError::Other(format!("effort task failed: {e}")))?;
    let version = crate::agent_adapter::claude_cli_version_cached().and_then(|v| v.version);
    if version.is_some_and(|v| !crate::agent_adapter::version_at_least(&v, crate::agent_adapter::LOCKED_EFFORT_FLOOR)) {
        managed.locked = None;
    }
    Ok(managed)
}

/// Direct launcher: the one crew model (Claude Code CLI stages and their
/// escalation models) the installed CLI is too old to launch. Reads the cached
/// version without waiting or probing, like stage escalation; `None` when
/// none needs a newer CLI or the version is unknown.
#[tauri::command]
pub fn claude_model_floor_note(models: Vec<String>) -> AppResult<Option<crate::agent_adapter::ClaudeModelFloorNote>> {
    Ok(crate::agent_adapter::claude_cli_version_cached()
        .and_then(|cli| crate::agent_adapter::model_floor_note(&models, cli.version.as_deref())))
}

/// Direct launcher: the line naming a Claude Code release to skip
/// (`agent_adapter::CLAUDE_KNOWN_BAD_RELEASES`) when one of `models` (Claude
/// Code CLI stages and their escalation models) is a gateway model
/// (`cli_runner::is_gateway_model`). Reads the cached version without
/// probing; `None` otherwise or when the version is unknown.
#[tauri::command]
pub fn claude_known_bad_note(models: Vec<String>) -> AppResult<Option<String>> {
    Ok(crate::agent_adapter::claude_cli_version_cached().and_then(|cli| {
        crate::agent_adapter::known_bad_launch_note(
            &models,
            cli.version.as_deref(),
            crate::agent_adapter::CLAUDE_KNOWN_BAD_RELEASES,
            crate::orchestrator::cli_runner::is_gateway_model,
        )
    }))
}

/// Direct launcher, on a crew with a Claude Code CLI stage: "Claude Code
/// 2.1.347+ skips ~/.claude/CLAUDE.md because CLAUDE_CONFIG_DIR points at …"
/// (#1693). Reads the cached version without probing; `None` when nothing is
/// skipped or the version is unknown.
#[tauri::command]
pub async fn claude_home_instructions_note() -> AppResult<Option<String>> {
    let version = crate::agent_adapter::claude_cli_version_cached().and_then(|cli| cli.version);
    // The stage env may need the login shell resolved; keep it off the async runtime.
    tokio::task::spawn_blocking(move || crate::agent_adapter::home_instructions_note(version.as_deref()))
        .await
        .map_err(|e| AppError::Other(format!("instructions task failed: {e}")))
}

/// Direct launcher, on a crew with an unsandboxed Claude Code CLI stage:
/// "This repo's Claude Code memory is 312 lines (31 KB), past the 200-line /
/// 25 KB that Claude Code loads, …" (#2009), with the file's path for "Open
/// MEMORY.md". Measures the file only; `None` when it is under the limit,
/// missing, or auto memory is off.
#[tauri::command]
pub async fn auto_memory_note(workspace_path: String) -> AppResult<Option<crate::auto_memory::OverLimit>> {
    // The stage env may need the login shell resolved; keep it off the async runtime.
    tokio::task::spawn_blocking(move || crate::auto_memory::over_limit(std::path::Path::new(&workspace_path)))
        .await
        .map_err(|e| AppError::Other(format!("auto memory task failed: {e}")))
}

/// One project whose repo's auto memory is past Claude Code's load limit.
#[derive(serde::Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectAutoMemory {
    pub project_id: String,
    pub project_name: String,
    #[serde(flatten)]
    pub over: crate::auto_memory::OverLimit,
}

/// Readiness (#2009): every open project whose repo's auto memory is past
/// Claude Code's load limit, once each repo, only while a saved crew or
/// Routine has a Claude Code CLI stage (`readiness::wants_claude_cli`).
#[tauri::command]
pub async fn auto_memory_over_limit(state: State<'_, AppState>) -> AppResult<Vec<ProjectAutoMemory>> {
    let projects: Vec<(String, String, String)> = {
        let db = state.db.lock();
        if !crate::readiness::wants_claude_cli(&db) {
            return Ok(Vec::new());
        }
        db.list_projects()?.into_iter().map(|p| (p.0, p.1, p.2)).collect()
    };
    tokio::task::spawn_blocking(move || {
        let mut out: Vec<ProjectAutoMemory> = Vec::new();
        for (project_id, project_name, path) in projects {
            let Some(over) = crate::auto_memory::over_limit(std::path::Path::new(&path)) else { continue };
            if out.iter().any(|o| o.over.path == over.path) {
                continue;
            }
            out.push(ProjectAutoMemory { project_id, project_name, over });
        }
        out
    })
    .await
    .map_err(|e| AppError::Other(format!("auto memory task failed: {e}")))
}

/// A Run pane's Claude Code session: "Your Claude Code settings turn hooks
/// off (disableAllHooks in ~/.claude/settings.json), so Run panes fall back
/// to the terminal bell …" (#1778). Reads the user's settings file only;
/// `None` when it doesn't turn hooks off, or Run-mode attention is off.
#[tauri::command]
pub async fn claude_user_hooks_off_note() -> AppResult<Option<String>> {
    tokio::task::spawn_blocking(|| {
        crate::claude_hooks::attention_hooks_enabled()
            .then(crate::agent_adapter::user_hooks_off_note)
            .flatten()
    })
    .await
    .map_err(|e| AppError::Other(format!("hooks note task failed: {e}")))
}

/// Direct launcher, on a crew with a Claude Code CLI stage: "~/.claude/settings.json
/// isn't valid JSON (line 3): crew stages skip the whole file, …" (#1937).
/// Reads the user's settings file only, and never quotes it; `None` when
/// Octopush knows of nothing wrong with it.
#[tauri::command]
pub async fn claude_user_settings_note() -> AppResult<Option<String>> {
    tokio::task::spawn_blocking(crate::readiness::claude_settings_note)
        .await
        .map_err(|e| AppError::Other(format!("settings note task failed: {e}")))
}

/// Direct launcher: the line saying Codex will skip this repo's `.codex/`
/// settings and MCP servers because the project isn't trusted in Codex, and
/// how to trust it. Reads Codex's config only; `None` when the repo has no
/// `.codex/` dir, the project is trusted, or the config is missing or unreadable.
#[tauri::command]
pub async fn codex_trust_note(workspace_path: String) -> AppResult<Option<CodexTrustNote>> {
    tokio::task::spawn_blocking(move || {
        crate::codex_trust::untrusted_note(std::path::Path::new(&workspace_path)).map(|note| CodexTrustNote {
            line: note.line.to_string(),
            how: note.how.to_string(),
        })
    })
    .await
    .map_err(|e| AppError::Other(format!("codex trust task failed: {e}")))
}

/// The MCP servers a read-only Claude Code stage in this workspace goes
/// without (#2044): the repo's `.mcp.json` and the user's own, from Claude
/// Code's state file. Read-only; empty when there are none or they can't be read.
#[tauri::command]
pub async fn claude_withheld_mcp_servers(workspace_path: String) -> AppResult<Vec<String>> {
    tokio::task::spawn_blocking(move || {
        crate::orchestrator::cli_runner::withheld_mcp_servers_in(std::path::Path::new(&workspace_path))
    })
    .await
    .map_err(|e| AppError::Other(format!("MCP server read failed: {e}")))
}

#[derive(serde::Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CodexTrustNote {
    pub line: String,
    pub how: String,
}

/// What a repo's own Claude Code config runs, the project it belongs to and
/// whether the user approved this version of it ("Run with these", #1596).
#[derive(serde::Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RepoHooksNotice {
    #[serde(flatten)]
    pub hooks: crate::repo_hooks::RepoHooks,
    /// `None` for a worktree no project owns: nothing to approve it for.
    pub project_id: Option<String>,
    /// The hash "Run with these" approves: what runs, without what the
    /// user's own Claude Code settings turn off (#1822).
    pub approves: String,
    #[serde(flatten)]
    pub ack: crate::db::RepoHooksAck,
}

/// [`RepoHooksNotice`] of `hooks` for `project_id`, read from the database.
pub fn repo_hooks_notice_for(
    db: &crate::db::Db,
    hooks: crate::repo_hooks::RepoHooks,
    project_id: Option<String>,
) -> AppResult<RepoHooksNotice> {
    let ack = match &project_id {
        Some(id) => db.repo_hooks_ack(id, &hooks)?,
        None => crate::db::RepoHooksAck::default(),
    };
    Ok(RepoHooksNotice { approves: hooks.runs_hash().to_string(), hooks, project_id, ack })
}

/// Direct launcher: the hooks, status line and MCP servers this worktree's
/// committed `.claude/settings.json` and `.mcp.json` run in a Claude Code
/// stage, and whether the user approved them for its project. Read-only;
/// `None` when they run nothing or are missing or malformed. Config that
/// can't be read whole in time (`repo_hooks::read_within`) says so, beside
/// what was read. What the user's own Claude Code settings turn off there is
/// marked (`repo_hooks::UserSwitches`, #1822); the launcher hands that to
/// [`start_run`], which keeps it off in every stage.
#[tauri::command]
pub async fn repo_hooks_notice(
    state: State<'_, AppState>,
    workspace_path: String,
    workspace_id: Option<String>,
) -> AppResult<Option<RepoHooksNotice>> {
    repo_hooks_notice_in(&state.db, &crate::repo_hooks::SwitchSource::this_mac(), workspace_path, workspace_id).await
}

/// [`repo_hooks_notice`], the user's switches read from `switches`.
pub(crate) async fn repo_hooks_notice_in(
    db: &parking_lot::Mutex<crate::db::Db>,
    switches: &crate::repo_hooks::SwitchSource,
    workspace_path: String,
    workspace_id: Option<String>,
) -> AppResult<Option<RepoHooksNotice>> {
    let read = crate::repo_hooks::read_within(workspace_path.clone().into(), crate::repo_hooks::READ_BOUND);
    let Some(hooks) = read.await else { return Ok(None) };
    let ships_nothing = checkout_ships_nothing(db, workspace_id.as_deref(), &workspace_path);
    let switches = switches.read_async().await;
    let path = std::path::PathBuf::from(&workspace_path);
    let unmarked = hooks.clone();
    let hooks = tokio::task::spawn_blocking(move || switches.mark(hooks, &path, ships_nothing)).await.unwrap_or(unmarked);
    let workspace = workspace_id.as_deref().map(|id| db.lock().get_workspace(id)).transpose()?.flatten();
    let project_id = match workspace {
        Some(ws) => Some(ws.project_id),
        None => crate::workspace::project_at(db, &workspace_path)?,
    };
    repo_hooks_notice_for(&db.lock(), hooks, project_id).map(Some)
}

/// Beside a stage `launch::refuse_what_came_back` stopped (#2083): what the
/// repo's config runs in `workspace_path`, marked off with what run `run_id`
/// still keeps off there, read as the stage reads it, so "Run with these"
/// approves what the stage asks for, whatever today's settings say. `None`
/// when the run is gone or the config can't be read in full: there is
/// nothing to approve, and the halt's reason says what to fix. Read-only.
#[tauri::command]
pub async fn repo_hooks_halt_notice(
    state: State<'_, AppState>,
    run_id: String,
    workspace_path: String,
) -> AppResult<Option<RepoHooksNotice>> {
    repo_hooks_halt_notice_in(&state.db, &crate::repo_hooks::SwitchSource::this_mac(), run_id, workspace_path).await
}

/// [`repo_hooks_halt_notice`], the managed settings read from `switches`.
pub(crate) async fn repo_hooks_halt_notice_in(
    db: &parking_lot::Mutex<crate::db::Db>,
    switches: &crate::repo_hooks::SwitchSource,
    run_id: String,
    workspace_path: String,
) -> AppResult<Option<RepoHooksNotice>> {
    let (workspace_id, pinned, ships_nothing) = {
        let db = db.lock();
        let Some(run) = db.get_run(&run_id)? else { return Ok(None) };
        let ships_nothing = crate::orchestrator::launch::run_ships_nothing(&db, &run)?;
        (run.workspace_id, db.run_pinned_off(&run_id)?, ships_nothing)
    };
    let held = pinned.held(ships_nothing, switches.managed().await.as_deref());
    let checkout = std::path::PathBuf::from(&workspace_path);
    let read = crate::repo_hooks::bounded(crate::repo_hooks::READ_BOUND, move || crate::repo_hooks::read_strict(&checkout));
    let Ok(Some(hooks)) = read.await else { return Ok(None) };
    let project_id = db.lock().get_workspace(&workspace_id)?.map(|ws| ws.project_id);
    repo_hooks_notice_for(&db.lock(), hooks.turned_off(held), project_id).map(Some)
}

/// Whether a crew a person starts in workspace `workspace_id` ships nothing,
/// or, with no workspace named, one started in the folder `path`: never, since
/// no mission holds it (#2155, `permissions::mission_ships_nothing`). A
/// Routine's crew asks `launch::routines_ship_nothing` instead.
pub(crate) fn checkout_ships_nothing(db: &parking_lot::Mutex<crate::db::Db>, workspace_id: Option<&str>, path: &str) -> bool {
    match workspace_id {
        Some(id) => crate::permissions::mission_ships_nothing(&db.lock().active_mission_for_workspace(id)),
        None => crate::ship_barrier::live_mission_ships_nothing_at(db, path),
    }
}

/// "Run with these" (#1596): approve the version `hash` of the repo hooks of
/// `project_id`, which must be a project Octopush knows.
#[tauri::command]
pub async fn acknowledge_repo_hooks(state: State<'_, AppState>, project_id: String, hash: String) -> AppResult<()> {
    if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(AppError::Other("not a repo hooks hash".into()));
    }
    let db = state.db.lock();
    let project = db.get_project(&project_id)?.ok_or_else(|| AppError::Other(format!("no project {project_id}")))?;
    db.ack_repo_hooks(&project.id, &hash)
}

/// One project whose repo hooks run something the user hasn't approved.
#[derive(serde::Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UnapprovedRepoHooks {
    pub project_name: String,
    /// The Routines whose fire reads this version and skips on it (#1620).
    pub routine_ids: Vec<String>,
    #[serde(flatten)]
    pub notice: RepoHooksNotice,
}

/// One place [`unapproved_repo_hooks`] reads: a project's own checkout
/// (`routine_id` `None`), or where a Routine's crew loads them.
#[derive(Clone, Debug, PartialEq)]
pub struct RepoHooksTarget {
    pub project_id: String,
    pub project_name: String,
    pub source: crate::routines::HooksSource,
    pub routine_id: Option<String>,
    /// The workspace a fixed Routine runs in: its mission says whether the
    /// Routine's runs turn hooks on there (#1822).
    pub workspace_id: Option<String>,
    /// The version the Routine's last fire read in its checkout and skipped
    /// on, while it still isn't approved: shown instead of the preview, so
    /// "Run with these" approves exactly what the fire saw (#1620).
    pub skipped_on: Option<crate::repo_hooks::RepoHooks>,
}

/// What [`unapproved_repo_hooks`] reads: the checkouts of the projects of
/// `project_ids` (each once), or of every open project when `None`, then
/// each of their Routines' own [`crate::routines::routine_hooks_source`]
/// (every Routine's, closed projects included, when `None`), as its row
/// previews it, with the version its last fire skipped on (#1620).
pub fn repo_hooks_targets(db: &crate::db::Db, project_ids: Option<Vec<String>>) -> AppResult<Vec<RepoHooksTarget>> {
    let mut projects: Vec<(String, String, String)> = Vec::new();
    match &project_ids {
        None => projects.extend(db.list_projects()?.into_iter().map(|p| (p.0, p.1, p.2))),
        Some(ids) => {
            for id in ids {
                if projects.iter().any(|(known, _, _)| known == id) {
                    continue;
                }
                if let Some(p) = db.get_project(id)? {
                    projects.push((p.id, p.name, p.path));
                }
            }
        }
    }
    let mut out: Vec<RepoHooksTarget> = projects
        .into_iter()
        .map(|(project_id, project_name, path)| RepoHooksTarget {
            project_id,
            project_name,
            source: crate::routines::HooksSource::Checkout(path),
            routine_id: None,
            workspace_id: None,
            skipped_on: None,
        })
        .collect();
    for r in db.list_routines()? {
        if project_ids.as_ref().is_some_and(|ids| !ids.contains(&r.project_id)) {
            continue;
        }
        let (Some(source), Some(p)) = (crate::routines::routine_hooks_source(db, &r)?, db.get_project(&r.project_id)?) else {
            continue;
        };
        let skipped_on = match db.routine_skipped_hooks(&r.id)? {
            Some(hooks) if !db.repo_hooks_ack(&r.project_id, &hooks)?.acknowledged => Some(hooks),
            _ => None,
        };
        let workspace_id = r.fixed_workspace_id.filter(|_| r.workspace_mode != "fresh");
        out.push(RepoHooksTarget { project_id: p.id, project_name: p.name, source, routine_id: Some(r.id), workspace_id, skipped_on });
    }
    Ok(out)
}

/// What each target's hooks run, each source read once: a project's own
/// checkout as the launcher reads it (`repo_hooks::read_within`), a Routine's as
/// its fire does (`HooksSource::read`, failing closed), or the Routine's
/// recorded skip instead. The sources are read side by side, each within a
/// bound (`repo_hooks::read_each`), so one repository's config can't keep
/// the others' from showing.
pub async fn read_repo_hooks_targets(targets: Vec<RepoHooksTarget>) -> Vec<(RepoHooksTarget, crate::repo_hooks::HooksRead)> {
    use crate::routines::HooksSource;
    let key = |t: &RepoHooksTarget| (t.source.clone(), t.routine_id.is_some());
    let mut sources: Vec<(HooksSource, bool)> = Vec::new();
    for t in targets.iter().filter(|t| t.skipped_on.is_none()) {
        if !sources.contains(&key(t)) {
            sources.push(key(t));
        }
    }
    let read = crate::repo_hooks::read_each(sources.clone(), |(source, for_routine)| async move {
        let bound = crate::repo_hooks::READ_BOUND;
        match source {
            HooksSource::Checkout(path) if !for_routine => Ok(crate::repo_hooks::read_within(path.into(), bound).await),
            source => crate::repo_hooks::bounded(bound, move || source.read()).await,
        }
    })
    .await;
    targets
        .into_iter()
        .map(|t| {
            let hooks = match &t.skipped_on {
                Some(hooks) => Ok(Some(hooks.clone())),
                None => sources.iter().position(|s| *s == key(&t)).map_or(Ok(None), |at| read[at].clone()),
            };
            (t, hooks)
        })
        .collect()
}

/// What Routines and Readiness show for the repo hooks (#1596, #1620).
#[derive(serde::Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct RepoHooksReview {
    /// The versions that run something not approved, one per project and
    /// version.
    pub unapproved: Vec<UnapprovedRepoHooks>,
    /// The Routines whose repo hooks can't be previewed before a fire
    /// (`HooksSource::read` failed closed): each fire checks them in its own
    /// checkout.
    pub unreadable_routine_ids: Vec<String>,
}

/// The unapproved versions among `read`, one row per project, version and
/// what the user's own settings turn off in it, each naming the Routines
/// that read it, and the Routines whose preview can't be read.
pub fn unapproved_repo_hooks_rows(
    db: &crate::db::Db,
    read: Vec<(RepoHooksTarget, crate::repo_hooks::HooksRead)>,
) -> AppResult<RepoHooksReview> {
    let mut out = RepoHooksReview::default();
    for (t, hooks) in read {
        let hooks = match hooks {
            Ok(hooks) => hooks,
            Err(_) => {
                out.unreadable_routine_ids.extend(t.routine_id);
                continue;
            }
        };
        let Some(hooks) = hooks.filter(crate::repo_hooks::RepoHooks::runs_something) else { continue };
        let same = out
            .unapproved
            .iter_mut()
            .find(|u| {
                u.notice.project_id.as_deref() == Some(t.project_id.as_str())
                    && u.notice.hooks.hash == hooks.hash
                    && u.notice.approves == hooks.runs_hash()
            });
        if let Some(row) = same {
            row.routine_ids.extend(t.routine_id);
            continue;
        }
        let notice = repo_hooks_notice_for(db, hooks, Some(t.project_id))?;
        if !notice.ack.acknowledged {
            out.unapproved.push(UnapprovedRepoHooks {
                project_name: t.project_name,
                routine_ids: t.routine_id.into_iter().collect(),
                notice,
            });
        }
    }
    Ok(out)
}

/// Routines and Readiness (#1596): the repo hooks that run something not
/// approved, read from the checkouts of the projects of `project_ids` (every
/// open project when `None`) and, for each of their Routines, the version
/// its last fire skipped on or else a preview of where its crew loads them
/// (#1620), plus the Routines whose preview can't be read. What the user's
/// own Claude Code settings turn off there runs nothing (#1822); a recorded
/// skip stays as its fire saw it.
#[tauri::command]
pub async fn unapproved_repo_hooks(
    state: State<'_, AppState>,
    project_ids: Option<Vec<String>>,
) -> AppResult<RepoHooksReview> {
    unapproved_repo_hooks_in(&state.db, &crate::repo_hooks::SwitchSource::this_mac(), project_ids).await
}

/// [`unapproved_repo_hooks`], the user's switches read from `switches`.
pub(crate) async fn unapproved_repo_hooks_in(
    db: &parking_lot::Mutex<crate::db::Db>,
    switches: &crate::repo_hooks::SwitchSource,
    project_ids: Option<Vec<String>>,
) -> AppResult<RepoHooksReview> {
    let targets = repo_hooks_targets(&db.lock(), project_ids)?;
    let read = read_repo_hooks_targets(targets).await;
    // As each one's crew would meet it: a Routine's in its fixed workspace is
    // held by that workspace's mission, a person's by none (#2155).
    let ships_nothing = |t: &RepoHooksTarget| match (&t.source, &t.routine_id, &t.workspace_id) {
        (crate::routines::HooksSource::Commit { .. }, ..) => false,
        (_, Some(_), Some(ws)) => crate::orchestrator::launch::routines_ship_nothing(&db.lock(), ws),
        (crate::routines::HooksSource::Checkout(path), ..) => checkout_ships_nothing(db, t.workspace_id.as_deref(), path),
    };
    let ships_nothing: Vec<bool> = read.iter().map(|(t, _)| ships_nothing(t)).collect();
    let switches = switches.read_async().await;
    let unmarked = read.clone();
    let marked = tokio::task::spawn_blocking(move || {
        let mark = |((t, hooks), ships_nothing): ((RepoHooksTarget, crate::repo_hooks::HooksRead), bool)| {
            let hooks = match hooks {
                Ok(Some(hooks)) if t.skipped_on.is_none() => Ok(Some(t.source.mark(&switches, hooks, ships_nothing))),
                hooks => hooks,
            };
            (t, hooks)
        };
        read.into_iter().zip(ships_nothing).map(mark).collect()
    })
    .await
    .unwrap_or(unmarked);
    unapproved_repo_hooks_rows(&db.lock(), marked)
}

/// Direct launcher: whether the project of `workspace_id` turned on "Don't
/// run skill shell commands in crews" (#1188). False for an unknown workspace.
#[tauri::command]
pub async fn skill_shell_off(state: State<'_, AppState>, workspace_id: String) -> AppResult<bool> {
    state.db.lock().workspace_skill_shell_off(&workspace_id)
}

/// Direct launcher: turn "Don't run skill shell commands in crews" on or off
/// for the project of `workspace_id`; every Claude CLI stage of its crews and
/// Routines reads it when it starts.
#[tauri::command]
pub async fn set_skill_shell_off(state: State<'_, AppState>, workspace_id: String, off: bool) -> AppResult<()> {
    let db = state.db.lock();
    let ws = db
        .get_workspace(&workspace_id)?
        .ok_or_else(|| AppError::Other(format!("no workspace {workspace_id}")))?;
    db.set_project_skill_shell_off(&ws.project_id, off)
}

/// Review's AI pass (#1361): the REVIEW.md `workspace_id` follows, read from
/// its repository's default branch, never the worktree. `None` when the
/// project turned it off or the default branch has no such regular file.
#[tauri::command]
pub async fn review_rubric(
    state: State<'_, AppState>,
    workspace_id: String,
) -> AppResult<Option<crate::review_rubric::ReviewRubric>> {
    let path = {
        let db = state.db.lock();
        let Some(ws) = db.get_workspace(&workspace_id)? else { return Ok(None) };
        if db.get_project_review_rubric_off(&ws.project_id)? {
            return Ok(None);
        }
        db.conn_ref_path(&workspace_id)?
    };
    let Some(path) = path else { return Ok(None) };
    tokio::task::spawn_blocking(move || crate::review_rubric::read(std::path::Path::new(&path)))
        .await
        .map_err(|e| AppError::Other(format!("review rubric task failed: {e}")))
}

/// Settings › Projects: whether `project_id` follows REVIEW.md (on unless
/// turned off).
#[tauri::command]
pub async fn review_rubric_on(state: State<'_, AppState>, project_id: String) -> AppResult<bool> {
    Ok(!state.db.lock().get_project_review_rubric_off(&project_id)?)
}

#[tauri::command]
pub async fn set_review_rubric_on(state: State<'_, AppState>, project_id: String, on: bool) -> AppResult<()> {
    state.db.lock().set_project_review_rubric_off(&project_id, !on)
}

/// Review's commit box: the provenance trailer format of `workspace_id`'s
/// project (#1262), `None` while "Add provenance trailers" is off.
#[tauri::command]
pub async fn provenance_trailer_format(state: State<'_, AppState>, workspace_id: String) -> AppResult<Option<String>> {
    state.db.lock().workspace_provenance_trailer_format(&workspace_id)
}

/// Turn provenance trailers on (with `format`) or off (`None`) for the
/// project of `workspace_id`.
#[tauri::command]
pub async fn set_provenance_trailer_format(
    state: State<'_, AppState>,
    workspace_id: String,
    format: Option<String>,
) -> AppResult<()> {
    let db = state.db.lock();
    let ws = db
        .get_workspace(&workspace_id)?
        .ok_or_else(|| AppError::Other(format!("no workspace {workspace_id}")))?;
    db.set_project_provenance_trailer_format(&ws.project_id, format.as_deref())
}

/// Direct launcher, Readiness and Routines: the models among `models` with a
/// published retirement date (`token_engine::MODEL_RETIREMENTS`), each once.
/// The caller decides from the date whether to say anything.
#[tauri::command]
pub fn model_retirements(models: Vec<String>) -> AppResult<Vec<crate::token_engine::ModelRetirement>> {
    Ok(crate::token_engine::model_retirements(&models))
}

/// Settings › General readiness card: local checks (claude, auth mode, codex,
/// git, gh, Ollama), each bounded at 3 s, re-probed on every call. `ask_claude`
/// (an explicit Check again) also runs `claude auth status` (and
/// `codex login status` when the Codex row shows); the sign-in end
/// it reports is stored like a stage's, so the launcher and notes agree.
#[tauri::command]
pub async fn readiness_check(
    app: AppHandle,
    state: State<'_, AppState>,
    ask_claude: Option<bool>,
) -> AppResult<Vec<crate::readiness::ReadinessCheck>> {
    // The stored sign-in end, read before the blocking probes.
    let login = crate::claude_login::load(&state.db.lock()).ok().flatten().map(|l| l.expires_at);
    // The Codex CLI row only when a saved crew or Routine runs a Codex stage.
    let want_codex = crate::readiness::wants_codex(&state.db.lock());
    // The Claude Code settings row only when one runs a Claude Code CLI stage (#1937).
    let want_claude_settings = crate::readiness::wants_claude_cli(&state.db.lock());
    let ask_claude = ask_claude.unwrap_or(false);
    let (checks, probed) =
        tokio::task::spawn_blocking(move || crate::readiness::run_all(login, ask_claude, want_codex, want_claude_settings))
        .await
        .map_err(|e| AppError::Other(format!("readiness task failed: {e}")))?;
    // Signed in with a date: stored. Signed out: the stored end is cleared,
    // so the notes hide too. Unknown: left as it was.
    let now = chrono::Utc::now().to_rfc3339();
    if let Ok(Some(expires_at)) = crate::claude_login::apply_probe(&state.db.lock(), probed, &now) {
        let _ = app.emit(crate::claude_login::LOGIN_EVENT, serde_json::json!({ "expiresAt": expires_at }));
    }
    Ok(checks)
}

/// One-click: register the bundled `octopush-mcp` server with Claude Code at
/// user scope. Returns a structured result (with a manual fallback command) so
/// the UI can guide the user when the CLI isn't found.
#[tauri::command]
pub async fn connect_claude_code() -> AppResult<crate::mcp_setup::McpConnectResult> {
    tokio::task::spawn_blocking(crate::mcp_setup::connect)
        .await
        .map_err(|e| AppError::Other(format!("connect task failed: {e}")))
}

// ─── Role commands ────────────────────────────────────────────────

#[tauri::command]
pub async fn list_roles(state: State<'_, AppState>) -> AppResult<Vec<crate::orchestrator::roles::RoleDef>> {
    state.db.lock().list_roles()
}

#[tauri::command]
pub async fn save_role(state: State<'_, AppState>, role: crate::orchestrator::roles::RoleDef) -> AppResult<crate::orchestrator::roles::RoleDef> {
    let mut role = role;
    role.is_builtin = false; // user-saved roles are never built-in
    if role.key.trim().is_empty() { return Err(crate::error::AppError::Other("role key required".into())); }
    if role.prompt_body.trim().is_empty() { return Err(crate::error::AppError::Other("role prompt cannot be empty".into())); }
    let db = state.db.lock();
    if let Some(existing) = db.get_role(&role.key)? {
        if existing.is_builtin {
            return Err(crate::error::AppError::Other(format!(
                "the name '{}' maps to a built-in role key ('{}'); choose a different name",
                role.label, role.key
            )));
        }
    }
    db.upsert_role(&role)?;
    // Best-effort from here: the save already COMMITTED.
    let sync_item = db
        .role_sync_state(&role.key)
        .ok()
        .flatten()
        .map(|(updated_at, _)| crate::sync::SyncLibraryItem::role(&role, &updated_at));
    drop(db);
    // Library sync (Pro): the edited role follows the user. Best-effort.
    if crate::sync::sync_active(crate::sync::SyncKind::Library) {
        if let Some(item) = sync_item {
            tokio::spawn(async move {
                let client = crate::chat_engine::shared_http_client();
                crate::sync::push_library_items(client, vec![item]).await;
            });
        }
    }
    Ok(role)
}

#[tauri::command]
pub async fn delete_role(state: State<'_, AppState>, key: String) -> AppResult<()> {
    let db = state.db.lock();
    if let Some(existing) = db.get_role(&key)? {
        if existing.is_builtin {
            return Err(crate::error::AppError::Other(format!("cannot delete the built-in role '{key}'")));
        }
    }
    if db.role_in_use(&key)? { return Err(crate::error::AppError::Other(format!("role '{key}' is used by a pipeline"))); }
    db.delete_role(&key)?;
    drop(db);
    if crate::sync::sync_active(crate::sync::SyncKind::Library) {
        let item = crate::sync::SyncLibraryItem::tombstone("role", &key);
        tokio::spawn(async move {
            let client = crate::chat_engine::shared_http_client();
            crate::sync::push_library_items(client, vec![item]).await;
        });
    }
    Ok(())
}

#[cfg(test)]
mod ai_complete_tests {
    use crate::providers::{LlmContent, LlmRole};

    #[test]
    fn build_ai_request_makes_one_user_text_message_no_tools() {
        let req = super::build_ai_request("claude-sonnet-4-6", "SYS".into(), "PROMPT".into(), 8192, None);
        assert_eq!(req.model, "claude-sonnet-4-6");
        assert_eq!(req.max_tokens, 8192);
        assert_eq!(req.system, "SYS");
        assert_eq!(req.tools.len(), 0);
        assert_eq!(req.tool_choice, None);
        assert_eq!(req.messages.len(), 1);
        assert_eq!(req.messages[0].role, LlmRole::User);
        match &req.messages[0].content {
            LlmContent::Text(t) => assert_eq!(t, "PROMPT"),
            _ => panic!("expected Text content"),
        }
    }

    #[test]
    fn build_ai_request_with_schema_forces_the_emit_result_tool() {
        let schema = serde_json::json!({
            "type": "object",
            "properties": { "summary": { "type": "string" } },
            "required": ["summary"]
        });
        let req = super::build_ai_request("m", "SYS".into(), "PROMPT".into(), 100, Some(schema.clone()));
        assert_eq!(req.tools.len(), 1);
        assert_eq!(req.tools[0].name, super::AI_RESULT_TOOL);
        assert_eq!(req.tools[0].input_schema, schema);
        assert_eq!(req.tool_choice.as_deref(), Some(super::AI_RESULT_TOOL));
    }

    #[test]
    fn ai_response_text_prefers_the_tool_input_then_falls_back_to_prose() {
        use crate::providers::{LlmResponse, LlmStopReason, LlmToolUse};
        let structured = LlmResponse {
            text: "ignored preamble".into(),
            tool_uses: vec![LlmToolUse {
                id: "tu_1".into(),
                name: super::AI_RESULT_TOOL.into(),
                input: serde_json::json!({ "summary": "ok", "findings": [] }),
                input_error: None,
            }],
            stop_reason: LlmStopReason::ToolUse,
            input_tokens: 1,
            output_tokens: 1,
            cache_read_tokens: 0,
            cache_creation_tokens: 0,
            rate_limit: None,
            raw_content: vec![],
            ..Default::default()
        };
        let text = super::ai_response_text(structured);
        let parsed: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(parsed["summary"], "ok");

        let prose = LlmResponse {
            text: "plain answer".into(),
            tool_uses: vec![],
            stop_reason: LlmStopReason::EndTurn,
            input_tokens: 1,
            output_tokens: 1,
            cache_read_tokens: 0,
            cache_creation_tokens: 0,
            rate_limit: None,
            raw_content: vec![],
            ..Default::default()
        };
        assert_eq!(super::ai_response_text(prose), "plain answer");
    }

    #[test]
    fn ensure_not_truncated_rejects_max_tokens_only() {
        use crate::providers::LlmStopReason;
        let err = super::ensure_not_truncated(&LlmStopReason::MaxTokens).unwrap_err();
        assert!(err.to_string().contains("token limit"), "got: {err}");
        assert!(super::ensure_not_truncated(&LlmStopReason::EndTurn).is_ok());
        assert!(super::ensure_not_truncated(&LlmStopReason::ToolUse).is_ok());
        assert!(super::ensure_not_truncated(&LlmStopReason::Other("stop".into())).is_ok());
    }
}
