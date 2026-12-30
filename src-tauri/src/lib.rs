//! Octopush — native core.

pub mod agent_adapter;
pub mod attestation;
pub mod auto_memory;
pub mod auth;
pub mod billing;
pub mod chat_agents;
pub mod chat_attachments;
pub mod chat_engine;
pub mod chat_history;
pub mod collisions;
pub mod connection;
pub mod claude_hooks;
pub mod claude_login;
pub mod claude_plan;
pub mod codex_trust;
mod commands;
pub mod context;
pub mod context_guard;
pub mod crew;
// `db` and `error` are public so the `octopush-mcp` binary (a sibling bin in
// this crate) can drive the data layer directly. The MCP server is a thin,
// read-and-author surface over the same SQLite store the desktop app uses.
pub mod db;
pub mod entitlement;
pub mod entitlement_token;
pub mod epiku_handoffs;
pub mod error;
mod file_open;
mod file_seen;
mod file_version;
pub mod findings;
mod fleet_status;
pub mod fs_safe;
pub mod handoff;
mod image_header;
mod menu_bar;
pub mod gateway;
pub mod git_ops;
pub mod git_url;
pub mod mcp;
pub mod name_fold;
pub mod notify_elsewhere;
pub mod otel_receiver;
pub mod otel_run_cost;
pub mod provider_router;
pub mod providers;
pub mod production;
pub mod project_contents;
pub mod project_instructions;
pub mod instruction_memory;
pub mod local_models;
pub mod pty_client;
pub mod pty_daemon;
mod pty_manager;
pub mod push_check;
pub mod repo_hooks;
pub mod review_rubric;
mod session;
pub mod session_recap;
pub mod secret_places;
pub mod secret_scan;
pub mod settings;
pub mod ship_barrier;
pub mod ship_guard;
pub mod skills;
mod state;
pub mod sync;
pub mod talk_checkpoints;
pub mod talk_draft;
pub mod talk_guard;
pub mod permissions;
pub mod talk_procs;
pub mod talk_shell;
pub mod talk_stop;
pub mod withhold;
pub mod workspace;
pub mod workspace_ports;
pub mod workspace_setup;
pub mod worktree_share;
pub mod mission;
pub mod template;
pub mod theme;
pub mod tls;
pub mod updater;
pub mod token_engine;
pub mod transcripts;
pub mod perf;
pub mod project_template;
pub mod issue_tracker;
pub mod github;
pub mod orchestrator;
mod own_git;
pub mod routines;
pub mod git_lock;
pub mod start_from;
pub mod mcp_setup;
pub mod readiness;
pub mod reduce_transparency;
pub mod request_context;
pub mod run_recipe;
pub mod same_folder;

#[cfg(test)]
mod tests;
#[cfg(test)]
mod test_support;
#[cfg(test)]
mod claude_code_contract;
#[cfg(test)]
mod codex_contract;

use state::AppState;
use tauri::Manager;
use tracing_subscriber::EnvFilter;

