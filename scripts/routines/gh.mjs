// Tiny GitHub REST client over the `gh` CLI, shared by the Node routine scripts.
// The runner is injectable so tests never touch the network.
import { execFileSync } from "node:child_process";

export const OWNER = "octopush-sh";
export const APP_REPO = `${OWNER}/octopush`;
export const WEB_REPO = `${OWNER}/octopush-web`;
export const API_REPO = `${OWNER}/octopush-api`;
export const ALL_REPOS = [APP_REPO, API_REPO, WEB_REPO];
/**
 * Epiku: a PRIVATE repo with its own lane (epiku-build.yml, epiku-review.yml).
 * Deliberately not in ALL_REPOS: the digest, the report and the audits walk
 * that list and print titles in this public repo.
 */
export const EPIKU_REPO = `${OWNER}/epiku`;
/**
 * The repos the cycle reaches as the "Octopush Cycle" GitHub App, and the
 * variable that carries each one's installation token. One variable per repo,
 * so a step never holds a token for a repo it wasn't given.
 */
const APP_TOKEN_ENV = { [WEB_REPO]: "OCTOPUSH_WEB_TOKEN", [EPIKU_REPO]: "OCTOPUSH_EPIKU_TOKEN" };
export const tokenEnvFor = (repo) => (Object.hasOwn(APP_TOKEN_ENV, repo) ? APP_TOKEN_ENV[repo] : null);
/** Private repos: nothing but numbers and commit ids of theirs may reach this public repo's logs. */
export const isPrivateLane = (repo) => repo === EPIKU_REPO;

/** Default runner: `gh api ...` → stdout. Throws on non-zero exit. */
export function ghRun(args, input, token) {
  return execFileSync("gh", ["api", ...args], {
    encoding: "utf8",
    input,
    stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
    env: token ? { ...process.env, GH_TOKEN: token } : process.env,
  });
}

/** A runner that authenticates with `token` instead of the default gh login. */
export const ghRunAs = (token) => (args, input) => ghRun(args, input, token);

/**
 * The client for a repo. In GitHub Actions the workflow's GITHUB_TOKEN (GH_TOKEN)
 * only reaches the app repo; octopush-web and epiku are reached with a
 * short-lived installation token of the "Octopush Cycle" GitHub App
 * (OCTOPUSH_WEB_TOKEN, OCTOPUSH_EPIKU_TOKEN: one per repo, never shared),
 * which fixed workflow steps mint and never hand to an agent. Without it, the
 * default login is used (on a Mac, the owner's `gh` setup).
 */
export function ghForRepo(repo, env = process.env) {
  const key = tokenEnvFor(repo);
  if (key && env[key]) return makeGh(ghRunAs(env[key]));
  // Epiku is private: in Actions the workflow's own token can't see it, and
  // falling back to it would only turn a missing token into a confusing 404.
  if (repo === EPIKU_REPO && env.GITHUB_ACTIONS === "true") throw new Error(`${key} is not set: ${EPIKU_REPO} is reached only with the Octopush Cycle App's installation token`);
  return makeGh();
}
/** Is octopush-web reachable with its own token in this process? */
export const hasWebToken = (env = process.env) => !!env.OCTOPUSH_WEB_TOKEN;

export function makeGh(run = ghRun) {
  const parse = (out) => (out && out.trim() ? JSON.parse(out) : null);
  const gh = {
    get: (path) => parse(run([path])),
    /** GET a non-JSON body as text (e.g. a job's log). */
    raw: (path) => run([path]),
    /** GET every page of a list endpoint (per_page=100), up to `max` items. */
    list(path, max = 1000) {
      const sep = path.includes("?") ? "&" : "?";
      const items = [];
      for (let page = 1; items.length < max; page++) {
        const batch = parse(run([`${path}${sep}per_page=100&page=${page}`])) ?? [];
        const arr = Array.isArray(batch) ? batch : batch.items ?? batch.workflow_runs ?? [];
        items.push(...arr);
        if (arr.length < 100) break;
      }
      return items.slice(0, max);
    },
    /** POST/PATCH/PUT/DELETE with a JSON body. */
    send(method, path, body) {
      return parse(run(["-X", method, path, "--input", "-"], JSON.stringify(body ?? {})));
    },
    /**
     * A GraphQL query or mutation, only for what REST lacks (main's merge
     * queue: merge-queue.mjs). Throws on GraphQL errors, which can come back
     * with HTTP 200.
     */
    graphql(query, variables = {}) {
      const res = parse(run(["-X", "POST", "graphql", "--input", "-"], JSON.stringify({ query, variables })));
      if (Array.isArray(res?.errors) && res.errors.length) {
        throw Object.assign(new Error(`GraphQL: ${res.errors.map((e) => e?.message ?? "error").join("; ")}`), { graphqlErrors: res.errors });
      }
      return res;
    },
    viewer: () => gh.get("user").login,
  };
  return gh;
}

