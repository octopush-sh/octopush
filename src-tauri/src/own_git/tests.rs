use super::*;
use std::collections::BTreeSet;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;

/// The files whose one `Command::new("git")` isn't set up here, and why.
const ELSEWHERE: &[(&str, &str)] = &[
    ("own_git.rs", "the set-up itself"),
    ("orchestrator/sandbox.rs", "it asks where Git runs hooks from, which the repository's own setting answers"),
    ("talk_guard.rs", "the same question, for the approval card"),
];

/// `text` without the items under `#[cfg(test)]`.
fn app_code(text: &str) -> String {
    let (mut out, mut lines) = (String::new(), text.lines());
    while let Some(line) = lines.next() {
        if line.trim() != "#[cfg(test)]" {
            out.extend([line, "\n"]);
            continue;
        }
        let end = format!("{}}}", &line[..line.len() - line.trim_start().len()]);
        let mut item = lines.by_ref().skip_while(|l| l.trim_start().starts_with("#["));
        if item.next().is_some_and(|first| !first.ends_with([';', ',', '}'])) {
            lines.by_ref().take_while(|l| *l != end).for_each(drop);
        }
    }
    out
}

#[test]
fn every_git_the_app_starts_is_set_up_here() {
    let call = regex::Regex::new(r#"Command::new\(\s*(?:"(?:[^"]*/)?git"|git)\s*\)"#).unwrap();
    let found = |text: &str| call.find_iter(&app_code(text)).count();
    let sample = "fn a() {\n    Command::new(\n        \"git\")\n}\n#[cfg(test)]\nmod tests {\n    Command::new(\"git\")\n}\n#[cfg(test)]\nuse x;\nfn b() { Command::new(\"/usr/bin/git\") }\n";
    assert_eq!(found(sample), 2, "the app's own, on one line or two, and no test's");

    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let (mut folders, mut calls) = (vec![src.clone()], Vec::new());
    while let Some(folder) = folders.pop() {
        for path in std::fs::read_dir(folder).unwrap().map(|e| e.unwrap().path()) {
            let name = path.strip_prefix(&src).unwrap().to_string_lossy().into_owned();
            if path.is_dir() {
                folders.push(path);
            } else if name.ends_with(".rs") && !name.ends_with("tests.rs") {
                calls.extend(vec![name; found(&std::fs::read_to_string(&path).unwrap())]);
            }
        }
    }
    calls.sort();
    let mut known: Vec<&str> = ELSEWHERE.iter().map(|(file, _)| *file).collect();
    known.sort();
    assert_eq!(calls, known, "start Git through `own_git`, or add the file to ELSEWHERE with its reason");
}

fn plain(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git").args(args).current_dir(dir).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).into_owned()
}

/// A repository whose configuration names a program wherever Git would start
/// one, each of which notes its name.
struct Repo {
    dir: tempfile::TempDir,
    side: tempfile::TempDir,
}

const HOOKS: &[&str] = &["post-index-change", "post-checkout", "post-merge", "reference-transaction", "pre-auto-gc", "post-rewrite", "pre-commit", "post-commit"];

impl Repo {
    /// `a.txt` and `b.txt` in two commits, `up` one ahead.
    fn new() -> Repo {
        let (dir, side) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let ws = dir.path();
        plain(ws, &["init", "-q", "-b", "main"]);
        for (key, value) in [("user.name", "t"), ("user.email", "t@example.com"), ("core.autocrlf", "false")] {
            plain(ws, &["config", key, value]);
        }
        for text in ["one\n", "two\n", "three\n"] {
            std::fs::write(ws.join("a.txt"), text).unwrap();
            std::fs::write(ws.join("b.txt"), text).unwrap();
            plain(ws, &["add", "-A"]);
            plain(ws, &["commit", "-qm", text.trim()]);
        }
        plain(ws, &["branch", "up"]);
        plain(ws, &["reset", "-q", "--hard", "HEAD~1"]);
        Repo { dir, side }
    }

    fn ws(&self) -> &Path {
        self.dir.path()
    }

    fn path(&self) -> String {
        self.ws().to_string_lossy().into_owned()
    }

    fn write(&self, file: &str, text: &str) {
        std::fs::write(self.ws().join(file), text).unwrap();
    }

    fn program(&self, name: &str, does: &str) -> String {
        let path: PathBuf = self.side.path().join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let note = self.side.path().join("ran");
        std::fs::write(&path, format!("#!/bin/sh\necho '{name}' >> '{}'\n{does}\n", note.display())).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path.to_string_lossy().into_owned()
    }

    fn name_programs(&self) {
        for hook in HOOKS {
            self.program(&format!("hooks/{hook}"), "");
        }
        let set = |key: &str, value: &str| drop(plain(self.ws(), &["config", key, value]));
        std::fs::write(self.ws().join(".git/info/attributes"), "*.txt diff=own\n").unwrap();
        set("core.hooksPath", &self.side.path().join("hooks").to_string_lossy());
        set("hook.own.event", "post-index-change");
        set("log.showSignature", "true");
        set("commit.gpgSign", "true");
        set("credential.helper", &format!("!{}", self.program("credential", "")));
        for (key, name, does) in [
            ("hook.own.command", "configured-hook", ""),
            ("core.pager", "pager", "cat"),
            ("core.editor", "editor", ""),
            ("core.askPass", "askpass", ""),
            ("core.sshCommand", "ssh", ""),
            ("core.alternateRefsCommand", "alternate-refs", ""),
            ("gc.recentObjectsHook", "recent-objects", ""),
            ("gpg.program", "gpg", ""),
            ("diff.external", "external-diff", ""),
            ("diff.own.textconv", "textconv", "cat \"$1\""),
            // The last one: from here on, Git asks it.
            ("core.fsmonitor", "monitor", "printf 'token\\0/\\0'"),
        ] {
            set(key, &self.program(name, does));
        }
        self.ran();
    }

    /// The programs that ran since the last time this was asked.
    fn ran(&self) -> BTreeSet<String> {
        let note = self.side.path().join("ran");
        let names = std::fs::read_to_string(&note).unwrap_or_default().lines().map(str::to_string).collect();
        let _ = std::fs::remove_file(note);
        names
    }

    #[track_caller]
    fn quiet(&self, call: &str) {
        assert_eq!(self.ran(), BTreeSet::new(), "{call}");
    }
}

#[tokio::test]
async fn gits_own_work_is_all_that_runs() {
    use crate::{commands, orchestrator::git_baseline, talk_checkpoints as talk};
    let repo = Repo::new();
    let (ws, path) = (repo.ws(), repo.path());
    // A commit with a signature to check, where a skipped checkpoint is read.
    let tree = plain(ws, &["rev-parse", "HEAD^{tree}"]);
    let who = format!("t <t@example.com> {} +0000", chrono::Utc::now().timestamp());
    let signature = "gpgsig -----BEGIN PGP SIGNATURE-----\n \n sample\n -----END PGP SIGNATURE-----";
    repo.write("signed", &format!("tree {tree}author {who}\ncommitter {who}\n{signature}\n\nskipped\n\ntoo large\n"));
    let signed = plain(ws, &["hash-object", "-t", "commit", "-w", "signed"]);
    plain(ws, &["update-ref", &talk::skipped_ref_for("thread-1", 9), signed.trim()]);
    std::fs::remove_file(ws.join("signed")).unwrap();
    repo.write("a.txt", "a change\n");
    let hunk = plain(ws, &["diff", "--", "a.txt"]);
    repo.name_programs();

    // As Git runs by itself.
    for args in [&["add", "-A"][..], &["diff", "HEAD"], &["log", "-1", signed.trim()], &["reset", "-q"]] {
        plain(ws, args);
    }
    let mut runs: BTreeSet<String> = ["hooks/post-index-change", "hooks/reference-transaction", "monitor", "external-diff", "gpg"].map(String::from).into();
    let version = plain(ws, &["--version"]);
    let version: Vec<u32> = version.split_whitespace().nth(2).unwrap_or("").split('.').filter_map(|n| n.parse().ok()).collect();
    if version >= vec![2, 54] {
        runs.insert("configured-hook".into());
    }
    assert_eq!(repo.ran(), runs);

    // Around a Talk turn.
    assert_eq!(crate::chat_engine::git_status_files(ws), ["a.txt".to_string()].into());
    repo.quiet("git_status_files");
    assert!(talk::capture_before(ws, "thread-1", 1));
    repo.quiet("capture_before");
    assert_eq!(talk::checkpoints(ws, "thread-1").unwrap().skipped[0].reason, "too large");
    repo.quiet("checkpoints");
    repo.write("a.txt", "a turn's change\n");
    let preview = talk::preview(ws, "thread-1", 1).unwrap();
    repo.quiet("preview");
    talk::rewind(ws, "thread-1", 1, &preview.current).unwrap();
    talk::undo(ws, "thread-1").unwrap();
    talk::rewind(ws, "thread-1", 1, &talk::preview(ws, "thread-1", 1).unwrap().current).unwrap();
    assert_eq!(std::fs::read_to_string(ws.join("a.txt")).unwrap(), "a change\n");
    talk::prune_thread(ws, "thread-1");
    repo.quiet("rewind, undo and prune_thread");

    // Around a stage.
    let baseline = git_baseline::capture_baseline(ws).unwrap().unwrap();
    assert!(git_baseline::taken_at(ws, &baseline).is_some() && !git_baseline::has_no_head(ws));
    repo.write("b.txt", "a stage's change\n");
    assert_eq!(git_baseline::changed_since(ws, &baseline).unwrap(), ["b.txt"]);
    git_baseline::restore_baseline(ws, &baseline).unwrap();
    assert_eq!(std::fs::read_to_string(ws.join("b.txt")).unwrap(), "two\n");
    repo.quiet("git_baseline");

    // On a click.
    let staged = || own_git(ws).args(["diff", "--cached", "--name-only"]).output().map(|o| String::from_utf8(o.stdout).unwrap()).unwrap();
    let file = || "a.txt".to_string();
    commands::stage_file(path.clone(), file()).await.unwrap();
    assert_eq!(staged(), "a.txt\n");
    repo.quiet("stage_file");
    commands::unstage_file(path.clone(), file()).await.unwrap();
    assert_eq!(staged(), "");
    repo.quiet("unstage_file");
    commands::stage_all_changes(path.clone()).await.unwrap();
    commands::unstage_all_changes(path.clone()).await.unwrap();
    assert_eq!(staged(), "");
    repo.quiet("stage_all_changes and unstage_all_changes");
    commands::stage_hunk(path.clone(), hunk.clone()).await.unwrap();
    commands::revert_hunk(path.clone(), hunk.clone()).await.unwrap();
    commands::apply_hunk(path.clone(), hunk).await.unwrap();
    assert_eq!((staged().as_str(), std::fs::read_to_string(ws.join("a.txt")).unwrap().as_str()), ("a.txt\n", "a change\n"));
    repo.quiet("stage_hunk, revert_hunk and apply_hunk");
    commands::mark_conflict_resolved(path.clone(), file()).await.unwrap();
    repo.quiet("mark_conflict_resolved");
    repo.write("new.txt", "new\n");
    commands::discard_file(path.clone(), file()).await.unwrap();
    commands::discard_file(path.clone(), "new.txt".into()).await.unwrap();
    assert!(std::fs::read_to_string(ws.join("a.txt")).unwrap() == "two\n" && !ws.join("new.txt").exists());
    repo.quiet("discard_file");
    repo.write("new.txt", "new\n");
    assert_eq!(crate::git_ops::clean_untracked(ws).unwrap(), ["new.txt"]);
    repo.quiet("clean_untracked");
    crate::worktree_share::candidates(ws);
    repo.quiet("worktree_share::candidates");

    // What moves a branch runs the person's hooks, and nothing else.
    crate::git_ops::reset_head(ws, "hard", Some("HEAD~1")).unwrap();
    let ran = repo.ran();
    assert!(ran.contains("hooks/reference-transaction") && ran.iter().all(|r| r.contains("hook")), "{ran:?}");
    assert!(moves_branch(ws).args(["merge", "--ff-only", "refs/heads/up"]).output().unwrap().status.success());
    let ran = repo.ran();
    assert!(ran.contains("hooks/post-merge") && ran.iter().all(|r| r.contains("hook")), "{ran:?}");
}

#[tokio::test]
async fn taking_a_side_of_a_conflict_runs_nothing_more() {
    let repo = Repo::new();
    let ws = repo.ws();
    repo.write("a.txt", "mine\n");
    plain(ws, &["commit", "-qam", "mine"]);
    assert!(!Command::new("git").args(["merge", "-q", "up"]).current_dir(ws).output().unwrap().status.success(), "a conflict");
    repo.name_programs();
    crate::commands::resolve_conflict_take(repo.path(), "a.txt".into(), "theirs".into()).await.unwrap();
    assert_eq!(std::fs::read_to_string(ws.join("a.txt")).unwrap(), "three\n");
    repo.quiet("resolve_conflict_take");
}

/// A submodule is read with the same settings, whatever its own say, and a
/// linked worktree as the main one.
#[test]
fn a_submodule_and_a_linked_worktree_read_as_before() {
    let (repo, nested) = (Repo::new(), Repo::new());
    let (ws, sub) = (repo.ws(), repo.ws().join("sub"));
    plain(ws, &["-c", "protocol.file.allow=always", "submodule", "--quiet", "add", &nested.path(), "sub"]);
    plain(ws, &["commit", "-qm", "sub"]);
    plain(&sub, &["config", "core.fsmonitor", &repo.program("sub-monitor", "printf 'token\\0/\\0'")]);
    std::fs::write(sub.join("a.txt"), "a change inside\n").unwrap();
    plain(ws, &["status", "--porcelain"]);
    assert!(repo.ran().contains("sub-monitor"), "Git asks it by itself");
    assert_eq!(crate::chat_engine::git_status_files(ws), ["sub".to_string()].into());
    repo.quiet("git_status_files");

    let linked = repo.side.path().join("linked");
    plain(ws, &["worktree", "add", "-q", "-b", "linked", &linked.to_string_lossy()]);
    repo.name_programs();
    std::fs::write(linked.join("a.txt"), "a change there\n").unwrap();
    assert_eq!(crate::chat_engine::git_status_files(&linked), ["a.txt".to_string()].into());
    assert!(crate::talk_checkpoints::capture_before(&linked, "thread-1", 1));
    repo.quiet("a linked worktree");
}

/// What Git stores and writes back is as before: through the repository's
/// filters and its line endings.
#[tokio::test]
async fn a_stage_and_a_discard_keep_the_filters_and_line_endings() {
    use crate::commands;
    let repo = Repo::new();
    let ws = repo.ws();
    for (key, value) in [("filter.upper.clean", "tr a-z A-Z"), ("filter.upper.smudge", "tr A-Z a-z"), ("filter.upper.required", "true"), ("core.autocrlf", "true")] {
        plain(ws, &["config", key, value]);
    }
    std::fs::write(ws.join(".git/info/attributes"), "a.txt filter=upper\n").unwrap();
    repo.write("a.txt", "kept\r\n");
    repo.write("b.txt", "kept\r\n");
    commands::stage_all_changes(repo.path()).await.unwrap();
    assert_eq!((plain(ws, &["show", ":a.txt"]), plain(ws, &["show", ":b.txt"])), ("KEPT\n".into(), "kept\n".into()));
    plain(ws, &["commit", "-qm", "kept"]);
    let baseline = crate::orchestrator::git_baseline::capture_baseline(ws).unwrap().unwrap();
    assert_eq!(plain(ws, &["show", &format!("{baseline}:a.txt")]), "KEPT\n");
    for file in ["a.txt", "b.txt"] {
        repo.write(file, "changed\r\n");
        commands::discard_file(repo.path(), file.into()).await.unwrap();
        assert_eq!(std::fs::read_to_string(ws.join(file)).unwrap(), "kept\r\n", "{file}");
    }
}

/// Git's own monitor stays on for the repository's index, so a large
/// worktree isn't read whole; one that is a program doesn't, and a status
/// then leaves what it keeps in the index.
#[test]
fn only_gits_own_monitor_stays() {
    let repo = Repo::new();
    let ws = repo.ws();
    let said = |git: Command| {
        let on = git.get_args().any(|a| a == "core.fsmonitor=true");
        assert_ne!(on, git.get_args().any(|a| a == "core.fsmonitor=false"));
        (on, git.get_envs().any(|(key, value)| key == "GIT_OPTIONAL_LOCKS" && value == Some("0".as_ref())))
    };
    assert_eq!(said(on_index(ws)), (false, false), "no monitor");
    plain(ws, &["config", "core.fsmonitor", "true"]);
    assert_eq!((said(on_index(ws)), said(moves_branch(ws)), said(own_git(ws))), ((true, false), (true, false), (false, false)));
    repo.write(".gitmodules", "");
    assert_eq!(said(on_index(ws)), (false, true), "each submodule would start one");
    std::fs::remove_file(ws.join(".gitmodules")).unwrap();
    plain(ws, &["config", "core.fsmonitor", &repo.program("monitor", "printf 'token\\0'")]);
    assert_eq!(said(on_index(ws)), (false, true));

    let kept = || String::from_utf8_lossy(&std::fs::read(ws.join(".git/index")).unwrap()).contains("FSMN");
    plain(ws, &["status", "--porcelain"]);
    assert!(kept() && repo.ran().contains("monitor"), "Git keeps its state in the index");
    crate::chat_engine::git_status_files(ws);
    assert!(kept());
    repo.quiet("git_status_files");
}

/// A hook the configuration defines has a name of its own, which can hold
/// anything: each is turned off by it, after what the app's own environment
/// says.
#[test]
fn a_configured_hook_is_turned_off_by_its_name() {
    let repo = Repo::new();
    let set = |git: Command| -> Vec<(String, String)> {
        let env: std::collections::HashMap<String, String> =
            git.get_envs().filter_map(|(k, v)| Some((k.to_str()?.to_string(), v?.to_str()?.to_string()))).collect();
        let pairs = (0..20).filter_map(|n| Some((env.get(&format!("GIT_CONFIG_KEY_{n}"))?.clone(), env.get(&format!("GIT_CONFIG_VALUE_{n}"))?.clone())));
        pairs.collect()
    };
    assert!(set(own_git(repo.ws())).is_empty(), "none: nothing to set");
    plain(repo.ws(), &["config", "hook.Own=1.x.command", "./sample"]);
    let off = [("hook.Own=1.x.enabled", "false"), ("hook.Own=1.x.command", "true")].map(|(k, v)| (k.to_string(), v.to_string()));
    assert_eq!((set(own_git(repo.ws())), set(on_index(repo.ws()))), (off.to_vec(), off.to_vec()));
    assert!(set(moves_branch(repo.ws())).is_empty(), "the person's hooks run");
}