/// One-time idempotent migration: moves data from the old `octopus-sh`
/// directories to the new `octopush` directories so existing users don't
/// lose their settings, providers, themes, or database.
fn migrate_legacy_data_dir() {
    // 1) Home config dir: ~/.octopus-sh → ~/.octopush
    if let Some(home) = dirs::home_dir() {
        let old = home.join(".octopus-sh");
        let new = home.join(".octopush");
        if old.exists() && !new.exists() {
            if let Err(e) = std::fs::rename(&old, &new) {
                tracing::warn!(error = %e, "failed to migrate ~/.octopus-sh -> ~/.octopush");
            } else {
                tracing::info!("migrated ~/.octopus-sh -> ~/.octopush");
            }
        }
    }
    // 2) Application Support dir: octopus-sh → octopush
    if let Some(data) = dirs::data_dir() {
        let old = data.join("octopus-sh");
        let new = data.join("octopush");
        if old.exists() && !new.exists() {
            if let Err(e) = std::fs::rename(&old, &new) {
                tracing::warn!(error = %e, "failed to migrate Application Support/octopus-sh -> octopush");
            } else {
                tracing::info!("migrated Application Support/octopus-sh -> octopush");
            }
        }
        // 3) DB file inside the data dir: octopus.db → octopush.db
        let old_db = data.join("octopush").join("octopus.db");
        let new_db = data.join("octopush").join("octopush.db");
        if old_db.exists() && !new_db.exists() {
            if let Err(e) = std::fs::rename(&old_db, &new_db) {
                tracing::warn!(error = %e, "failed to rename octopus.db -> octopush.db");
            } else {
                tracing::info!("renamed octopus.db -> octopush.db");
            }
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .try_init();

    migrate_legacy_data_dir();

    // Ensure the PTY daemon is running.  Failure is non-fatal — the app starts
    // in degraded mode (no terminals) rather than refusing to launch.
    let daemon_client = match pty_daemon::ensure_daemon_running()
        .and_then(|sock_path| {
            pty_client::DaemonClient::connect_to(sock_path.to_str().unwrap_or(""))
        }) {
        Ok(client) => {
            tracing::info!("PTY daemon connected");
            Some(client)
        }
        Err(e) => {
            tracing::warn!(error = %e, "PTY daemon unavailable — terminal features disabled");
            None
        }
    };

    let app_state = AppState::init(daemon_client).expect("failed to initialize app state");

    let builder = tauri::Builder::default();
    // Must be the first plugin: a second launch (Windows/Linux "Open With")
    // hands its argv to this instance instead of starting anew. Release-only:
    // the lock is keyed on the bundle identifier, so in a debug build it would
    // make `tauri:dev` hand off to an installed Octopush and exit.
    #[cfg(not(debug_assertions))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
        let files = file_open::file_args(argv, std::path::Path::new(&cwd));
        if files.is_empty() {
            file_open::show_main(app);
        } else {
            file_open::open_all(app, files);
        }
    }));
    let app = builder
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(app_state)
        .manage(perf::PerfState::new())
        .manage(updater::PendingUpdate::default())
        .manage(file_open::QuickViews::default())
        .invoke_handler(tauri::generate_handler![
            // Open With / Quick View
            file_open::quickview_path,
            file_open::open_quickview_window,
            file_open::quickview_set_dirty,
            file_open::workspace_for_path,
            file_open::open_path_in_workspace,
            file_open::show_main_window,
            // Sessions
            commands::create_session,
            commands::list_sessions,
            commands::write_to_session,
            commands::write_text_to_session,
            commands::resize_session,
            commands::kill_session,
            commands::delete_session,
            // Tokens
            commands::get_token_report,
            commands::get_usage_report,
            commands::get_gateway_reconciliation,
            commands::record_token_event,
            commands::get_budget_status,
            commands::set_token_budget,
            // Templates
            commands::list_templates,
            commands::save_template,
            commands::delete_template,
            // Providers / Agents
            commands::list_providers,
            commands::list_models,
            commands::suggest_model,
            commands::list_adapters,
            commands::switch_agent,
            // Recap / Export
            commands::get_session_recap,
            commands::export_session_json,
            commands::export_session_csv,
            // Theme
            commands::get_theme,
            commands::set_theme,
            commands::list_themes,
            commands::get_reduce_transparency,
            // Projects
            commands::open_project,
            commands::path_is_dir,
            commands::list_recent_projects,
            commands::create_project,
            commands::list_project_templates,
            commands::project_contents,
            commands::keep_sketch,
            commands::sketch_to_offer,
            commands::sketch_offered,
            commands::claim_genesis_rename,
            commands::update_project_customization,
            commands::clear_project_tint,
            commands::set_project_pinned,
            commands::set_project_order,
            commands::close_project,
            commands::list_closed_projects,
            commands::reopen_project,
            commands::delete_project,
            // Rail groups
            commands::list_groups,
            commands::create_group,
            commands::rename_group,
            commands::set_group_tint,
            commands::set_group_order,
            commands::delete_group,
            commands::set_item_group,
            commands::set_items_group,
            commands::set_workspace_prerequisite,
            commands::clear_workspace_prerequisite,
            commands::list_workspace_prerequisites,
            commands::start_from_prerequisite_branch,
            commands::get_started_from,
            commands::get_stack,
            commands::mark_stack_landed,
            commands::retarget_pull_request,
            // Workspaces
            commands::create_workspace,
            commands::set_project_setup_script,
            commands::conductor_setup_script,
            commands::share_with_missions,
            commands::set_share_with_missions,
            commands::list_workspaces,
            commands::delete_workspace,
            commands::archive_workspace,
            commands::list_archived_workspaces,
            commands::restore_workspace,
            commands::update_workspace_customization,
            commands::rename_workspace,
            commands::update_workspace_link,
            commands::update_project_jira_key,
            // Missions
            commands::create_mission,
            commands::list_missions,
            commands::get_mission,
            commands::update_mission,
            commands::archive_mission,
            commands::logbook_summary,
            commands::production_metrics,
            commands::read_merges,
            commands::get_mission_findings,
            commands::get_git_status,
            commands::list_branches,
            commands::workspaces_git_summary,
            commands::project_collisions,
            commands::workspace_diff_size,
            commands::workspace_ports,
            commands::workspace_listeners,
            commands::get_git_diff,
            commands::get_committed_diff,
            // Chat
            commands::send_chat_message,
            commands::truncate_chat_after,
            commands::run_shell_command,
            commands::stop_shell_command,
            commands::list_background_processes,
            commands::list_workspace_background_processes,
            commands::read_background_output,
            commands::stop_background_process,
            commands::respond_approval,
            commands::send_shell_input,
            commands::resize_shell,
            commands::list_shell_history,
            commands::list_chat_messages,
            commands::chat_thread_digest,
            commands::cancel_chat,
            commands::stop_subagent,
            commands::list_running_threads,
            commands::list_chat_threads,
            commands::create_chat_thread,
            commands::rename_chat_thread,
            commands::set_thread_pinned,
            commands::delete_chat_thread,
            commands::list_talk_checkpoints,
            commands::talk_turn_changes,
            commands::talk_turn_diff,
            commands::preview_talk_rewind,
            commands::rewind_talk_files,
            commands::undo_talk_rewind,
            commands::fork_chat_thread,
            commands::list_skills,
            commands::list_skipped_skills,
            commands::list_subagent_types,
            commands::read_attachment,
            commands::list_mcp_tools,
            commands::list_mcp_server_status,
            commands::list_user_mcp_server_status,
            commands::list_project_mcp_servers,
            commands::list_project_mcp_approvals,
            commands::revoke_project_mcp_server,
            commands::list_mcp_trust,
            commands::revoke_mcp_trust,
            commands::list_project_instructions,
            commands::get_thread_mcp_disabled,
            commands::set_thread_mcp_server,
            commands::get_thread_permission_mode,
            commands::set_thread_permission_mode,
            commands::list_thread_grants,
            commands::revoke_thread_grant,
            commands::get_mcp_config,
            commands::save_mcp_config,
            commands::test_mcp_server,
            commands::reconnect_mcp_server,
            commands::clear_mcp_sign_in,
            // Direct mode (orchestration)
            commands::list_pipelines,
            commands::get_pipeline,
            commands::crew_turns,
            commands::save_pipeline,
            commands::delete_pipeline,
            commands::export_crew,
            commands::save_crew_file,
            commands::save_run_attestation,
            commands::read_crew_file,
            commands::preview_crew,
            commands::import_crew,
            commands::list_repo_crews,
            commands::read_repo_crew,
            commands::create_run,
            commands::start_run,
            commands::end_first_build,
            commands::raise_run_budget,
            commands::get_run,
            commands::list_runs,
            commands::list_active_runs,
            commands::list_runs_settled_since,
            commands::list_handoffs,
            commands::get_workspace_handoff,
            commands::clear_workspace_handoff,
            commands::open_epiku_handoff,
            commands::dismiss_epiku_handoff,
            commands::poke_epiku_handoffs,
            commands::resolve_checkpoint,
            commands::answer_blocker,
            commands::abort_run,
            commands::cancel_plan_resume,
            commands::plan_auto_resume_default,
            commands::set_plan_auto_resume_default,
            commands::set_pipeline_plan_auto_resume,
            commands::stop_stage,
            commands::request_run_pause,
            commands::update_run_stage,
            commands::rerun_from_stage,
            commands::estimate_run_cost,
            commands::get_crew_report,
            commands::get_stage_log,
            commands::get_chat_agent_log,
            commands::list_stage_iterations,
            // File operations
            commands::open_file_in_system,
            commands::reveal_in_finder,
            commands::open_in_terminal,
            commands::open_in_editor,
            commands::detect_editors,
            // Clone
            commands::clone_project,
            // Budgets
            commands::list_budgets,
            commands::set_budget,
            commands::clear_budget,
            commands::current_spend,
            commands::export_token_events_csv,
            // Usage breakdown
            commands::get_usage_breakdown,
            commands::get_claude_plan,
            commands::get_claude_login,
            // Pricing refresh
            commands::refresh_pricing,
            commands::reprice_spend,
            commands::get_thread_cost,
            commands::get_session_usage,
            commands::get_request_context,
            commands::continue_subagent,
            commands::respond_subagent_cap,
            commands::pending_subagent_caps,
            commands::pending_approvals,
            // Settings
            commands::get_settings,
            commands::save_settings,
            commands::get_notify_elsewhere,
            commands::set_notify_elsewhere,
            commands::get_run_cost_telemetry,
            commands::set_run_cost_telemetry,
            commands::notify_elsewhere_test,
            commands::notify_elsewhere_preview,
            commands::unreadable_settings_path,
            commands::save_git_credentials,
            // Provider catalog
            commands::save_providers,
            commands::get_default_providers,
            // Terminals
            commands::list_terminals,
            commands::create_terminal,
            commands::rename_terminal,
            commands::reorder_terminals,
            commands::delete_terminal,
            // PTY daemon
            commands::list_pty_sessions,
            commands::spawn_or_attach_terminal,
            // Performance monitor
            commands::get_perf_stats,
            commands::get_workspace_cache_sizes,
            // Directory listing
            commands::read_directory,
            // File I/O
            commands::read_file,
            commands::read_file_checked,
            commands::read_file_lines,
            commands::describe_file_version,
            commands::file_version_image,
            commands::write_file,
            commands::file_meta,
            // File edits (Review canvas)
            commands::list_file_edits,
            commands::get_message,
            // Hunk operations
            commands::revert_hunk,
            commands::apply_hunk,
            commands::stage_hunk,
            commands::stage_all_changes,
            // Stage / commit / push flow
            commands::stage_file,
            commands::unstage_file,
            commands::unstage_all_changes,
            commands::commit_changes,
            commands::secret_scan_staged,
            commands::secret_scan_branch,
            commands::secret_scan_text,
            commands::secret_redact_text,
            commands::get_staged_diff,
            commands::get_last_commit,
            commands::git_log,
            commands::commit_diff,
            commands::blame_file,
            commands::amend_commit,
            commands::discard_file,
            // File operations (G6 slice II)
            commands::fs_rename,
            commands::fs_create_file,
            commands::fs_create_dir,
            commands::fs_delete,
            commands::push_branch,
            commands::fetch_changes,
            commands::pull,
            // Conflict resolution (G7 slice II)
            commands::resolve_conflict_take,
            commands::mark_conflict_resolved,
            commands::continue_operation,
            commands::abort_operation,
            // Branch & stash (G7 slice IV)
            commands::switch_branch,
            commands::create_and_switch_branch,
            commands::stash_push,
            commands::stash_list,
            commands::stash_pop,
            commands::stash_drop,
            // Advanced git ops (G7 slice V)
            commands::reset_head,
            commands::clean_untracked,
            commands::cherry_pick,
            commands::create_tag,
            commands::list_tags,
            commands::find_pr_for_branch,
            commands::pr_failed_check_logs,
            commands::open_prs_for_project,
            commands::merged_workspaces,
            commands::archive_merged_workspaces,
            commands::list_prs,
            commands::list_github_issues,
            commands::github_ship_readiness,
            commands::pr_draft_context,
            commands::create_pull_request,
            commands::ensure_pr_branch,
            // Workspace-wide file & text search
            commands::list_workspace_files,
            commands::search_workspace_text,
            // Test runner
            commands::run_test_command,
            commands::set_workspace_test_command,
            commands::detect_default_test_command,
            // Run recipes (#1310)
            commands::run_recipes,
            commands::save_run_recipe,
            commands::start_run_recipe,
            commands::stop_run_recipe,
            commands::stop_static_preview,
            commands::recipe_port_answers,
            commands::preview_window_refusal,
            // Issue tracker
            commands::list_my_issues,
            commands::get_issue,
            commands::list_issues_in_epic,
            commands::get_issue_tracker_config,
            commands::save_issue_tracker_config,
            commands::get_project_issue_tracker,
            commands::set_project_issue_tracker,
            commands::set_project_epiku_handoffs,
            commands::get_epiku_handoff_status,
            commands::get_epiku_config,
            commands::save_epiku_config,
            commands::remove_epiku_config,
            commands::check_epiku_connection,
            // AI primitive (G5)
            commands::ai_complete,
            commands::generate_chat_title,
            commands::draft_instruction_rule,
            commands::append_instruction,
            commands::undo_append_instruction,
            // MCP server integration (Connect to Claude Code)
            commands::mcp_connection_status,
            commands::connect_claude_code,
            // First-run connections (#1319)
            commands::detect_connections,
            // Models on this Mac (#1970)
            commands::discover_local_models,
            commands::connect_claude_cli,
            commands::connect_codex_cli,
            commands::connect_env_key,
            commands::check_provider_key,
            commands::choose_connection,
            commands::add_compatible_connection,
            commands::connection_lineup,
            commands::claude_cli_version,
            commands::managed_model_pricing,
            commands::managed_claude_effort,
            commands::claude_model_floor_note,
            commands::claude_known_bad_note,
            commands::claude_home_instructions_note,
            commands::auto_memory_note,
            commands::auto_memory_over_limit,
            commands::claude_user_hooks_off_note,
            commands::claude_user_settings_note,
            commands::codex_trust_note,
            commands::claude_withheld_mcp_servers,
            commands::repo_hooks_notice,
            commands::repo_hooks_halt_notice,
            commands::acknowledge_repo_hooks,
            commands::unapproved_repo_hooks,
            commands::skill_shell_off,
            commands::set_skill_shell_off,
            commands::review_rubric,
            commands::review_rubric_on,
            commands::set_review_rubric_on,
            commands::provenance_trailer_format,
            commands::set_provenance_trailer_format,
            commands::model_retirements,
            commands::readiness_check,
            // Role commands
            commands::list_roles,
            commands::save_role,
            commands::delete_role,
            // Entitlement (premium scaffolding — P0)
            commands::get_entitlement,
            commands::direct_run_usage,
            commands::has_ever_started_run,
            // Routines (scheduled crews — Pro)
            commands::list_routines,
            commands::create_routine,
            commands::update_routine,
            commands::delete_routine,
            commands::set_routine_enabled,
            commands::run_routine_now,
            commands::preview_routine_schedule,
            // Cross-machine run history (Pro-real Part B / B1)
            commands::get_sync_prefs,
            commands::get_sync_status,
            commands::get_sync_summary,
            commands::set_sync_pref,
            // Updater (channels + launch alert)
            commands::get_update_channel,
            commands::set_update_channel,
            commands::get_skipped_update_version,
            commands::set_skipped_update_version,
            commands::updater_check,
            commands::updater_install,
            commands::history_list,
            commands::history_sync_pull,
            commands::history_sync_push_all,
            commands::history_run_detail,
            commands::unpriced_models,
            commands::library_sync_push_all,
            commands::library_sync_pull,
            // Accounts (P1)
            commands::auth_begin_sign_in,
            commands::auth_sign_out,
            commands::auth_cancel_sign_in,
            commands::auth_status,
            commands::auth_refresh,
            commands::auth_sync_plan,
            commands::auth_account_portal_url,
            commands::billing_checkout_url,
        ])
        .setup(|app| {
            // macOS "Reduce transparency" (#1355): read it before the webview
            // asks for it, then follow it.
            reduce_transparency::setup(app.handle());
            // A mission that comes to ship nothing reaches the terminals
            // already open (#1275): checked every few seconds.
            {
                let handle = app.handle().clone();
                let _ = std::thread::Builder::new().name("ship-nothing-terminals".into()).spawn(move || loop {
                    std::thread::sleep(std::time::Duration::from_secs(2));
                    crate::commands::restart_unheld_terminals(&handle);
                });
            }
            // Windows/Linux cold start: files arrive in argv. (macOS delivers
            // them as `RunEvent::Opened` below instead.)
            {
                let cwd = std::env::current_dir().unwrap_or_default();
                let files = file_open::file_args(std::env::args_os(), &cwd);
                if !files.is_empty() {
                    file_open::open_all(app.handle(), files);
                }
            }

            // Restore sessions that were active when the app last closed. On
            // a thread of their own: whose folder each one is on is asked of
            // the disk (`same_folder`), and the window doesn't wait for that.
            {
                let handle = app.handle().clone();
                let _ = std::thread::Builder::new().name("restore-sessions".into()).spawn(move || {
                    restore_active_sessions(handle.clone(), &handle.state::<AppState>());
                });
            }
            let state = app.state::<AppState>();

            // A background skill listing that changes what an MCP server
            // lists (#1263): the Companion re-reads the servers' status.
            {
                let handle = app.handle().clone();
                state.chat.mcp.on_status_change(move || {
                    use tauri::Emitter;
                    let _ = handle.emit(crate::mcp::scope::STATUS_CHANGED_EVENT, ());
                });
            }

            // RUN spend from Claude Code transcripts: one pass now, then a
            // slow poll so the ledger (budgets, Companion, rail) stays current
            // even while the Usage page is closed.
            {
                let ingestor = std::sync::Arc::clone(&state.transcripts);
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    loop {
                        let i = std::sync::Arc::clone(&ingestor);
                        let done = tauri::async_runtime::spawn_blocking(move || i.maybe_ingest()).await;
                        // The ledger moved: cost readers (the mission Logbook)
                        // re-read instead of waiting for their next edge.
                        if let Ok(Some(s)) = done {
                            if s.rows_inserted + s.rows_removed > 0 {
                                use tauri::Emitter;
                                let _ = handle.emit("octo://spend-ingested", ());
                            }
                        }
                        tokio::time::sleep(std::time::Duration::from_secs(60)).await;
                    }
                });
            }

            // Claude Code hook signals from Run terminals → attention events.
            claude_hooks::spawn_poller(app.handle().clone(), std::sync::Arc::clone(&state.db));
            // Hand-offs from outside agents (#1686): octopush-mcp writes from
            // another process, so the app watches the store for them. Those
            // that come through Epiku (#1698) are read by the app itself,
            // which nudges the watcher when it kept one.
            let handoff_nudge = handoff::Nudge::default();
            handoff::spawn_watcher(app.handle().clone(), std::sync::Arc::clone(&state.db), handoff_nudge.clone());
            epiku_handoffs::spawn_reader(std::sync::Arc::clone(&state.db), handoff_nudge);
            // Existing worktrees follow the setting too, not only new ones.
            commands::sync_claude_hooks_later(&state.db);
            // Workspaces made before worktrees were locked get their git lock.
            {
                let db = std::sync::Arc::clone(&state.db);
                tauri::async_runtime::spawn_blocking(move || {
                    let n = workspace::lock_managed_worktrees(&db);
                    if n > 0 {
                        tracing::info!(count = n, "locked workspace worktrees");
                    }
                });
            }

            // Pricing: give $0 ledger rows a price if their model has one now
            // (e.g. a model this release added to the table) and mark the
            // rest unpriced, so neither counts as free spend or as savings.
            {
                let db = std::sync::Arc::clone(&state.db);
                tauri::async_runtime::spawn_blocking(move || {
                    match commands::reprice_ledger(&db) {
                        Ok(0) => {}
                        Ok(n) => tracing::info!(count = n, "re-priced ledger rows at startup"),
                        Err(e) => tracing::warn!(error = %e, "startup ledger re-price failed"),
                    }
                });
            }

            // Read the login shell's env now (bounded, once per session), so
            // the first Talk command, CLI stage or MCP server doesn't wait on it.
            tauri::async_runtime::spawn_blocking(|| {
                let _ = orchestrator::cli_runner::login_shell_env();
            });

            // Sandbox build caches nobody used for 30 days.
            tauri::async_runtime::spawn_blocking(|| {
                let n = orchestrator::sandbox::prune_build_caches(orchestrator::sandbox::BUILD_CACHE_MAX_AGE);
                if n > 0 {
                    tracing::info!(count = n, "pruned unused build caches");
                }
            });

            // Direct-mode orchestrator: seed builtin pipelines + register engine.
            {
                let st = app.state::<AppState>();
                if let Err(e) = st.db.lock().seed_builtin_pipelines() {
                    tracing::error!(error = %e, "failed to seed builtin pipelines");
                }
                // Stages stuck "running" from a previous process (crash, quit,
                // update) land in the normal halt-recovery flow with Resume.
                match st.db.lock().recover_interrupted_runs() {
                    Ok(0) => {}
                    Ok(n) => tracing::info!(count = n, "recovered interrupted run stages"),
                    Err(e) => tracing::error!(error = %e, "failed to recover interrupted runs"),
                }
                // Talk turns a restart cut off mid-turn end with a note
                // saying so, instead of no final row at all.
                let running = |thread: &str| st.chat.is_running(thread);
                match st.db.lock().note_interrupted_talk_turns(chat_engine::RESTART_NOTE, &running) {
                    Ok(0) => {}
                    Ok(n) => tracing::info!(count = n, "noted Talk turns interrupted by a restart"),
                    Err(e) => tracing::error!(error = %e, "failed to note interrupted Talk turns"),
                }
                let sink = std::sync::Arc::new(orchestrator::events::TauriEventSink {
                    app: app.handle().clone(),
                });
                // API stages reach the MCP servers they chose through Talk's
                // registry (#1134).
                let orch = std::sync::Arc::new(
                    orchestrator::Orchestrator::new(std::sync::Arc::clone(&st.db), sink)
                        .with_mcp(std::sync::Arc::clone(&st.chat.mcp)),
                );
                // Detached bridge: re-emits worker-driven runs' persisted
                // progress as live run://* events, repairs runs whose worker
                // died, and adopts leases from a previous app session.
                std::sync::Arc::clone(&orch).spawn_detached_bridge();
                // Routine scheduler: fires due scheduled crews (Pro) through
                // the same guarded launch path as a user's Begin.
                std::sync::Arc::clone(&orch).spawn_routine_scheduler();
                app.manage(orch);
                // The menu bar Octo (#718): the launch refresh below builds it.
                menu_bar::setup();
                // Runs still parked from the last session badge the Dock now.
                fleet_status::refresh_later(app.handle());
            }

            // Signed entitlement token (#582): refresh it in the background so
            // launch never waits on the network. No-op while no entitlement
            // public key is compiled in, or when signed out; a failure keeps
            // the cached token.
            entitlement_token::set_app_handle(app.handle().clone());
            entitlement_token::spawn_refresh();

            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing main hides it instead of destroying it (always on macOS,
            // elsewhere while Quick Views are open), so Reopen / "Continue in
            // the workspace" / a second launch can still bring it back.
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main"
                    && file_open::hide_main_on_close(
                        cfg!(target_os = "macos"),
                        !window.app_handle().state::<file_open::QuickViews>().is_empty(),
                    )
                {
                    api.prevent_close();
                    // Hiding a fullscreen window leaves macOS on an empty black
                    // Space: leave fullscreen first.
                    if window.is_fullscreen().unwrap_or(false) {
                        let _ = window.set_fullscreen(false);
                    }
                    let _ = window.hide();
                }
                return;
            }
            if let tauri::WindowEvent::Destroyed = event {
                let label = window.label();
                if !label.starts_with(file_open::QUICKVIEW_PREFIX) {
                    return;
                }
                let app = window.app_handle();
                let views = app.state::<file_open::QuickViews>();
                views.forget(label);
                // Main is hidden (a file-launch never showed it, or it was
                // closed while Quick Views were open). Once the last Quick
                // View closes nothing visible is left: on Windows/Linux that
                // would be an invisible zombie process, so quit. macOS keeps
                // running in the Dock (Reopen shows main) like any app.
                if cfg!(not(target_os = "macos"))
                    && views.is_empty()
                    && !file_open::main_visible(app)
                {
                    app.exit(0);
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app, event| match event {
        // The main window starts hidden so a file-launch shows only Quick
        // View. Give a launch-time file a short grace to arrive, then show
        // main as usual.
        tauri::RunEvent::Ready => {
            let app = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(file_open::MAIN_GRACE_MS));
                if !app.state::<file_open::QuickViews>().opened_any() {
                    let handle = app.clone();
                    let _ = app.run_on_main_thread(move || {
                        file_open::show_main(&handle);
                    });
                }
            });
        }
        // macOS: Finder "Open With" / double-click, cold or warm.
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        tauri::RunEvent::Opened { urls } => {
            let files = urls
                .into_iter()
                .filter_map(|u| u.to_file_path().ok())
                .filter(|p| p.is_file())
                .collect();
            file_open::open_all(app, files);
        }
        // macOS: a Dock click (or relaunch from Finder/Spotlight) brings the
        // main window back whenever it's hidden — even with Quick Views on
        // screen, since nothing else in a file-launched session reaches it —
        // and, as before, restores it when nothing is on screen (a minimized
        // main still counts as "visible" to `is_visible`).
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen { has_visible_windows, .. } => {
            if !has_visible_windows || !file_open::main_visible(app) {
                file_open::show_main(app);
            }
        }
        // Quitting (⌘Q, menu Quit) never fires per-window close requests, so
        // a Quick View with unsaved edits is asked first instead.
        tauri::RunEvent::ExitRequested { api, .. } => {
            if file_open::hold_exit_for_unsaved(app) {
                api.prevent_exit();
            }
        }
        // The app is really going away: stamp `last_quit_at` so the next launch
        // can show the runs that settled while it was closed.
        tauri::RunEvent::Exit => {
            // A Routine's setup script or condition still running would
            // otherwise outlive the app (with its whole process group). Its
            // fire is ended first, so the row says the quit cut it short.
            if let Some(orch) = app.try_state::<std::sync::Arc<orchestrator::Orchestrator>>() {
                orch.interrupt_routine_fires();
            }
            routines::kill_live_groups();
            // Same for a Readiness or Connect probe (each in its own group).
            readiness::kill_in_flight();
            // Run recipes' previews and CLI or test runs (#1310).
            run_recipe::preview::stop_all();
            run_recipe::exec::stop_all();
            if let Err(e) = app.state::<AppState>().db.lock().mark_quit(chrono::Utc::now()) {
                tracing::warn!(error = %e, "failed to record last_quit_at");
            }
        }
        _ => {}
    });
}

