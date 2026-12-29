//! Picking a pull request (#2155): its head, as it is now, as a branch a
//! mission can start from. A pull request's head is always written under its
//! own branch name, refs are always given whole, and no branch or tag that is
//! already here ever moves.

use std::path::Path;
use std::time::Duration;

use git2::{Oid, Repository};
use tokio::time::{timeout_at, Instant};

use crate::error::{AppError, AppResult};
use crate::git_ops::{is_git_ref_arg, is_plain_branch_name, open_repo, quote_git_ref};

/// How long a pick may take in all: asking GitHub, waiting for another git
/// operation, and every fetch.
pub const LIMIT: Duration = Duration::from_secs(60);

/// The pull request to pick, as GitHub gave it.
pub struct Pull {
    pub number: u64,
    pub head_ref_name: String,
    /// Its page, which says the repository it is in.
    pub url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Picked {
    /// `open`, `closed`, `merged`, or `missing` when there is none.
    pub state: String,
    /// The branch that has its head; none when it isn't open.
    pub branch: Option<String>,
}

/// Fetch `pull`'s head and return the branch that has it. With no local
/// branch of its name, the head becomes one. With one that has the head, that
/// one. Else the remote's own (`origin/<name>`), and else, as for a fork's, a
/// branch named after the pull request (`pr/<n>`, `pr/<n>-2` when that one is
/// taken). With `only_if_open` GitHub is asked first where it stands; one it
/// can't be asked about is taken as open. An error says what went wrong in a
/// sentence that follows "Couldn't fetch PR #<n>.".
pub async fn pick(path: &Path, pull: &Pull, only_if_open: bool, limit: Duration) -> AppResult<Picked> {
    let (number, name) = (pull.number, pull.head_ref_name.as_str());
    if !is_git_ref_arg(name) {
        return Err(AppError::Other("Its head branch isn't a valid branch name.".into()));
    }
    let shell = Shell { dir: path, until: Instant::now() + limit, limit };
    let repository = pull.url.as_deref().and_then(|u| Repo::of_pull(u, number));
    let source = Source::of(&open_repo(path)?, repository.as_ref())?;

    if only_if_open {
        let of = repository.as_ref().map(|r| format!(" --repo {}", quote_git_ref(&r.for_gh()))).unwrap_or_default();
        let said = shell.run(&format!("gh pr view {number}{of} --json state --jq .state")).await?;
        if let Some(state) = state_from(said).filter(|s| s != "open") {
            return Ok(Picked { state, branch: None });
        }
    }

    let _guard = timeout_at(shell.until, crate::git_lock::git_lock(&path.to_string_lossy())).await.map_err(|_| shell.too_long())?;
    let pull_ref = format!("refs/pull/{number}/head");
    shell.fetch(&source.address, &pull_ref).await?.map_err(git_said)?;
    let head = fetched(path, &pull_ref)?;
    let picked = |branch: String| Ok(Picked { state: "open".into(), branch: Some(branch) });

    if let Some(branch) = under_its_name(path, name, head)? {
        return picked(branch);
    }
    if let Some(remote) = &source.remote {
        if let Some(branch) = on_the_remote(path, remote, name, head)? {
            return picked(branch);
        }
        // A fork's pull request has no branch there: not an error.
        let own = format!("+refs/heads/{name}:refs/remotes/{remote}/{name}");
        if shell.fetch(&source.address, &own).await?.is_ok() {
            if let Some(branch) = on_the_remote(path, remote, name, head)? {
                return picked(branch);
            }
        }
    }
    picked(after_its_number(path, number, head)?)
}

fn git_said(said: String) -> AppError {
    AppError::Other(format!("Git said: {}", crate::error::kept_output(&said)))
}

/// The commit `reference`, a whole ref, is at.
fn tip(repo: &Repository, reference: &str) -> Option<Oid> {
    repo.find_reference(reference).ok()?.peel_to_commit().ok().map(|c| c.id())
}

fn has(repo: &Repository, tip: Oid, commit: Oid) -> bool {
    tip == commit || repo.graph_descendant_of(tip, commit).unwrap_or(false)
}

/// Make branch `name` at `head`, where there is none of that name. `false`
/// when git can't have it, as with `feat/x` beside a branch `feat`.
fn make(repo: &Repository, name: &str, head: Oid) -> bool {
    repo.find_commit(head).and_then(|c| repo.branch(name, &c, false)).is_ok()
}

fn under_its_name(path: &Path, name: &str, head: Oid) -> AppResult<Option<String>> {
    let repo = open_repo(path)?;
    if !is_plain_branch_name(&repo, name) {
        return Ok(None);
    }
    let there = match tip(&repo, &format!("refs/heads/{name}")) {
        Some(at) => has(&repo, at, head),
        None => make(&repo, name, head),
    };
    Ok(there.then(|| name.to_string()))
}

/// `<remote>/<name>`, when it has `head` and no local branch goes by that.
fn on_the_remote(path: &Path, remote: &str, name: &str, head: Oid) -> AppResult<Option<String>> {
    let repo = open_repo(path)?;
    let full = format!("{remote}/{name}");
    let at = tip(&repo, &format!("refs/remotes/{full}"));
    Ok((at.is_some_and(|at| has(&repo, at, head)) && tip(&repo, &format!("refs/heads/{full}")).is_none()).then_some(full))
}

fn after_its_number(path: &Path, number: u64, head: Oid) -> AppResult<String> {
    let repo = open_repo(path)?;
    (1..100)
        .map(|n| if n == 1 { format!("pr/{number}") } else { format!("pr/{number}-{n}") })
        .find(|name| match tip(&repo, &format!("refs/heads/{name}")) {
            Some(at) => has(&repo, at, head),
            None => make(&repo, name, head),
        })
        .ok_or_else(|| AppError::Other(format!("There is no free branch name like pr/{number} here.")))
}

/// The commit the fetch of `reference` brought, from `FETCH_HEAD`, which says
/// what each of its lines is.
fn fetched(path: &Path, reference: &str) -> AppResult<Oid> {
    let repo = open_repo(path)?;
    let said = std::fs::read_to_string(repo.path().join("FETCH_HEAD"))?;
    said.lines()
        .find(|l| l.contains(&format!("'{reference}' of ")))
        .and_then(|l| Oid::from_str(l.split_whitespace().next()?).ok())
        .ok_or_else(|| AppError::Other("Its head didn't come with the fetch.".into()))
}

/// A repository on a forge, as a pull request's page or a remote names it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Repo {
    host: String,
    owner: String,
    name: String,
}

