//! The service tier a Codex CLI stage runs on (#1938).
//!
//! Octopush pins a Codex stage's sandbox, approvals, network and effort, but
//! not its service tier: `codex exec` follows `service_tier` in the user's
//! Codex config ("fast" maps to the request value "priority",
//! https://learn.chatgpt.com/docs/config-file/config-reference.md). A stage
//! on a tier Octopush can't price is booked unpriced, never at the standard
//! rate (`token_engine::cost_at_service_tier`).
//!
//! Read: the config layers Codex merges, lowest precedence first, the last
//! one setting a key wins: `/etc/codex/config.toml`,
//! `<codex_home>/config.toml`, a trusted project's `.codex/config.toml`
//! files, `<codex_home>/managed_config.toml`, `/etc/codex/managed_config.toml`
//! (`codex_trust`'s layers). The tier is the top-level `service_tier`, or the
//! one in `[profiles.<name>]` when the top-level `profile` selects one
//! (Octopush passes no `--profile`). Octopush only reads the files.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use crate::codex_trust::{CodexTrust, ConfigLayer};

/// What the user's Codex config says about the service tier.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CodexServiceTier {
    /// No config, no `service_tier`, or the standard tier.
    Standard,
    /// A tier other than the standard one (`fast`, `flex`, …), as written,
    /// and the file it comes from.
    Set { tier: String, file: PathBuf },
    /// A config layer exists but can't be read or parsed, or its tier isn't
    /// a string: the tier is unknown.
    Unreadable { file: PathBuf },
}

impl CodexServiceTier {
    /// The value recorded on the stage (`run_stages.service_tier`) and its
    /// ledger row: `None` on the standard tier.
    pub fn recorded(&self) -> Option<String> {
        match self {
            Self::Standard => None,
            Self::Set { tier, .. } => Some(tier.clone()),
            Self::Unreadable { .. } => Some(crate::token_engine::SERVICE_TIER_UNREADABLE.to_string()),
        }
    }
}

/// `v` as a tier or profile name: a non-empty string.
fn as_name(v: &toml::Value) -> Option<String> {
    v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
}

/// The tier `layers` select, lowest precedence first. Any layer that can't
/// be read or parsed, or a `profile`, `profiles` or `service_tier` of the
/// wrong type, gives [`CodexServiceTier::Unreadable`] on that layer's file.
fn resolve(layers: &[&ConfigLayer]) -> CodexServiceTier {
    let mut profile: Option<String> = None;
    let mut top: Option<(String, &Path)> = None;
    let mut in_profiles: HashMap<String, (String, &Path)> = HashMap::new();
    for layer in layers {
        let file = layer.file.as_path();
        let unreadable = || CodexServiceTier::Unreadable { file: file.to_path_buf() };
        let Some(Ok(table)) = layer.text.as_deref().map(str::parse::<toml::Table>) else { return unreadable() };
        if let Some(v) = table.get("profile") {
            let Some(name) = as_name(v) else { return unreadable() };
            profile = Some(name);
        }
        if let Some(v) = table.get("service_tier") {
            let Some(tier) = as_name(v) else { return unreadable() };
            top = Some((tier, file));
        }
        if let Some(profiles) = table.get("profiles") {
            let Some(profiles) = profiles.as_table() else { return unreadable() };
            for (name, entry) in profiles {
                let Some(entry) = entry.as_table() else { return unreadable() };
                if let Some(v) = entry.get("service_tier") {
                    let Some(tier) = as_name(v) else { return unreadable() };
                    in_profiles.insert(name.clone(), (tier, file));
                }
            }
        }
    }
    // The profile `profile` selects wins over the top level when it sets a tier.
    match profile.and_then(|p| in_profiles.remove(&p)).or(top) {
        Some((tier, file)) if !crate::token_engine::is_standard_speed(Some(tier.as_str())) => {
            CodexServiceTier::Set { tier, file: file.to_path_buf() }
        }
        _ => CodexServiceTier::Standard,
    }
}

