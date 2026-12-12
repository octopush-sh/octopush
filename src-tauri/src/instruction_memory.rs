//! Talk's "Remember this" (#1164): one rule, drafted from an exchange and
//! edited by the user, appended to the workspace's `CLAUDE.local.md` (this
//! worktree only) or `CLAUDE.md` (the project), under
//! `## Remembered in Talk`. Talk reads both files on every turn
//! ([`crate::project_instructions`]), so the rule applies from the next one.
//!
//! - **Only those two files, at the worktree's root.** A path that is a
//!   symlink, or a directory, is refused, and the file is opened with
//!   `O_NOFOLLOW`, so a link swapped in after the check fails the open and
//!   a write never lands outside the worktree.
//! - **Never a git-ignored file, but `CLAUDE.local.md`.** That file is
//!   meant to stay out of the repository: when git doesn't ignore it yet, a
//!   line anchored at the workspace's folder (`/CLAUDE.local.md` at the
//!   repository's root, `/sub/CLAUDE.local.md` in a subfolder) is added to
//!   the repository's `info/exclude` (the common one, so a linked
//!   worktree's too) before the write, and a file git would still track is
//!   refused, the exclude file put back. `CLAUDE.md` that git ignores would be
//!   a rule nobody else gets, so it is refused with the reason.
//! - **Line endings kept.** A file that uses CRLF gets the rule with CRLF,
//!   and every other line stays byte for byte as it was.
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
    /// `CLAUDE.md`: the project's, in this worktree until it is committed.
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
/// section, which is created at the end of the file when it has none. The
/// file's line ending (CRLF when it has any) is kept, and the lines around
/// the rule are left byte for byte.
pub fn with_rule(existing: Option<&str>, rule: &str) -> String {
    let existing = existing.unwrap_or("");
    let eol = if existing.contains("\r\n") { "\r\n" } else { "\n" };
    let item = format!("- {rule}{eol}");
    if existing.trim().is_empty() {
        return format!("{HEADING}{eol}{eol}{item}");
    }
    // Each line with its own ending, so the rest is copied as it is.
    let lines: Vec<&str> = existing.split_inclusive('\n').collect();
    let Some(head) = lines.iter().position(|l| l.trim_end() == HEADING) else {
        return format!("{}{eol}{eol}{HEADING}{eol}{eol}{item}", existing.trim_end());
    };
    // The section runs to the next heading of its level or above; the rule
    // goes after its last non-blank line.
    let end = lines[head + 1..].iter().position(|l| ends_section(l)).map(|i| head + 1 + i).unwrap_or(lines.len());
    let last = (head..end).rev().find(|&i| !lines[i].trim().is_empty()).unwrap_or(head);
    let mut out: String = lines[..=last].concat();
    if !out.ends_with('\n') {
        out.push_str(eol);
    }
    if last == head {
        out.push_str(eol);
    }
    out.push_str(&item);
    out.push_str(&lines[last + 1..].concat());
    out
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

/// `opts` set never to follow a link at the last component (`O_NOFOLLOW`),
/// nor to block on a FIFO (`O_NONBLOCK`).
fn no_follow(opts: &mut std::fs::OpenOptions) -> &mut std::fs::OpenOptions {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    opts
}

/// The file's text, or `None` when there is no file. Opened without
/// following a link; the open handle must be a regular file within
/// [`MAX_FILE_BYTES`].
fn read_existing(path: &Path) -> AppResult<Option<String>> {
    use std::io::Read;
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let mut file = match no_follow(std::fs::OpenOptions::new().read(true)).open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(AppError::Other(format!("{name} can't be opened here (or is a link), so it was left alone."))),
    };
    let meta = file.metadata()?;
    if !meta.is_file() || meta.len() > MAX_FILE_BYTES {
        return Err(AppError::Other(format!("{name} is not a plain file under 4 MiB here, so it was left alone.")));
    }
    let mut text = String::new();
    file.read_to_string(&mut text)?;
    Ok(Some(text))
}

/// Write `text` to `path`, created when missing, without following a link:
/// a link swapped in after [`target_path`]'s check fails the open instead of
/// redirecting the write. Only a regular file is emptied and written.
pub(crate) fn write_no_follow(path: &Path, text: &str) -> AppResult<()> {
    use std::io::Write;
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let mut file = no_follow(std::fs::OpenOptions::new().write(true).create(true))
        .open(path)
        .map_err(|_| AppError::Other(format!("{name} can't be opened here (or is a link), so nothing was written.")))?;
    if !file.metadata()?.is_file() {
        return Err(AppError::Other(format!("{name} is not a file here, so nothing was written.")));
    }
    file.set_len(0)?;
    file.write_all(text.as_bytes())?;
    Ok(())
}