/**
 * The reason a failed `gh api` call gives. Node's error message starts with
 * "Command failed: gh api …"; gh's own message is in stderr, from its first
 * `gh: ` line on (a GraphQL answer with several errors continues on the next
 * lines; a later `gh: ` line can be a hint). Falls back to stderr's last line,
 * then to the message's first.
 */
export function ghReason(e) {
  const lines = String(e?.stderr ?? "").split("\n").map((l) => l.trim());
  const at = lines.findIndex((l) => l.startsWith("gh: "));
  if (at >= 0) return lines.slice(at).filter(Boolean).map((l) => l.replace(/^gh: /, "")).join("; ");
  // No gh message (a network error, say): stderr's last line, else the error's first.
  return lines.filter(Boolean).pop() ?? String(e?.message ?? e).split("\n")[0];
}

// GraphQL error types and messages that say GitHub couldn't serve the call at
// all (limits, its own failures), not that it refused this request.
// FORBIDDEN (the App's access) is not among them: it won't heal on its own, so it counts.
const SYSTEMIC_TYPES = /^(RATE_LIMITED|INTERNAL|SERVICE_UNAVAILABLE|TIMEOUT)$/i;
const SYSTEMIC_TEXT = /rate limit|timed? ?out|timeout|something went wrong|try again later|abuse/i;

/**
 * Did GitHub answer a GraphQL call with errors about the request itself (a
 * refusal), rather than fail to answer it (an HTTP error status such as 5xx,
 * 429 or 403, a timeout, a rate limit, the network)? A GraphQL FORBIDDEN (the
 * App's access) is a refusal: it won't heal on its own. `gh api`
 * exits 1 on both; only an answer with GraphQL `errors` and no HTTP error is a
 * refusal. Anything it can't place is not one.
 */
export function graphqlRefusal(e) {
  const stderr = String(e?.stderr ?? "");
  let errors = Array.isArray(e?.graphqlErrors) ? e.graphqlErrors : null;
  if (!errors) { try { const body = JSON.parse(String(e?.stdout ?? "")); if (Array.isArray(body?.errors)) errors = body.errors; } catch { /* not a JSON answer */ } }
  // gh printed its message but not the body: a `gh: ` line with no HTTP status is a GraphQL answer.
  if (!errors && /^gh: /m.test(stderr) && !/\bHTTP \d{3}\b/.test(stderr)) errors = [{ message: ghReason(e) }];
  if (!errors?.length) return false;
  if (/\bHTTP \d{3}\b/.test(stderr)) return false;
  if (errors.some((x) => SYSTEMIC_TYPES.test(String(x?.type ?? "")) || SYSTEMIC_TEXT.test(String(x?.message ?? "")))) return false;
  return !SYSTEMIC_TEXT.test(stderr);
}

/** success | pending | failure | none — latest "CI" workflow run for a commit. */
/**
 * Run outcomes that say nothing about the code: a bot's pull_request run
 * waiting for approval ("action_required"), a run superseded by a newer one
 * ("cancelled"), skipped or stale runs. They're ignored.
 */
export const NON_VERDICT = ["action_required", "cancelled", "skipped", "stale", "neutral"];

/** ci.yml's job that waits for a macOS runner to be free (scripts/macos-turn.mjs). */
export const TURN_JOB = "macos-turn";
/**
 * The jobs that test nothing: that one, and the one that asks for a re-run.
 * However they end, they are never why a run failed (lib.sh HELPER_JOB is the
 * same list).
 */
export const HELPER_JOBS = [TURN_JOB, "rerun-starved"];