/// Re-spawn PTYs for sessions that were `active` or `idle` on last shutdown.
fn restore_active_sessions(app: tauri::AppHandle, state: &AppState) {
    let sessions = match state.db.lock().list_sessions() {
        Ok(s) => s,
        Err(e) => {
            tracing::warn!(error = %e, "failed to load sessions for restore");
            return;
        }
    };

    for session in sessions {
        use crate::session::SessionStatus;
        if session.status != SessionStatus::Active && session.status != SessionStatus::Idle {
            continue;
        }

        let mut guard =
            crate::context_guard::ContextGuard::auto_configure(&session.id, std::path::Path::new(&session.project_root));
        let ports = crate::workspace_ports::ensure_for_root(&state.db, &session.project_root);
        if let Some(block) = ports {
            guard.set_ports(block);
        }
        let mut env = std::collections::HashMap::new();
        guard.apply_env(&mut env);
        // A workspace whose mission ships nothing (#1238): behind the
        // process barrier, or not restored.
        match crate::ship_barrier::terminal_env_for_root(&state.db, &session.project_root) {
            Ok(barrier) => env.extend(barrier),
            Err(why) => {
                tracing::warn!(session = %session.name, %why, "the session's process barrier couldn't be set up");
                let _ = state.db.lock().update_status(&session.id, SessionStatus::Error);
                continue;
            }
        }

        // One engine for the hook's life (#1799).
        let engine = crate::token_engine::TokenEngine::new(std::sync::Arc::clone(&state.db));
        let scanner_hook: crate::pty_manager::OutputHook = Box::new(move |sid, out| {
            engine.scan_output(sid, out);
        });

        if let Err(e) = state.pty.lock().spawn(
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
        ) {
            tracing::warn!(session = %session.name, error = %e, "failed to restore session PTY");
            let _ = state
                .db
                .lock()
                .update_status(&session.id, SessionStatus::Error);
        } else {
            tracing::info!(session = %session.name, "restored session PTY");
        }
    }
}