/// The path git gives for `rel` inside the repository's git dir
/// (`git rev-parse --git-path`), joined to `dir` when relative. `None`
/// outside a repository or without git.
fn git_path(dir: &Path, rel: &str) -> Option<PathBuf> {
    let out = Command::new("git").args(["rev-parse", "--git-path", rel]).current_dir(dir).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8(out.stdout).ok()?;
    let p = text.trim_end_matches(['\n', '\r']);
    (!p.is_empty()).then(|| dir.join(p))
}

/// `dir`'s path inside its repository (`git rev-parse --show-prefix`):
/// empty at the repository's root, `sub/dir/` in a subfolder. `None` outside
/// a repository or without git.
fn git_prefix(dir: &Path) -> Option<String> {
    let out = Command::new("git").args(["rev-parse", "--show-prefix"]).current_dir(dir).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8(out.stdout).ok()?;
    Some(text.trim_end_matches(['\n', '\r']).to_string())
}

/// The `info/exclude` line that ignores `name` in the folder at `prefix`
/// (from [`git_prefix`]) and nowhere else: anchored with a leading `/`, the
/// prefix's glob characters escaped so they match only themselves.
pub fn exclude_line(prefix: &str, name: &str) -> String {
    let mut line = String::from("/");
    for c in prefix.chars() {
        if matches!(c, '\\' | '*' | '?' | '[' | ']') {
            line.push('\\');
        }
        line.push(c);
    }
    line.push_str(name);
    line
}

/// Make git ignore `CLAUDE.local.md` in `root` before it is written: when it
/// doesn't yet, a line anchored at `root`'s folder in the repository
/// ([`exclude_line`]) is added to the repository's `info/exclude`, which
/// every worktree of the repository shares, unless that line is already
/// there. Outside a repository there is nothing to do. Refused when git
/// still wouldn't ignore it (it is tracked, or a `.gitignore` un-ignores
/// it), so the rule never lands in a file the repository keeps; the exclude
/// file is then put back as it was.
fn keep_local_out_of_git(root: &Path) -> AppResult<()> {
    let name = InstructionTarget::Local.file_name();
    if git_ignores(root, name) {
        return Ok(());
    }
    let (Some(exclude), Some(prefix)) = (git_path(root, "info/exclude"), git_prefix(root)) else {
        return Ok(());
    };
    let line = exclude_line(&prefix, name);
    let refused = || AppError::Other(format!("{name} couldn't be kept out of git here, so nothing was written."));
    if let Some(dir) = exclude.parent() {
        std::fs::create_dir_all(dir).map_err(|_| refused())?;
    }
    let before = read_existing(&exclude).map_err(|_| refused())?;
    let had = before.as_deref().unwrap_or("");
    let added = !had.lines().any(|l| l == line);
    if added {
        let sep = if had.is_empty() || had.ends_with('\n') { "" } else { "\n" };
        write_no_follow(&exclude, &format!("{had}{sep}{line}\n")).map_err(|_| refused())?;
    }
    if !git_ignores(root, name) {
        if added {
            // Best effort: the refusal below is the answer either way.
            let _ = match before.as_deref() {
                Some(text) => write_no_follow(&exclude, text),
                None => std::fs::remove_file(&exclude).map_err(AppError::from),
            };
        }
        return Err(AppError::Other(format!(
            "Git would still track {name} in this workspace, so nothing was written. Choose The project instead."
        )));
    }
    Ok(())
}

/// Append `text` as a rule to the target file in `worktree`, creating the
/// file when needed; `CLAUDE.local.md` is kept out of git first.
pub fn append(worktree: &Path, target: InstructionTarget, text: &str) -> AppResult<AppendedInstruction> {
    let rule = rule_line(text).ok_or_else(|| AppError::Other("The rule is empty.".into()))?;
    let path = target_path(worktree, target)?;
    let previous = read_existing(&path)?;
    if target == InstructionTarget::Local {
        if let Some(root) = path.parent() {
            keep_local_out_of_git(root)?;
        }
    }
    let written = with_rule(previous.as_deref(), &rule);
    write_no_follow(&path, &written)?;
    Ok(AppendedInstruction { path: path.display().to_string(), previous, written })
}

/// Undo an [`append`]: put `previous` back, or remove the file when the
/// append created it. Refused when the file no longer holds `written`, so an
/// edit made since is never lost. The read and the write both use
/// `O_NOFOLLOW`, so a link swapped in fails instead of being followed;
/// removing the file removes only its name in the worktree. A line the
/// append added to `info/exclude` stays: it ignores a file that is gone.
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
        Some(text) => write_no_follow(&path, text)?,
        None => std::fs::remove_file(&path)?,
    }
    Ok(())
}
