//! Where credentials live on a Mac, as one list (#1318): Talk's reach check
//! (`talk_guard::Reach`) asks before a tool call reaches one, and the
//! first-build boundary (`orchestrator::sandbox::Confinement::FirstBuild`)
//! denies reading any of them. Octopush's own projects folder in
//! `~/.octopush` is not one of them ([`HOME_OPEN_INSIDE`], #1830).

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
    // Where package and build tools keep registry credentials in plain
    // files (#1318's audit of the first-build toolchain folders).
    (".local/share/uv/credentials", "uv registry credentials"),
    (".local/share/python_keyring", "a Python keyring file"),
    (".config/pypoetry/auth.toml", "Poetry credentials"),
    ("Library/Application Support/pypoetry/auth.toml", "Poetry credentials"),
    (".pip/pip.conf", "pip index credentials"), (".config/pip/pip.conf", "pip index credentials"),
    ("Library/Application Support/pip/pip.conf", "pip index credentials"),
    (".gradle/gradle.properties", "Gradle credentials"),
    (".m2/settings.xml", "Maven credentials"), (".m2/settings-security.xml", "Maven's master password"),
    (".gem/credentials", "RubyGems API keys"),
    (".yarnrc", "Yarn registry tokens"), (".yarnrc.yml", "Yarn registry tokens"),
    (".config/pnpm/rc", "pnpm registry tokens"), ("Library/Preferences/pnpm/rc", "pnpm registry tokens"),
    (".bunfig.toml", "Bun registry tokens"), (".config/.bunfig.toml", "Bun registry tokens"),
    (".config/go/env", "Go settings, which can hold proxy credentials"),
    ("Library/Application Support/go/env", "Go settings, which can hold proxy credentials"),
];

/// The folders inside a [`HOME_SECRETS`] place that hold ordinary work, not
/// credentials (#1830): `~/.octopush/projects`, where new and cloned projects
/// go by default, their missions' worktrees beside them in
/// `.octopus-worktrees`. Everything else in `~/.octopush` (settings, keys,
/// providers, the database and its WAL/SHM files, logs, the stage and helper
/// folders, and whatever Octopush keeps there later) stays closed. Only a real
/// folder by that name counts, never where a link by that name leads, and a
/// path that leaves it (a `..`, a link to `~/.octopush/settings.json`) is
/// judged where it lands. Matched without case.
pub const HOME_OPEN_INSIDE: &[&str] = &[".octopush/projects"];

/// The names of the files package and build tools keep registry and index
/// credentials in (#1318): closed to a first-build stage wherever they sit
/// inside a toolchain folder it may read (`sandbox::TOOLCHAIN_DIRS`), such
/// as the global `etc/npmrc` of a Node.js version a version manager
/// installed, a Python version's `pip.conf` or a Maven install's
/// `conf/settings.xml`.
pub const CREDENTIAL_FILE_NAMES: &[&str] = &[
    "credentials",
    "credentials.toml",
    "credentials.json",
    "auth.json",
    "auth.toml",
    ".npmrc",
    "npmrc",
    ".yarnrc",
    ".yarnrc.yml",
    "bunfig.toml",
    ".bunfig.toml",
    ".netrc",
    ".pypirc",
    "pip.conf",
    "pip.ini",
    ".git-credentials",
    "gemrc",
    ".gemrc",
    "settings.xml",
    "settings-security.xml",
    "gradle.properties",
];

/// The same, outside home.
pub const SYSTEM_SECRETS: &[(&str, &str)] = &[("/Library/Keychains", "keychains")];
