use super::*;
use std::path::PathBuf;

const ADDRESS: &str = "https://github.com/sample/shop.git";
const PAGE: &str = "https://github.com/sample/shop/pull/42";

fn git(dir: &Path, args: &[&str]) -> String {
    let out = std::process::Command::new("git")
        .args(["-c", "user.name=sample", "-c", "user.email=sample@example.com"])
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn commit(dir: &Path, text: &str) -> String {
    std::fs::write(dir.join("a.txt"), text).unwrap();
    git(dir, &["add", "a.txt"]);
    git(dir, &["commit", "-q", "-m", text]);
    git(dir, &["rev-parse", "HEAD"])
}

/// A pull request's author (`theirs`) and the person's checkout (`mine`) of
/// one repository, served from a folder under its address on GitHub.
struct Shop {
    _dir: tempfile::TempDir,
    served: PathBuf,
    theirs: PathBuf,
    mine: PathBuf,
}

impl Shop {
    fn new() -> Shop {
        let dir = tempfile::tempdir().unwrap();
        let (served, theirs, mine) = (dir.path().join("shop.git"), dir.path().join("theirs"), dir.path().join("mine"));
        git(dir.path(), &["init", "-q", "--bare", "-b", "main", "shop.git"]);
        git(dir.path(), &["clone", "-q", "shop.git", "theirs"]);
        git(&theirs, &["checkout", "-q", "-B", "main"]);
        commit(&theirs, "first");
        git(&theirs, &["push", "-q", "origin", "main"]);
        git(dir.path(), &["clone", "-q", "shop.git", "mine"]);
        git(&mine, &["remote", "set-url", "origin", ADDRESS]);
        git(&mine, &["config", &format!("url.{}.insteadOf", served.display()), ADDRESS]);
        Shop { _dir: dir, served, theirs, mine }
    }

    /// One more commit on the pull request; on the repository's own branch
    /// too, unless the pull request comes from a fork.
    fn push(&self, branch: Option<&str>, text: &str) -> String {
        if git(&self.theirs, &["branch", "--show-current"]) != "work" {
            git(&self.theirs, &["checkout", "-q", "-B", "work"]);
        }
        let head = commit(&self.theirs, text);
        self.serve(branch);
        head
    }

    /// The pull request's last commit written again, and pushed over it.
    fn amend(&self, branch: Option<&str>, text: &str) -> String {
        std::fs::write(self.theirs.join("a.txt"), text).unwrap();
        git(&self.theirs, &["commit", "-q", "-a", "--amend", "-m", text]);
        self.serve(branch);
        git(&self.theirs, &["rev-parse", "HEAD"])
    }

    fn serve(&self, branch: Option<&str>) {
        git(&self.theirs, &["push", "-q", "origin", "+HEAD:refs/pull/42/head"]);
        if let Some(branch) = branch {
            git(&self.theirs, &["push", "-q", "origin", &format!("+HEAD:refs/heads/{branch}")]);
        }
    }

    fn pick_within(&self, name: &str, url: Option<&str>, limit: Duration) -> AppResult<String> {
        let pull = Pull { number: 42, head_ref_name: name.into(), url: url.map(String::from) };
        let picked = tauri::async_runtime::block_on(pick(&self.mine, &pull, false, limit))?;
        assert_eq!(picked.state, "open");
        Ok(picked.branch.unwrap())
    }

    fn pick(&self, name: &str) -> AppResult<String> {
        self.pick_within(name, Some(PAGE), LIMIT)
    }

    fn tip(&self, reference: &str) -> String {
        git(&self.mine, &["rev-parse", "--verify", "-q", reference])
    }

    fn refs(&self) -> Vec<String> {
        git(&self.mine, &["for-each-ref", "--format=%(refname) %(objectname)"]).lines().map(String::from).collect()
    }
}

/// Picked again after a fix, a pull request starts from the fix, and the
/// branch the first pick made stays where it was.
#[test]
fn a_pull_request_picked_again_starts_from_its_new_head() {
    let shop = Shop::new();
    let name = "ENG-42-sign-in";
    let first = shop.push(Some(name), "try");
    assert_eq!(shop.pick(name).unwrap(), name);
    assert_eq!(shop.pick(name).unwrap(), name, "nothing new");
    let fixed = shop.push(Some(name), "fix");
    assert_eq!(shop.pick(name).unwrap(), "origin/ENG-42-sign-in");
    let (theirs, mine) = ("refs/remotes/origin/ENG-42-sign-in", "refs/heads/ENG-42-sign-in");
    assert_eq!((shop.tip(theirs), shop.tip(mine)), (fixed, first.clone()));
    // Written again, too.
    let amended = shop.amend(Some(name), "fix, better");
    assert_eq!(shop.pick(name).unwrap(), "origin/ENG-42-sign-in");
    assert_eq!((shop.tip(theirs), shop.tip(mine)), (amended, first));
    // A branch of the person's that has the head and more is what they pick.
    git(&shop.mine, &["branch", "-f", name, "origin/ENG-42-sign-in"]);
    git(&shop.mine, &["checkout", "-q", name]);
    commit(&shop.mine, "mine");
    assert_eq!(shop.pick(name).unwrap(), name);
}

/// A fork's pull request can come from its `main`: the person's own never
/// moves for it, and each head that isn't here yet gets a name of its own.
#[test]
fn a_forks_pull_request_goes_by_its_number_and_moves_nothing() {
    let shop = Shop::new();
    let main = shop.tip("refs/heads/main");
    git(&shop.mine, &["checkout", "-q", "-b", "elsewhere"]);
    let first = shop.push(None, "from a fork");
    assert_eq!(shop.pick("main").unwrap(), "pr/42");
    assert_eq!(shop.pick("main").unwrap(), "pr/42", "nothing new");
    let more = shop.push(None, "more");
    assert_eq!(shop.pick("main").unwrap(), "pr/42-2");
    let rebased = shop.amend(None, "rebased");
    assert_eq!(shop.pick("main").unwrap(), "pr/42-3");
    let at = |name: &str| shop.tip(&format!("refs/heads/{name}"));
    assert_eq!([at("pr/42"), at("pr/42-2"), at("pr/42-3"), at("main")], [first, more, rebased, main]);
}

#[test]
fn a_branch_the_person_called_like_that_stays_theirs() {
    let shop = Shop::new();
    git(&shop.mine, &["checkout", "-q", "-b", "pr/42"]);
    let theirs = commit(&shop.mine, "mine");
    let head = shop.push(None, "from a fork");
    assert_eq!(shop.pick("main").unwrap(), "pr/42-2");
    assert_eq!((shop.tip("refs/heads/pr/42"), shop.tip("refs/heads/pr/42-2")), (theirs, head));
}

/// A pull request's head is always written under its own branch name or one
/// made from its number, and every ref that was here stays as it was.
#[test]
fn a_qualified_name_changes_no_other_ref() {
    for name in [
        "heads/main", "refs/heads/main", "heads/new", "refs/heads/new", "origin/main", "remotes/origin/main",
        "refs/remotes/origin/main", "origin/new", "v1", "tags/v1", "refs/tags/v1", "tags/v2", "HEAD", "FETCH_HEAD", "stash",
    ] {
        let shop = Shop::new();
        git(&shop.mine, &["tag", "v1"]);
        std::fs::write(shop.mine.join("a.txt"), "put away").unwrap();
        git(&shop.mine, &["stash", "-q"]);
        git(&shop.mine, &["checkout", "-q", "-b", "elsewhere"]);
        let head = shop.push(None, "new");
        let before = shop.refs();
        assert_eq!(shop.pick(name).unwrap(), "pr/42", "{name}");
        let mut after = shop.refs();
        after.retain(|r| !before.contains(r));
        assert_eq!(after, [format!("refs/heads/pr/42 {head}")], "{name}");
        assert_eq!(shop.refs().len(), before.len() + 1, "{name}: none is gone or moved");
        assert_eq!(git(&shop.mine, &["branch", "--show-current"]), "elsewhere");
    }
}

/// The same with the name on the repository's own branches.
#[test]
fn a_qualified_name_of_the_repositorys_own_changes_no_other_ref() {
    for name in ["heads/main", "origin/main", "tags/v1"] {
        let shop = Shop::new();
        git(&shop.mine, &["tag", "v1"]);
        let head = shop.push(Some(name), "new");
        let before = shop.refs();
        let picked = shop.pick(name).unwrap();
        let mut after = shop.refs();
        after.retain(|r| !before.contains(r));
        assert_eq!(shop.refs().len(), before.len() + after.len(), "{name}: none is gone or moved");
        assert!(after.iter().all(|r| r.ends_with(&head)), "{name}: {after:?}");
        let base = format!("base-{picked}");
        assert!(crate::git_ops::create_branch(&shop.mine, &base, &picked).unwrap(), "{name}");
        assert_eq!(shop.tip(&format!("refs/heads/{base}")), head, "{name}: a mission starts from the head");
    }
}

#[test]
fn a_name_that_isnt_a_branchs_is_refused_before_anything_runs() {
    let shop = Shop::new();
    shop.push(None, "new");
    let before = shop.refs();
    for bad in ["-x", "--all", "a\\'; touch MADE; echo '", "a b", "a..b", "a:b", ""] {
        let err = shop.pick(bad).unwrap_err().to_string();
        assert!(err.contains("isn't a valid branch name"), "{bad:?}: {err}");
        assert!(bad.is_empty() || !err.contains(bad), "the error echoes {bad:?}: {err}");
    }
    assert_eq!(shop.refs(), before);
    assert!(!shop.mine.join("MADE").exists() && !shop.mine.join(".git/FETCH_HEAD").exists());
}

/// The pull request's repository is the one its page names, whatever the
/// project calls it.
#[test]
fn it_is_fetched_from_the_remote_at_its_repository() {
    let name = "ENG-42-sign-in";
    // Under another name.
    let shop = Shop::new();
    git(&shop.mine, &["remote", "rename", "origin", "upstream"]);
    shop.push(Some(name), "try");
    assert_eq!(shop.pick(name).unwrap(), name);
    shop.push(Some(name), "fix");
    assert_eq!(shop.pick(name).unwrap(), "upstream/ENG-42-sign-in");
    // Beside `origin`, the person's fork, which has nothing of it.
    let shop = Shop::new();
    git(&shop.mine, &["remote", "rename", "origin", "upstream"]);
    git(&shop.mine, &["remote", "add", "origin", "https://github.com/someone/shop.git"]);
    let head = shop.push(Some(name), "try");
    assert_eq!(shop.pick(name).unwrap(), name);
    assert_eq!(shop.tip("refs/heads/ENG-42-sign-in"), head);
    // On none of them: by its address.
    let shop = Shop::new();
    git(&shop.mine, &["remote", "set-url", "origin", "https://github.com/someone/shop.git"]);
    let first = shop.push(Some(name), "try");
    assert_eq!(shop.pick(name).unwrap(), name);
    let fixed = shop.push(Some(name), "fix");
    assert_eq!(shop.pick(name).unwrap(), "pr/42");
    assert_eq!((shop.tip("refs/heads/ENG-42-sign-in"), shop.tip("refs/heads/pr/42")), (first, fixed));
}

#[test]
fn a_source_is_a_remote_or_an_address_of_the_repository() {
    let dir = tempfile::tempdir().unwrap();
    crate::git_ops::init_repo(dir.path()).unwrap();
    let repo = open_repo(dir.path()).unwrap();
    let pulls = Repo::of_pull(PAGE, 42).unwrap();
    let source = |pulls: Option<&Repo>| Source::of(&repo, pulls).map(|s| (s.address, s.remote.is_some())).map_err(|e| e.to_string());
    assert!(source(None).unwrap_err().contains("no remote"));
    assert_eq!(source(Some(&pulls)).unwrap(), (ADDRESS.to_string(), false));
    // By SSH where the person's own are.
    repo.remote("mine", "git@github.com:someone/shop.git").unwrap();
    assert_eq!(source(Some(&pulls)).unwrap(), ("git@github.com:sample/shop.git".to_string(), false));
    assert_eq!(source(None).unwrap(), ("mine".to_string(), true), "the only one");
    // Any spelling of the address, an alias of the person's SSH config too.
    for (name, url) in [
        ("a", "git@work:sample/shop.git"),
        ("b", "ssh://git@ssh.github.com:443/Sample/Shop.git"),
        ("c", "https://someone@github.com/sample/shop"),
    ] {
        repo.remote(name, url).unwrap();
        assert_eq!(source(Some(&pulls)).unwrap(), (name.to_string(), true), "{url}");
        repo.remote_delete(name).unwrap();
    }
    repo.remote("elsewhere", "https://example.com/sample/shop.git").unwrap();
    assert_eq!(source(Some(&pulls)).unwrap(), ("git@github.com:sample/shop.git".to_string(), false), "the same name on another host");
    assert!(source(None).unwrap_err().contains("which of this project's remotes"));
    repo.remote("origin", ADDRESS).unwrap();
    assert_eq!(source(None).unwrap(), ("origin".to_string(), true));
    for url in ["https://github.com/sample/shop/pull/7", "https://github.com/-x/shop/pull/42", "https://github.com/sample/sh'op/pull/42", "file:///sample/shop/pull/42", "https://github.com/sample/pull/42"] {
        assert_eq!(Repo::of_pull(url, 42), None, "{url}");
    }
}

#[test]
fn a_head_that_cant_be_fetched_is_an_error_even_with_its_branch_here() {
    let shop = Shop::new();
    shop.push(Some("feat/x"), "try");
    shop.pick("feat/x").unwrap();
    std::fs::remove_dir_all(&shop.served).unwrap();
    let err = shop.pick("feat/x").unwrap_err().to_string();
    assert!(err.contains("Git said: "), "{err}");
}

/// The time is the whole pick's, and when it is up what it started is gone.
#[cfg(unix)]
#[test]
fn a_pick_ends_when_its_time_is_up() {
    use std::os::unix::fs::PermissionsExt;
    let shop = Shop::new();
    let (ssh, pid) = (shop.mine.join("ssh.sh"), shop.mine.join("pid"));
    std::fs::write(&ssh, format!("#!/bin/sh\necho $$ > '{}'\nexec sleep 60\n", pid.display())).unwrap();
    std::fs::set_permissions(&ssh, std::fs::Permissions::from_mode(0o755)).unwrap();
    git(&shop.mine, &["remote", "set-url", "origin", "git@github.com:sample/shop.git"]);
    git(&shop.mine, &["config", "core.sshCommand", &ssh.to_string_lossy()]);
    let began = std::time::Instant::now();
    let err = shop.pick_within("feat/x", Some(PAGE), Duration::from_secs(3)).unwrap_err().to_string();
    assert!(err.contains("It took longer than 3 seconds."), "{err}");
    assert!(began.elapsed() < Duration::from_secs(20));
    let pid = std::fs::read_to_string(pid).unwrap().trim().to_string();
    std::thread::sleep(Duration::from_millis(300));
    let state = std::process::Command::new("ps").args(["-o", "stat=", "-p", &pid]).output().unwrap();
    let state = String::from_utf8_lossy(&state.stdout).trim().to_string();
    assert!(state.is_empty() || state.starts_with('Z'), "still running: {state}");
}

#[test]
fn where_it_stands_is_ghs_last_line() {
    for (said, state) in [("OPEN\n", "open"), ("Welcome\nMERGED\n", "merged"), ("CLOSED", "closed")] {
        assert_eq!(state_from(Ok(said.into())).as_deref(), Some(state));
    }
    assert_eq!(state_from(Ok("Welcome\n".into())), None);
    let gone = "GraphQL: Could not resolve to a PullRequest with the number of 42.";
    assert_eq!(state_from(Err(gone.into())).as_deref(), Some("missing"));
    assert_eq!(state_from(Err("not signed in".into())), None, "not known is not gone");
}

#[test]
fn a_fetch_names_whole_refs_and_nothing_else() {
    assert_eq!(
        fetch_command("origin", "+refs/heads/it's:refs/remotes/origin/it's"),
        "git fetch --no-tags --no-prune --refmap= -- 'origin' '+refs/heads/it'\\''s:refs/remotes/origin/it'\\''s'",
    );
}

#[test]
fn freshest_branch_prefers_the_one_that_has_all_of_the_first_and_more() {
    let shop = Shop::new();
    let name = "ENG-42-x";
    let first = shop.push(Some(name), "try");
    shop.pick(name).unwrap();
    let fresh = |names: &[&str], commit: Option<&str>| {
        let names: Vec<String> = names.iter().map(|n| n.to_string()).collect();
        let f = crate::git_ops::freshest_branch(&shop.mine, &names, commit).unwrap();
        (f.branch, f.has_commit, f.apart.map(|a| (a.branch, a.has_commit)))
    };
    let both = [name, "origin/ENG-42-x"];
    let (here, there) = (name.to_string(), "origin/ENG-42-x".to_string());
    git(&shop.mine, &["fetch", "-q"]);
    assert_eq!(fresh(&both, Some(&first)), (here.clone(), Some(true), None), "the same commit: the first");
    let fixed = shop.push(Some(name), "fix");
    assert_eq!(fresh(&both, Some(&fixed)), (here.clone(), Some(false), None), "not fetched: known not to have it");
    git(&shop.mine, &["fetch", "-q"]);
    assert_eq!(fresh(&both, Some(&fixed)), (there.clone(), Some(true), None));
    assert_eq!(fresh(&["origin/ENG-42-x", name], None), (there.clone(), None, None));
    // Written again on the remote: neither has the other's commits.
    shop.amend(Some(name), "fix, better");
    git(&shop.mine, &["branch", "-f", name, "origin/ENG-42-x"]);
    git(&shop.mine, &["fetch", "-q"]);
    let amended = shop.tip("refs/remotes/origin/ENG-42-x");
    assert_eq!(fresh(&both, None), (here.clone(), None, Some((there.clone(), None))));
    assert_eq!(fresh(&both, Some(&amended)), (here.clone(), Some(false), Some((there, Some(true)))));
    assert_eq!(fresh(&[name, "origin/gone"], None), (here, None, None));
    assert!(crate::git_ops::freshest_branch(&shop.mine, &[], None).is_err());
}
