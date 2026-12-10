#!/usr/bin/env node
// Chaining for every lane: the app, the website and Epiku (docs/ROUTINES.md
// "Chaining the lanes").
//
// GitHub runs scheduled workflows late, and sometimes not at all: on
// 2026-12-08/09 web-build and epiku-build ran about twice a day instead of
// every two hours, and on 2026-12-09 nightly-build's cron didn't fire for five
// hours after the app's takeable issues became `ready` (after 20:00 UTC; its
// two runs that day found nothing to do). So each lane's builder and review end
// with a `chain` job, on a fresh runner where no agent and none of the lane's
// code ran, that starts the lane's next run while it has work. A chain only
// keeps a busy lane going: it can't wake an idle one. Only a cron, ci.yml
// (`review-next`, `main-red`) or a manual run starts a lane that has stopped.
//
//   chain.mjs --repo <lane> wait-ci [pr]          wait, at most CI_WAIT_MINUTES, for CI: on PR <pr>'s
//                                                 head until it passes or fails (the PR a builder just
//                                                 opened or pushed); without <pr>, while any builder
//                                                 PR's CI is still running. Prints numbers and states.
//   chain.mjs --repo <lane> review-left [n:sha …] exit 0 when a builder PR is ready for the review
//                                                 (green CI, no verdict on its head) that is not one
//                                                 of the n:sha pairs the review run just looked at
//   chain.mjs dispatch <workflow> [--main-red]    start one of the lanes' workflows in this repo, on
//                                                 main, unless a run of it is queued or running (this
//                                                 run aside) or its chained runs today reached its
//                                                 daily cap (capFor). --main-red, for nightly-build.yml
//                                                 only (jobs.mjs check exited CHECK_MAIN_RED): main's
//                                                 fix, past the cap, never past the busy check. Never
//                                                 fails the job: the crons are the fallback.
//
// Whether the builder has work is `jobs.mjs --repo <lane> check`.
// <lane> is octopush-sh/octopush (this repo, GH_TOKEN), octopush-sh/octopush-web
// (OCTOPUSH_WEB_TOKEN) or octopush-sh/epiku (OCTOPUSH_EPIKU_TOKEN; numbers and
// commit ids only reach the log). `dispatch` uses GH_TOKEN (this repo's
// GITHUB_TOKEN, actions: write) and nothing else. The app lane's own green CI
// starts its review (ci.yml `review-next`), so its builder's chain job starts
// only the builder again.
import { makeGh, ghForRepo, APP_REPO, WEB_REPO, EPIKU_REPO, markPrivate, ciStatus, labelsOf, reportFatal } from "./gh.mjs";
import { loadIdentities, requireIdentities, idsForRepo, sameLogin, ACTIONS_BOT } from "./identity.mjs";
import { reviewQueue } from "./automerge.mjs";
import { builderPrs } from "./jobs.mjs";

/**
 * Chained (bot-dispatched) runs one workflow may get per UTC day: deliberate
 * budget limits on the shared Claude subscription, which also stop a bug from
 * looping. 12 for every lane workflow, 20 for the app's builder (on 2026-12-03
 * the old unguarded loop started it 20 times). The crons come on top.
 */
export const CHAIN_DAILY_CAP = 12;
export const CHAIN_DAILY_CAPS = Object.freeze({ "nightly-build.yml": 20 });
export const capFor = (file) => (Object.hasOwn(CHAIN_DAILY_CAPS, file) ? CHAIN_DAILY_CAPS[file] : CHAIN_DAILY_CAP);
/**
 * The one workflow a chain job may start past its daily cap, and only for
 * main's fix (jobs.mjs CHECK_MAIN_RED): the "main is red" issue, or a round on
 * the PR that closes it. Bounded by that one issue and MAX_FIX_ROUNDS.
 */
export const MAIN_RED_WORKFLOW = "nightly-build.yml";
/** How long a chain job waits for a PR's CI (the job's timeout leaves room for the rest). */
export const CI_WAIT_MINUTES = 30;
export const CI_POLL_MS = 30e3;
/** The workflows each lane may start: its builder and its review, nothing else. */
export const LANE_WORKFLOWS = Object.freeze({
  [APP_REPO]: Object.freeze(["nightly-build.yml", "nightly-review.yml"]),
  [WEB_REPO]: Object.freeze(["web-build.yml", "web-review.yml"]),
  [EPIKU_REPO]: Object.freeze(["epiku-build.yml", "epiku-review.yml"]),
});
const TARGETS = Object.values(LANE_WORKFLOWS).flat();