/**
 * A failed run that only lost its runners (lib.sh ci_starved_run_for): every
 * job that didn't succeed or skip was cancelled before any step ran — GitHub's
 * "job was not acquired by Runner" when macOS capacity runs out. It says
 * nothing about the code (rerun-starved.sh re-runs it). A job that hit its
 * timeout is also "cancelled", but it ran steps: that is a real result. A run
 * that lost only HELPER_JOBS counts as starved too: not green, not red.
 * It reads the jobs of the attempt `run` tells of: once a re-run has landed, the
 * run's latest jobs are the new attempt's, still queued. An empty list, or a job
 * that hasn't settled, is no starvation: the run reads as red, and nothing merges.
 */
export function starvedRun(gh, repo, run) {
  if (run?.status !== "completed" || run.conclusion !== "failure") return false;
  const bad = (gh.get(`repos/${repo}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`)?.jobs ?? [])
    .filter((j) => !["success", "skipped"].includes(j.conclusion ?? ""));
  return bad.length > 0 && bad.every((j) => HELPER_JOBS.includes(j.name) || (j.conclusion === "cancelled" && !(j.steps ?? []).length));
}

/** At most this many starved runs are looked through for a commit's verdict. */
const STARVED_LOOKBACK = 3;

/** A commit's "CI" runs that are not superseded, parked or skipped, oldest first. */
export const ciRuns = (gh, repo, sha) =>
  (gh.get(`repos/${repo}/actions/runs?head_sha=${sha}&per_page=50`)?.workflow_runs ?? [])
    .filter((r) => r.name === "CI" && !(r.status === "completed" && NON_VERDICT.includes(r.conclusion)) && r.status !== "waiting")
    .sort((a, b) => (a.created_at < b.created_at ? -1 : 1));

/** The newest "CI" run for a commit that says something about the code (not superseded, not starved), or null. */
export function latestCiRun(gh, repo, sha) {
  const runs = ciRuns(gh, repo, sha);
  for (let i = runs.length - 1, looked = 0; i >= 0; i--) {
    if (looked < STARVED_LOOKBACK && runs[i].conclusion === "failure") {
      looked++;
      if (starvedRun(gh, repo, runs[i])) continue;
    }
    return runs[i];
  }
  return null;
}

/** Attempts a starved run gets in all (lib.sh STARVED_MAX_ATTEMPTS is the same number). */
export const STARVED_MAX_ATTEMPTS = 8;
/** Nobody has re-run it for over 3 h, though each nightly build and review sweeps, every 2 h (rerun-starved.sh). */
export const STARVED_LEFT_MS = 3 * 3600e3;
/**
 * Of a commit's runs (oldest first), the newest one, when it is starved with its
 * attempts used up or STARVED_LEFT_MS gone by, and no other run gave the commit a
 * verdict or still may. Else null.
 */
export function stuckRun(gh, repo, runs, now = Date.now()) {
  const last = runs.at(-1);
  if (!last || !runs.every((r) => starvedRun(gh, repo, r))) return null;
  return last.run_attempt >= STARVED_MAX_ATTEMPTS || !(now - Date.parse(last.updated_at) <= STARVED_LEFT_MS) ? last : null;
}

export function ciStatus(gh, repo, sha) {
  const last = latestCiRun(gh, repo, sha);
  if (!last) return "none";
  if (last.status !== "completed") return "pending";
  return last.conclusion === "success" ? "success" : "failure";
}

/** First-parent commits of main looked at when its head has no verdict yet (a merge whose CI is running). */
export const MAIN_LOOKBACK = 5;
const FAILED_JOB = ["failure", "timed_out", "startup_failure"];

/** Has a still-running CI run on `sha` already failed a job? (ci.yml starts the builder from inside that run.) */
function failingWhileRunning(gh, repo, sha) {
  const run = latestCiRun(gh, repo, sha);
  if (!run || run.status === "completed") return false;
  return (gh.get(`repos/${repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`)?.jobs ?? []).some((j) => !HELPER_JOBS.includes(j.name) && FAILED_JOB.includes(j.conclusion));
}

/**
 * main's CI: `{ state, sha, redSha }`. `state` is
 *   green   — the newest verdict on main's first-parent line is a pass;
 *   red     — it is a failure (`redSha` is the commit it failed on), or a job of
 *             the head's running CI has already failed;
 *   unknown — no verdict on the last MAIN_LOOKBACK commits (nothing pauses).
 * A head whose CI is still running or never ran (a release merge) inherits the
 * verdict of its first parent, so "red" lasts until a newer commit is green —
 * that is what pauses auto-merge. Whether main's HEAD itself is red
 * (`redSha === sha`, headIsRed) is what files the "main is red" issue: a fix
 * that just merged, its CI still running, must not open a new one.
 * API errors propagate: each caller decides what "can't tell" means.
 */
