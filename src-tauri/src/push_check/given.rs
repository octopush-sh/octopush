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

use crate::secret_scan::{fetches, held_refs, remote_settings};
use git2::{ObjectType, Oid, Repository};
use std::collections::HashMap;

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
    /// git's lines: `<local ref> <local id> <remote ref> <remote id>`, each
    /// with its line end. Empty when git had nothing to send: whoever carries
    /// them must tell that from a message that was lost.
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
    /// What couldn't be read: a line that isn't git's, or is cut, and an id
    /// that isn't here. Any of it makes the scan "Not fully checked". (A
    /// SHA-256 repository never gets this far: `git2` can't open one.)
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
/// remote, when the address git gave is the one the remote is fetched from
/// and no line says otherwise ([`tracking`]).
pub fn plan(repo: &Repository, given: &Given) -> Plan {
    let mut plan = Plan { address: shown_address(&given.address), ..Default::default() };
    if !given.lines.is_empty() && !given.lines.ends_with('\n') {
        plan.unread.push("the rest of the last line".into());
    }
    let mut there = Vec::new();
    for (n, line) in given.lines.lines().enumerate().filter(|(_, l)| !l.trim().is_empty()) {
        let fields: Vec<&str> = line.split(' ').collect();
        let &[local_ref, local, remote_ref, remote] = fields.as_slice() else {
            plan.unread.push(format!("line {}", n + 1));
            continue;
        };
        if ![local, remote].iter().all(|id| matches!(id.len(), 40 | 64) && id.bytes().all(|b| b.is_ascii_hexdigit())) {
            plan.unread.push(format!("line {}", n + 1));
            continue;
        }
        // The remote's ref reaches it there, whatever this line does to it.
        if let Ok(id) = Oid::from_str(remote) {
            there.push((remote_ref, id));
            if let Some(Sent::Commit(held)) = sent(repo, id) {
                plan.held.push(held);
            }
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
        plan.held.extend(tracking(repo, &given.remote, &there));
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
/// repository, and git pushes to the one address it has, which is the one it
/// is fetched from. A push to an address with no name, or to one of several
/// (a push to any of them writes the same refs) or of its own for pushing,
/// has only git's remote ids.
fn fetched_here(repo: &Repository, given: &Given) -> bool {
    let set = |key| remote_settings(repo, key).unwrap_or_default().iter().filter(|(name, _)| *name == given.remote).count();
    set("url") == 1 && set("pushurl") < 2 && given.fetched_from.as_deref().is_some_and(|from| same_place(&given.address, from))
}

/// The commits `remote`'s tracking refs point at: of the ones [`held_refs`]
/// takes, those its own fetch refspecs write. `there` is what git just read
/// on the remote for each ref it pushes: a record that says otherwise is out
/// of date and doesn't count, and nor does any when the default branch isn't
/// there (another repository has the address now). `origin/HEAD` only
/// repeats another ref.
fn tracking(repo: &Repository, remote: &str, there: &[(&str, Oid)]) -> Vec<Oid> {
    let mut own = fetches(repo).unwrap_or_default();
    own.retain(|f| f.remote == remote);
    let mut told: HashMap<String, Vec<Oid>> = HashMap::new();
    for (theirs, id) in there {
        own.iter().filter_map(|f| f.writes_to(theirs)).for_each(|ours| told.entry(ours).or_default().push(*id));
    }
    let (heads, mut held): (Vec<_>, Vec<_>) = held_refs(repo, remote).unwrap_or_default().into_iter().partition(|r| r.symbolic.is_some());
    held.retain(|r| own.iter().any(|f| f.writes(&r.name)));
    let default = |name: &str| {
        heads.iter().any(|h| h.symbolic.as_deref() == Some(name)) || ["main", "master"].iter().any(|b| name == format!("refs/remotes/{remote}/{b}"))
    };
    let gone = |name: &str| told.get(name).is_some_and(|ids| ids.iter().any(Oid::is_zero));
    if held.iter().any(|r| default(&r.name) && gone(&r.name)) {
        return Vec::new();
    }
    held.iter().filter(|r| told.get(&r.name).is_none_or(|ids| ids.iter().all(|id| Some(*id) == r.id))).map(|r| r.commit).collect()
}

/// Whether two addresses name one repository: the same [`Place`] when both
/// read as a remote's address ([`crate::git_url::parse_git_url`]), else the
/// same text.
fn same_place(one: &str, other: &str) -> bool {
    match (place(one), place(other)) {
        (Some(a), Some(b)) => (a.host, a.path, a.query) == (b.host, b.path, b.query) && (a.ssh.is_none() || b.ssh.is_none() || a.ssh == b.ssh),
        _ => one == other,
    }
}

struct Place {
    host: String,
    /// The whole path, so another project of a nested group never matches.
    path: String,
    query: String,
    /// Over ssh, the user, and whether the path starts at the root: one that
    /// doesn't starts in that user's own folder.
    ssh: Option<(Option<String>, bool)>,
}

fn place(address: &str) -> Option<Place> {
    let parsed = crate::git_url::parse_git_url(address)?;
    let url = parsed.raw.as_str();
    let (path, rooted) = match url.split_once("://") {
        Some((_, rest)) => (rest.split_once('/')?.1, true),
        None => url.split_once('@')?.1.split_once(':').map(|(_, path)| (path, path.starts_with('/')))?,
    };
    let (path, query) = path.split_at(path.find(['?', '#']).unwrap_or(path.len()));
    let path = path.trim_matches('/');
    Some(Place {
        host: parsed.host.to_ascii_lowercase(),
        path: path.strip_suffix(".git").unwrap_or(path).to_string(),
        query: query.to_string(),
        ssh: parsed.is_ssh.then_some((parsed.user, rooted)),
    })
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
            git(self.0.path(), &["init", "-q", "-b", "main", "--bare", name]);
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
        git(&dir, &["checkout", "-qb", "feat"]);
        commit(&dir, "new.ts", &key(2));
        let all = files(&["new.ts", "old.ts"]);
        assert_eq!(found(&dir, &fx.one(&dir, &[&a, "feat"])), all, "to an address with no name");
        git(&dir, &["config", "remote.origin.pushurl", &b]);
        assert_eq!(found(&dir, &fx.one(&dir, &["origin", "feat"])), all, "to an address of its own for pushing");
        git(&dir, &["config", "--add", "remote.origin.pushurl", &a]);
        let both = fx.given(&dir, &["origin", "feat"]);
        assert_eq!(both.len(), 2, "one push for each address");
        for g in &both {
            assert_eq!(found(&dir, g), all, "a push to the other writes the same refs");
        }
        git(&dir, &["config", "--unset-all", "remote.origin.pushurl"]);
        assert_eq!(found(&dir, &fx.one(&dir, &["origin", "feat"])), files(&["new.ts"]), "to the one it is fetched from");
    }

    #[test]
    fn a_custom_fetch_refspec_only_counts_the_refs_it_writes() {
        let fx = Fx::new();
        let (dir, _) = fx.pushed();
        git(&dir, &["checkout", "-qb", "feat"]);
        commit(&dir, "new.ts", &key(2));
        for main in ["+refs/heads/main:refs/remotes/origin/main", "main:remotes/origin/main"] {
            git(&dir, &["config", "remote.origin.fetch", main]);
            assert_eq!(found(&dir, &fx.one(&dir, &["origin", "feat"])), files(&["new.ts"]), "origin/main is written by it");
        }
        // Now it writes elsewhere: neither that ref nor the one it left under
        // origin's name counts.
        git(&dir, &["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/elsewhere/*"]);
        git(&dir, &["fetch", "-q", "origin"]);
        assert_eq!(found(&dir, &fx.one(&dir, &["origin", "feat"])), files(&["new.ts", "old.ts"]));
    }

    /// The remote `name`, fetched into `refs/remotes/<into>/`, by the config
    /// alone: a newer git won't add one named like a part of another.
    fn add_remote(dir: &Path, name: &str, address: &str, into: &str) {
        git(dir, &["config", &format!("remote.{name}.url"), address]);
        git(dir, &["config", &format!("remote.{name}.fetch"), &format!("+refs/heads/*:refs/remotes/{into}/*")]);
        git(dir, &["fetch", "-q", name]);
    }

    #[test]
    fn a_ref_another_remote_writes_too_doesnt_count() {
        for alice_first in [false, true] {
            let fx = Fx::new();
            let (dir, _) = fx.pushed();
            let (team, alice) = (fx.bare("team.git"), fx.bare("alice.git"));
            git(&dir, &["push", "-q", &team, "main"]);
            git(&dir, &["checkout", "-qb", "hers"]);
            commit(&dir, "hers.ts", &key(20));
            git(&dir, &["push", "-q", &alice, "hers"]);
            git(&dir, &["checkout", "-q", "-B", "alice/theirs", "main"]);
            commit(&dir, "theirs.ts", &key(21));
            git(&dir, &["push", "-q", &team, "alice/theirs"]);
            let mut remotes = [("team", &team), ("team/alice", &alice)];
            if alice_first {
                remotes.reverse();
            }
            remotes.iter().for_each(|(name, address)| add_remote(&dir, name, address, name));
            assert_eq!(found(&dir, &fx.one(&dir, &["team", "hers"])), files(&["hers.ts"]), "only alice's remote has it");
            let (names, _) = found(&dir, &fx.one(&dir, &["team/alice", "alice/theirs"]));
            assert!(names.contains(&"theirs.ts".to_string()), "a branch of team's: {names:?}");
        }
        // Two remotes fetched into one place.
        let fx = Fx::new();
        let (dir, _) = fx.pushed();
        let fork = fx.bare("fork.git");
        git(&dir, &["checkout", "-qb", "topic"]);
        commit(&dir, "topic.ts", &key(22));
        git(&dir, &["push", "-q", &fork, "topic"]);
        add_remote(&dir, "fork", &fork, "origin");
        assert_eq!(found(&dir, &fx.one(&dir, &["origin", "topic"])), files(&["old.ts", "topic.ts"]), "origin/main may be the fork's");
    }

    #[test]
    fn a_record_gits_own_line_contradicts_doesnt_count() {
        // The address now names a new, empty repository. `origin/HEAD` says
        // what `origin/main` said, and `origin/dev` is as old.
        let fx = Fx::new();
        let (dir, origin) = fx.pushed();
        git(&dir, &["remote", "set-head", "origin", "main"]);
        git(&dir, &["remote", "set-url", "origin", &fx.bare("new.git")]);
        git(&dir, &["update-ref", "refs/remotes/origin/dev", "main"]);
        for fetch in ["main:refs/remotes/origin/main", "+refs/heads/*:refs/remotes/origin/*"] {
            git(&dir, &["config", "remote.origin.fetch", fetch]);
            assert_eq!(found(&dir, &fx.one(&dir, &["origin", "main"])), files(&["old.ts"]), "a new repository");
        }
        git(&dir, &["remote", "set-url", "origin", &origin]);

        // Somebody else deletes the branch, then takes the commit off main.
        let other = fx.path("other");
        git(fx.0.path(), &["clone", "-q", &origin, other.to_str().unwrap()]);
        git(&dir, &["checkout", "-qb", "feat"]);
        commit(&dir, "feat.ts", &key(23));
        git(&dir, &["push", "-q", "origin", "feat", "feat:main"]);
        git(&other, &["push", "-q", "origin", ":feat"]);
        let to_feat = fx.one(&dir, &["origin", "feat"]);
        assert_eq!(found(&dir, &to_feat), files(&[]), "main still has it");
        git(&other, &["push", "-q", "-f", "origin", "main"]);
        assert_eq!(found(&dir, &fx.one(&dir, &["origin", "feat", "feat:main"])), files(&["feat.ts"]), "a deleted branch, and main put back");
        // The same, with a commit of theirs that isn't here.
        commit(&other, "ok.ts", "fine");
        git(&other, &["push", "-q", "-f", "origin", "main"]);
        git(&dir, &["update-ref", "-d", "refs/remotes/origin/feat"]);
        let names = found(&dir, &fx.one(&dir, &["-f", "origin", "feat:main"])).0;
        assert!(names.contains(&"feat.ts".to_string()), "main replaced: {names:?}");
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
    fn the_name_of_a_tag_on_a_file_turns_no_rule_off() {
        let fx = Fx::new();
        let (dir, _) = fx.pushed();
        let random = |seed| key(seed).trim_end_matches('"').rsplit('_').next().unwrap().to_string();
        let jwt = format!("eyJ{}.eyJ{}.{}", random(24), random(25), random(26));
        let named = [("plain", random(27)), ("tests/x", random(27)), ("v1.test.ts", random(27)), ("deps/package-lock.json", random(27)), ("docs/README.md", jwt)];
        for (tag, value) in named {
            std::fs::write(fx.path("k.txt"), format!("client_secret = \"{value}\"\n")).unwrap();
            let blob = git(&dir, &["hash-object", "-w", fx.path("k.txt").to_str().unwrap()]);
            git(&dir, &["tag", tag, &blob]);
            let name = format!("refs/tags/{tag}");
            assert_eq!(found(&dir, &fx.one(&dir, &["origin", &name])), files(&[&name]));
        }
    }

    #[test]
    fn a_name_that_is_no_remote_here_has_no_record() {
        let fx = Fx::new();
        let (dir, origin) = fx.pushed();
        let head = git(&dir, &["rev-parse", "HEAD"]);
        git(&dir, &["update-ref", "refs/remotes/gone/main", "HEAD"]);
        let lines = format!("refs/heads/main {head} refs/heads/x {}\n", "0".repeat(40));
        for remote in ["gone", "ori\0gin", "origin\n", "", "origin/", &origin] {
            let g = Given { remote: remote.into(), address: origin.clone(), fetched_from: Some(origin.clone()), lines: lines.clone() };
            assert_eq!(found(&dir, &g), files(&["old.ts"]), "{remote:?}");
        }
        let g = Given { remote: "origin".into(), address: origin.clone(), fetched_from: Some(origin), lines };
        assert_eq!(found(&dir, &g), files(&[]), "origin has one");
    }

    /// What a walk, a folder or a file leaves unread is never clean.
    #[test]
    fn what_cant_be_read_whole_is_not_fully_checked() {
        let fx = Fx::new();
        let (dir, origin) = fx.pushed();
        let zero = "0".repeat(40);
        let unread = |id: &str| {
            let lines = format!("refs/tags/x {id} refs/tags/x {zero}\n");
            let c = given_files(&dir, &Given { remote: "origin".into(), address: origin.clone(), fetched_from: None, lines }).unwrap();
            assert!(c.partial, "{id}");
            c.unscanned
        };
        // A commit whose parent isn't here, and nothing says why.
        let tree = git(&dir, &["rev-parse", "HEAD^{tree}"]);
        std::fs::write(fx.path("c"), format!("tree {tree}\nparent {}\nauthor t <t@e> 1 +0000\ncommitter t <t@e> 1 +0000\n\nx\n", "1".repeat(40))).unwrap();
        let cut = git(&dir, &["hash-object", "-t", "commit", "-w", "--literally", fx.path("c").to_str().unwrap()]);
        assert_eq!(unread(&cut), [format!("commit {cut}")]);
        // A folder with one in it that isn't here.
        let mut raw = b"40000 sub\0".to_vec();
        raw.extend([0x22; 20]);
        std::fs::write(fx.path("t"), raw).unwrap();
        let folder = git(&dir, &["hash-object", "-t", "tree", "-w", "--literally", fx.path("t").to_str().unwrap()]);
        assert_eq!(unread(&folder), [format!("tree {folder}")]);
        // Two files past the limit together, neither alone.
        let ids: Vec<String> = ["a", "b"]
            .iter()
            .map(|name| {
                std::fs::write(fx.path(name), name.repeat(9 * 1024 * 1024)).unwrap();
                git(&dir, &["hash-object", "-w", fx.path(name).to_str().unwrap()])
            })
            .collect();
        let lines: String = ids.iter().map(|id| format!("refs/tags/{id} {id} refs/tags/{id} {zero}\n")).collect();
        let c = given_files(&dir, &Given { remote: "origin".into(), address: origin.clone(), fetched_from: None, lines }).unwrap();
        assert_eq!((c.partial, c.unscanned), (true, vec![format!("refs/tags/{0}@{0}", ids[1])]), "the first one used up most of it");
        assert_eq!(unread(&"3".repeat(40)), [format!("refs/tags/x {}", "3".repeat(40))]);
    }

    #[test]
    fn a_cut_message_or_a_sha_256_repository_is_never_clean() {
        let fx = Fx::new();
        let (dir, origin) = fx.pushed();
        let given = |lines: &str| Given { remote: "origin".into(), address: origin.clone(), fetched_from: Some(origin.clone()), lines: lines.into() };
        let whole = fx.one(&dir, &["origin", "main:copy"]).lines;
        assert_eq!(found(&dir, &given(&whole)), files(&[]));
        let twice = format!("{whole}{whole}");
        assert!(found(&dir, &given(&twice[..twice.len() - 1])).1, "git ends each line");
        assert_eq!(found(&dir, &given("")), files(&[]), "no line: nothing to send");
        let sha256 = fx.path("sha256");
        git(fx.0.path(), &["init", "-q", "--object-format=sha256", sha256.to_str().unwrap()]);
        assert!(given_files(&sha256, &given(&whole)).is_err());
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
        // An ssh path can start at the user's own folder.
        assert!(!same_place("alice@host.example:proj/app", "bob@host.example:proj/app"));
        assert!(same_place("git@github.com:acme/app.git", "git@github.com:acme/app"));
        assert!(!same_place("git@host.example:acme/app", "ssh://git@host.example/acme/app"));
        assert!(same_place("git@host.example:/srv/app", "ssh://git@host.example/srv/app"));
        assert!(!same_place("https://host.example/x/git?repo=a", "https://host.example/x/git?repo=b"));
    }
}
