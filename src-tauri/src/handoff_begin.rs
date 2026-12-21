//! Begin on arrival (epic #1831): the one line a handed-off story's terminal
//! runs to start Claude Code, and the name its session gets.
//!
//! Slice 1 (#1833) pins both before anything is built on them: the contract
//! tests in `claude_code_contract.rs` run this line in real shells against a
//! stand-in `claude`, and the verification script
//! (`tests/begin-on-arrival/verify.py`) runs the very same text against the
//! real Claude Code on a Mac. Slice 2 builds the runner and the terminal the
//! backend starts around it. Design:
//! `docs/superpowers/specs/2026-12-21-begin-on-arrival.md` §6.
//!
//! The line is fixed text, chosen per shell family and never built from the
//! hand-off: the message arrives through a `0600` file it reads once and
//! removes, the name through a variable, and both become exactly one argument
//! each. `command claude` skips an alias or a function named `claude` in the
//! person's rc file; `set +a` keeps an rc file's `allexport` from exporting
//! the brief to Claude Code and everything it runs.

use std::path::Path;

use serde_json::{json, Value};

/// The path of the first message's file. Read once and removed by the line.
pub const BEGIN_FILE_ENV: &str = "OCTOPUSH_BEGIN_FILE";
/// The session's name, already shaped by [`session_name`].
pub const BEGIN_NAME_ENV: &str = "OCTOPUSH_BEGIN_NAME";
/// Set for the session the line starts, so a begun session never begins
/// another (§4.1, rule 3).
pub const BEGUN_ENV: &str = "OCTOPUSH_BEGUN";

/// Which of §6.4's argument forms Octopush uses: 1 is the message first and
/// `--remote-control` last, without a value. The recorded observations of
/// every Claude Code version must show this form working.
pub const BEGIN_FORM: u8 = 1;

/// The flags a begun session must never carry, whatever an rc file says.
pub const FORBIDDEN_FLAGS: [&str; 4] = [
    "--dangerously-skip-permissions",
    "--allow-dangerously-skip-permissions",
    "--allowedTools",
    "--settings",
];

/// The markers `octopush-mcp` reads to tell a brief stored from inside
/// Octopush (§4.1, rule 2).
pub const MARKER_ENVS: [&str; 2] = ["OCTOPUSH_TERMINAL_ID", "OCTOPUSH_AGENT"];
/// `octopush-mcp --report-markers <file>`: write which markers the server saw
/// when it started, then serve as usual. Slice 1 uses it to observe whether
/// Claude Code passes its environment on to a stdio server it starts.
pub const REPORT_MARKERS_FLAG: &str = "--report-markers";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShellFamily {
    /// zsh, bash, sh, dash, ksh.
    Posix,
    Fish,
}

/// The family of a login shell (`$SHELL`), or `None` for one the line isn't
/// written for (the `shell` reason of §5.2).
pub fn shell_family(shell: &str) -> Option<ShellFamily> {
    match shell.rsplit('/').next().unwrap_or(shell) {
        "zsh" | "bash" | "sh" | "dash" | "ksh" => Some(ShellFamily::Posix),
        "fish" => Some(ShellFamily::Fish),
        _ => None,
    }
}

/// The line the person's own shell runs (`"$SHELL" -l -i -c "<line>"`).
/// Without Remote Control it is the same line without the last flag.
pub fn begin_line(family: ShellFamily, remote_control: bool) -> String {
    let start = match family {
        ShellFamily::Posix => concat!(
            r#"set +a; m=$(cat "$OCTOPUSH_BEGIN_FILE"); rm -f "$OCTOPUSH_BEGIN_FILE"; "#,
            r#"n=$OCTOPUSH_BEGIN_NAME; unset OCTOPUSH_BEGIN_FILE OCTOPUSH_BEGIN_NAME; export OCTOPUSH_BEGUN=1; "#,
            r#"command claude "$m" --name="$n" --permission-mode default"#,
        ),
        ShellFamily::Fish => concat!(
            r#"set -l m (cat "$OCTOPUSH_BEGIN_FILE" | string collect); rm -f "$OCTOPUSH_BEGIN_FILE"; "#,
            r#"set -l n $OCTOPUSH_BEGIN_NAME; set -e OCTOPUSH_BEGIN_FILE; set -e OCTOPUSH_BEGIN_NAME; set -gx OCTOPUSH_BEGUN 1; "#,
            r#"command claude "$m" --name="$n" --permission-mode default"#,
        ),
    };
    if remote_control {
        format!("{start} --remote-control")
    } else {
        start.to_string()
    }
}

