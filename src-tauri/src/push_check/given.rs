//! From what git hands a `pre-push` hook to what the secret guard scans
//! (#1914, slice 1; the design's section 6). The hook passes on git's own
//! lines, so these are the exact refs and destination of the push, not a
//! guess from a command's text. [`crate::secret_scan::given_files`] reads
//! the [`Plan`].
//!
//! Nothing here runs git: the repository is read with `git2`, and objects
//! by id (libgit2 follows no local replacement). The remote is never asked
//! anything, and "the remote has this object" is never a reason to leave a
//! commit out: only a ref that reaches it is.

use git2::{Direction, ObjectType, Oid, Repository};

/// What git gave the hook for one push to one address.
#[derive(Clone)]
pub struct Given {
    /// The remote's name, or the address itself when the push named one.
    pub remote: String,
    /// The address git pushes to, after any rewriting. It may carry a user,
    /// a password or a token, so it is compared and never kept: the
    /// [`Plan`] holds [`shown_address`].
    pub address: String,
    /// The address `remote` is fetched from, which the hook asks git
    /// (`git ls-remote --get-url`, no network). `None` when it couldn't tell.
    pub fetched_from: Option<String>,
    /// git's lines: `<local ref> <local id> <remote ref> <remote id>`.
    pub lines: String,
}

/// What one push sends, read from [`Given`].
#[derive(Debug, Default)]
pub struct Plan {
    /// Where it goes, without a user, a password or a query.
    pub address: String,
    /// The commits the pushed refs stand for, past any tag: the range's tips.
    pub tips: Vec<Oid>,
    /// A tag on a folder: its local ref and the tree, read whole.
    pub trees: Vec<(String, Oid)>,
    /// A tag on a file: its local ref and the blob, read whole.
    pub blobs: Vec<(String, Oid)>,
    /// What the destination is known to hold (section 6.2): a commit one of
    /// these reaches is left out.
    pub held: Vec<Oid>,
    /// What couldn't be read: a line that isn't git's, an id that isn't here
    /// or isn't SHA-1. Any of it makes the scan "Not fully checked".
    pub unread: Vec<String>,
}

/// How many tags deep a pushed ref is followed.
const MAX_TAG_DEPTH: usize = 16;

enum Sent {
    Commit(Oid),
    Tree(Oid),
    Blob(Oid),
}

/// Read git's lines (section 6.1). A deletion, or a line whose local and
/// remote ids are the same, sends nothing. Every other local id is followed
/// past its tags to a commit, a folder or a file.
///
/// A commit is left out only when one of these reaches it (section 6.2):
/// a remote id git gave, when that commit is here; or a tracking ref of this
/// remote, when the address git gave is the one the remote is fetched from.
pub fn plan(repo: &Repository, given: &Given) -> Plan {
    let mut plan = Plan { address: shown_address(&given.address), ..Default::default() };
    for (n, line) in given.lines.lines().enumerate().filter(|(_, l)| !l.trim().is_empty()) {
        let fields: Vec<&str> = line.split(' ').collect();
        let &[local_ref, local, _, remote] = fields.as_slice() else {
            plan.unread.push(format!("line {}", n + 1));
            continue;
        };
        if ![local, remote].iter().all(|id| matches!(id.len(), 40 | 64) && id.bytes().all(|b| b.is_ascii_hexdigit())) {
            plan.unread.push(format!("line {}", n + 1));
            continue;
        }
        // The remote's ref reaches it there, whatever this line does to it.
        if let Some(Sent::Commit(held)) = Oid::from_str(remote).ok().and_then(|id| sent(repo, id)) {
            plan.held.push(held);
        }
        if is_zero(local) || local.eq_ignore_ascii_case(remote) {
            continue;
        }
        match Oid::from_str(local).ok().and_then(|id| sent(repo, id)) {
            Some(Sent::Commit(id)) => plan.tips.push(id),
            Some(Sent::Tree(id)) => plan.trees.push((local_ref.to_string(), id)),
            Some(Sent::Blob(id)) => plan.blobs.push((local_ref.to_string(), id)),
            None => plan.unread.push(format!("{local_ref} {local}")),
        }
    }
    if fetched_here(repo, given) {
        plan.held.extend(tracking(repo, &given.remote));
    }
    plan
}