export function mainCi(gh, repo = APP_REPO) {
  let ref = "main";
  let head = null;
  for (let i = 0; i < MAIN_LOOKBACK; i++) {
    const c = gh.get(`repos/${repo}/commits/${ref}`);
    if (!c?.sha) break;
    head ??= c.sha;
    const st = ciStatus(gh, repo, c.sha);
    if (st === "success") return { state: "green", sha: head, redSha: null };
    if (st === "failure") return { state: "red", sha: head, redSha: c.sha };
    if (st === "pending" && failingWhileRunning(gh, repo, c.sha)) return { state: "red", sha: head, redSha: c.sha };
    ref = c.parents?.[0]?.sha;
    if (!ref) break;
  }
  return { state: "unknown", sha: head, redSha: null };
}
/** Did CI fail on main's head commit itself (not inherited from its parent)? */
export const headIsRed = (health) => health?.state === "red" && !!health.sha && health.redSha === health.sha;

/**
 * The open release PR (release-beta.sh's `release/vX.Y.Z` branch of this repo
 * into main), by number, or null. While one is open, auto-merge waits: a merge
 * would make the release PR's merge commit a main its CI never tested (#1063).
 */
export const RELEASE_BRANCH = /^release\/v\d+\.\d+\.\d+$/;
/**
 * A release run lasts at most nightly-release.yml's job timeout (355 min). A release
 * PR untouched for longer was left by a run that was killed: it no longer pauses
 * anything (the next release run reuses or closes it).
 */
export const RELEASE_PR_STALE_MS = 6 * 3600e3;
export function openReleasePr(gh, repo = APP_REPO, now = Date.now()) {
  return gh.list(`repos/${repo}/pulls?state=open`)
    .find((p) => RELEASE_BRANCH.test(p.head?.ref ?? "") && p.head?.repo?.full_name === repo && p.base?.ref === "main"
      && !(now - Date.parse(p.updated_at) > RELEASE_PR_STALE_MS))?.number ?? null;
}

export const labelsOf = (issueOrPr) => (issueOrPr.labels ?? []).map((l) => (typeof l === "string" ? l : l.name));

/**
 * Make agent-written text safe to post: neutralise HTML comments, so text from
 * an agent can never carry a routine marker (`<!-- octopush-… -->`) — the
 * review verdicts, digest maps and applied-answer records are such markers.
 */
export const sanitize = (text) => String(text ?? "").replace(/<!--/g, "&lt;!--").replace(/-->/g, "--&gt;");

/**
 * Private lanes (epiku): an error's message is never printed. A failed command's
 * message carries its command line and its stderr, a JSON parse error quotes
 * the text it choked on — and this repo's log is public. Only a fixed reason
 * code leaves: the HTTP status or exit status, or the text of an error made
 * with `safeError` (written here, with nothing of the private repo in it).
 * On for the whole process once a script learns its repo is private
 * (`markPrivate`), or from the workflow (OCTOPUSH_QUIET_ERRORS=1).
 */
export const quietErrors = (env = process.env) => env.OCTOPUSH_QUIET_ERRORS === "1";
export function markPrivate(repo, env = process.env) { if (isPrivateLane(repo)) env.OCTOPUSH_QUIET_ERRORS = "1"; }
export const safeError = (msg) => Object.assign(new Error(msg), { safe: true });
export function quietMessage(e) {
  if (e?.safe === true) return String(e.message);
  const http = /\(HTTP (\d{3})\)/.exec(String(e?.stderr ?? "") + String(e?.message ?? ""))?.[1];
  const code = http ? `HTTP ${http}` : Number.isInteger(e?.status) ? `exit ${e.status}` : /^E[A-Z0-9]{2,12}$/.test(e?.code ?? "") ? e.code : "error";
  return `failed (${code}); details withheld from this public log`;
}

/**
 * Report a script's fatal error. In GitHub Actions it is also an annotation,
 * which shows on the run's summary page (and through the checks API) without
 * opening the logs.
 */
export function reportFatal(name, e) {
  const msg = quietErrors() ? quietMessage(e) : String(e?.message ?? e);
  console.error(`${name}: ${msg}`);
  if (process.env.GITHUB_ACTIONS === "true") {
    const one = msg.slice(0, 1500).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
    console.log(`::error title=${name}::${one}`);
  }
}