/// The tier Codex runs on, from its config layers, each lowest precedence
/// first: `user` ([`crate::codex_trust::user_layers`]), the project's
/// `.codex/config.toml` ones, then `managed`. The project's count only when
/// `trust` is [`CodexTrust::Trusted`]; with an unknown trust, a project
/// layer that would change the tier makes it unknown. Pure.
pub fn service_tier_in(
    user: &[ConfigLayer],
    project: &[ConfigLayer],
    managed: &[ConfigLayer],
    trust: CodexTrust,
) -> CodexServiceTier {
    let without: Vec<&ConfigLayer> = user.iter().chain(managed).collect();
    let without = resolve(&without);
    let Some(last) = project.last() else { return without };
    let with: Vec<&ConfigLayer> = user.iter().chain(project).chain(managed).collect();
    let with = resolve(&with);
    match trust {
        CodexTrust::Trusted => with,
        CodexTrust::Untrusted | CodexTrust::NoDecision => without,
        CodexTrust::Unknown if with.recorded() == without.recorded() => without,
        CodexTrust::Unknown => CodexServiceTier::Unreadable { file: last.file.clone() },
    }
}

/// The service tier Codex runs on under `codex_home`, for a stage whose cwd
/// is `workspace` (no project layers without one). No config at all is the
/// standard tier.
pub fn codex_service_tier(codex_home: &Path, workspace: Option<&Path>) -> CodexServiceTier {
    let user = crate::codex_trust::user_layers(codex_home);
    let managed = crate::codex_trust::managed_layers(codex_home);
    let project = workspace.map(crate::codex_trust::project_layers).unwrap_or_default();
    let trust = match workspace {
        Some(ws) if !project.is_empty() => crate::codex_trust::trust_in(codex_home, ws),
        _ => CodexTrust::NoDecision,
    };
    service_tier_in(&user, &project, &managed, trust)
}

/// [`codex_service_tier`] in the user's Codex home (the standard tier when
/// there is none).
pub fn user_codex_service_tier(workspace: Option<&Path>) -> CodexServiceTier {
    crate::codex_trust::codex_home().map_or(CodexServiceTier::Standard, |h| codex_service_tier(&h, workspace))
}

/// `path` with the user's home written `~`.
fn display_path(path: &Path) -> String {
    match dirs::home_dir().and_then(|h| path.strip_prefix(h).ok().map(Path::to_path_buf)) {
        Some(rest) => format!("~/{}", rest.display()),
        None => path.display().to_string(),
    }
}