fn is_zero(id: &str) -> bool {
    id.bytes().all(|b| b == b'0')
}

/// What `id` stands for past any tag, `None` when it isn't here.
fn sent(repo: &Repository, mut id: Oid) -> Option<Sent> {
    for _ in 0..MAX_TAG_DEPTH {
        let object = repo.find_object(id, None).ok()?;
        match object.kind()? {
            ObjectType::Tag => id = object.as_tag()?.target_id(),
            ObjectType::Commit => return Some(Sent::Commit(id)),
            ObjectType::Tree => return Some(Sent::Tree(id)),
            ObjectType::Blob => return Some(Sent::Blob(id)),
            _ => return None,
        }
    }
    None
}

/// Whether the remote's tracking refs count: it is a remote of this
/// repository, and git pushes to the address it is fetched from. A push to
/// an address with no name, or to another address of the remote (one of
/// several, or a push address of its own), has only git's remote ids.
fn fetched_here(repo: &Repository, given: &Given) -> bool {
    // Control bytes first: libgit2 can't take an interior NUL.
    let name = &given.remote;
    let named = !name.bytes().any(|b| b < 0x20 || b == 0x7f) && git2::Remote::is_valid_name(name) && repo.find_remote(name).is_ok();
    named && given.fetched_from.as_deref().is_some_and(|from| same_place(&given.address, from))
}

/// The commits `remote`'s tracking refs point at: the refs under
/// `refs/remotes/<remote>/` that its own fetch refspecs write. One left
/// there by another refspec, or that can't be read, is skipped, which only
/// widens the range.
fn tracking(repo: &Repository, remote: &str) -> Vec<Oid> {
    let Ok(found) = repo.find_remote(remote) else { return Vec::new() };
    let specs: Vec<_> = found.refspecs().filter(|s| matches!(s.direction(), Direction::Fetch)).collect();
    let prefix = format!("refs/remotes/{remote}/");
    let Ok(refs) = repo.references() else { return Vec::new() };
    refs.flatten()
        .filter(|r| r.name().ok().is_some_and(|n| n.starts_with(&prefix) && specs.iter().any(|s| s.dst_matches(n))))
        .filter_map(|r| r.peel_to_commit().ok().map(|c| c.id()))
        .collect()
}

/// Whether two addresses name one repository: the same host and the same
/// whole path when both read as a remote's address
/// ([`crate::git_url::parse_git_url`]), else the same text. The whole path,
/// so another project of a nested group never matches.
fn same_place(one: &str, other: &str) -> bool {
    match (place(one), place(other)) {
        (Some(a), Some(b)) => a == b,
        _ => one == other,
    }
}

fn place(address: &str) -> Option<(String, String)> {
    let parsed = crate::git_url::parse_git_url(address)?;
    let url = parsed.raw.as_str();
    let path = match url.split_once("://") {
        Some((_, rest)) => rest.split_once('/')?.1,
        None => url.split_once('@')?.1.split_once(':')?.1,
    };
    let path = path.split(['?', '#']).next()?.trim_matches('/');
    Some((parsed.host.to_ascii_lowercase(), path.strip_suffix(".git").unwrap_or(path).to_string()))
}