/** 00:00 UTC of `now`'s day, in ms. */
export const utcDayStart = (now) => { const d = new Date(now); d.setUTCHours(0, 0, 0, 0); return d.getTime(); };

/**
 * A run started by a workflow's own token through workflow_dispatch: a chained
 * run (crons and your manual runs aren't). Counted by `actor`, who started the
 * run, not `triggering_actor`, who started its latest attempt: a chained run
 * someone re-runs still counts. A dispatched run whose actor can't be read
 * counts too (fails closed).
 */
export const isChainedRun = (r) => r?.event === "workflow_dispatch" && (!r.actor?.login || sameLogin(r.actor.login, ACTIONS_BOT));

/**
 * Whether to start a workflow, from its runs: `{ go, why }`.
 *  - never while another run of it is queued, waiting or in progress (`self`,
 *    the run deciding, aside: a builder may queue its own next run);
 *  - never once its chained runs created today (UTC) reach `cap`, unless
 *    `mainRed` (main's fix: past the cap, still never past the busy check).
 * A run with an unreadable date counts as today's (fails closed).
 */
export function dispatchDecision(runs, { now, self = null, cap = CHAIN_DAILY_CAP, mainRed = false }) {
  const busy = runs.find((r) => String(r.id) !== String(self) && r.status !== "completed");
  if (busy) return { go: false, why: `run ${busy.id} is already ${busy.status}` };
  const since = utcDayStart(now);
  const chained = runs.filter((r) => isChainedRun(r) && !(Date.parse(r.created_at) < since)).length;
  if (chained >= cap) {
    if (mainRed === true) return { go: true, why: `main's fix: past the daily cap (${chained} chained runs today, cap ${cap})` };
    return { go: false, why: `${chained} chained runs today: the daily cap (${cap}) is reached` };
  }
  return { go: true, why: `chained run ${chained + 1} of at most ${cap} today` };
}

/** Today's runs of a workflow, plus its newest ones (a run still going that began before midnight). */
export function workflowRuns(gh, repo, file, now) {
  const day = new Date(utcDayStart(now)).toISOString().slice(0, 10);
  const today = gh.list(`repos/${repo}/actions/workflows/${file}/runs?created=%3E%3D${day}`, 1000);
  const recent = gh.get(`repos/${repo}/actions/workflows/${file}/runs?per_page=30`)?.workflow_runs ?? [];
  const seen = new Set();
  return [...today, ...recent].filter((r) => !seen.has(r.id) && seen.add(r.id));
}

/** Start `file` on main in `repo` if dispatchDecision allows it. Returns the decision. */
export function dispatchIfIdle(gh, repo, file, { now = Date.now(), self = null, cap = capFor(file), mainRed = false } = {}) {
  if (!TARGETS.includes(file)) throw new Error(`chain: ${file} is not a lane workflow (${TARGETS.join(", ")})`);
  if (mainRed && file !== MAIN_RED_WORKFLOW) throw new Error(`chain: --main-red is only for ${MAIN_RED_WORKFLOW}, not ${file}`);
  const d = dispatchDecision(workflowRuns(gh, repo, file, now), { now, self, cap, mainRed: mainRed === true });
  if (d.go) gh.send("POST", `repos/${repo}/actions/workflows/${file}/dispatches`, { ref: "main" });
  return d;
}

/** `n:sha` pairs (the PRs a review run looked at), anything else dropped. */
export const parsePairs = (args) => args.join(" ").split(/[\s,]+/).filter((x) => /^\d+:[0-9a-f]{40}$/.test(x));

/** PRs ready for the review that it didn't just look at, at that head. */
export function reviewLeft(queue, looked) {
  const seen = new Set(looked);
  return queue.filter((p) => !seen.has(`${p.number}:${p.head?.sha}`));
}

/** One PR's CI: success | failure | pending | none | closed. */
function prCi(gh, repo, n) {
  const pr = gh.get(`repos/${repo}/pulls/${n}`);
  return pr?.state === "open" ? ciStatus(gh, repo, pr.head.sha) : "closed";
}

