#!/usr/bin/env node
// The wait of ci.yml's `macos-turn` job (docs/ROUTINES.md "Whose turn it is on
// macOS"): GitHub mostly gives this repo one macOS runner, and cancels a job
// that finds none in about 15 minutes. So a pull request's `backend` waits here,
// on Linux, until its turn, and main and the releases go first.
//
//   node scripts/macos-turn.mjs     (reads GITHUB_REPOSITORY and GITHUB_RUN_ID)
//
// It decides nothing but when `backend` starts. It always exits 0: at its turn,
// within MAX_WAIT_MS, or as soon as GitHub doesn't answer. It only reads.
//
// All of the repo's workflows share 1,000 requests an hour, so it looks every
// other minute, and a look costs one while the run it waits for is still in the
// way; only when that one has moved does it list the runs again.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { makeGh, ghReason } from "./routines/gh.mjs";

export const LOOK_MS = 2 * 60e3;
export const MAX_WAIT_MS = 45 * 60e3;
/**
 * Older pull requests that may be ahead when this one goes on. None: GitHub's
 * line isn't first come, first served, and with one runner the second in it
 * finds none in time.
 */
export const MAX_AHEAD = 0;
/**
 * How long a job of main's or a release's that found no runner still counts as
 * to come. rerun-starved.yml asks for its next attempt in a minute or two, and
 * until then nothing else says that main still needs the runner.
 */
export const GRACE_MS = 2 * 60e3;

const CI = ".github/workflows/ci.yml";
const RELEASE = ".github/workflows/release.yml";
// release/vX.Y.Z is the release PR's; release-check/vX.Y.Z, CI on a release's merge (release-beta.sh).
const RELEASE_BRANCH = /^release(-check)?\/v/;
// Who starts CI on an agent/… branch with a workflow's own token (publish-build.mjs).
const BUILDER = "github-actions[bot]";
const FIRST = ["main", "a release branch", "the release build", "the merge queue"];

/**
 * Whose run this is: one of FIRST, "pr" (a pull request's, or the nightly
 * builder's on its branch: the only ones that wait), "asked" (started by hand on
 * any other ref, or on an agent branch by a person: that is how a fix for a red
 * main skips the line), or null (a workflow whose macOS jobs don't count here).
 *
 * By ref and actor, not by event alone: the builder starts CI on its PRs'
 * branches with the same event as a person or release-beta.sh. And a branch name
 * counts only in this repo: a fork's pull request can come from its own `main`.
 */
export function place(run, repo) {
  if (run.path !== CI && run.path !== RELEASE) return null;
  const branch = run.head_branch ?? "";
  if (run.event === "pull_request") return run.head_repository?.full_name === repo && RELEASE_BRANCH.test(branch) ? "a release branch" : "pr";
  // Every other event takes write access to this repo.
  if (run.path === RELEASE) return "the release build";
  if (run.event === "merge_group") return "the merge queue";
  if (branch === "main") return "main";
  if (RELEASE_BRANCH.test(branch)) return "a release branch";
  return branch.startsWith("agent/") && run.actor?.login === BUILDER ? "pr" : "asked";
}
const goesFirst = (where) => FIRST.includes(where);

/**
 * Where a run's macOS job is: "queued", "running", "over" (skipped too),
 * "coming": GitHub lists a job only once those it needs have ended, so the run
 * is still in `changes`, or waits in its own `macos-turn`; or "starved", only
 * for one that goes first: cancelled with no step run, less than GRACE_MS ago.
 */
export function macosJob(jobs, where, now) {
  const mac = jobs.filter((j) => (j.labels ?? []).some((l) => /^macos/i.test(l)));
  if (!mac.length) return "coming";
  const live = mac.filter((j) => j.status !== "completed");
  if (live.length) return live.some((j) => j.status !== "in_progress") ? "queued" : "running";
  const starved = mac.some((j) => j.conclusion === "cancelled" && !(j.steps ?? []).length && now - Date.parse(j.completed_at) < GRACE_MS);
  return starved && goesFirst(where) ? "starved" : "over";
}

/** Is a run in the way? One that goes first until its macOS job ends, another only until it has its runner. */
const inTheWay = (where, job) => job !== "over" && (job !== "running" || goesFirst(where));
const older = (a, b) => a.created_at < b.created_at || (a.created_at === b.created_at && a.id < b.id);
// Only our own words and the run's number: a branch name can be a stranger's.
const waitsFor = (where, id, job) => `${goesFirst(where) ? `${where} goes first` : "older pull requests go first"}: the macOS job of run ${id} is ${job}`;

