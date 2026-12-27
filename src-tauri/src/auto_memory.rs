//! "Is this repo's Claude Code auto memory past what Claude Code loads?"
//! (#2009). Claude Code keeps auto memory per repository, shared by every
//! worktree of it, in `<config dir>/projects/<repo root's dir name>/memory/
//! MEMORY.md`, and loads only its first 200 lines or 25 KB into a session
//! (code.claude.com/docs/en/memory). Since 2.1.354 an interactive session
//! warns at start-up when the file is over that; a crew's `claude -p` stage
//! has no one to see it. Every worktree workspace and crew of a project adds
//! to the one file, so running many in parallel is what makes it grow.
//!
//! Read-only: the file is measured, never shown, sent or edited. Its size
//! comes from its metadata; its lines are counted on at most
//! [`READ_CAP`] bytes. The config dir honours the stage env's
//! `CLAUDE_CONFIG_DIR` (an absolute one, as the sandbox does), and a stage
//! env that turns auto memory off (`CLAUDE_CODE_DISABLE_AUTO_MEMORY`) has
//! nothing to warn about. A sandboxed stage runs with auto memory off
//! (`sandbox::claude_stage_env`), so callers ask only for unsandboxed ones.

use std::io::Read;
use std::path::{Path, PathBuf};

/// The lines of `MEMORY.md` Claude Code loads into a session.
pub const LINE_LIMIT: u64 = 200;
/// The bytes of `MEMORY.md` Claude Code loads into a session: 25 KB, taken
/// as 25 × 1024 (the docs say "25KB").
pub const BYTE_LIMIT: u64 = 25 * 1024;
/// At most this much of the file is read to count its lines.
pub const READ_CAP: u64 = 1024 * 1024;

/// How big a `MEMORY.md` is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MemorySize {
    /// Lines in the part read: a last line without a newline counts.
    pub lines: u64,
    /// The file's size on disk.
    pub bytes: u64,
    /// The file is longer than [`READ_CAP`]: `lines` counts only its start.
    pub capped: bool,
}

impl MemorySize {
    /// Past either limit.
    pub fn over_limit(&self) -> bool {
        self.lines > LINE_LIMIT || self.bytes > BYTE_LIMIT
    }

    /// The one line the Direct launcher and Readiness show.
    pub fn line(&self) -> String {
        let plus = if self.capped { "+" } else { "" };
        format!(
            "This repo's Claude Code memory is {}{plus} lines ({}), past the {LINE_LIMIT}-line / {} KB that Claude Code loads, so crew stages see only part of it.",
            self.lines,
            crate::readiness::format_bytes(self.bytes),
            BYTE_LIMIT / 1024,
        )
    }
}

/// Measure `file`: `None` when it is missing, not a regular file or can't be
/// read. Reads at most [`READ_CAP`] bytes.
pub fn measure(file: &Path) -> Option<MemorySize> {
    let meta = std::fs::metadata(file).ok()?;
    if !meta.is_file() {
        return None;
    }
    let mut buf = Vec::new();
    std::fs::File::open(file).ok()?.take(READ_CAP).read_to_end(&mut buf).ok()?;
    let newlines = buf.iter().filter(|&&b| b == b'\n').count() as u64;
    let lines = newlines + u64::from(buf.last().is_some_and(|&b| b != b'\n'));
    let bytes = meta.len().max(buf.len() as u64);
    Some(MemorySize { lines, bytes, capped: bytes > READ_CAP })
}

/// The folder Claude Code keys a repo's auto memory by, for a checkout at
/// `worktree`: the main checkout of its repository (the parent of the common
/// git dir, so every linked worktree shares it), or `worktree` itself outside
/// git. Both as git names it and as the file system resolves it.
pub fn repo_roots(worktree: &Path) -> Vec<PathBuf> {
    let root = git2::Repository::open(worktree)
        .ok()
        .and_then(|repo| {
            let common = repo.commondir().to_path_buf();
            let common = if common.is_absolute() { common } else { worktree.join(common) };
            match common.file_name() {
                Some(n) if n == ".git" => common.parent().map(Path::to_path_buf),
                _ => repo.workdir().map(Path::to_path_buf),
            }
        })
        .unwrap_or_else(|| worktree.to_path_buf());
    let mut out = vec![root.clone()];
    if let Ok(real) = root.canonicalize() {
        if real != root {
            out.push(real);
        }
    }
    out
}

