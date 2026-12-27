//! Git as the app runs it for itself: to read a repository, to snapshot a
//! worktree, and for a click that stages, unstages or discards a change.
//! The app needs Git's own work from those and nothing around it, so each is
//! set up here, the same way; a test finds one that isn't.
//!
//! What the person asks for by its name (a commit, a push, a pull) runs in
//! their login shell, as in a terminal, and has no place here.

use std::path::Path;
use std::process::Command;

/// Git in `dir`, to read a repository or to work on an index of the app's
/// own: with no hook, file monitor, pager or signature check.
///
/// The repository's clean and smudge filters stay: they decide what Git
/// stores for a file and what it writes back (Git LFS keeps a pointer in the
/// tree), so a snapshot or a stage without them would store something else,
/// and one marked `required` would fail it. So do the settings for its
/// remotes, from which a partial clone fetches an object it lacks.
pub(crate) fn own_git(dir: impl AsRef<Path>) -> Command {
    git(dir.as_ref(), false, false)
}

/// [`own_git`] for a command that reads or writes the repository's own index
/// (a status, a stage). Git's built-in monitor (`core.fsmonitor=true`)
/// stays, so a large worktree is as fast as in a terminal; with any other, a
/// status leaves the index as it is, with what that monitor keeps in it.
pub(crate) fn on_index(dir: impl AsRef<Path>) -> Command {
    git(dir.as_ref(), true, false)
}

/// [`on_index`] for a command that moves a branch (a reset, a merge): the
/// person's hooks run as in a terminal, where the tools that follow their
/// branches listen.
pub(crate) fn moves_branch(dir: impl AsRef<Path>) -> Command {
    git(dir.as_ref(), true, true)
}

fn git(dir: &Path, index: bool, hooks: bool) -> Command {
    let config = git2::Repository::discover(dir).and_then(|r| r.config()).or_else(|_| git2::Config::open_default());
    let config = config.and_then(|mut c| c.snapshot()).ok();
    let monitor = config.as_ref().map_or(Monitor::None, |c| monitor(c, dir));
    let mut git = Command::new("git");
    git.current_dir(dir).args(["--no-pager", "-c", "log.showSignature=false"]);
    git.args(["-c", if index && monitor == Monitor::BuiltIn { "core.fsmonitor=true" } else { "core.fsmonitor=false" }]);
    if index && monitor == Monitor::Other {
        git.env("GIT_OPTIONAL_LOCKS", "0");
    }
    if !hooks {
        git.args(["-c", "core.hooksPath=/dev/null"]);
        let off: Vec<(String, &str)> = config.iter().flat_map(configured_hooks).collect();
        if !off.is_empty() {
            let off: Vec<(&str, &str)> = off.iter().map(|(key, value)| (key.as_str(), *value)).collect();
            git.envs(crate::talk_shell::git_config_after(std::env::var("GIT_CONFIG_COUNT").ok().as_deref(), &off));
        }
    }
    git
}

/// What `core.fsmonitor` names.
#[derive(Debug, PartialEq, Eq)]
enum Monitor {
    None,
    /// Git's own daemon.
    BuiltIn,
    /// A program, or the daemon in a repository with submodules, where the
    /// setting would start one in each.
    Other,
}

fn monitor(config: &git2::Config, dir: &Path) -> Monitor {
    match (config.get_entry("core.fsmonitor"), config.get_bool("core.fsmonitor")) {
        (Err(_), _) | (_, Ok(false)) => Monitor::None,
        (_, Ok(true)) if !dir.join(".gitmodules").exists() => Monitor::BuiltIn,
        _ => Monitor::Other,
    }
}

/// The settings that turn off each hook the configuration defines
/// (`hook.<name>.command`, Git 2.54): the hooks folder isn't all there is,
/// and no one setting covers them. A Git that wouldn't know `enabled` is
/// given a command that does nothing.
fn configured_hooks(config: &git2::Config) -> Vec<(String, &'static str)> {
    let mut off = Vec::new();
    let _ = config.entries(Some(r"^hook\..+\.command$")).and_then(|found| {
        found.for_each(|entry| {
            if let Some(hook) = entry.name().ok().and_then(|name| name.strip_suffix(".command")) {
                off.extend([(format!("{hook}.enabled"), "false"), (format!("{hook}.command"), "true")]);
            }
        })
    });
    off
}

#[cfg(test)]
mod tests;