/** pending while any builder PR (not parked, not a draft) has CI running; idle otherwise. */
function buildersCi(gh, repo, ids) {
  const prs = builderPrs(gh, repo, ids).filter((p) => !p.draft && !labelsOf(p).includes("needs-owner"));
  return prs.some((p) => ciStatus(gh, repo, p.head.sha) === "pending") ? "pending" : "idle";
}

const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Wait for CI, at most `minutes`: `{ state, waitedMs, gaveUp }`. With `pr`,
 * until that PR's head has a verdict (a run not created yet, `none`, is waited
 * for too); without, while any builder PR's CI is running. An unreadable
 * answer is retried until the deadline.
 */
export function waitForCi(gh, repo, ids, pr = null, { minutes = CI_WAIT_MINUTES, pollMs = CI_POLL_MS, now = Date.now, sleep = sleepMs } = {}) {
  const start = now();
  const waitOn = pr ? ["pending", "none", "unreadable"] : ["pending", "unreadable"];
  for (;;) {
    let state;
    try { state = pr ? prCi(gh, repo, pr) : buildersCi(gh, repo, ids); } catch { state = "unreadable"; }
    const waited = now() - start;
    if (!waitOn.includes(state)) return { state, waitedMs: waited, gaveUp: false };
    if (waited >= minutes * 60e3) return { state, waitedMs: waited, gaveUp: true };
    sleep(pollMs);
  }
}

const USAGE = `usage: chain.mjs --repo ${Object.keys(LANE_WORKFLOWS).join("|")} wait-ci [pr] | review-left [n:sha …]
       chain.mjs dispatch <${TARGETS.join("|")}>
       chain.mjs dispatch ${MAIN_RED_WORKFLOW} --main-red`;

async function main() {
  const argv = process.argv.slice(2);
  if (argv[0] === "dispatch") {
    const [, file, flag, ...extra] = argv;
    const repo = process.env.OCTOPUSH_ROUTINE_REPO || process.env.GITHUB_REPOSITORY;
    const mainRed = flag === "--main-red";
    // A wrong call is the workflow's bug: refused loudly, before anything is read.
    if (!TARGETS.includes(file ?? "") || !repo || extra.length || (flag !== undefined && !mainRed) || (mainRed && file !== MAIN_RED_WORKFLOW)) { console.error(USAGE); return 64; }
    try {
      const d = dispatchIfIdle(makeGh(), repo, file, { self: process.env.GITHUB_RUN_ID ?? null, mainRed });
      console.log(d.go ? `started ${file} (${d.why})` : `not starting ${file}: ${d.why}`);
    } catch (e) {
      // Never fatal: the cron starts it later.
      console.log(`::warning title=chain::could not start ${file}: ${String(e?.message ?? e).split("\n")[0].slice(0, 200)}`);
    }
    return 0;
  }
  const [flag, repo, cmd, ...rest] = argv;
  if (flag !== "--repo" || !Object.hasOwn(LANE_WORKFLOWS, repo ?? "")) { console.error(USAGE); return 64; }
  markPrivate(repo);
  const tag = repo === EPIKU_REPO ? "epiku" : repo === WEB_REPO ? "web" : "app";
  // This repo's PRs are #n in its own logs; the other lanes' carry their name.
  const ref = (n) => (repo === APP_REPO ? `#${n}` : `${tag}#${n}`);
  const ids = idsForRepo(requireIdentities(loadIdentities()), repo);
  const gh = ghForRepo(repo);
  if (cmd === "wait-ci") {
    const pr = rest[0];
    if (pr !== undefined && !/^\d+$/.test(pr)) { console.error(USAGE); return 64; }
    const r = waitForCi(gh, repo, ids, pr ? Number(pr) : null);
    const what = pr ? `${ref(pr)}: CI` : `${tag} builder PRs: CI`;
    console.log(`${what} ${r.state} after ${Math.round(r.waitedMs / 1000)}s${r.gaveUp ? ` (stopped waiting at ${CI_WAIT_MINUTES} min)` : ""}`);
    return 0;
  }
  if (cmd === "review-left") {
    const left = reviewLeft(reviewQueue(gh, ids, repo), parsePairs(rest));
    if (!left.length) { console.log(`nothing new for the ${tag} review`); return 1; }
    console.log(`ready for the ${tag} review: ${left.map((p) => ref(p.number)).join(" ")}`);
    return 0;
  }
  console.error(USAGE);
  return 64;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then((c) => process.exit(c), (e) => { reportFatal("chain", e); process.exit(2); });
}