/// `address` as it may be kept or shown: without the user and password in
/// front of its host, and without its query, where a token can ride.
pub fn shown_address(address: &str) -> String {
    if let Some((scheme, rest)) = address.split_once("://") {
        let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
        let host = rest[..end].rfind('@').map_or(0, |at| at + 1);
        let path = &rest[end..];
        return format!("{scheme}://{}{}", &rest[host..end], &path[..path.find(['?', '#']).unwrap_or(path.len())]);
    }
    // git's short form for ssh, `user@host:path`.
    let head = &address[..address.find('/').unwrap_or(address.len())];
    match head.rfind('@') {
        Some(at) if head[at..].contains(':') => address[at + 1..].to_string(),
        _ => address.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secret_scan::{given_files, scan_added};
    use std::path::{Path, PathBuf};
    use std::process::Command;

    /// Keeps what git gives the hook, as the push check's hook will send it,
    /// and refuses: the remote is left as it was.
    const HOOK: &str = r#"#!/bin/sh
f=$(mktemp "$GIVEN_DIR/given.XXXXXX") || exit 1
url=$(git ls-remote --get-url "$1" 2>/dev/null)
{ printf '%s\n%s\n%s\n' "$1" "$2" "$url"; cat; } > "$f"
exit 1
"#;

    fn git(dir: &Path, args: &[&str]) -> String {
        let who = ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false"];
        let out = Command::new("git").args(who).args(args).current_dir(dir).output().unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    /// A line the guard finds as a GitHub token, a new one for each `seed`.
    fn key(seed: u64) -> String {
        const B62: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
        let mut x = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        let tail: String = (0..36)
            .map(|_| {
                x = x.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
                B62[(x >> 33) as usize % B62.len()] as char
            })
            .collect();
        format!("token = \"{}{tail}\"", ["gh", "p_"].concat())
    }

    fn commit(dir: &Path, file: &str, text: &str) -> String {
        std::fs::write(dir.join(file), format!("{text}\n")).unwrap();
        git(dir, &["add", "-A"]);
        git(dir, &["commit", "-qm", file]);
        git(dir, &["rev-parse", "HEAD"])
    }

    /// The files the guard finds a key in, and whether the scan is partial.
    fn found(dir: &Path, given: &Given) -> (Vec<String>, bool) {
        let c = given_files(dir, given).unwrap();
        let mut files: Vec<String> = scan_added(&c, &[]).into_iter().map(|f| f.file).collect();
        files.sort();
        files.dedup();
        (files, c.partial)
    }

    fn files(names: &[&str]) -> (Vec<String>, bool) {
        (names.iter().map(|n| n.to_string()).collect(), false)
    }

    struct Fx(tempfile::TempDir);

    impl Fx {
        fn new() -> Self {
            use std::os::unix::fs::PermissionsExt;
            let fx = Fx(tempfile::tempdir().unwrap());
            std::fs::create_dir_all(fx.path("given")).unwrap();
            std::fs::create_dir_all(fx.path("hooks")).unwrap();
            std::fs::write(fx.path("hooks/pre-push"), HOOK).unwrap();
            std::fs::set_permissions(fx.path("hooks/pre-push"), std::fs::Permissions::from_mode(0o755)).unwrap();
            fx
        }

        fn path(&self, name: &str) -> PathBuf {
            self.0.path().join(name)
        }

        fn bare(&self, name: &str) -> String {
            git(self.0.path(), &["init", "-q", "--bare", name]);
            self.path(name).to_string_lossy().into_owned()
        }

        /// A checkout on `main` whose `origin` is `remote`.
        fn work(&self, name: &str, remote: &str) -> PathBuf {
            let dir = self.path(name);
            std::fs::create_dir_all(&dir).unwrap();
            git(&dir, &["init", "-q", "-b", "main"]);
            git(&dir, &["remote", "add", "origin", remote]);
            dir
        }

        /// A checkout whose `main`, with a key in `old.ts`, is on `origin`
        /// and fetched: (checkout, origin's address).
        fn pushed(&self) -> (PathBuf, String) {
            let origin = self.bare("origin.git");
            let dir = self.work("w", &origin);
            commit(&dir, "old.ts", &key(1));
            git(&dir, &["push", "-q", "-u", "origin", "main"]);
            (dir, origin)
        }

        /// What git hands the pre-push hook for `git push <args>`, one for
        /// each address it pushes to.
        fn given(&self, dir: &Path, args: &[&str]) -> Vec<Given> {
            let hooks = format!("core.hooksPath={}", self.path("hooks").display());
            Command::new("git").args(["-c", &hooks, "push"]).args(args).current_dir(dir).env("GIVEN_DIR", self.path("given")).output().unwrap();
            let mut all = Vec::new();
            for entry in std::fs::read_dir(self.path("given")).unwrap() {
                let path = entry.unwrap().path();
                let text = std::fs::read_to_string(&path).unwrap();
                std::fs::remove_file(&path).unwrap();
                let mut parts = text.splitn(4, '\n').map(str::to_string);
                let mut next = || parts.next().unwrap_or_default();
                let (remote, address, from) = (next(), next(), next());
                all.push(Given { remote, address, fetched_from: Some(from).filter(|f| !f.is_empty()), lines: next() });
            }
            all
        }

        fn one(&self, dir: &Path, args: &[&str]) -> Given {
            let mut all = self.given(dir, args);
            assert_eq!(all.len(), 1, "git push {args:?}");
            all.remove(0)
        }
    }

    #[test]
    fn a_new_branch_sends_only_what_its_remote_lacks() {
        let fx = Fx::new();
        let (dir, origin) = fx.pushed();
        git(&dir, &["checkout", "-qb", "feat"]);
        commit(&dir, "new.ts", &key(2));
        let g = fx.one(&dir, &["origin", "feat"]);
        assert_eq!(found(&dir, &g), files(&["new.ts"]), "main is on origin by its tracking ref");
        let p = plan(&Repository::open(&dir).unwrap(), &g);
        assert_eq!((p.address, p.tips.len()), (origin, 1));
        let creds = Given { address: "https://jane:pw@example.com/acme/app.git?token=abc".into(), ..g };
        assert_eq!(plan(&Repository::open(&dir).unwrap(), &creds).address, "https://example.com/acme/app.git");
        // From a linked checkout, the same.
        let wt = fx.path("wt");
        git(&dir, &["worktree", "add", "-q", "-b", "side", wt.to_str().unwrap(), "main"]);
        commit(&wt, "side.ts", &key(3));
        assert_eq!(found(&wt, &fx.one(&wt, &["origin", "side"])), files(&["side.ts"]), "a linked checkout");
    }

    #[test]
    fn forced_deleted_and_unchanged_refs() {
        let fx = Fx::new();
        let (dir, origin) = fx.pushed();
        git(&dir, &["checkout", "-qb", "feat"]);
        commit(&dir, "a.ts", "fine");
        git(&dir, &["push", "-q", "origin", "feat"]);
        git(&dir, &["reset", "-q", "--hard", "HEAD~1"]);
        commit(&dir, "b.ts", &key(4));
        assert_eq!(found(&dir, &fx.one(&dir, &["-f", "origin", "feat"])), files(&["b.ts"]), "forced");
        // To the address itself the tracking refs don't count: the remote id
        // git gave holds main.
        assert_eq!(found(&dir, &fx.one(&dir, &["-f", &origin, "feat"])), files(&["b.ts"]), "by the remote id");
        assert_eq!(found(&dir, &fx.one(&dir, &["origin", ":feat"])), files(&[]), "a deletion sends nothing");
        // A line with nothing new sends nothing, even a file only it names.
        std::fs::write(fx.path("k.txt"), key(5)).unwrap();
        let blob = git(&dir, &["hash-object", "-w", fx.path("k.txt").to_str().unwrap()]);
        let lines = format!("refs/tags/k {blob} refs/tags/k {blob}\n");
        assert_eq!(found(&dir, &Given { remote: "origin".into(), address: origin, fetched_from: None, lines }), files(&[]));
    }

    #[test]
    fn tags_on_commits_files_and_folders_with_all_tags_and_mirror() {
        let fx = Fx::new();
        let (dir, _) = fx.pushed();
        git(&dir, &["checkout", "-qb", "a"]);
        commit(&dir, "a.ts", &key(6));
        git(&dir, &["checkout", "-q", "--detach", "main"]);
        commit(&dir, "t.ts", &key(7));
        git(&dir, &["tag", "-a", "-m", "t", "on-commit"]);
        git(&dir, &["checkout", "-q", "main"]);
        std::fs::write(fx.path("k.txt"), key(8)).unwrap();
        let blob = git(&dir, &["hash-object", "-w", fx.path("k.txt").to_str().unwrap()]);
        git(&dir, &["tag", "on-file", &blob]);
        // A folder holding only `tree.ts`, which no commit has.
        std::fs::write(fx.path("t.txt"), key(9)).unwrap();
        let leaf = Oid::from_str(&git(&dir, &["hash-object", "-w", fx.path("t.txt").to_str().unwrap()])).unwrap();
        let repo = Repository::open(&dir).unwrap();
        let mut folder = repo.treebuilder(None).unwrap();
        folder.insert("tree.ts", leaf, 0o100644).unwrap();
        git(&dir, &["tag", "-a", "-m", "t", "on-folder", &folder.write().unwrap().to_string()]);
        let tags = ["refs/tags/on-file", "t.ts", "tree.ts"];
        assert_eq!(found(&dir, &fx.one(&dir, &["--all", "origin"])), files(&["a.ts"]), "--all");
        assert_eq!(found(&dir, &fx.one(&dir, &["--tags", "origin"])), files(&tags), "--tags");
        assert_eq!(found(&dir, &fx.one(&dir, &["--mirror", "origin"])), files(&["a.ts", tags[0], tags[1], tags[2]]), "--mirror");
    }

    #[test]
    fn tracking_refs_count_only_for_the_address_the_remote_is_fetched_from() {
        let fx = Fx::new();
        let (dir, a) = fx.pushed();
        let b = fx.bare("b.git");
        git(&dir, &["config", "--add", "remote.origin.url", &b]);
        git(&dir, &["checkout", "-qb", "feat"]);
        commit(&dir, "new.ts", &key(2));
        let both = fx.given(&dir, &["origin", "feat"]);
        assert_eq!(both.len(), 2, "one push for each address");
        for g in &both {
            let want = if g.address == a { files(&["new.ts"]) } else { files(&["new.ts", "old.ts"]) };
            assert_eq!(found(&dir, g), want, "to {}", g.address);
        }
        assert_eq!(found(&dir, &fx.one(&dir, &[&a, "feat"])), files(&["new.ts", "old.ts"]), "to an address with no name");
    }

    #[test]
    fn a_custom_fetch_refspec_only_counts_the_refs_it_writes() {
        let fx = Fx::new();
        let (dir, _) = fx.pushed();
        git(&dir, &["checkout", "-qb", "feat"]);
        commit(&dir, "new.ts", &key(2));
        git(&dir, &["config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main"]);
        assert_eq!(found(&dir, &fx.one(&dir, &["origin", "feat"])), files(&["new.ts"]), "origin/main is written by it");
        // Now it writes elsewhere: neither that ref nor the one it left under
        // origin's name counts.
        git(&dir, &["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/elsewhere/*"]);
        git(&dir, &["fetch", "-q", "origin"]);
        assert_eq!(found(&dir, &fx.one(&dir, &["origin", "feat"])), files(&["new.ts", "old.ts"]));
    }

    #[test]
    fn a_commit_a_force_push_removed_from_the_remote_is_scanned() {
        let fx = Fx::new();
        let (dir, origin) = fx.pushed();
        let gone = commit(&dir, "gone.ts", &key(3));
        git(&dir, &["push", "-q", "origin", "main"]);
        git(&dir, &["push", "-q", "-f", "origin", "HEAD~1:main"]);
        git(&dir, &["--git-dir", &origin, "cat-file", "-e", &gone]);
        assert_eq!(found(&dir, &fx.one(&dir, &["origin", "main"])), files(&["gone.ts"]), "the remote stores it, no ref reaches it");
    }

    #[test]
    fn a_key_taken_out_again_is_found_and_a_merge_of_the_remotes_branch_is_not() {
        let fx = Fx::new();
        let (dir, origin) = fx.pushed();
        let other = fx.path("other");
        git(fx.0.path(), &["clone", "-q", &origin, other.to_str().unwrap()]);
        commit(&other, "r.ts", &key(4));
        git(&other, &["push", "-q", "origin", "main"]);
        git(&dir, &["checkout", "-qb", "feat"]);
        commit(&dir, "k.ts", &key(5));
        commit(&dir, "k.ts", "clean");
        git(&dir, &["fetch", "-q", "origin"]);
        git(&dir, &["merge", "-q", "--no-edit", "origin/main"]);
        assert_eq!(found(&dir, &fx.one(&dir, &["origin", "feat"])), files(&["k.ts"]));
    }

    #[test]
    fn shallow_and_partial_clones() {
        let fx = Fx::new();
        let origin = fx.bare("origin.git");
        git(Path::new(&origin), &["config", "uploadpack.allowFilter", "true"]);
        let dir = fx.work("w", &origin);
        commit(&dir, "base.ts", &key(6));
        commit(&dir, "other.ts", "fine");
        commit(&dir, "base.ts", "fine");
        git(&dir, &["push", "-q", "origin", "main"]);
        let fresh = fx.bare("fresh.git");
        let url = format!("file://{origin}");
        let (shallow, partial) = (fx.path("shallow"), fx.path("partial"));
        git(fx.0.path(), &["clone", "-q", "--depth", "2", &url, shallow.to_str().unwrap()]);
        assert_eq!(found(&shallow, &fx.one(&shallow, &[&fresh, "main"])), files(&["base.ts"]), "its oldest commit is read whole");
        git(fx.0.path(), &["clone", "-q", "--filter=blob:none", &url, partial.to_str().unwrap()]);
        assert!(found(&partial, &fx.one(&partial, &[&fresh, "main"])).1, "a blob that isn't here");
    }

    #[test]
    fn past_the_limit_or_unreadable_is_not_fully_checked() {
        let fx = Fx::new();
        let (dir, origin) = fx.pushed();
        let repo = Repository::open(&dir).unwrap();
        let sig = git2::Signature::now("t", "t@example.invalid").unwrap();
        let mut tip = repo.head().unwrap().peel_to_commit().unwrap();
        for _ in 0..401 {
            let id = repo.commit(None, &sig, &sig, "n", &tip.tree().unwrap(), &[&tip]).unwrap();
            tip = repo.find_commit(id).unwrap();
        }
        repo.reference("refs/heads/long", tip.id(), true, "t").unwrap();
        let fresh = fx.bare("fresh.git");
        assert!(found(&dir, &fx.one(&dir, &[&fresh, "long"])).1, "past the commit limit");
        let zero = "0".repeat(40);
        for lines in [format!("refs/heads/x {} refs/heads/x {zero}", "1".repeat(40)), format!("refs/heads/x {} refs/heads/x {zero}", "a".repeat(64)), "not git's".into()] {
            let g = Given { remote: "origin".into(), address: origin.clone(), fetched_from: Some(origin.clone()), lines: lines.clone() };
            assert_eq!(found(&dir, &g), (vec![], true), "{lines}");
        }
    }

    #[test]
    fn an_address_is_kept_without_its_user_password_or_query() {
        for (raw, kept) in [
            ("https://jane:s3cret@github.com/acme/app.git?access_token=abc#x", "https://github.com/acme/app.git"),
            ("https://x-token-auth:tok@bitbucket.org/acme/app", "https://bitbucket.org/acme/app"),
            ("ssh://git@host.example:2222/acme/app.git", "ssh://host.example:2222/acme/app.git"),
            ("git@github.com:acme/app.git", "github.com:acme/app.git"),
            ("jane:pw@host.example:acme/app.git", "host.example:acme/app.git"),
            ("/srv/git/app.git", "/srv/git/app.git"),
        ] {
            assert_eq!(shown_address(raw), kept, "{raw}");
        }
    }

    #[test]
    fn two_addresses_match_by_host_and_whole_path() {
        assert!(same_place("git@github.com:acme/app.git", "https://jane@GitHub.com/acme/app"));
        assert!(!same_place("https://gitlab.com/a/sub/app.git", "https://gitlab.com/b/sub/app.git"));
        assert!(!same_place("https://github.com/acme/app", "https://github.com/acme/other"));
        assert!(same_place("/srv/app.git", "/srv/app.git") && !same_place("/srv/app.git", "/srv/b.git"));
    }
}