/// The launcher's amber line for a crew with a Codex stage, and the
/// stage's journal line: `None` on the standard tier.
pub fn tier_note(tier: &CodexServiceTier) -> Option<String> {
    match tier {
        CodexServiceTier::Standard => None,
        CodexServiceTier::Set { tier, file } => Some(format!(
            "Codex runs on the `{tier}` service tier (service_tier in {}), which Octopush can't price yet: \
             its Codex stages read unpriced, not at the standard rate.",
            display_path(file)
        )),
        CodexServiceTier::Unreadable { file } => Some(format!(
            "Octopush couldn't read Codex's service tier from {}, so its Codex stages read unpriced, not at the \
             standard rate.",
            display_path(file)
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn layer(file: &str, text: &str) -> ConfigLayer {
        ConfigLayer { file: PathBuf::from(file), text: Some(text.to_string()) }
    }

    /// The tier one user config text selects, or `Err` when it's unknown.
    fn one(text: &str) -> Result<Option<String>, ()> {
        match service_tier_in(&[layer("/h/config.toml", text)], &[], &[], CodexTrust::NoDecision) {
            CodexServiceTier::Standard => Ok(None),
            CodexServiceTier::Set { tier, .. } => Ok(Some(tier)),
            CodexServiceTier::Unreadable { .. } => Err(()),
        }
    }

    fn set(tier: &str, file: &str) -> CodexServiceTier {
        CodexServiceTier::Set { tier: tier.into(), file: PathBuf::from(file) }
    }

    const SYSTEM: &str = "/etc/codex/config.toml";
    const USER: &str = "/h/config.toml";
    const MANAGED: &str = "/h/managed_config.toml";
    const PROJECT: &str = "/w/repo/.codex/config.toml";

    #[test]
    fn the_tier_comes_from_the_top_level_or_the_selected_profile() {
        assert_eq!(one(""), Ok(None));
        assert_eq!(one("model = \"gpt-5.5\"\n"), Ok(None), "no key: standard");
        assert_eq!(one("service_tier = \"fast\"\n"), Ok(Some("fast".into())));
        assert_eq!(one("service_tier = \"flex\"\n"), Ok(Some("flex".into())));
        assert_eq!(one("service_tier = \"standard\"\n"), Ok(None));
        assert_eq!(one("service_tier = \"default\"\n"), Ok(None));
        // The profile `profile` selects wins over the top level.
        let both = "service_tier = \"fast\"\nprofile = \"calm\"\n[profiles.calm]\nservice_tier = \"standard\"\n";
        assert_eq!(one(both), Ok(None));
        let profile_only = "profile = \"quick\"\n[profiles.quick]\nservice_tier = \"fast\"\n";
        assert_eq!(one(profile_only), Ok(Some("fast".into())));
        // A profile that sets no tier keeps the top level's; one not selected doesn't count.
        let unset = "service_tier = \"fast\"\nprofile = \"bare\"\n[profiles.bare]\nmodel = \"gpt-5.5\"\n";
        assert_eq!(one(unset), Ok(Some("fast".into())));
        let unselected = "[profiles.quick]\nservice_tier = \"fast\"\n";
        assert_eq!(one(unselected), Ok(None));
    }

    #[test]
    fn a_malformed_config_is_unknown_never_standard() {
        assert_eq!(one("service_tier = \"fast"), Err(()));
        assert_eq!(one("[profiles\nbroken"), Err(()));
        assert_eq!(one("service_tier = 3\n"), Err(()));
        assert_eq!(one("service_tier = \"\"\n"), Err(()));
        assert_eq!(one("profile = 1\n"), Err(()));
        assert_eq!(one("profile = \"p\"\n[profiles.p]\nservice_tier = true\n"), Err(()));
        assert_eq!(one("profiles = 3\n"), Err(()));
    }

    #[test]
    fn the_last_layer_that_sets_the_tier_wins() {
        fn tier(user: &[ConfigLayer], managed: &[ConfigLayer]) -> CodexServiceTier {
            service_tier_in(user, &[], managed, CodexTrust::NoDecision)
        }
        let none: &[ConfigLayer] = &[];
        // A managed `fast` over a user `standard`.
        assert_eq!(
            tier(&[layer(USER, "service_tier = \"standard\"\n")], &[layer(MANAGED, "service_tier = \"fast\"\n")]),
            set("fast", MANAGED)
        );
        // A system `fast` with no user key, and with no user file at all.
        assert_eq!(
            tier(&[layer(SYSTEM, "service_tier = \"fast\"\n"), layer(USER, "model = \"gpt-5.5\"\n")], none),
            set("fast", SYSTEM)
        );
        assert_eq!(tier(&[layer(SYSTEM, "service_tier = \"fast\"\n")], none), set("fast", SYSTEM));
        // A user `fast` over a system `standard`, and a user `standard` over a system `fast`.
        assert_eq!(
            tier(&[layer(SYSTEM, "service_tier = \"standard\"\n"), layer(USER, "service_tier = \"fast\"\n")], none),
            set("fast", USER)
        );
        assert_eq!(
            tier(&[layer(SYSTEM, "service_tier = \"fast\"\n"), layer(USER, "service_tier = \"standard\"\n")], none),
            CodexServiceTier::Standard
        );
        // A profile selected in one layer, its tier set in another.
        assert_eq!(
            tier(&[layer(SYSTEM, "[profiles.quick]\nservice_tier = \"fast\"\n"), layer(USER, "profile = \"quick\"\n")], none),
            set("fast", SYSTEM)
        );
        assert_eq!(
            tier(&[layer(USER, "service_tier = \"fast\"\n[profiles.calm]\nservice_tier = \"standard\"\n")], &[layer(MANAGED, "profile = \"calm\"\n")]),
            CodexServiceTier::Standard
        );
        // No layer at all: standard.
        assert_eq!(tier(none, none), CodexServiceTier::Standard);
    }

    #[test]
    fn an_unreadable_layer_is_unknown_never_standard() {
        let none: &[ConfigLayer] = &[];
        let unreadable = ConfigLayer { file: PathBuf::from(MANAGED), text: None };
        assert_eq!(
            service_tier_in(&[layer(USER, "model = \"gpt-5.5\"\n")], none, &[unreadable], CodexTrust::NoDecision),
            CodexServiceTier::Unreadable { file: PathBuf::from(MANAGED) }
        );
        assert_eq!(
            service_tier_in(&[layer(SYSTEM, "service_tier = [")], none, &[layer(MANAGED, "")], CodexTrust::NoDecision),
            CodexServiceTier::Unreadable { file: PathBuf::from(SYSTEM) }
        );
    }

    #[test]
    fn only_a_trusted_projects_tier_counts() {
        let user = [layer(USER, "model = \"gpt-5.5\"\n")];
        let project = [layer(PROJECT, "service_tier = \"fast\"\n")];
        let none: &[ConfigLayer] = &[];
        assert_eq!(service_tier_in(&user, &project, none, CodexTrust::Trusted), set("fast", PROJECT));
        assert_eq!(service_tier_in(&user, &project, none, CodexTrust::NoDecision), CodexServiceTier::Standard);
        assert_eq!(service_tier_in(&user, &project, none, CodexTrust::Untrusted), CodexServiceTier::Standard);
        // An untrusted project's broken file is never read by Codex.
        let broken = [ConfigLayer { file: PathBuf::from(PROJECT), text: None }];
        assert_eq!(service_tier_in(&user, &broken, none, CodexTrust::Untrusted), CodexServiceTier::Standard);
        // A managed tier still wins over a trusted project's.
        let managed = [layer(MANAGED, "service_tier = \"standard\"\n")];
        assert_eq!(service_tier_in(&user, &project, &managed, CodexTrust::Trusted), CodexServiceTier::Standard);
        // Unknown trust: unknown when the project's layer would change the tier.
        assert_eq!(
            service_tier_in(&user, &project, none, CodexTrust::Unknown),
            CodexServiceTier::Unreadable { file: PathBuf::from(PROJECT) }
        );
        let calm = [layer(PROJECT, "model = \"gpt-5.5\"\n")];
        assert_eq!(service_tier_in(&user, &calm, none, CodexTrust::Unknown), CodexServiceTier::Standard);
    }

    #[test]
    fn the_files_decide_standard_set_or_unreadable() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("codex-home");
        std::fs::create_dir_all(&home).unwrap();
        let file = home.join("config.toml");
        // These read the machine's /etc/codex too; skip on one that has it.
        if Path::new("/etc/codex").exists() {
            return;
        }
        assert_eq!(codex_service_tier(&home, None), CodexServiceTier::Standard, "missing file: standard");
        assert_eq!(codex_service_tier(&home, None).recorded(), None);

        std::fs::write(&file, "model = \"gpt-5.5\"\n").unwrap();
        assert_eq!(codex_service_tier(&home, None), CodexServiceTier::Standard);
        assert_eq!(tier_note(&codex_service_tier(&home, None)), None);

        std::fs::write(&file, "service_tier = \"fast\"\n").unwrap();
        let fast = codex_service_tier(&home, None);
        assert_eq!(fast, CodexServiceTier::Set { tier: "fast".into(), file: file.clone() });
        assert_eq!(fast.recorded().as_deref(), Some("fast"));
        let note = tier_note(&fast).unwrap();
        assert!(note.contains("`fast` service tier") && note.contains("config.toml") && note.contains("unpriced"), "{note}");

        // A managed config over the user's, named in the note.
        std::fs::write(home.join("managed_config.toml"), "service_tier = \"flex\"\n").unwrap();
        let managed = codex_service_tier(&home, None);
        assert_eq!(managed, CodexServiceTier::Set { tier: "flex".into(), file: home.join("managed_config.toml") });
        assert!(tier_note(&managed).unwrap().contains("managed_config.toml"));
        std::fs::remove_file(home.join("managed_config.toml")).unwrap();

        // A trusted repo's .codex/config.toml.
        let repo = tmp.path().join("repo");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        std::fs::create_dir_all(repo.join(".codex")).unwrap();
        std::fs::write(repo.join(".codex/config.toml"), "service_tier = \"flex\"\n").unwrap();
        let repo = repo.canonicalize().unwrap();
        assert_eq!(codex_service_tier(&home, Some(repo.as_path())), fast, "untrusted: the project's tier is ignored");
        std::fs::write(&file, format!("[projects.\"{}\"]\ntrust_level = \"trusted\"\n", repo.display())).unwrap();
        assert_eq!(
            codex_service_tier(&home, Some(repo.as_path())),
            CodexServiceTier::Set { tier: "flex".into(), file: repo.join(".codex/config.toml") }
        );

        std::fs::write(&file, "service_tier = [").unwrap();
        let broken = codex_service_tier(&home, None);
        assert_eq!(broken, CodexServiceTier::Unreadable { file: file.clone() });
        assert_eq!(broken.recorded().as_deref(), Some(crate::token_engine::SERVICE_TIER_UNREADABLE));
        assert!(tier_note(&broken).unwrap().contains("couldn't read"));
    }
}