impl Repo {
    /// From `https://<host>/<owner>/<repo>/pull/<number>`.
    fn of_pull(url: &str, number: u64) -> Option<Repo> {
        let rest = url.strip_prefix("https://").or_else(|| url.strip_prefix("http://"))?;
        let parts: Vec<&str> = rest.trim_end_matches('/').split('/').collect();
        let [host, owner, name, "pull", n] = parts[..] else { return None };
        let plain = |s: &str, more: &str| {
            !s.is_empty() && !s.starts_with(['-', '.']) && s.chars().all(|c| c.is_ascii_alphanumeric() || more.contains(c))
        };
        (n == number.to_string() && plain(host, ".-:") && plain(owner, "-_.") && plain(name, "-_."))
            .then(|| Repo { host: host.into(), owner: owner.into(), name: name.into() })
    }

    fn for_gh(&self) -> String {
        crate::github::gh_repo_arg(&self.host, &self.owner, &self.name)
    }

    /// Whether `url` is this repository's address. A host with no dot is an
    /// alias from the person's SSH config, so the owner and name decide.
    fn is_at(&self, url: &crate::git_url::ParsedGitUrl) -> bool {
        self.owner.eq_ignore_ascii_case(&url.owner)
            && self.name.eq_ignore_ascii_case(&url.repo)
            && (forge(&self.host) == forge(&url.host) || (url.is_ssh && !url.host.contains('.')))
    }
}

/// A host without its port; GitHub's SSH-over-HTTPS one is GitHub.
fn forge(host: &str) -> String {
    let host = host.split(':').next().unwrap_or(host).to_ascii_lowercase();
    if host == "ssh.github.com" { "github.com".into() } else { host }
}

/// Where a pull request is fetched from.
#[derive(Debug, PartialEq, Eq)]
struct Source {
    /// A remote's name, or an address when no remote is the repository's.
    address: String,
    remote: Option<String>,
}