/// Where auto memory's `MEMORY.md` is for any of `roots`, under `config_dir`
/// (Claude Code's config dir): the first that exists, through
/// `transcripts::project_dirs_for` (so a long path's capped dir name counts).
pub fn memory_file_in(config_dir: &Path, roots: &[PathBuf]) -> Option<PathBuf> {
    let projects = config_dir.join("projects");
    roots.iter().find_map(|root| {
        crate::transcripts::project_dirs_for(&projects, &root.to_string_lossy())
            .into_iter()
            .map(|d| projects.join(d).join("memory").join("MEMORY.md"))
            .find(|f| f.is_file())
    })
}

/// Whether a stage env value of `CLAUDE_CODE_DISABLE_AUTO_MEMORY` turns auto
/// memory off.
pub fn disabled_by(value: Option<&str>) -> bool {
    value.map(str::trim).is_some_and(|v| matches!(v.to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on"))
}

/// A `MEMORY.md` past Claude Code's load limit.
#[derive(serde::Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OverLimit {
    pub path: String,
    pub lines: u64,
    pub bytes: u64,
    pub line: String,
}

/// [`measure`] the auto memory of the repo checked out at `worktree`, under
/// `config_dir`: `None` unless it is over the limit.
pub fn over_limit_in(config_dir: &Path, worktree: &Path) -> Option<OverLimit> {
    let file = memory_file_in(config_dir, &repo_roots(worktree))?;
    let size = measure(&file).filter(MemorySize::over_limit)?;
    Some(OverLimit { path: file.to_string_lossy().into_owned(), lines: size.lines, bytes: size.bytes, line: size.line() })
}

/// [`over_limit_in`] for this Mac: the config dir a stage uses (its env's
/// absolute `CLAUDE_CONFIG_DIR`, else `~/.claude`), and nothing when that
/// env turns auto memory off. Blocking (it may resolve the login shell's env).
pub fn over_limit(worktree: &Path) -> Option<OverLimit> {
    use crate::orchestrator::cli_runner::stage_env_value;
    if disabled_by(stage_env_value("CLAUDE_CODE_DISABLE_AUTO_MEMORY").as_deref()) {
        return None;
    }
    let raw = stage_env_value("CLAUDE_CONFIG_DIR");
    let config_dir = match crate::orchestrator::sandbox::claude_config_dir(raw.as_deref()).0 {
        Some(dir) => PathBuf::from(dir),
        None => dirs::home_dir()?.join(".claude"),
    };
    over_limit_in(&config_dir, worktree)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(dir: &Path, name: &str, bytes: &[u8]) -> PathBuf {
        let f = dir.join(name);
        std::fs::write(&f, bytes).unwrap();
        f
    }

    fn lines(n: usize, width: usize) -> Vec<u8> {
        let mut s = String::new();
        for _ in 0..n {
            s.push_str(&"x".repeat(width));
            s.push('\n');
        }
        s.into_bytes()
    }

    #[test]
    fn a_missing_file_measures_nothing() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(measure(&dir.path().join("MEMORY.md")), None);
        assert_eq!(measure(dir.path()), None, "a folder is no file");
    }

    #[test]
    fn lines_are_under_at_and_over_the_limit() {
        let dir = tempfile::tempdir().unwrap();
        let under = measure(&write(dir.path(), "a", &lines(199, 10))).unwrap();
        assert_eq!((under.lines, under.over_limit()), (199, false));
        let at = measure(&write(dir.path(), "b", &lines(200, 10))).unwrap();
        assert_eq!((at.lines, at.over_limit()), (200, false));
        let over = measure(&write(dir.path(), "c", &lines(201, 10))).unwrap();
        assert_eq!((over.lines, over.over_limit()), (201, true));
        // A last line without its newline still counts.
        let mut text = lines(200, 10);
        text.extend_from_slice(b"tail");
        assert_eq!(measure(&write(dir.path(), "d", &text)).unwrap().lines, 201);
        assert_eq!(measure(&write(dir.path(), "e", b"")).unwrap().lines, 0);
    }

    #[test]
    fn bytes_are_under_at_and_over_the_limit() {
        let dir = tempfile::tempdir().unwrap();
        let few_lines = |n: u64| {
            let mut v = vec![b'x'; (n - 1) as usize];
            v.push(b'\n');
            v
        };
        let under = measure(&write(dir.path(), "a", &few_lines(BYTE_LIMIT - 1))).unwrap();
        assert_eq!((under.lines, under.over_limit()), (1, false));
        let at = measure(&write(dir.path(), "b", &few_lines(BYTE_LIMIT))).unwrap();
        assert!(!at.over_limit());
        let over = measure(&write(dir.path(), "c", &few_lines(BYTE_LIMIT + 1))).unwrap();
        assert_eq!((over.bytes, over.over_limit()), (BYTE_LIMIT + 1, true));
    }

    #[test]
    fn a_file_past_the_cap_counts_lines_on_its_start_only() {
        let dir = tempfile::tempdir().unwrap();
        let f = write(dir.path(), "big", &lines(30_000, 49));
        let size = measure(&f).unwrap();
        assert_eq!(size.bytes, 1_500_000);
        assert!(size.capped);
        assert_eq!(size.lines, READ_CAP / 50 + 1, "the cut last line counts");
        assert!(size.line().contains("20972+ lines (1.4 MB)"), "{}", size.line());
    }

    #[test]
    fn the_line_names_lines_size_and_limits() {
        let size = MemorySize { lines: 312, bytes: 31 * 1024, capped: false };
        assert_eq!(
            size.line(),
            "This repo's Claude Code memory is 312 lines (31 KB), past the 200-line / 25 KB that Claude Code loads, so crew stages see only part of it."
        );
    }

    #[test]
    fn auto_memory_off_is_read_from_the_env_value() {
        for on in ["1", "true", "TRUE", " yes "] {
            assert!(disabled_by(Some(on)), "{on}");
        }
        for off in [None, Some(""), Some("0"), Some("false")] {
            assert!(!disabled_by(off), "{off:?}");
        }
    }

    fn git(dir: &Path, args: &[&str]) {
        let ok = std::process::Command::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@t")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@t")
            .status()
            .unwrap()
            .success();
        assert!(ok, "git {args:?}");
    }

    #[test]
    fn every_worktree_of_a_repo_shares_the_main_checkouts_memory() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        let repo = base.join("repo");
        std::fs::create_dir(&repo).unwrap();
        git(&repo, &["init", "-q"]);
        git(&repo, &["commit", "-q", "--allow-empty", "-m", "init"]);
        let wt = base.join("wt");
        git(&repo, &["worktree", "add", "-q", wt.to_str().unwrap()]);
        assert_eq!(repo_roots(&wt)[0], repo);
        assert_eq!(repo_roots(&repo)[0], repo);

        let config = base.join("config");
        let mem = config.join("projects").join(crate::transcripts::project_dir_name(&repo.to_string_lossy())).join("memory");
        std::fs::create_dir_all(&mem).unwrap();
        // Nothing to say under the limit.
        write(&mem, "MEMORY.md", &lines(200, 10));
        assert_eq!(over_limit_in(&config, &wt), None);
        // Over it, from the worktree and from the main checkout alike.
        let f = write(&mem, "MEMORY.md", &lines(312, 10));
        let over = over_limit_in(&config, &wt).unwrap();
        assert_eq!((over.path.as_str(), over.lines), (f.to_str().unwrap(), 312));
        assert_eq!(over_limit_in(&config, &repo), Some(over));
        // Another config dir holds no memory of this repo.
        assert_eq!(over_limit_in(&base.join("elsewhere"), &wt), None);
    }

    #[test]
    fn a_folder_outside_git_is_keyed_by_itself() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().canonicalize().unwrap().join("plain");
        std::fs::create_dir(&dir).unwrap();
        assert_eq!(repo_roots(&dir), vec![dir]);
    }
}
