//! Where credentials live on a Mac, as one list (#1318): Talk's reach check
//! (`talk_guard::Reach`) asks before a tool call reaches one, and the
//! first-build boundary (`orchestrator::sandbox::Confinement::FirstBuild`)
//! denies reading any of them. The folders in `~/.octopush` where Octopush
//! puts projects are not among them ([`HOME_OPEN`], #1830, #1948).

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

/// The Sketchbook, under home (#1948): the one project every sketch shared
/// before each got its own folder in `~/Octopush` (#1950). It stays where it
/// is. The one place its path is written: `commands::sketchbook_path` names
/// it from here.
pub const SKETCHBOOK: &str = ".octopush/sketchbook";

/// A folder inside a [`HOME_SECRETS`] place that holds ordinary work.
#[derive(Debug, Clone, Copy)]
pub struct OpenPlace {
    /// Where it is, under home.
    pub rel: &'static str,
    /// It is one project itself (the Sketchbook), so the folder is work too.
    /// Otherwise it holds many, and only what sits inside it is: a boundary
    /// that opens one project never opens the folder around them all. The
    /// sandbox's rule: for Talk, a folder of projects is an ordinary place
    /// outside the workspace, so it asks first.
    pub whole: bool,
}

/// The folders inside a [`HOME_SECRETS`] place that hold ordinary work, not
/// credentials: every folder in `~/.octopush` where Octopush puts a
/// workspace. `projects`, where new and cloned projects go by default, their
/// missions' worktrees beside them in `projects/.octopus-worktrees` (#1830);
/// the Sketchbook, and `.octopus-worktrees`, where its missions' worktrees
/// go: beside it, as every project's do (`workspace::worktrees_dir`, #1948).
/// Everything else in `~/.octopush` (settings, keys, providers, the database
/// and its WAL/SHM files, logs, the stage and helper folders, and whatever
/// Octopush keeps there later) stays closed. Only a real folder by that name
/// counts, never where a link by that name leads nor a name that only starts
/// like it (`sketchbook-old`), and a path that leaves it (a `..`, a link to
/// `~/.octopush/settings.json`) is judged where it lands. Talk matches them
/// without case, the sandbox as spelled.
pub const HOME_OPEN: &[OpenPlace] = &[
    OpenPlace { rel: ".octopush/projects", whole: false },
    OpenPlace { rel: SKETCHBOOK, whole: true },
    OpenPlace { rel: ".octopush/.octopus-worktrees", whole: false },
];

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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::talk_guard::{Reach, ToolCard};
    use std::path::{Path, PathBuf};

    const CLOSED: &str = "~/.octopush holds Octopush's settings and API keys";

    /// A home whose `~/.octopush` holds what Octopush keeps there, the
    /// Sketchbook, one of its missions' worktrees and a project.
    fn home() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(dir.path()).unwrap().join("home");
        fill(&home.join(".octopush"));
        (dir, home)
    }

    fn fill(data: &Path) {
        let mission = crate::workspace::worktrees_dir(&data.join("sketchbook")).join("idea-1a2b3c4d");
        for ws in [data.join("sketchbook"), mission, data.join("projects/app")] {
            std::fs::create_dir_all(ws.join("src")).unwrap();
            std::fs::write(ws.join("notes.md"), "n").unwrap();
        }
        std::fs::create_dir_all(data.join("logs")).unwrap();
        for f in ["settings.json", "providers.json", "secret-guard.key", "octopush.db", "octopush.db-wal", "octopush.db-shm", "logs/app.log"] {
            std::fs::write(data.join(f), "s").unwrap();
        }
    }

    fn file(reach: &Reach, tool: &str, path: impl AsRef<Path>) -> Option<ToolCard> {
        reach.outside_card(None, tool, &serde_json::json!({"path": path.as_ref().to_string_lossy(), "content": "c"}), false, &[])
    }

    /// The card a command gets, the director's and a sub-agent's alike.
    fn run(reach: &Reach, command: &str) -> Option<ToolCard> {
        let card = reach.command_card(None, command, None, &[]);
        let agent = reach.command_card(Some("helper"), command, None, &[]);
        assert_eq!(card.as_ref().map(|c| c.sensitive), agent.map(|c| c.sensitive), "a sub-agent's `{command}`");
        card
    }

    fn closed(card: Option<ToolCard>, what: &str) {
        let card = card.unwrap_or_else(|| panic!("{what} asks"));
        assert!(card.sensitive && card.grant.is_none() && card.reason.ends_with(CLOSED), "{what}: {}", card.reason);
    }

    #[test]
    fn every_folder_in_octopush_that_gets_a_workspace_is_ordinary_work() {
        let (_d, home) = home();
        let real_home = dirs::home_dir().unwrap();
        // Where the app says the Sketchbook is, and a project in the folder
        // new and cloned ones go to (`workspacePlaces.lint.test.ts` holds
        // that folder to this list); beside each, its missions' worktrees.
        let sketchbook = PathBuf::from(crate::commands::sketchbook_path());
        let projects = [home.join(sketchbook.strip_prefix(&real_home).unwrap()), home.join(".octopush/projects/app")];
        for project in projects {
            let mission = crate::workspace::worktrees_dir(&project).join("idea-1a2b3c4d");
            assert!(mission.starts_with(home.join(".octopush")));
            for ws in [project, mission] {
                std::fs::create_dir_all(&ws).unwrap();
                std::fs::write(ws.join("notes.md"), "n").unwrap();
                let shown = ws.display().to_string();
                let reach = Reach::new(&ws, None, Some(&home));
                for command in [format!("cd '{shown}' && npm test"), format!("cat '{shown}/notes.md'"), "git status".to_string()] {
                    assert_eq!(run(&reach, &command), None, "{command}");
                }
                assert_eq!(file(&reach, "read_file", ws.join("notes.md")), None, "{shown}");
                assert_eq!(file(&reach, "write_file", ws.join("new.md")), None, "{shown}");
                let problem = crate::orchestrator::sandbox::first_build_grant_problem(&shown, &home.to_string_lossy(), false);
                assert_eq!(problem, None, "a first build in {shown}");
            }
        }
        // No other path in ~/.octopush is written by hand where commands
        // make projects: a new place gets a constant and a line above.
        assert!(!include_str!("commands.rs").contains("\"~/.octopush/"), "take the path from secret_places");
    }

    #[test]
    fn the_sketchbook_is_a_workspace_like_any_other() {
        let (_d, home) = home();
        let ws = home.join(SKETCHBOOK);
        let reach = Reach::new(&ws, None, Some(&home));
        let here = ws.display().to_string();
        for command in [
            format!("cd {here} && npm test"),
            format!("cd {here}; ls -la src"),
            "cd ~/.octopush/sketchbook && npm test".to_string(),
            format!("cd {here} && cat > src/plan.md <<'EOF'\n# Plan\n\nWrite it down.\nEOF"),
            "git status".to_string(),
            format!("git -C {here} log --oneline"),
            format!("cat {here}/notes.md"),
            "cp notes.md src/copy.md".to_string(),
            format!("mkdir -p {here}/docs && mv {here}/src/a.md {here}/docs/"),
            "grep -rn plan .".to_string(),
        ] {
            assert_eq!(run(&reach, &command), None, "{command}");
        }
        for (tool, path) in [("read_file", "notes.md"), ("write_file", "src/a.md"), ("edit_file", "notes.md"), ("list_files", "."), ("grep", ".")] {
            assert_eq!(file(&reach, tool, path), None, "{tool} {path}");
            assert_eq!(file(&reach, tool, ws.join(path)), None, "{tool} {path}, in full");
        }
        // From another workspace it is outside, not credentials, whatever
        // the case it is spelled in; so is one of its missions.
        let other = Reach::new(&home.join(".octopush/projects/app"), None, Some(&home));
        for path in [".octopush/sketchbook/notes.md", ".Octopush/SketchBook/notes.md", ".octopush/.octopus-worktrees/idea-1a2b3c4d/notes.md"] {
            let card = file(&other, "read_file", home.join(path)).unwrap_or_else(|| panic!("{path} asks"));
            assert!(!card.sensitive && card.reason == "reads a file outside the workspace", "{path}: {}", card.reason);
            assert!(run(&other, &format!("cat ~/{path}")).is_some_and(|c| !c.sensitive), "{path}");
        }
    }

    #[test]
    fn the_rest_of_octopush_stays_closed_to_the_sketchbook() {
        let (_d, home) = home();
        let data = home.join(".octopush");
        for ws in [home.join(SKETCHBOOK), data.join(".octopus-worktrees/idea-1a2b3c4d")] {
            let reach = Reach::new(&ws, None, Some(&home));
            for f in ["settings.json", "providers.json", "secret-guard.key", "octopush.db", "octopush.db-wal", "octopush.db-shm", "logs/app.log"] {
                closed(file(&reach, "read_file", data.join(f)), f);
                closed(file(&reach, "write_file", data.join(f)), f);
                closed(run(&reach, &format!("cat ~/.octopush/{f}")), f);
            }
            // A name that only starts like an open one, there or not.
            for dir in ["sketchbook-old", "sketchbookx", ".octopus-worktrees-old", "sketchbook.bak"] {
                closed(file(&reach, "write_file", data.join(dir).join("a.txt")), dir);
                std::fs::create_dir_all(data.join(dir)).unwrap();
                closed(run(&reach, &format!("cat ~/.octopush/{dir}/a.txt")), dir);
                closed(run(&reach, &format!("cd ~/.octopush/{dir} && ls")), dir);
            }
            closed(run(&reach, "ls ~/.octopush"), "the folder itself");
            closed(run(&reach, "cd ~/.octopush && cat settings.json"), "from the folder itself");
        }
        // Out of the Sketchbook with `..`.
        let reach = Reach::new(&home.join(SKETCHBOOK), None, Some(&home));
        closed(file(&reach, "read_file", "../settings.json"), "a file tool's ..");
        closed(run(&reach, "cat ../settings.json"), "a command's ..");
        closed(run(&reach, "cat ~/.octopush/sketchbook/../secret-guard.key"), "a .. in the middle");
        closed(run(&reach, "cd .. && cat providers.json"), "cd ..");
    }

    #[cfg(unix)]
    #[test]
    fn a_link_opens_nothing_in_octopush() {
        use std::os::unix::fs::symlink;
        // A link in the Sketchbook is judged where it lands.
        let (_d, first) = home();
        let (data, ws) = (first.join(".octopush"), first.join(SKETCHBOOK));
        symlink(data.join("settings.json"), ws.join("cfg.json")).unwrap();
        symlink(&data, ws.join("data")).unwrap();
        let reach = Reach::new(&ws, None, Some(&first));
        for path in ["cfg.json", "data/providers.json"] {
            closed(file(&reach, "read_file", path), path);
            closed(run(&reach, &format!("cat {path}")), path);
        }
        // A `sketchbook` or `.octopus-worktrees` that is itself a link opens
        // nothing where it leads.
        for name in ["sketchbook", ".octopus-worktrees"] {
            let (_d, home) = home();
            let data = home.join(".octopush");
            std::fs::rename(data.join(name), home.join("moved")).unwrap();
            symlink(&data, data.join(name)).unwrap();
            let reach = Reach::new(&data.join("projects/app"), None, Some(&home));
            closed(file(&reach, "read_file", data.join(name).join("settings.json")), name);
            closed(run(&reach, &format!("cat ~/.octopush/{name}/settings.json")), name);
        }
        // Through a linked `~/.octopush` it is work, as `projects` is, and
        // the rest stays closed.
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        let (home, real) = (root.join("home"), root.join("disk/octopush"));
        fill(&real);
        std::fs::create_dir_all(&home).unwrap();
        symlink(&real, home.join(".octopush")).unwrap();
        for ws in [home.join(SKETCHBOOK), real.join("sketchbook"), home.join(".octopush/projects/app")] {
            let reach = Reach::new(&ws, None, Some(&home));
            assert_eq!(run(&reach, &format!("cd {} && cat notes.md", ws.display())), None, "{}", ws.display());
            assert_eq!(file(&reach, "write_file", ws.join("a.md")), None);
            closed(run(&reach, "cat ~/.octopush/settings.json"), "as named");
            closed(run(&reach, &format!("cat {}", real.join("settings.json").display())), "where it is");
        }
    }
}