impl Source {
    /// The remote whose address is the pull request's repository (`origin`
    /// first), else that repository's address, by SSH where the project's
    /// other remotes on that host are. With no repository known, `origin` or
    /// the only remote.
    fn of(repo: &Repository, pulls: Option<&Repo>) -> AppResult<Source> {
        let mut names: Vec<String> =
            repo.remotes().map(|r| r.iter().filter_map(|n| n.ok().flatten()).map(String::from).collect()).unwrap_or_default();
        names.sort_by_key(|n| n != "origin");
        let by_name = |n: &String| Source { address: n.clone(), remote: Some(n.clone()) };
        let Some(pulls) = pulls else {
            return match &names[..] {
                [one] => Ok(by_name(one)),
                [first, ..] if first == "origin" => Ok(by_name(first)),
                [] => Err(AppError::Other("This project has no remote to fetch it from.".into())),
                _ => Err(AppError::Other("Nothing says which of this project's remotes it is on.".into())),
            };
        };
        // As written, and as the person's `url.<x>.insteadOf` rewrites it.
        let config = repo.config().ok();
        let addresses = |n: &String| -> Vec<crate::git_url::ParsedGitUrl> {
            let written = config.as_ref().and_then(|c| c.get_string(&format!("remote.{n}.url")).ok());
            let read = repo.find_remote(n).ok().and_then(|r| r.url().ok().map(String::from));
            written.into_iter().chain(read).filter_map(|u| crate::git_url::parse_git_url(&u)).collect()
        };
        if let Some(n) = names.iter().find(|n| addresses(n).iter().any(|a| pulls.is_at(a))) {
            return Ok(by_name(n));
        }
        let ssh = names.iter().flat_map(addresses).find(|a| a.is_ssh && forge(&a.host) == forge(&pulls.host));
        let Repo { host, owner, name } = pulls;
        let address = match ssh {
            Some(_) => format!("git@{}:{owner}/{name}.git", forge(host)),
            None => format!("https://{host}/{owner}/{name}.git"),
        };
        Ok(Source { address, remote: None })
    }
}

/// The person's login shell in the project, until the pick's time is up.
struct Shell<'a> {
    dir: &'a Path,
    until: Instant,
    limit: Duration,
}

impl Shell<'_> {
    fn too_long(&self) -> AppError {
        AppError::Other(match self.limit.as_secs() {
            60 => "It took longer than a minute.".into(),
            s => format!("It took longer than {s} seconds."),
        })
    }

    /// Run `command`: what it printed, or what it said when it failed. An
    /// error when the time is up, with it and all it started stopped.
    async fn run(&self, command: &str) -> AppResult<Result<String, String>> {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into());
        let mut cmd = tokio::process::Command::new(shell);
        cmd.arg("-l").arg("-c").arg(command).current_dir(self.dir);
        // Nobody is at a terminal to answer.
        cmd.stdin(std::process::Stdio::null()).env("GIT_TERMINAL_PROMPT", "0");
        cmd.stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).kill_on_drop(true);
        #[cfg(unix)]
        cmd.process_group(0);
        let child = cmd.spawn().map_err(|e| AppError::Other(format!("The shell couldn't start: {e}.")))?;
        let mut group = crate::routines::GroupGuard::new(child.id());
        let Ok(output) = timeout_at(self.until, child.wait_with_output()).await else {
            return Err(self.too_long());
        };
        group.disarm();
        let output = output?;
        let text = |bytes: &[u8]| String::from_utf8_lossy(bytes).trim().to_string();
        Ok(if output.status.success() { Ok(text(&output.stdout)) } else { Err(text(&output.stderr)) })
    }

    /// `git fetch` of one whole ref, and nothing beside it.
    async fn fetch(&self, address: &str, refspec: &str) -> AppResult<Result<String, String>> {
        self.run(&fetch_command(address, refspec)).await
    }
}

fn fetch_command(address: &str, refspec: &str) -> String {
    format!("git fetch --no-tags --no-prune --refmap= -- {} {}", quote_git_ref(address), quote_git_ref(refspec))
}

/// Where a pull request stands, from what `gh` said: its last line, since a
/// login shell may print before it. `None` when it doesn't say.
fn state_from(said: Result<String, String>) -> Option<String> {
    match said {
        Ok(out) => {
            let state = out.lines().last().unwrap_or("").trim().to_lowercase();
            matches!(state.as_str(), "open" | "closed" | "merged").then_some(state)
        }
        Err(e) => e.contains("Could not resolve to a PullRequest").then(|| "missing".into()),
    }
}

#[cfg(test)]
mod tests;