/**
 * May `own`, a "pr", go to macOS now? A pure function of GitHub's answers and
 * the time: `runs` are the unfinished runs, `jobsOf(id)` a run's jobs, asked for
 * only while they can still change the answer. `{ go, why }`, plus `on` (the run
 * waited for) when not.
 *
 * Pull requests keep the order their runs were created in, and only older ones
 * count. So the oldest never waits for another one, no two wait for each other,
 * and of several that wait for the same main build one goes at a time. That is
 * why an older one that is "coming" counts too.
 */
export function decide({ own, repo, runs, jobsOf, now }) {
  // One that changed status between two answers can be in both. (This run is there too, and is not older than itself.)
  const all = [...new Map(runs.map((r) => [r.id, r])).values()]
    .map((r) => ({ id: r.id, created_at: r.created_at, where: place(r, repo) }))
    .filter((r) => r.where !== null)
    .sort((a, b) => (older(a, b) ? -1 : 1));
  const wait = (r, job) => ({ go: false, why: waitsFor(r.where, r.id, job), on: { id: r.id, where: r.where } });
  for (const r of all.filter((o) => goesFirst(o.where))) {
    const job = macosJob(jobsOf(r.id), r.where, now);
    if (inTheWay(r.where, job)) return wait(r, job);
  }
  let first = null, ahead = 0;
  for (const r of all.filter((o) => !goesFirst(o.where) && older(o, own))) {
    const job = macosJob(jobsOf(r.id), r.where, now);
    if (!inTheWay(r.where, job)) continue;
    first ??= wait(r, job);
    if (++ahead > MAX_AHEAD) return first;
  }
  return { go: true, why: ahead ? "it is next in line" : "nothing is ahead" };
}

/** The run waited for at the last look: still in the way? The new decision, or null: look at everything again. */
export function stillWaits(on, jobs, now) {
  const job = macosJob(jobs, on.where, now);
  // Without an unfinished job the run may be over, and then its macOS job isn't coming.
  if (job === "coming" && jobs.every((j) => j.status === "completed")) return null;
  return inTheWay(on.where, job) ? { go: false, why: waitsFor(on.where, on.id, job), on } : null;
}

const listOf = (answer, key) => {
  if (!Array.isArray(answer?.[key])) throw new Error(`an answer without ${key}`);
  return answer[key];
};
const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Wait for this run's turn; one line a look, and why it goes on in the last.
 * Two looks in a row must find the way clear: between a starved attempt of
 * main's and its re-run the whole run is over, and no list shows it. Never throws.
 */
export function takeTurn(gh, { repo, runId, now = Date.now, sleep = sleepMs, log = console.log }) {
  const start = now();
  const minutes = () => `${Math.floor((now() - start) / 60e3)} min`;
  const goOn = (why) => log(`${minutes()}: goes on: ${why}`);
  const jobsOf = (id) => listOf(gh.get(`repos/${repo}/actions/runs/${id}/jobs?per_page=100`), "jobs");
  const active = (status) => listOf(gh.get(`repos/${repo}/actions/runs?status=${status}&per_page=100`), "workflow_runs");
  try {
    const own = gh.get(`repos/${repo}/actions/runs/${runId}`);
    if (!Number.isInteger(own?.id) || !own.created_at) throw new Error("an answer without this run");
    const mine = place(own, repo);
    if (mine !== "pr") return goOn(`${mine ?? "this run"} never waits`);
    sayIfBehind(gh, repo, own.head_sha, log);
    for (let on = null, clear = false; ;) {
      const d = (on && stillWaits(on, jobsOf(on.id), now()))
        ?? decide({ own, repo, jobsOf, runs: [...active("in_progress"), ...active("queued")], now: now() });
      if (d.go && clear) return goOn(d.why);
      log(`${minutes()}: ${d.go ? `${d.why}; it looks once more to be sure` : `waits: ${d.why}`}`);
      if (now() - start + LOOK_MS > MAX_WAIT_MS) return goOn(`${MAX_WAIT_MS / 60e3} minutes is the most it waits`);
      on = d.go ? null : d.on;
      clear = d.go;
      sleep(LOOK_MS);
    }
  } catch (e) {
    return goOn(`GitHub didn't answer (${ghReason(e).split("\n")[0].slice(0, 200)})`);
  }
}

/** A head that lacks commits of main can still be merged, so its CI is of use and it waits like any other. */
function sayIfBehind(gh, repo, sha, log) {
  let behind;
  try { behind = gh.get(`repos/${repo}/compare/main...${sha}`)?.behind_by; } catch { /* only a note */ }
  if (behind > 0) log(`this head is ${behind} commit(s) behind main; its CI runs all the same`);
}

/** `gh api`, for 20 seconds at most: a call that hangs must not hold the job. */
const ghRead = (args) => execFileSync("gh", ["api", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20e3, maxBuffer: 64 * 1024 * 1024 });

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  takeTurn(makeGh(ghRead), { repo: process.env.GITHUB_REPOSITORY, runId: process.env.GITHUB_RUN_ID });
}