/// The arguments `claude` receives from [`begin_line`], given the message
/// file's text and the name: the message as one argument (its trailing line
/// breaks dropped, as both shell families do), the name attached to its flag,
/// the asking mode, and Remote Control asked for last, without a value.
pub fn begin_args(message_file: &str, name: &str, remote_control: bool) -> Vec<String> {
    let mut args = vec![
        message_file.trim_end_matches('\n').to_string(),
        format!("--name={name}"),
        "--permission-mode".to_string(),
        "default".to_string(),
    ];
    if remote_control {
        args.push("--remote-control".to_string());
    }
    args
}

/// The session's name (§6.5): the workspace's name when it has the fixed
/// shape `^[a-z0-9][a-z0-9-]{0,62}$`, otherwise `octopush-<id8>` from the
/// workspace's id. It is the rail's mission, the Run tab's label and the
/// title in the Claude app, and it can never read as an option.
pub fn session_name(workspace_name: &str, workspace_id: &str) -> String {
    let fits = |s: &str| {
        let mut chars = s.chars();
        s.len() <= 63
            && chars.next().is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
            && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
    };
    if fits(workspace_name) {
        return workspace_name.to_string();
    }
    let id8: String = workspace_id
        .chars()
        .map(|c| c.to_ascii_lowercase())
        .filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        .take(8)
        .collect();
    if id8.is_empty() {
        "octopush".to_string()
    } else {
        format!("octopush-{id8}")
    }
}

/// Which markers a process sees: a yes or no for each, never their values
/// (a terminal's id is not the observation's business).
pub fn marker_report(var: impl Fn(&str) -> Option<String>) -> Value {
    let mut report = serde_json::Map::new();
    for key in MARKER_ENVS {
        report.insert(key.to_string(), json!(var(key).is_some()));
    }
    Value::Object(report)
}

/// `octopush-mcp --report-markers <file>`: the report for this process,
/// written to the file the server's command line names. Best effort: a
/// report that can't be written is simply missing, which the script records.
pub fn write_marker_report(path: &Path) {
    let report = marker_report(|k| std::env::var_os(k).map(|v| v.to_string_lossy().into_owned()));
    let _ = std::fs::write(path, format!("{report}\n"));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shell_families() {
        for s in ["/bin/zsh", "/bin/bash", "/bin/sh", "dash", "/usr/bin/ksh"] {
            assert_eq!(shell_family(s), Some(ShellFamily::Posix), "{s}");
        }
        assert_eq!(shell_family("/opt/homebrew/bin/fish"), Some(ShellFamily::Fish));
        assert_eq!(shell_family("/usr/local/bin/xonsh"), None);
        assert_eq!(shell_family("/bin/zsh-wrapper"), None);
    }

    #[test]
    fn a_name_of_the_fixed_shape_is_kept() {
        assert_eq!(session_name("fix-header-on-narrow-screens", "id"), "fix-header-on-narrow-screens");
        assert_eq!(session_name("a", "id"), "a");
        assert_eq!(session_name(&"a".repeat(63), "id"), "a".repeat(63));
    }

    #[test]
    fn any_other_name_becomes_the_workspace_id() {
        let id = "3F2a9c1D-77e0-4000-8000-000000000001";
        let too_long = "a".repeat(64);
        for name in ["--help", "-p", "--dangerously-skip-permissions", "Fix header", "feat/x", "", "-x", too_long.as_str(), "naïve"] {
            assert_eq!(session_name(name, id), "octopush-3f2a9c1d", "{name:?}");
        }
        assert_eq!(session_name("--help", "--"), "octopush");
    }

    #[test]
    fn the_line_starts_claude_through_command_in_the_asking_mode() {
        for family in [ShellFamily::Posix, ShellFamily::Fish] {
            for rc in [true, false] {
                let line = begin_line(family, rc);
                assert!(line.contains("command claude \"$m\" --name=\"$n\" --permission-mode default"), "{line}");
                assert_eq!(line.ends_with(" --remote-control"), rc, "{line}");
                assert!(line.contains(BEGIN_FILE_ENV) && line.contains(BEGIN_NAME_ENV) && line.contains(BEGUN_ENV));
                for flag in FORBIDDEN_FLAGS {
                    assert!(!line.contains(flag), "{flag} in {line}");
                }
            }
        }
    }

    #[test]
    fn begin_args_match_form_one() {
        assert_eq!(
            begin_args("brief\n\n", "fix-header", true),
            ["brief", "--name=fix-header", "--permission-mode", "default", "--remote-control"]
        );
        assert_eq!(begin_args("a\nb", "n", false), ["a\nb", "--name=n", "--permission-mode", "default"]);
    }

    #[test]
    fn the_marker_report_says_yes_or_no_never_the_value() {
        let report = marker_report(|k| (k == "OCTOPUSH_TERMINAL_ID").then(|| "term-secret-id".to_string()));
        assert_eq!(report, json!({ "OCTOPUSH_TERMINAL_ID": true, "OCTOPUSH_AGENT": false }));
        assert!(!report.to_string().contains("term-secret-id"));
    }
}
