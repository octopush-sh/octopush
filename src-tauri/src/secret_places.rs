//! Where credentials live on a Mac, as one list (#1318): Talk's reach check
//! (`talk_guard::Reach`) asks before a tool call reaches one, and the
//! first-build boundary (`orchestrator::sandbox::Confinement::FirstBuild`)
//! denies reading any of them.

/// Well-known credentials locations under home, and what each holds. Matched
/// without case, since the volume is case-insensitive.
pub const HOME_SECRETS: &[(&str, &str)] = &[
    (".ssh", "SSH keys"), (".aws", "AWS credentials"), (".config/gh", "GitHub CLI tokens"),
    (".config/gcloud", "Google Cloud credentials"), (".azure", "Azure credentials"), (".kube", "Kubernetes credentials"),
    (".docker", "Docker registry logins"), (".gnupg", "GPG keys"), (".password-store", "a password store"),
    (".netrc", "saved logins"), (".git-credentials", "saved Git credentials"), (".npmrc", "npm tokens"),
    (".pypirc", "PyPI tokens"), (".cargo/credentials", "Cargo registry tokens"),
    (".cargo/credentials.toml", "Cargo registry tokens"), (".octopush", "Octopush's settings and API keys"),
    (".mcp-auth", "MCP server sign-ins"), (".claude", "Claude Code's settings and sign-in"),
    (".claude.json", "Claude Code's settings"), (".codex", "Codex's settings and sign-in"),
    (".vault-token", "a Vault token"), (".terraform.d", "Terraform credentials"),
    (".config/op", "1Password CLI settings"), ("Library/Keychains", "keychains"),
];

/// The same, outside home.
pub const SYSTEM_SECRETS: &[(&str, &str)] = &[("/Library/Keychains", "keychains")];
