//! The service tier a Codex CLI stage runs on (#1938).
//!
//! Octopush pins a Codex stage's sandbox, approvals, network and effort, but
//! not its service tier: `codex exec` follows `service_tier` in the user's
//! `config.toml` ("fast" maps to the request value "priority",
//! https://learn.chatgpt.com/docs/config-file/config-reference.md). A stage
//! on a tier Octopush can't price is booked unpriced, never at the standard
//! rate (`token_engine::cost_at_service_tier`).
//!
//! Read: `<codex_home>/config.toml`, its top-level `service_tier`, or the one
//! in `[profiles.<name>]` when its top-level `profile` selects one (Octopush
//! passes no `--profile`). Octopush only reads the file.

use std::path::{Path, PathBuf};

/// What the user's Codex config says about the service tier.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CodexServiceTier {
    /// No config, no `service_tier`, or the standard tier.
    Standard,
    /// A tier other than the standard one (`fast`, `flex`, …), as written,
    /// and the file it comes from.
    Set { tier: String, file: PathBuf },
    /// The config exists but can't be read or parsed, or its tier isn't a
    /// string: the tier is unknown.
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

/// The tier a config text selects: `Ok(None)` for none or the standard one,
/// `Err` for a text that doesn't parse or a `profile` / `service_tier` that
/// isn't a non-empty string. Pure.
pub fn service_tier_in(text: &str) -> Result<Option<String>, ()> {
    let table = text.parse::<toml::Table>().map_err(|_| ())?;
    let as_tier = |v: &toml::Value| v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).ok_or(());
    let profile = table.get("profile").map(as_tier).transpose()?;
    let in_profile = profile
        .as_ref()
        .and_then(|name| table.get("profiles").and_then(|p| p.get(name)).and_then(|p| p.get("service_tier")));
    let from_profile = in_profile.map(as_tier).transpose()?;
    let top = table.get("service_tier").map(as_tier).transpose()?;
    let tier = from_profile.or(top);
    Ok(tier.filter(|t| !crate::token_engine::is_standard_speed(Some(t.as_str()))))
}

/// The service tier Codex runs on under `codex_home`. A missing
/// `config.toml` is the standard tier.
pub fn codex_service_tier(codex_home: &Path) -> CodexServiceTier {
    let file = codex_home.join("config.toml");
    let text = match std::fs::read_to_string(&file) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return CodexServiceTier::Standard,
        Err(_) => return CodexServiceTier::Unreadable { file },
    };
    match service_tier_in(&text) {
        Ok(None) => CodexServiceTier::Standard,
        Ok(Some(tier)) => CodexServiceTier::Set { tier, file },
        Err(()) => CodexServiceTier::Unreadable { file },
    }
}

/// [`codex_service_tier`] in the user's Codex home (the standard tier when
/// there is none).
pub fn user_codex_service_tier() -> CodexServiceTier {
    crate::codex_trust::codex_home().map_or(CodexServiceTier::Standard, |h| codex_service_tier(&h))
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

    #[test]
    fn the_tier_comes_from_the_top_level_or_the_selected_profile() {
        assert_eq!(service_tier_in(""), Ok(None));
        assert_eq!(service_tier_in("model = \"gpt-5.5\"\n"), Ok(None), "no key: standard");
        assert_eq!(service_tier_in("service_tier = \"fast\"\n"), Ok(Some("fast".into())));
        assert_eq!(service_tier_in("service_tier = \"flex\"\n"), Ok(Some("flex".into())));
        assert_eq!(service_tier_in("service_tier = \"standard\"\n"), Ok(None));
        assert_eq!(service_tier_in("service_tier = \"default\"\n"), Ok(None));
        // The profile `profile` selects wins over the top level.
        let both = "service_tier = \"fast\"\nprofile = \"calm\"\n[profiles.calm]\nservice_tier = \"standard\"\n";
        assert_eq!(service_tier_in(both), Ok(None));
        let profile_only = "profile = \"quick\"\n[profiles.quick]\nservice_tier = \"fast\"\n";
        assert_eq!(service_tier_in(profile_only), Ok(Some("fast".into())));
        // A profile that sets no tier keeps the top level's; one not selected doesn't count.
        let unset = "service_tier = \"fast\"\nprofile = \"bare\"\n[profiles.bare]\nmodel = \"gpt-5.5\"\n";
        assert_eq!(service_tier_in(unset), Ok(Some("fast".into())));
        let unselected = "[profiles.quick]\nservice_tier = \"fast\"\n";
        assert_eq!(service_tier_in(unselected), Ok(None));
    }

    #[test]
    fn a_malformed_config_is_unknown_never_standard() {
        assert_eq!(service_tier_in("service_tier = \"fast"), Err(()));
        assert_eq!(service_tier_in("[profiles\nbroken"), Err(()));
        assert_eq!(service_tier_in("service_tier = 3\n"), Err(()));
        assert_eq!(service_tier_in("service_tier = \"\"\n"), Err(()));
        assert_eq!(service_tier_in("profile = 1\n"), Err(()));
        assert_eq!(service_tier_in("profile = \"p\"\n[profiles.p]\nservice_tier = true\n"), Err(()));
    }

    #[test]
    fn the_file_decides_standard_set_or_unreadable() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let file = home.join("config.toml");
        assert_eq!(codex_service_tier(home), CodexServiceTier::Standard, "missing file: standard");
        assert_eq!(codex_service_tier(home).recorded(), None);

        std::fs::write(&file, "model = \"gpt-5.5\"\n").unwrap();
        assert_eq!(codex_service_tier(home), CodexServiceTier::Standard);
        assert_eq!(tier_note(&codex_service_tier(home)), None);

        std::fs::write(&file, "service_tier = \"fast\"\n").unwrap();
        let fast = codex_service_tier(home);
        assert_eq!(fast, CodexServiceTier::Set { tier: "fast".into(), file: file.clone() });
        assert_eq!(fast.recorded().as_deref(), Some("fast"));
        let note = tier_note(&fast).unwrap();
        assert!(note.contains("`fast` service tier") && note.contains("config.toml") && note.contains("unpriced"), "{note}");

        std::fs::write(&file, "service_tier = [").unwrap();
        let broken = codex_service_tier(home);
        assert_eq!(broken, CodexServiceTier::Unreadable { file: file.clone() });
        assert_eq!(broken.recorded().as_deref(), Some(crate::token_engine::SERVICE_TIER_UNREADABLE));
        assert!(tier_note(&broken).unwrap().contains("couldn't read"));
    }
}
