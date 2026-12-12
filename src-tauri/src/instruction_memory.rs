//! Talk's "Remember this" (#1164): one rule, drafted from an exchange and
//! edited by the user, appended to the workspace's `CLAUDE.local.md` (this
//! worktree only) or `CLAUDE.md` (the project), under
//! `## Remembered in Talk`. Talk reads both files on every turn
//! ([`crate::project_instructions`]), so the rule applies from the next one.
//!
//! - **Only those two files, at the worktree's root.** A path that is a
//!   symlink, or a directory, is refused, so a write never lands outside the
//!   worktree.
//! - **Never a git-ignored file, but `CLAUDE.local.md`.** That file is
//!   meant to stay out of the repository; `CLAUDE.md` that git ignores would
//!   be a rule nobody else gets, so it is refused with the reason.
//! - **Undo.** [`append`] answers the file's previous content (none when it
//!   created the file) and what it wrote; [`undo`] puts the previous content
//!   back, or removes the file it created, only while the file still holds
//!   exactly what was written.

use crate::error::{AppError, AppResult};
use std::path::{Path, PathBuf};
use std::process::Command;

/// The heading every remembered rule sits under.
pub const HEADING: &str = "## Remembered in Talk";

/// Ledger origin of the call that drafts a rule.
pub const MEMORY_ORIGIN: &str = "memory";

/// The longest rule kept, in characters: a rule is one line.
pub const MAX_RULE_CHARS: usize = 500;

/// An instruction file larger than this isn't edited (the chain skips a file
/// over 4 MiB too).
const MAX_FILE_BYTES: u64 = 4 * 1024 * 1024;

/// Where a rule goes.
#[derive(serde::Deserialize, serde::Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum InstructionTarget {
    /// `CLAUDE.local.md`: this workspace's worktree only.
    Local,
    /// `CLAUDE.md`: the project, committed with it.
    Project,
}

impl InstructionTarget {
    pub fn file_name(self) -> &'static str {
        match self {
            InstructionTarget::Local => "CLAUDE.local.md",
            InstructionTarget::Project => "CLAUDE.md",
        }
    }
}

/// What [`append`] answers: the file written, its content before (`None`
/// when the write created it) and after, for Undo.
#[derive(serde::Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AppendedInstruction {
    pub path: String,
    pub previous: Option<String>,
    pub written: String,
}

/// `text` as one rule line: whitespace collapsed to single spaces, a leading
/// list marker dropped, capped at [`MAX_RULE_CHARS`]. `None` when nothing is
/// left.
pub fn rule_line(text: &str) -> Option<String> {
    let one = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let one = ["- ", "* ", "• "].iter().find_map(|m| one.strip_prefix(m)).unwrap_or(one.as_str()).trim();
    if one.is_empty() || one == "-" || one == "*" || one == "•" {
        return None;
    }
    Some(one.chars().take(MAX_RULE_CHARS).collect::<String>().trim_end().to_string())
}

/// Whether `line` is a heading of level 1 or 2, which ends the section.
fn ends_section(line: &str) -> bool {
    line.starts_with("# ") || line.starts_with("## ")
}

/// `existing` with `- rule` added at the end of the `## Remembered in Talk`
/// section, which is created at the end of the file when it has none.
pub fn with_rule(existing: Option<&str>, rule: &str) -> String {
    let item = format!("- {rule}");
    let existing = existing.unwrap_or("");
    if existing.trim().is_empty() {
        return format!("{HEADING}\n\n{item}\n");
    }
    let lines: Vec<&str> = existing.lines().collect();
    let Some(head) = lines.iter().position(|l| l.trim_end() == HEADING) else {
        return format!("{}\n\n{HEADING}\n\n{item}\n", existing.trim_end());
    };
    // The section runs to the next heading of its level or above; the rule
    // goes after its last non-blank line.
    let end = lines[head + 1..].iter().position(|l| ends_section(l)).map(|i| head + 1 + i).unwrap_or(lines.len());
    let last = (head..end).rev().find(|&i| !lines[i].trim().is_empty()).unwrap_or(head);
    let mut out: Vec<String> = lines[..=last].iter().map(|l| l.to_string()).collect();
    if last == head {
        out.push(String::new());
    }
    out.push(item);
    out.extend(lines[last + 1..].iter().map(|l| l.to_string()));
    let mut text = out.join("\n");
    text.push('\n');
    text
}

/// Whether git ignores `name` in `dir`. Anything but a clear "yes" (git
/// missing, not a repo) reads as not ignored.
fn git_ignores(dir: &Path, name: &str) -> bool {
    Command::new("git")
        .args(["check-ignore", "-q", "--", name])
        .current_dir(dir)
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// The target's path in `worktree`, after the checks: the worktree is a
/// directory, the file is not a symlink or a directory, and `CLAUDE.md` is
/// not git-ignored.
fn target_path(worktree: &Path, target: InstructionTarget) -> AppResult<PathBuf> {
    let root = std::fs::canonicalize(worktree)
        .map_err(|_| AppError::Other("The workspace's folder can't be found.".into()))?;
    if !root.is_dir() {
        return Err(AppError::Other("The workspace's folder can't be found.".into()));
    }
    let name = target.file_name();
    let path = root.join(name);
    if let Ok(meta) = std::fs::symlink_metadata(&path) {
        if meta.file_type().is_symlink() {
            return Err(AppError::Other(format!("{name} is a link here, so nothing was written to it.")));
        }
        if !meta.is_file() {
            return Err(AppError::Other(format!("{name} is not a file here, so nothing was written.")));
        }
        if meta.len() > MAX_FILE_BYTES {
            return Err(AppError::Other(format!("{name} is over 4 MiB, so nothing was written to it.")));
        }
    }
    if target != InstructionTarget::Local && git_ignores(&root, name) {
        return Err(AppError::Other(format!(
            "Git ignores {name} in this workspace, so a rule there would stay on this Mac. Choose This workspace only instead."
        )));
    }
    Ok(path)
}

fn read_existing(path: &Path) -> AppResult<Option<String>> {
    match std::fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

/// Append `text` as a rule to the target file in `worktree`, creating the
/// file when needed.
pub fn append(worktree: &Path, target: InstructionTarget, text: &str) -> AppResult<AppendedInstruction> {
    let rule = rule_line(text).ok_or_else(|| AppError::Other("The rule is empty.".into()))?;
    let path = target_path(worktree, target)?;
    let previous = read_existing(&path)?;
    let written = with_rule(previous.as_deref(), &rule);
    std::fs::write(&path, &written)?;
    Ok(AppendedInstruction { path: path.display().to_string(), previous, written })
}

/// Undo an [`append`]: put `previous` back, or remove the file when the
/// append created it. Refused when the file no longer holds `written`, so an
/// edit made since is never lost.
pub fn undo(worktree: &Path, target: InstructionTarget, previous: Option<&str>, written: &str) -> AppResult<()> {
    let root = std::fs::canonicalize(worktree)
        .map_err(|_| AppError::Other("The workspace's folder can't be found.".into()))?;
    let name = target.file_name();
    let path = root.join(name);
    if std::fs::symlink_metadata(&path).map(|m| m.file_type().is_symlink()).unwrap_or(false) {
        return Err(AppError::Other(format!("{name} is a link here, so it was left alone.")));
    }
    if read_existing(&path)?.as_deref() != Some(written) {
        return Err(AppError::Other(format!("{name} changed since the rule was added, so it was left as it is.")));
    }
    match previous {
        Some(text) => std::fs::write(&path, text)?,
        None => std::fs::remove_file(&path)?,
    }
    Ok(())
}
