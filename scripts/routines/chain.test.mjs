// node --test scripts/routines/chain.test.mjs
//
// Every lane chains itself — the app, the website and Epiku (chain.mjs,
// docs/ROUTINES.md "Chaining the lanes"): the cap and busy-run decision, what
// counts as work for the builder and for the review (and what a pause leaves
// alone), the bounded CI wait, and the chain jobs' shape and permissions.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, cpSync, realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeGh, APP_REPO, WEB_REPO, EPIKU_REPO } from "./gh.mjs";
import { CHAIN_DAILY_CAP, CHAIN_DAILY_CAPS, MAIN_RED_WORKFLOW, capFor, CI_WAIT_MINUTES, LANE_WORKFLOWS, dispatchDecision, dispatchIfIdle, isChainedRun, utcDayStart, parsePairs, reviewLeft, waitForCi } from "./chain.mjs";
import { webWork, nextWebJob, appWork, nextAppJob, checkExit, CHECK_MAIN_RED, MAX_FIX_ROUNDS } from "./jobs.mjs";
import { marker, reviewQueue, refusals } from "./automerge.mjs";
import { MAIN_RED_MARK } from "./main-health.mjs";

// Every folder a test makes goes in this one, removed when the suite ends.
const SUITE_TMP = mkdtempSync(join(tmpdir(), "chain-tests-"));
process.env.TMPDIR = SUITE_TMP;
after(() => { try { rmSync(SUITE_TMP, { recursive: true, force: true }); } catch { /* one a test closed */ } });

delete process.env.GITHUB_ACTIONS;

const BOT = "github-actions[bot]";
const APP_BOT = "octopush-cycle[bot]";
const wIds = { owner: "johnatan", builder: APP_BOT, reviewer: APP_BOT };

/** In-memory GitHub: routes GETs to fixtures, records every read and write. */
function fakeGh(routes) {
  const writes = [], reads = [];
  const run = (args, input) => {
    if (args[0] === "-X") {
      const [, method, path] = args;
      writes.push({ method, path, body: JSON.parse(input ?? "{}") });
      return "";
    }
    const path = args[0].replace(/[?&]per_page=100&page=\d+$/, "");
    reads.push(path);
    for (const [re, val] of routes) if (re.test(path)) return JSON.stringify(typeof val === "function" ? val(path) : val);
    return "[]";
  };
  return { gh: makeGh(run), writes, reads };
}

const NOW = Date.parse("2026-12-09T18:00:00Z");
const run = (id, over = {}) => ({
  id, status: "completed", conclusion: "success", event: "workflow_dispatch", created_at: "2026-12-09T10:00:00Z",
  actor: { login: BOT }, triggering_actor: { login: BOT }, ...over,
});
const chained = (n, from = 100) => Array.from({ length: n }, (_, i) => run(from + i));

// ---------------------------------------------------------------- the dispatch decision
test("dispatch: never while another run of the workflow is queued, waiting or running; the deciding run aside", () => {
  assert.equal(dispatchDecision([], { now: NOW }).go, true, "idle, nothing today");
  for (const status of ["queued", "in_progress", "waiting", "pending", "requested", "something-new"]) {
    const d = dispatchDecision([run(1, { status })], { now: NOW });
    assert.equal(d.go, false, status);
    assert.match(d.why, new RegExp(`run 1 is already ${status}`));
  }
  assert.equal(dispatchDecision([run(7, { status: "in_progress" })], { now: NOW, self: 7 }).go, true, "a builder may queue its own next run");
  assert.equal(dispatchDecision([run(7, { status: "in_progress" })], { now: NOW, self: "7" }).go, true, "GITHUB_RUN_ID is a string");
  assert.equal(dispatchDecision([run(7, { status: "in_progress" }), run(8, { status: "queued" })], { now: NOW, self: 7 }).go, false, "one already waits: it will see the work");
  assert.equal(dispatchDecision([run(8, { status: "in_progress", event: "schedule" })], { now: NOW }).go, false, "a cron run counts as busy too");
});

test("dispatch: the daily cap counts only today's chained runs (dispatched by the workflow token), failing closed", () => {
  assert.equal(CHAIN_DAILY_CAP, 12);
  assert.equal(utcDayStart(NOW), Date.parse("2026-12-09T00:00:00Z"));
  assert.ok(isChainedRun(run(1)) && isChainedRun(run(1, { triggering_actor: undefined })));
  assert.ok(!isChainedRun(run(1, { event: "schedule" })) && !isChainedRun(run(1, { actor: { login: "johnatan" }, triggering_actor: { login: "johnatan" } })));
  // Counted by who started the run, not who started its latest attempt (#1517).
  assert.ok(isChainedRun(run(1, { triggering_actor: { login: "johnatan" } })), "a chained run you re-run still counts");
  assert.ok(!isChainedRun(run(1, { actor: { login: "johnatan" }, triggering_actor: { login: BOT } })), "your run the bot re-ran is still yours");
  assert.ok(isChainedRun(run(1, { actor: undefined })) && isChainedRun(run(1, { actor: {} })), "a dispatched run whose actor can't be read counts");
  assert.ok(!isChainedRun(run(1, { event: "schedule", actor: undefined })), "never a cron");
  assert.equal(dispatchDecision(chained(CHAIN_DAILY_CAP - 1), { now: NOW }).go, true);
  const capped = dispatchDecision(chained(CHAIN_DAILY_CAP), { now: NOW });
  assert.equal(capped.go, false);
  assert.match(capped.why, /12 chained runs today: the daily cap \(12\) is reached/);
  // Crons, your manual runs and yesterday's chained runs don't count.
  const others = [
    ...Array.from({ length: 20 }, (_, i) => run(200 + i, { event: "schedule", actor: { login: "johnatan" }, triggering_actor: { login: "johnatan" } })),
    ...Array.from({ length: 20 }, (_, i) => run(300 + i, { actor: { login: "johnatan" }, triggering_actor: { login: "johnatan" } })),
    ...Array.from({ length: 20 }, (_, i) => run(400 + i, { created_at: "2026-12-08T23:59:59Z" })),
  ];
  assert.equal(dispatchDecision([...others, ...chained(CHAIN_DAILY_CAP - 1)], { now: NOW }).go, true);
  assert.equal(dispatchDecision([...chained(CHAIN_DAILY_CAP - 1), run(9, { created_at: "2026-12-09T00:00:00Z" })], { now: NOW }).go, false, "midnight is today");
  assert.equal(dispatchDecision([...chained(CHAIN_DAILY_CAP - 1), run(9, { created_at: "garbage" })], { now: NOW }).go, false, "an unreadable date counts");
  assert.equal(dispatchDecision([...chained(CHAIN_DAILY_CAP - 1), run(9, { status: "in_progress" })], { now: NOW, self: 9 }).go, false, "the deciding run counts toward the cap");
  assert.equal(dispatchDecision(chained(1), { now: NOW, cap: 1 }).go, false);
});

test("dispatch: reads today's runs and the newest ones, starts only the lanes' workflows, on main", () => {
  const routes = (today, recent) => fakeGh([
    [/workflows\/web-review\.yml\/runs\?created=%3E%3D2026-12-09$/, { workflow_runs: today }],
    [/workflows\/web-review\.yml\/runs\?per_page=30$/, { workflow_runs: recent }],
  ]);
  let f = routes([run(1)], [run(1)]);
  let d = dispatchIfIdle(f.gh, "o/r", "web-review.yml", { now: NOW });
  assert.equal(d.go, true);
  assert.deepEqual(f.writes, [{ method: "POST", path: "repos/o/r/actions/workflows/web-review.yml/dispatches", body: { ref: "main" } }]);
  assert.ok(f.reads.some((p) => p.startsWith("repos/o/r/actions/workflows/web-review.yml/runs?created=")));
  // A run still going since before midnight is only in the newest runs.
  f = routes([], [run(5, { status: "in_progress", created_at: "2026-12-08T23:30:00Z" })]);
  d = dispatchIfIdle(f.gh, "o/r", "web-review.yml", { now: NOW });
  assert.equal(d.go, false);
  assert.deepEqual(f.writes, []);
  f = routes(chained(CHAIN_DAILY_CAP), []);
  assert.equal(dispatchIfIdle(f.gh, "o/r", "web-review.yml", { now: NOW }).go, false);
  assert.deepEqual(f.writes, []);
  for (const file of ["ci.yml", "nightly-release.yml", "pm-merge.yml", "promote.yml", "release.yml", "../web-review.yml", "web-review.yml/../promote.yml", "nightly-build", ""]) {
    assert.throws(() => dispatchIfIdle(routes([], []).gh, "o/r", file, { now: NOW }), /not a lane workflow/, file);
  }
  assert.deepEqual(Object.keys(LANE_WORKFLOWS), [APP_REPO, WEB_REPO, EPIKU_REPO]);
  assert.deepEqual(LANE_WORKFLOWS[APP_REPO], ["nightly-build.yml", "nightly-review.yml"]);
  assert.deepEqual(LANE_WORKFLOWS[WEB_REPO], ["web-build.yml", "web-review.yml"]);
  assert.deepEqual(LANE_WORKFLOWS[EPIKU_REPO], ["epiku-build.yml", "epiku-review.yml"]);
  // The app lane's workflows go through the same guards, each with its own cap.
  for (const file of LANE_WORKFLOWS[APP_REPO]) {
    const below = fakeGh([[new RegExp(`workflows/${file.replace(".", "\\.")}/runs`), { workflow_runs: chained(capFor(file) - 1) }]]);
    assert.equal(dispatchIfIdle(below.gh, "o/r", file, { now: NOW }).go, true, `${file}: below its cap`);
    const g = fakeGh([[new RegExp(`workflows/${file.replace(".", "\\.")}/runs`), { workflow_runs: chained(capFor(file)) }]]);
    assert.equal(dispatchIfIdle(g.gh, "o/r", file, { now: NOW }).go, false, `${file}: capped`);
    assert.deepEqual(g.writes, []);
    const h = fakeGh([[new RegExp(`workflows/${file.replace(".", "\\.")}/runs`), { workflow_runs: [] }]]);
    assert.equal(dispatchIfIdle(h.gh, "o/r", file, { now: NOW }).go, true, `${file}: idle`);
    assert.deepEqual(h.writes, [{ method: "POST", path: `repos/o/r/actions/workflows/${file}/dispatches`, body: { ref: "main" } }]);
  }
});

// ---------------------------------------------------------------- what has work
test("review work: what the review run just looked at, at that head, is left out; a moved head is new", () => {
  const [a, b, c] = ["a", "b", "c"].map((x) => x.repeat(40));
  const q = [{ number: 1, head: { sha: a } }, { number: 2, head: { sha: b } }, { number: 3, head: { sha: c } }];
  assert.deepEqual(reviewLeft(q, []).map((p) => p.number), [1, 2, 3], "after a build: anything ready");
  assert.deepEqual(reviewLeft(q, parsePairs([`1:${a} 2:${c} `])).map((p) => p.number), [2, 3], "#2's head moved since");
  assert.deepEqual(reviewLeft(q, parsePairs([`1:${a}`, `2:${b}`, `3:${c}`])), []);
  assert.deepEqual(parsePairs(["1:abc", "x", `3:${"d".repeat(40)},4:${"e".repeat(40)}`, "*", `5:${"F".repeat(40)}`, `-6:${a}`, ""]), [`3:${"d".repeat(40)}`, `4:${"e".repeat(40)}`]);
});

test("builder work (web): `jobs.mjs check` is the queue `next` takes, and only reads", () => {
  const now = Date.parse("2026-12-09T12:00:00Z");
  const wpr = (n, over = {}) => ({ number: n, title: `w${n}`, body: "", created_at: "2026-12-09T00:00:00Z", html_url: `u${n}`, state: "open", draft: false, user: { login: APP_BOT }, labels: [{ name: "agent" }], head: { sha: `h${n}`, ref: `agent/issue-${n}`, repo: { full_name: WEB_REPO } }, base: { ref: "main", repo: { full_name: WEB_REPO } }, ...over });
  const ci = (conclusion) => ({ workflow_runs: [{ name: "CI", created_at: "1", status: "completed", conclusion }] });
  const routes = (prs, webIssues, appIssues, { comments = {}, runs = {} } = {}) => fakeGh([
    [/octopush-web\/pulls\?state=open/, prs],
    [/octopush-web\/issues\/(\d+)\/comments/, (p) => comments[p.match(/issues\/(\d+)\//)[1]] ?? []],
    [/actions\/runs\?head_sha=(\w+)/, (p) => runs[p.match(/head_sha=(\w+)/)[1]] ?? ci("success")],
    [/octopush-web\/issues\?labels=ready/, webIssues],
    [/octopush\/issues\?labels=ready,area:web/, appIssues],
  ]);
  // Sent back by the review.
  let f = routes([wpr(1)], [{ number: 5, labels: [{ name: "ready" }] }], [], { comments: { 1: [{ user: { login: APP_BOT }, body: marker("h1", "changes") }] } });
  assert.deepEqual(webWork(f.gh, f.gh, wIds, now), { kind: "pr", n: 1, reason: "changes" });
  // Red CI.
  f = routes([wpr(2)], [], [], { runs: { h2: ci("failure") } });
  assert.deepEqual(webWork(f.gh, f.gh, wIds, now), { kind: "pr", n: 2, reason: "red-ci" });
  // A green PR waiting for its review is not the builder's work; the next ready issue is.
  f = routes([wpr(3, { body: "Closes #6" })], [{ number: 6, labels: [{ name: "ready" }] }, { number: 7, labels: [{ name: "ready" }] }], []);
  assert.deepEqual(webWork(f.gh, f.gh, wIds, now), { kind: "issue", n: 7 }, "#6 is claimed by the open PR");
  // An app-repo `area:web` issue.
  f = routes([], [], [{ number: 40, labels: [{ name: "ready" }, { name: "area:web" }] }]);
  assert.deepEqual(webWork(f.gh, f.gh, wIds, now), { kind: "app-issue", n: 40 });
  // Nothing.
  f = routes([wpr(8)], [], []);
  assert.equal(webWork(f.gh, f.gh, wIds, now), null);
  // A PR that used its fix rounds is skipped here and only parked by `next`.
  const rounds = [1, 2, 3].map(() => ({ user: { login: APP_BOT }, body: "Pushed fixes:\n\nx\n\n<!-- octopush-build:update -->" }));
  f = routes([wpr(9)], [{ number: 11, labels: [{ name: "ready" }] }], [], { comments: { 9: rounds }, runs: { h9: ci("failure") } });
  assert.deepEqual(webWork(f.gh, f.gh, wIds, now), { kind: "issue", n: 11 });
  assert.deepEqual(f.writes, [], "check never writes");
  assert.equal(nextWebJob(f.gh, f.gh, wIds, now).n, 11, "the same job `next` takes");
  assert.ok(f.writes.some((w) => /issues\/9\/labels$/.test(w.path) && w.body.labels.includes("needs-owner")), "`next` parks it");
});

// ---------------------------------------------------------------- the app lane: what has work, and what a pause leaves alone
const aIds = { owner: "johnatan", builder: BOT, reviewer: BOT };
const APP_NOW = Date.parse("2026-12-09T12:00:00Z");
const ok = (conclusion) => ({ workflow_runs: [{ id: 1, name: "CI", created_at: "2026-12-09T01:00:00Z", status: conclusion ? "completed" : "in_progress", conclusion }] });
const apr = (n, over = {}) => ({
  number: n, title: `t${n}`, body: `Closes #${n + 100}`, created_at: "2026-12-09T00:00:00Z", html_url: `u${n}`, state: "open", draft: false,
  user: { login: BOT }, labels: [{ name: "agent" }], head: { sha: `h${n}`, ref: `agent/issue-${n + 100}`, repo: { full_name: APP_REPO } },
  base: { ref: "main", repo: { full_name: APP_REPO } }, ...over,
});
/**
 * The app repo in memory: main's head and its CI, the builder's PRs (CI per
 * head, comments, mergeability), the `ready` issues and the "main is red"
 * issue, an open release PR.
 */
function appRepo({ main = "success", prs = [], runs = {}, comments = {}, mergeable = {}, ready = [], mainRed = null, behind = {}, release = false } = {}) {
  const all = [...prs, ...(release ? [{ number: 77, state: "open", head: { ref: "release/v0.4.200", sha: "r", repo: { full_name: APP_REPO } }, base: { ref: "main" }, labels: [{ name: "release" }], user: { login: BOT }, created_at: "2026-12-09T11:00:00Z", updated_at: "2026-12-09T11:30:00Z" }] : [])];
  return fakeGh([
    [/commits\/main$/, { sha: "m".repeat(40), parents: [{ sha: "p".repeat(40) }] }],
    [/actions\/runs\?head_sha=m{40}/, ok(main)],
    [/actions\/runs\/\d+\/jobs/, { jobs: [] }],
    [/actions\/runs\?head_sha=(\w+)/, (p) => runs[p.match(/head_sha=(\w+)/)[1]] ?? ok("success")],
    [/issues\?state=open&creator=/, mainRed ? [mainRed] : []],
    [/pulls\?state=open/, all],
    [/pulls\/(\d+)$/, (p) => { const n = Number(p.match(/pulls\/(\d+)$/)[1]); return { ...all.find((x) => x.number === n), mergeable: mergeable[n] ?? true }; }],
    [/issues\/(\d+)\/comments/, (p) => comments[p.match(/issues\/(\d+)\//)[1]] ?? []],
    [/compare\/m{40}\.\.\.(\w+)/, (p) => ({ behind_by: behind[p.match(/\.\.\.(\w+)/)[1]] ?? 0 })],
    [/issues\?labels=ready/, ready],
  ]);
}
const redIssue = { number: 60, title: "main is red: CI / backend", user: { login: BOT }, body: `x\n${MAIN_RED_MARK}`, labels: [{ name: "ready" }] };

test("builder work (app): `jobs.mjs check` is the job `next` takes, and only reads", () => {
  const same = (f, label) => {
    const w = appWork(f.gh, APP_REPO, aIds, APP_NOW);
    assert.deepEqual(f.writes, [], `${label}: check never writes`);
    const n = nextAppJob(f.gh, APP_REPO, aIds, APP_NOW);
    assert.equal(n?.n ?? null, w?.n ?? null, `${label}: the same job \`next\` takes`);
    if (w) assert.equal(n.kind, w.kind, label);
    return w;
  };
  // Sent back by the review, then red CI, then conflicts: fix rounds first.
  assert.deepEqual(same(appRepo({ prs: [apr(1)], comments: { 1: [{ user: { login: BOT }, body: marker("h1", "changes") }] }, ready: [{ number: 5, labels: [{ name: "ready" }] }] }), "changes"), { kind: "pr", n: 1, reason: "changes" });
  assert.deepEqual(same(appRepo({ prs: [apr(2)], runs: { h2: ok("failure") } }), "red"), { kind: "pr", n: 2, reason: "red-ci" });
  assert.deepEqual(same(appRepo({ prs: [apr(3)], mergeable: { 3: false } }), "conflicts"), { kind: "pr", n: 3, reason: "conflicts" });
  // An unclaimed `ready` issue: one an open builder PR closes is claimed.
  assert.deepEqual(same(appRepo({ prs: [apr(4)], ready: [{ number: 104, labels: [{ name: "ready" }] }, { number: 7, labels: [{ name: "ready" }] }] }), "ready"), { kind: "issue", n: 7 });
  // Website/API work waits for its own builder; parked issues wait for you.
  assert.equal(same(appRepo({ ready: [{ number: 8, labels: [{ name: "ready" }, { name: "area:web" }] }, { number: 9, labels: [{ name: "ready" }, { name: "needs-owner" }] }] }), "not app work"), null);
  // A green PR waiting for its review is not the builder's work.
  assert.equal(same(appRepo({ prs: [apr(5)] }), "green"), null);
  // A PR that used its fix rounds is skipped by check and parked by next.
  const rounds = [1, 2, 3].map(() => ({ user: { login: BOT }, body: "Pushed fixes:\n\nx\n\n<!-- octopush-build:update -->" }));
  const f = appRepo({ prs: [apr(6)], runs: { h6: ok("failure") }, comments: { 6: rounds }, ready: [{ number: 11, labels: [{ name: "ready" }] }] });
  assert.deepEqual(appWork(f.gh, APP_REPO, aIds, APP_NOW), { kind: "issue", n: 11 });
  assert.deepEqual(f.writes, []);
  assert.equal(nextAppJob(f.gh, APP_REPO, aIds, APP_NOW).n, 11);
  assert.ok(f.writes.some((w) => /issues\/6\/labels$/.test(w.path) && w.body.labels.includes("needs-owner")), "`next` parks it");
});

test("builder work (app) while main is red: its fix comes first, red-CI rounds wait except the fix's, other work goes on", () => {
  // Main's head red, no issue yet: work (the next build opens the issue and takes it).
  let f = appRepo({ main: "failure", ready: [{ number: 5, labels: [{ name: "ready" }] }] });
  assert.deepEqual(appWork(f.gh, APP_REPO, aIds, APP_NOW), { kind: "main-red", n: null, mainRed: true });
  assert.deepEqual(f.writes, [], "check doesn't open it");
  // Its issue open and takeable: first.
  f = appRepo({ main: "failure", mainRed: redIssue, ready: [{ number: 5, labels: [{ name: "ready" }] }, redIssue], prs: [apr(1)], runs: { h1: ok("failure") } });
  assert.deepEqual(appWork(f.gh, APP_REPO, aIds, APP_NOW), { kind: "issue", n: 60, reason: "main is red", mainRed: true });
  assert.equal(nextAppJob(f.gh, APP_REPO, aIds, APP_NOW).n, 60);
  // Claimed by its fix PR: a red-CI round on another PR waits (main is the likelier cause) ...
  const fix = apr(2, { body: "Closes #60" });
  f = appRepo({ main: "failure", mainRed: redIssue, ready: [redIssue], prs: [apr(1), fix], runs: { h1: ok("failure"), h2: ok("success") } });
  assert.equal(appWork(f.gh, APP_REPO, aIds, APP_NOW), null, "nothing the rules don't pause");
  // ... while the fix's own red CI is a round, and so is its falling behind main.
  f = appRepo({ main: "failure", mainRed: redIssue, ready: [redIssue], prs: [apr(1), fix], runs: { h1: ok("failure"), h2: ok("failure") } });
  assert.deepEqual(appWork(f.gh, APP_REPO, aIds, APP_NOW), { kind: "pr", n: 2, reason: "red-ci", mainRed: true });
  f = appRepo({ main: "failure", mainRed: redIssue, ready: [redIssue], prs: [fix], behind: { h2: 1 } });
  assert.deepEqual(appWork(f.gh, APP_REPO, aIds, APP_NOW), { kind: "pr", n: 2, reason: "behind-main", mainRed: true });
  // Review rounds, conflicts and `ready` issues aren't paused by a red main.
  f = appRepo({ main: "failure", mainRed: redIssue, ready: [redIssue, { number: 9, labels: [{ name: "ready" }] }], prs: [apr(1), fix], runs: { h1: ok("failure") } });
  assert.deepEqual(appWork(f.gh, APP_REPO, aIds, APP_NOW), { kind: "issue", n: 9 });
  // Parked by you, it stays parked: not work.
  f = appRepo({ main: "failure", mainRed: { ...redIssue, labels: [{ name: "needs-owner" }] }, ready: [] });
  assert.equal(appWork(f.gh, APP_REPO, aIds, APP_NOW), null);
});

test("pauses start nothing: an approved PR whose merge waits (main red, a release PR open) is neither the builder's work nor the review's", () => {
  const approved = { 1: [{ user: { login: BOT }, body: marker("h1", "approve") }] };
  for (const [label, over] of [
    ["main red, its fix claimed", { main: "failure", mainRed: redIssue, ready: [redIssue], prs: [apr(1), apr(2, { body: "Closes #60" })], comments: { ...approved, 2: [{ user: { login: BOT }, body: marker("h2", "approve") }] } }],
    ["a release PR open", { release: true, prs: [apr(1)], comments: approved }],
    ["green, merge queue paused", { prs: [apr(1)], comments: approved }],
  ]) {
    const f = appRepo(over);
    assert.equal(appWork(f.gh, APP_REPO, aIds, APP_NOW), null, `${label}: no build`);
    assert.deepEqual(reviewLeft(reviewQueue(f.gh, aIds, APP_REPO), []), [], `${label}: no review`);
    assert.deepEqual(f.writes, [], label);
  }
  // The merge itself is what pauses (automerge.mjs refusals), and only it.
  const pr = { state: "open", draft: false, user: { login: BOT }, labels: [{ name: "agent" }], head: { sha: "h1", repo: { full_name: APP_REPO } }, base: { ref: "main", repo: { full_name: APP_REPO } }, additions: 1, deletions: 1, changed_files: 1, mergeable: true };
  const rules = { pr, files: [{ filename: "src/a.test.ts" }], ci: "success", verdict: "approve", ids: aIds, betaLive: true };
  assert.deepEqual(refusals(rules), []);
  assert.ok(refusals({ ...rules, release: 77 }).some((w) => /^paused: release PR #77 is open/.test(w)));
  assert.ok(refusals({ ...rules, main: { state: "red", sha: "m", redSha: "m" }, behind: 1 }).some((w) => /^paused: main's CI is red/.test(w)));
  assert.ok(refusals({ ...rules, queue: "error" }).some((w) => /^paused: /.test(w)));
});

test("review-next and the review's chain never run two reviews at once; review-next's starts count toward the cap", () => {
  // ci.yml review-next starts nightly-review the moment an agent branch's CI passes, without these guards.
  // A run it started that is still waiting stops the chain's dispatch: that run will see the PR.
  const reviewNext = (id, over = {}) => run(id, { status: "pending", ...over });
  assert.equal(dispatchDecision([reviewNext(5)], { now: NOW, self: 4 }).go, false);
  assert.equal(dispatchDecision([reviewNext(5, { status: "queued" })], { now: NOW, self: 4 }).go, false);
  // The run deciding never blocks itself, so a review can queue its next one.
  assert.equal(dispatchDecision([run(4, { status: "in_progress" })], { now: NOW, self: 4 }).go, true);
  // Its starts are bot dispatches too: they count toward nightly-review's cap (it fails closed), though nothing caps them.
  assert.equal(dispatchDecision(chained(CHAIN_DAILY_CAP), { now: NOW }).go, false);
  // A PR the review just looked at is not "left" for another run, at that head; a moved head is.
  const q = [{ number: 1, head: { sha: "a".repeat(40) } }, { number: 2, head: { sha: "b".repeat(40) } }];
  assert.deepEqual(reviewLeft(q, parsePairs([`1:${"a".repeat(40)} 2:${"b".repeat(40)}`])), []);
});

test("caps: 20 chained app builds a day, 12 of every other lane workflow (budget limits on the shared subscription)", () => {
  assert.deepEqual({ ...CHAIN_DAILY_CAPS }, { "nightly-build.yml": 20 });
  assert.ok(Object.isFrozen(CHAIN_DAILY_CAPS));
  const caps = Object.fromEntries(Object.values(LANE_WORKFLOWS).flat().map((f) => [f, capFor(f)]));
  assert.deepEqual(caps, { "nightly-build.yml": 20, "nightly-review.yml": 12, "web-build.yml": 12, "web-review.yml": 12, "epiku-build.yml": 12, "epiku-review.yml": 12 });
  assert.equal(capFor("constructor"), CHAIN_DAILY_CAP, "a prototype key is no workflow");
  assert.equal(capFor("__proto__"), CHAIN_DAILY_CAP);
  const runsOf = (n) => fakeGh([[/workflows\/nightly-build\.yml\/runs/, { workflow_runs: chained(n) }]]);
  assert.equal(dispatchIfIdle(runsOf(19).gh, "o/r", "nightly-build.yml", { now: NOW }).go, true);
  const capped = dispatchIfIdle(runsOf(20).gh, "o/r", "nightly-build.yml", { now: NOW });
  assert.equal(capped.go, false);
  assert.match(capped.why, /20 chained runs today: the daily cap \(20\) is reached/);
});

test("main's fix: past the daily cap, never past the busy check, and only for nightly-build.yml", () => {
  const cap = capFor(MAIN_RED_WORKFLOW);
  assert.equal(MAIN_RED_WORKFLOW, "nightly-build.yml");
  // The decision.
  assert.equal(dispatchDecision(chained(cap), { now: NOW, cap }).go, false, "ordinary work waits for the cron");
  const past = dispatchDecision(chained(cap), { now: NOW, cap, mainRed: true });
  assert.equal(past.go, true, "main's fix doesn't");
  assert.match(past.why, /^main's fix: past the daily cap \(20 chained runs today, cap 20\)$/);
  assert.equal(dispatchDecision(chained(cap + 30), { now: NOW, cap, mainRed: true }).go, true);
  for (const status of ["queued", "in_progress", "waiting", "pending"]) {
    assert.equal(dispatchDecision([...chained(cap), run(1, { status })], { now: NOW, cap, mainRed: true }).go, false, `busy (${status}) stops it too`);
  }
  assert.equal(dispatchDecision([run(7, { status: "in_progress" })], { now: NOW, cap, mainRed: true, self: 7 }).go, true, "a build may queue its own next one");
  for (const notTrue of ["yes", 1, "true", {}]) assert.equal(dispatchDecision(chained(cap), { now: NOW, cap, mainRed: notTrue }).go, false, `mainRed must be exactly true: ${JSON.stringify(notTrue)}`);
  // The dispatch.
  const at = (runs) => fakeGh([[/workflows\/nightly-build\.yml\/runs/, { workflow_runs: runs }]]);
  let f = at(chained(cap));
  assert.equal(dispatchIfIdle(f.gh, "o/r", MAIN_RED_WORKFLOW, { now: NOW }).go, false);
  assert.deepEqual(f.writes, []);
  f = at(chained(cap));
  assert.equal(dispatchIfIdle(f.gh, "o/r", MAIN_RED_WORKFLOW, { now: NOW, mainRed: true }).go, true);
  assert.deepEqual(f.writes, [{ method: "POST", path: "repos/o/r/actions/workflows/nightly-build.yml/dispatches", body: { ref: "main" } }]);
  f = at([...chained(cap), run(1, { status: "queued" })]);
  assert.equal(dispatchIfIdle(f.gh, "o/r", MAIN_RED_WORKFLOW, { now: NOW, mainRed: true }).go, false);
  assert.deepEqual(f.writes, []);
  // Refused for every other workflow, before anything is read.
  for (const file of Object.values(LANE_WORKFLOWS).flat().filter((x) => x !== MAIN_RED_WORKFLOW)) {
    const g = fakeGh([[/runs/, { workflow_runs: [] }]]);
    assert.throws(() => dispatchIfIdle(g.gh, "o/r", file, { now: NOW, mainRed: true }), /--main-red is only for nightly-build\.yml/, file);
    assert.deepEqual([g.reads, g.writes], [[], []], file);
  }
});

test("chain.mjs dispatch: --main-red is refused for any other workflow, and any other flag, before gh is called", () => {
  const dir = mkdtempSync(join(tmpdir(), "chain-cli-"));
  const calls = join(dir, "calls");
  // The fake logs each call, then reads a body (gh.mjs send(): `--input -`) to its end before it answers.
  // A fake that exits first races Node's write of the body, which then fails with EPIPE under load (#1676).
  // Reads pass no `--input -`: they skip the read and never block.
  writeFileSync(join(dir, "gh"), `#!/bin/sh\necho "$@" >> "${calls}"\ncase " $* " in *" --input - "*) { cat; echo; } >> "${calls}" ;; esac\necho '{"workflow_runs":[]}'\n`, { mode: 0o755 });
  const cli = (...args) => spawnSync(process.execPath, [new URL("./chain.mjs", import.meta.url).pathname, "dispatch", ...args], { encoding: "utf8", env: { PATH: `${dir}:${process.env.PATH}`, OCTOPUSH_ROUTINE_REPO: "o/r", HOME: dir } });
  for (const args of [["nightly-review.yml", "--main-red"], ["web-build.yml", "--main-red"], ["epiku-build.yml", "--main-red"], ["nightly-build.yml", "--uncapped"], ["nightly-build.yml", "--main-red", "x"], ["nightly-build.yml", "main-red"], ["ci.yml", "--main-red"]]) {
    const r = cli(...args);
    assert.equal(r.status, 64, `${args.join(" ")}: ${r.stderr}`);
    assert.match(r.stderr, /usage: /);
  }
  assert.ok(!existsSync(calls), "gh was never called");
  // The right call reads the runs and starts the build: exactly these calls, in this order, with this body.
  const ok = cli("nightly-build.yml", "--main-red");
  assert.equal(ok.status, 0, ok.stderr);
  assert.doesNotMatch(ok.stdout, /could not start/, "the dispatch's gh call failed (chain.mjs only warns about it)");
  assert.match(ok.stdout, /^started nightly-build\.yml \(chained run 1 of at most 20 today\)$/m);
  const log = readFileSync(calls, "utf8").trimEnd().split("\n");
  assert.equal(log.length, 4, log.join("\n"));
  assert.match(log[0], /^api repos\/o\/r\/actions\/workflows\/nightly-build\.yml\/runs\?created=%3E%3D\d{4}-\d{2}-\d{2}&per_page=100&page=1$/);
  assert.equal(log[1], "api repos/o/r/actions/workflows/nightly-build.yml/runs?per_page=30");
  assert.equal(log[2], "api -X POST repos/o/r/actions/workflows/nightly-build.yml/dispatches --input -");
  assert.deepEqual(JSON.parse(log[3]), { ref: "main" });
  rmSync(dir, { recursive: true, force: true });
});

test("main's fix is what `check` and `next` both take first while main is red, and only then `check` exits CHECK_MAIN_RED", () => {
  const sentBack = (n) => [{ user: { login: BOT }, body: marker(`h${n}`, "changes") }];
  const fix = apr(2, { body: "Closes #60" });
  // Another PR sent back comes first in the list; main's fix is taken first anyway.
  let f = appRepo({ main: "failure", mainRed: redIssue, ready: [redIssue], prs: [apr(1), fix], comments: { 1: sentBack(1), 2: sentBack(2) } });
  let w = appWork(f.gh, APP_REPO, aIds, APP_NOW);
  assert.deepEqual(w, { kind: "pr", n: 2, reason: "changes", mainRed: true });
  assert.equal(checkExit(w), CHECK_MAIN_RED);
  assert.equal(nextAppJob(f.gh, APP_REPO, aIds, APP_NOW).n, 2, "`next` takes the same");
  // Inherited red (the head's CI still running): its fix is still main's fix.
  f = appRepo({ main: null, mainRed: redIssue, ready: [redIssue], prs: [apr(1), fix], comments: { 1: sentBack(1), 2: sentBack(2) } });
  const inherited = appWork(f.gh, APP_REPO, aIds, APP_NOW, { health: { state: "red", sha: "m".repeat(40), redSha: "q".repeat(40) }, issue: redIssue });
  assert.deepEqual(inherited, { kind: "pr", n: 2, reason: "changes", mainRed: true });
  // Green main: the list's order, ordinary work, capped.
  f = appRepo({ mainRed: redIssue, ready: [], prs: [apr(1), fix], comments: { 1: sentBack(1), 2: sentBack(2) } });
  w = appWork(f.gh, APP_REPO, aIds, APP_NOW);
  assert.deepEqual(w, { kind: "pr", n: 1, reason: "changes" });
  assert.equal(checkExit(w), 0);
  // The issue parked by you: its PR's rounds are ordinary (capped) work.
  f = appRepo({ main: "failure", mainRed: { ...redIssue, labels: [{ name: "needs-owner" }] }, ready: [], prs: [apr(1), fix], comments: { 1: sentBack(1), 2: sentBack(2) } });
  w = appWork(f.gh, APP_REPO, aIds, APP_NOW);
  assert.equal(w.mainRed, undefined);
  assert.equal(checkExit(w), 0);
  // Main red, but the work is an ordinary `ready` issue: capped.
  f = appRepo({ main: "failure", mainRed: redIssue, ready: [redIssue, { number: 9, labels: [{ name: "ready" }] }], prs: [fix] });
  w = appWork(f.gh, APP_REPO, aIds, APP_NOW);
  assert.deepEqual(w, { kind: "issue", n: 9 });
  assert.equal(checkExit(w), 0);
  // Main's fix out of rounds is parked by `next`, not taken past the cap again.
  const rounds = Array.from({ length: MAX_FIX_ROUNDS }, () => ({ user: { login: BOT }, body: "Pushed fixes:\n\nx\n\n<!-- octopush-build:update -->" }));
  f = appRepo({ main: "failure", mainRed: redIssue, ready: [redIssue], prs: [fix], comments: { 2: [...rounds, ...sentBack(2)] } });
  assert.equal(appWork(f.gh, APP_REPO, aIds, APP_NOW), null, "bounded by MAX_FIX_ROUNDS");
  assert.equal(checkExit(null), 1);
  // The issue itself, and a red head before it exists.
  assert.equal(checkExit(appWork(appRepo({ main: "failure" }).gh, APP_REPO, aIds, APP_NOW)), CHECK_MAIN_RED);
  assert.equal(checkExit(appWork(appRepo({ main: "failure", mainRed: redIssue, ready: [redIssue] }).gh, APP_REPO, aIds, APP_NOW)), CHECK_MAIN_RED);
  assert.equal(checkExit({ kind: "issue", n: 1, mainRed: "yes" }), 0, "only exactly true");
});

test("workflows (app): `check`'s exit becomes the builder output, and main's fix is started with --main-red", () => {
  for (const f of LANE_WORKFLOWS[APP_REPO]) {
    const chain = job(wf(f), "chain");
    const stepOf = (name) => { const i = chain.indexOf(`      - name: ${name}`); assert.ok(i > 0, `${f}: ${name}`); const j = chain.indexOf("\n      - ", i + 1); return chain.slice(i, j < 0 ? undefined : j); };
    const block = (st) => st.slice(st.indexOf("        run: |\n") + 15).split("\n").map((l) => l.replace(/^ {10}/, "")).join("\n");
    const see = block(stepOf("See what has work"));
    const start = block(stepOf("Start the "));
    for (const [rc, builder] of [[0, "yes"], [CHECK_MAIN_RED, "main-red"], [1, null], [2, null], [64, null]]) {
      const dir = mkdtempSync(join(tmpdir(), "chain-step-"));
      // node: jobs.mjs check exits $RC; anything else (review-left) finds nothing.
      writeFileSync(join(dir, "node"), `#!/bin/sh\ncase "$1" in *jobs.mjs) exit ${rc};; esac\nexit 1\n`, { mode: 0o755 });
      const out = join(dir, "out");
      writeFileSync(out, "");
      const r = spawnSync("/usr/bin/bash", ["-e", "-c", see], { encoding: "utf8", env: { PATH: `${dir}:${process.env.PATH}`, GITHUB_OUTPUT: out, OCTOPUSH_ROUTINE_REPO: "o/r", LOOKED: "" } });
      assert.equal(r.status, 0, `${f}: exit ${rc}: ${r.stderr}`);
      const got = /^builder=(.*)$/m.exec(readFileSync(out, "utf8"))?.[1] ?? null;
      assert.equal(got, builder, `${f}: check exited ${rc}`);
      // The start step, with what it was given.
      writeFileSync(join(dir, "node"), `#!/bin/sh\necho "$*" >> "${join(dir, "calls")}"\n`, { mode: 0o755 });
      const s2 = spawnSync("/usr/bin/bash", ["-e", "-c", start], { encoding: "utf8", env: { PATH: `${dir}:${process.env.PATH}`, BUILDER: builder ?? "", REVIEW: "", REVIEWED: "success" } });
      assert.equal(s2.status, 0, s2.stderr);
      const calls = existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n") : [];
      const want = builder === "main-red" ? ["scripts/routines/chain.mjs dispatch nightly-build.yml --main-red"] : builder === "yes" ? ["scripts/routines/chain.mjs dispatch nightly-build.yml"] : [];
      assert.deepEqual(calls, want, `${f}: builder=${builder}`);
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

// ---------------------------------------------------------------- the CI wait
test("wait-ci: waits for the PR's CI to pass or fail, a run not created yet included, and gives up at the bound", () => {
  const clock = () => { let t = 0; return { now: () => t, sleep: (ms) => { t += ms; } }; };
  const pending = { name: "CI", created_at: "1", status: "in_progress", conclusion: null };
  const done = (conclusion) => ({ name: "CI", created_at: "1", status: "completed", conclusion });
  let calls = 0;
  let f = fakeGh([
    [/pulls\/7$/, { state: "open", head: { sha: "s7" } }],
    [/actions\/runs\?head_sha=s7/, () => ({ workflow_runs: calls++ < 1 ? [] : calls < 4 ? [pending] : [done("success")] })],
  ]);
  let c = clock();
  let r = waitForCi(f.gh, WEB_REPO, wIds, 7, { pollMs: 30e3, ...c });
  assert.deepEqual(r, { state: "success", waitedMs: 3 * 30e3, gaveUp: false });
  f = fakeGh([[/pulls\/7$/, { state: "open", head: { sha: "s7" } }], [/actions\/runs\?head_sha=s7/, { workflow_runs: [done("failure")] }]]);
  assert.equal(waitForCi(f.gh, WEB_REPO, wIds, 7, clock()).state, "failure");
  f = fakeGh([[/pulls\/7$/, { state: "closed", head: { sha: "s7" } }]]);
  assert.equal(waitForCi(f.gh, WEB_REPO, wIds, 7, clock()).state, "closed");
  // Never a verdict: stops at the bound.
  f = fakeGh([[/pulls\/7$/, { state: "open", head: { sha: "s7" } }], [/actions\/runs/, { workflow_runs: [] }]]);
  c = clock();
  r = waitForCi(f.gh, WEB_REPO, wIds, 7, { minutes: 5, pollMs: 60e3, ...c });
  assert.deepEqual(r, { state: "none", waitedMs: 5 * 60e3, gaveUp: true });
  // An answer GitHub couldn't give is asked again.
  let n = 0;
  f = fakeGh([[/pulls\/7$/, () => { if (n++ === 0) throw new Error("gh: HTTP 502"); return { state: "open", head: { sha: "s7" } }; }], [/actions\/runs/, { workflow_runs: [done("success")] }]]);
  assert.deepEqual(waitForCi(f.gh, WEB_REPO, wIds, 7, { pollMs: 30e3, ...clock() }), { state: "success", waitedMs: 30e3, gaveUp: false });
  assert.ok(CI_WAIT_MINUTES >= 15 && CI_WAIT_MINUTES <= 40);
});

test("wait-ci without a PR: waits while a builder PR's CI runs; outsiders', parked and drafts don't hold it", () => {
  const pr = (n, over = {}) => ({ number: n, state: "open", draft: false, user: { login: APP_BOT }, labels: [{ name: "agent" }], head: { sha: `s${n}`, repo: { full_name: EPIKU_REPO } }, base: { ref: "main" }, ...over });
  const pending = { workflow_runs: [{ name: "CI", created_at: "1", status: "in_progress", conclusion: null }] };
  let polls = 0;
  const f = fakeGh([
    [/epiku\/pulls\?state=open/, [pr(1), pr(2, { user: { login: "stranger" } }), pr(3, { labels: [{ name: "agent" }, { name: "needs-owner" }] }), pr(4, { draft: true })]],
    [/head_sha=s1/, () => (polls++ < 2 ? pending : { workflow_runs: [{ name: "CI", created_at: "1", status: "completed", conclusion: "success" }] })],
    [/head_sha=s[234]/, pending],
  ]);
  let t = 0;
  const r = waitForCi(f.gh, EPIKU_REPO, wIds, null, { pollMs: 30e3, now: () => t, sleep: (ms) => { t += ms; } });
  assert.deepEqual(r, { state: "idle", waitedMs: 60e3, gaveUp: false });
  // Nothing running: no wait at all (a PR with no CI run is not waited for here).
  const g = fakeGh([[/epiku\/pulls\?state=open/, [pr(1)]], [/head_sha=s1/, { workflow_runs: [] }]]);
  assert.deepEqual(waitForCi(g.gh, EPIKU_REPO, wIds, null, { now: () => 0, sleep: () => assert.fail("no sleep") }), { state: "idle", waitedMs: 0, gaveUp: false });
});

// ---------------------------------------------------------------- the workflows
const wf = (f) => readFileSync(new URL(`../../.github/workflows/${f}`, import.meta.url), "utf8");
const code = (text) => text.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
const job = (text, name) => {
  const i = text.indexOf(`\n  ${name}:\n`);
  if (i < 0) return null;
  const rest = text.slice(i + 1);
  const j = rest.slice(1).search(/\n  [a-z-]+:\n/);
  return j < 0 ? rest : rest.slice(0, j + 1);
};

/** A job's `permissions:` block as { scope: level }, or null when it has none. */
const permsOf = (jobText) => {
  const m = /\n    permissions:\n((?:      [a-z-]+: [a-z]+[^\n]*\n)+)/.exec(jobText);
  return m ? Object.fromEntries([...m[1].matchAll(/^      ([a-z-]+): ([a-z]+)/gm)].map((x) => [x[1], x[2]])) : null;
};
/** Exactly what each lane's chain jobs may do with this repo's token (#1517). */
const CHAIN_PERMISSIONS = Object.freeze({
  [APP_REPO]: { contents: "read", issues: "read", "pull-requests": "read", actions: "write" },
  [WEB_REPO]: { contents: "read", issues: "read", actions: "write" },
  [EPIKU_REPO]: { contents: "read", actions: "write" },
});
/** How the app's chain jobs read `jobs.mjs check`: 0 work, CHECK_MAIN_RED main's fix (past the cap), anything else nothing. */
const APP_CHECK = /\n {10}node "\$R\/jobs\.mjs" --repo "\$OCTOPUSH_ROUTINE_REPO" check && rc=0 \|\| rc=\$\?\n {10}if \[ "\$rc" = 0 \]; then echo "builder=yes" >> "\$GITHUB_OUTPUT"; elif \[ "\$rc" = 3 \]; then echo "builder=main-red" >> "\$GITHUB_OUTPUT"; fi\n/;
/** The read App token the website and Epiku chain jobs mint (#1517). */
const READ_TOKEN = Object.freeze({ "permission-issues": "read", "permission-pull-requests": "read", "permission-actions": "read" });

test("workflows: each lane workflow runs one at a time, keeps its cron, and chains only through chain.mjs from a fresh job with exactly its permissions", () => {
  for (const [repo, files] of Object.entries(LANE_WORKFLOWS)) {
    const app = repo === APP_REPO;
    for (const f of files) {
      const t = code(wf(f));
      assert.match(t, new RegExp(`\\nconcurrency:\\n  group: ${f.replace(".yml", "")}\\n  cancel-in-progress: false\\n`), `${f}: never two runs at once; a new one waits`);
      assert.match(t, /\non:\n  schedule:\n    - cron: "[^"]+"\n  workflow_dispatch:\n/, `${f}: the cron stays, as the fallback`);
      assert.equal((t.match(/cron:/g) ?? []).length, 1);
      assert.doesNotMatch(t, /gh workflow run|workflow_run/, `${f}: workflows are started only through chain.mjs`);
      // The app review's merge job starts CI on main after a direct merge (a GITHUB_TOKEN merge starts nothing); nothing else.
      const others = [...t.matchAll(/\/dispatches/g)].map((m) => t.slice(t.lastIndexOf("\n", m.index) + 1, t.indexOf("\n", m.index)).trim());
      assert.deepEqual(others, f === "nightly-review.yml" ? ['gh api -X POST "repos/$GITHUB_REPOSITORY/actions/workflows/ci.yml/dispatches" -f ref=main >/dev/null || true'] : [], `${f}: no other dispatch`);
      const chain = job(t, "chain");
      assert.ok(chain, `${f}: a chain job`);
      assert.ok(!/\n  [a-z-]+:\n/.test(t.slice(t.indexOf("\n  chain:\n") + 2)), `${f}: the chain job is the last`);
      const own = f.endsWith("-build.yml") && app ? [files[0]] : [...files];
      assert.deepEqual([...new Set([...t.matchAll(/chain\.mjs dispatch ([a-z-]+\.yml)/g)].map((m) => m[1]))].sort(), own.sort(), `${f}: it starts its own lane's workflows, nothing else`);
      // The app's chain jobs start the builder one more way: for main's fix, past the cap.
      assert.equal((chain.match(/chain\.mjs dispatch /g) ?? []).length, own.length + (app ? 1 : 0));
      assert.deepEqual([...t.matchAll(/chain\.mjs dispatch (\S+) --main-red/g)].map((m) => m[1]), app ? [MAIN_RED_WORKFLOW] : [], `${f}: --main-red only for ${MAIN_RED_WORKFLOW}`);
      assert.equal((t.match(/--main-red/g) ?? []).length, app ? 1 : 0);
      assert.doesNotMatch(chain, /agent\.mjs|automerge\.mjs" (merge|review)|CLAUDE_CODE_OAUTH_TOKEN|frozen-node|octo-check|npm (ci|install)|repository: octopush-sh|git -C|fetch-depth|permission-[a-z-]+: write/, `${f}: no agent, no lane code, no write token of the lane`);
      // Exactly these permissions: reads, and starting workflows (#1517).
      assert.equal((chain.match(/\n\s*permissions:/g) ?? []).length, 1, `${f}: one permissions block`);
      assert.deepEqual(permsOf(chain), CHAIN_PERMISSIONS[repo], `${f}: the chain job's permissions, exactly`);
      // No credential left in the checkout (#1517).
      const checkouts = (chain.match(/uses: actions\/checkout@/g) ?? []).length;
      assert.ok(checkouts >= 1, `${f}: main's scripts`);
      assert.equal((chain.match(/uses: actions\/checkout@[^\n]*\n        with:\n          persist-credentials: false\n/g) ?? []).length, checkouts, `${f}: persist-credentials: false`);
      assert.doesNotMatch(chain, /\n          ref: /, `${f}: the scripts are main's (the ref the workflow runs on)`);
      const steps = chain.split("\n      - ").slice(1);
      const last = steps.at(-1);
      assert.match(last, /\n          GH_TOKEN: \$\{\{ github\.token \}\}\n/);
      assert.doesNotMatch(last, /outputs\.token|OCTOPUSH_(WEB|EPIKU)_TOKEN|secrets\./, `${f}: never with the lane's token`);
      for (const line of last.slice(last.indexOf("run: |") + 6).split("\n").filter((l) => l.trim())) {
        const plain = new RegExp(`^if \\[ "\\$[A-Z]+" = yes \\]( && \\[ "\\$REVIEWED" = success \\])?; then node scripts/routines/chain\\.mjs dispatch (${files.map((x) => x.replace(".", "\\.")).join("|")}); else echo "[^"$\`]*"; fi$`);
        const fix = /^if \[ "\$BUILDER" = main-red \]; then node scripts\/routines\/chain\.mjs dispatch nightly-build\.yml --main-red; elif \[ "\$BUILDER" = yes \]; then node scripts\/routines\/chain\.mjs dispatch nightly-build\.yml; else echo "[^"$`]*"; fi$/;
        assert.ok(plain.test(line.trim()) || (app && fix.test(line.trim())), `${f}: the last step only starts the lane's workflows, through chain.mjs: ${line.trim()}`);
      }
      const timeout = Number(/\n    timeout-minutes: (\d+)\n/.exec(chain)?.[1]);
      if (app) {
        // This repo is public and GITHUB_TOKEN reads it: no App token, no secret at all.
        assert.doesNotMatch(chain, /create-github-app-token|secrets\.|OCTOPUSH_APP_|wait-ci/, `${f}: GITHUB_TOKEN only; no CI wait (review-next starts the review)`);
        assert.ok(timeout >= 5 && timeout <= 15, `${f}: a short job`);
      } else {
        // The read token: the lane's repo alone, exactly these permissions, revoked before the dispatch.
        assert.equal((chain.match(/create-github-app-token@/g) ?? []).length, 1, `${f}: one mint`);
        assert.match(chain, new RegExp(`\\n          owner: octopush-sh\\n          repositories: ${repo.split("/")[1]}\\n`), `${f}: the read token is the lane's own`);
        assert.deepEqual(Object.fromEntries([...chain.matchAll(/\n          (permission-[a-z-]+): ([a-z]+)/g)].map((m) => [m[1], m[2]])), READ_TOKEN, `${f}: the read token's permissions, exactly`);
        assert.match(chain, /\n        if: always\(\) && steps\.read-token\.outputs\.token != ''\n/, `${f}: and it is revoked`);
        assert.ok(chain.indexOf("name: Revoke the read token") < chain.indexOf("chain.mjs dispatch"));
        assert.equal(steps.filter((x) => /github\.token/.test(x) && /outputs\.token|OCTOPUSH_(WEB|EPIKU)_TOKEN/.test(x) && !/name: Revoke/.test(x)).length, repo === WEB_REPO ? 1 : 0, `${f}: only the website's read step also holds this repo's token (app-repo area:web issues)`);
        assert.ok(timeout >= CI_WAIT_MINUTES + 10, `${f}: the wait fits the job`);
      }
    }
    const [build, review] = files;
    const lane = app ? '"\\$OCTOPUSH_ROUTINE_REPO"' : '"\\$[A-Z_]+"';
    // After a builder run: only when a job was done (published or parked).
    const b = code(wf(build)), bc = job(b, "chain");
    assert.match(bc, /\n    needs: build\n/);
    assert.match(bc, /\n    if: github\.ref == 'refs\/heads\/main' && needs\.build\.outputs\.done == 'true'\n/, `${build}: a run that built nothing, or failed to publish, starts nothing`);
    assert.match(bc, app ? APP_CHECK : new RegExp(`if node "\\$R/jobs\\.mjs" --repo ${lane} check; then echo "builder=yes" >> "\\$GITHUB_OUTPUT"; fi`));
    const bj = job(b, "build");
    assert.match(bj, /\n        id: publish\n/);
    if (app) {
      // The PR's green CI starts the review (ci.yml review-next): nothing to wait for or start here.
      assert.doesNotMatch(bc, /review-left|wait-ci|nightly-review/, `${build}: the builder's chain starts only the builder`);
      assert.match(bj, /\n    outputs:\n      done: \$\{\{ steps\.publish\.outputs\.done \}\}\n    steps:/);
    } else {
      // Its PR's CI is waited for, so the review can take a green PR now and a red one is a fix round.
      assert.match(bc, new RegExp(`if \\[\\[ "\\$PR" =~ \\^\\[0-9\\]\\+\\$ \\]\\]; then node "\\$R/chain\\.mjs" --repo ${lane} wait-ci "\\$PR" \\|\\| true; fi`));
      assert.match(bc, new RegExp(`if node "\\$R/chain\\.mjs" --repo ${lane} review-left; then echo "review=yes" >> "\\$GITHUB_OUTPUT"; fi`));
      assert.match(bj, /\n      done: \$\{\{ steps\.publish\.outputs\.done \}\}\n      pr: \$\{\{ steps\.publish\.outputs\.pr \}\}\n/);
    }
    // After a review run: whatever it found; a failed review doesn't start another.
    const r = code(wf(review)), rc = job(r, "chain");
    assert.match(rc, repo === WEB_REPO ? /\n    needs: review\n/ : /\n    needs: \[review, merge\]\n/, `${review}: after the merge job too, where there is one`);
    assert.match(rc, /\n    if: \$\{\{ !cancelled\(\) && github\.ref == 'refs\/heads\/main' && needs\.review\.outputs\.limit != 'true' \}\}\n/, `${review}: and none once the usage limit is used up`);
    assert.match(job(r, "review"), /\n      limit: \$\{\{ steps\.review\.outputs\.limit \}\}\n/);
    if (app) assert.doesNotMatch(rc, /wait-ci/, `${review}: an agent branch's CI starts the review itself`);
    else assert.match(rc, new RegExp(`node "\\$R/chain\\.mjs" --repo ${lane} wait-ci \\|\\| true\\n`));
    assert.match(rc, new RegExp(`if node "\\$R/chain\\.mjs" --repo ${lane} review-left "\\$LOOKED"; then echo "review=yes"`));
    assert.match(rc, app ? APP_CHECK : new RegExp(`if node "\\$R/jobs\\.mjs" --repo ${lane} check; then echo "builder=yes" >> "\\$GITHUB_OUTPUT"; fi`));
    assert.match(rc, /REVIEWED: \$\{\{ needs\.review\.result \}\}/);
    assert.match(rc, /if \[ "\$REVIEW" = yes \] && \[ "\$REVIEWED" = success \]; then node scripts\/routines\/chain\.mjs dispatch /);
    assert.match(job(r, "review"), /\n      looked: \$\{\{ steps\.queue\.outputs\.looked \}\}\n/);
  }
});

test("workflows (app): the review no longer starts the builder unguarded; agent CI still starts the review, and main's red CI the builder", () => {
  const review = code(wf("nightly-review.yml"));
  assert.doesNotMatch(review, /nightly-build\.yml\/dispatches|Keep the builder going/, "the builder is started only by the chain job, guarded");
  assert.equal((review.match(/jobs\.mjs" --repo "\$OCTOPUSH_ROUTINE_REPO" check|jobs\.mjs check/g) ?? []).length, 1, "one builder check, in the chain job");
  // The app lane's jobs that run agents, publish and merge keep the workflow-wide permissions they had. Only the two that
  // re-run starved CI (rerun-starved.sh) also read checks; the builder's workflow has no other job but the chain, so it says it once.
  const had = { contents: "write", "pull-requests": "write", issues: "write", actions: "write" };
  const block = (perms) => `\npermissions:\n${Object.entries(perms).map(([k, v]) => `  ${k}: ${v}\n`).join("")}\n`;
  for (const [f, all, own] of [["nightly-build.yml", { ...had, checks: "read" }, { build: null }], ["nightly-review.yml", had, { review: { ...had, checks: "read" }, merge: null }]]) {
    const t = code(wf(f)).replace(/[ \t]+#[^\n]*$/gm, "");
    assert.ok(t.includes(block(all)), `${f}: the workflow's own permissions`);
    for (const [name, perms] of Object.entries(own)) assert.deepEqual(permsOf(job(t, name)), perms, `${f}: the ${name} job's`);
    assert.equal((t.match(/\n    permissions:\n/g) ?? []).length, f === "nightly-build.yml" ? 1 : 2, `${f}: no other job but the chain sets its own`);
  }
  // ci.yml (kept): a green, dispatched CI on an agent branch starts the review; a red one on main starts the builder.
  // They dispatch directly, outside chain.mjs: GitHub's concurrency group keeps them from running two reviews at once.
  const ci = code(wf("ci.yml"));
  const next = job(ci, "review-next"), red = job(ci, "main-red");
  assert.match(next, /\n    if: \$\{\{ !cancelled\(\) && github\.event_name == 'workflow_dispatch' && startsWith\(github\.ref_name, 'agent\/'\) && needs\.frontend\.result == 'success' && /);
  assert.match(next, /nightly-review\.yml\/dispatches" -f ref=main/);
  assert.match(red, /nightly-build\.yml\/dispatches" -f ref=main/);
  for (const j of [next, red]) assert.deepEqual(permsOf(j), { actions: "write" });
});

test("workflows: the review's looked-at list is number:head pairs, which chain.mjs reads back", () => {
  for (const f of ["nightly-review.yml", "web-review.yml", "epiku-review.yml"]) {
    const line = code(wf(f)).split("\n").find((l) => l.includes('echo "looked='));
    assert.ok(line, f);
    const dir = mkdtempSync(join(tmpdir(), "looked-"));
    const [a, b] = ["a".repeat(40), "b".repeat(40)];
    writeFileSync(join(dir, "queue.tsv"), `12\t${a}\tTitle one\thttps://x/12\n34\t${b}\tTitle two\thttps://x/34\n`);
    const out = join(dir, "out");
    const r = spawnSync("bash", ["-c", `set -euo pipefail\n${line.trim()}`], { encoding: "utf8", env: { PATH: process.env.PATH, RUNNER_TEMP: dir, GITHUB_OUTPUT: out } });
    assert.equal(r.status, 0, r.stderr);
    const looked = readFileSync(out, "utf8").replace(/^looked=/, "").trim();
    assert.equal(looked, `12:${a} 34:${b}`, `${f}: no titles, numbers and commits only`);
    assert.deepEqual(parsePairs([looked]), [`12:${a}`, `34:${b}`]);
  }
});

test("workflows: the builder hands the chain job the PR publish-build opened or pushed, and none for a parked job", () => {
  for (const [f, cases] of [
    ["web-build.yml", [["published issue #12 → web#34 (agent/issue-12-fix-the-hero)", "34"], ["published app-issue #1234 → web#56 (agent/issue-1234-x)", "56"], ["published pr #7 → web#7 (agent/issue-3-y)", "7"], ["parked #12", ""]]],
    ["epiku-build.yml", [["published issue #5 → epiku#9", "9"], ["published pr #9 → epiku#9", "9"], ["parked #5", ""]]],
  ]) {
    const line = code(wf(f)).split("\n").find((l) => l.includes('pr="$(grep -oE'));
    assert.ok(line, f);
    for (const [printed, pr] of cases) {
      const dir = mkdtempSync(join(tmpdir(), "published-"));
      writeFileSync(join(dir, "publish.out"), `${printed}\n`);
      const r = spawnSync("bash", ["-c", `set -euo pipefail\n${line.trim()}\nprintf '%s' "$pr"`], { encoding: "utf8", env: { PATH: process.env.PATH, RUNNER_TEMP: dir } });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, pr, `${f}: ${printed}`);
    }
  }
});

test("workflows: a builder tells its chain job `done` only once publishing succeeded (published or parked), never after a failed publish", () => {
  for (const f of ["nightly-build.yml", "web-build.yml", "epiku-build.yml"]) {
    const t = wf(f);
    const at = t.indexOf("      - name: Publish\n");
    assert.ok(at > 0, f);
    const stepText = t.slice(at, t.indexOf("\n      - ", at + 1));
    assert.match(stepText, /\n        id: publish\n/, f);
    const shell = /\n        shell: \/usr\/bin\/bash ([^\n]*) \{0\}\n/.exec(stepText);
    assert.ok(shell, `${f}: a fixed shell`);
    const block = stepText.slice(stepText.indexOf("        run: |\n") + 15).split("\n").map((l) => l.replace(/^ {10}/, "")).filter((l) => l.trim() && !/^\s*#/.test(l));
    const from = block.findIndex((l) => l.includes("publish-build.mjs"));
    assert.ok(from >= 0, f);
    assert.ok(block.slice(from).some((l) => l === 'echo "done=true" >> "$GITHUB_OUTPUT"'), `${f}: it says done`);
    // The whole step, in its own shell, with stand-ins for node (publish-build), gh and the guard.
    const script = block.join("\n");
    for (const [rc, printed, done] of [[0, "published issue #12 → PR #34 (agent/issue-12)", true], [0, "parked #12", true], [1, "not published", false], [2, "", false]]) {
      const dir = mkdtempSync(join(tmpdir(), "publish-"));
      writeFileSync(join(dir, "node"), `#!/bin/sh\nprintf '%s\\n' "${printed}"\nexit ${rc}\n`, { mode: 0o755 });
      writeFileSync(join(dir, "gh"), "#!/bin/sh\necho 123\n", { mode: 0o755 });
      mkdirSync(join(dir, "routines"));
      writeFileSync(join(dir, "routines", "frozen-node.sh"), "exit 0\n");
      const out = join(dir, "out");
      writeFileSync(out, "");
      const env = { PATH: `${dir}:${process.env.PATH}`, RUNNER_TEMP: dir, GITHUB_OUTPUT: out, KIND: "issue", NUM: "12", BRANCH: "", OCTOPUSH_APP_BOT_LOGIN: "octopush-cycle[bot]", OCTOPUSH_EPIKU_TOKEN: "t" };
      const r = spawnSync("/usr/bin/bash", [...shell[1].split(" "), "-c", script], { encoding: "utf8", env });
      assert.equal(r.status === 0, done, `${f}: exit ${rc}: ${r.stderr}`);
      assert.equal(/^done=true$/m.test(readFileSync(out, "utf8")), done, `${f}: publish-build exited ${rc}`);
    }
  }
});

test("workflows: a review's queue step takes the first MAX_PRS of a long queue without failing (no `| head` on a live pipe)", () => {
  for (const f of ["nightly-review.yml", "web-review.yml", "epiku-review.yml"]) {
    const t = wf(f);
    const at = t.indexOf("\n        id: queue\n");
    assert.ok(at > 0, f);
    const st = t.slice(t.lastIndexOf("\n      - ", at), t.indexOf("\n      - ", at + 1));
    const block = st.slice(st.indexOf("        run: |\n") + 15).split("\n").map((l) => l.replace(/^ {10}/, "")).join("\n");
    assert.doesNotMatch(code(block), /automerge\.mjs"?[^\n]* queue[^\n]*\|/, `${f}: the queue is never piped`);
    const dir = mkdtempSync(join(tmpdir(), "queue-step-"));
    // A queue far longer than a pipe's buffer: a `| head` would close the pipe on it (SIGPIPE).
    writeFileSync(join(dir, "node"), "#!/bin/bash\nseq 1 200000 | awk '{ printf \"%d\\t%040d\\tTitle %d\\thttps://x/%d\\n\", $1, $1, $1, $1 }'\n", { mode: 0o755 });
    const out = join(dir, "out");
    writeFileSync(out, "");
    const env = { PATH: `${dir}:${process.env.PATH}`, RUNNER_TEMP: dir, GITHUB_OUTPUT: out, GITHUB_EVENT_NAME: "schedule", MAX_PRS: "3", OCTOPUSH_APP_BOT_LOGIN: "octopush-cycle[bot]", WEB_REPO: "o/w", EPIKU_REPO: "o/e" };
    const r = spawnSync("/usr/bin/bash", ["-c", block], { encoding: "utf8", env, maxBuffer: 64 * 1024 * 1024 });
    assert.equal(r.status, 0, `${f}: ${r.stderr}`);
    const o = readFileSync(out, "utf8");
    assert.match(o, /^count=3$/m, f);
    assert.match(o, new RegExp(`^looked=1:${"0".repeat(39)}1 2:${"0".repeat(39)}2 3:${"0".repeat(39)}3 $`, "m"), f);
    assert.equal(readFileSync(join(dir, "queue.tsv"), "utf8").split("\n").filter(Boolean).length, 3);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("workflows: a used-up usage limit ends the review at once and tells the chain job; a reviewer that fails doesn't (#2040)", () => {
  const said = JSON.parse(readFileSync(new URL("./agent-results.fixtures.json", import.meta.url), "utf8"));
  for (const f of ["nightly-review.yml", "web-review.yml", "epiku-review.yml"]) {
    const from = wf(f).split("\n        id: review\n")[1];
    assert.ok(from, f);
    const script = from.slice(from.indexOf("        run: |\n") + 15, from.search(/\n {0,6}\S/)).split("\n").map((l) => l.replace(/^ {10}/, "")).join("\n");
    const review = (result) => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "review-step-")));
      const block = script.replace(/\/tmp\/((?:web-|epiku-)?review)\//g, `${dir}/$1/`);
      // The real `review.mjs run` with a `claude` that prints a recorded result; the rest of the step's commands do nothing.
      cpSync(new URL(".", import.meta.url), join(dir, "routines"), { recursive: true });
      writeFileSync(join(dir, "result"), JSON.stringify(result));
      writeFileSync(join(dir, "claude"), `#!/bin/sh\ncat > /dev/null\necho asked >> "${dir}/asked"\ncat "${dir}/result"\nexit 1\n`, { mode: 0o755 });
      writeFileSync(join(dir, "node"), `#!/bin/sh\ncase "$1 $2" in */review.mjs\\ run) exec "${process.execPath}" --import "${dir}/wait.mjs" "$@" ;; esac\n`, { mode: 0o755 });
      // The minute a busy API gets, noted instead of waited.
      writeFileSync(join(dir, "wait.mjs"), `import { appendFileSync } from "node:fs"; Atomics.wait = (a, i, v, ms) => appendFileSync("${dir}/waits", ms + " ");`);
      for (const x of ["git", "gh", "npm", "tar"]) writeFileSync(join(dir, x), "#!/bin/sh\n", { mode: 0o755 });
      const prs = [12, 34].map((n) => `${n}\t${"a".repeat(40)}${f === "nightly-review.yml" ? `\tTitle\thttps://x/${n}` : ""}\n`).join("");
      for (const q of ["queue.tsv", "ready.tsv"]) writeFileSync(join(dir, q), prs);
      for (const n of [12, 34]) { writeFileSync(join(dir, `prompt-${n}.md`), "x"); mkdirSync(join(dir, f.replace("nightly-", "").replace(".yml", ""), `pr-${n}`), { recursive: true }); }
      const env = { PATH: `${dir}:${process.env.PATH}`, HOME: dir, RUNNER_TEMP: dir, GITHUB_OUTPUT: join(dir, "out"), CLAUDE_CODE_VERSION: "0", CLAUDE_CODE_OAUTH_TOKEN: "t", GH_TOKEN: "t", GITHUB_REPOSITORY: APP_REPO, WEB_REPO, EPIKU_REPO };
      const r = spawnSync("/usr/bin/bash", ["-e", "-c", block], { cwd: dir, encoding: "utf8", env });
      const o = { status: r.status, asked: readFileSync(join(dir, "asked"), "utf8").split("\n").filter(Boolean).length, out: existsSync(join(dir, "out")) ? readFileSync(join(dir, "out"), "utf8") : "", warned: (r.stdout.match(/^::warning title=Claude usage limit::/gm) ?? []).length, failed: [12, 34].filter((n) => existsSync(join(dir, `review-${n}.failed`))).map((n) => readFileSync(join(dir, `review-${n}.failed`), "utf8")), waits: existsSync(join(dir, "waits")) ? readFileSync(join(dir, "waits"), "utf8") : "" };
      rmSync(dir, { recursive: true, force: true });
      return o;
    };
    assert.deepEqual(review(said.fiveHour), { status: 0, asked: 1, out: "limit=true\n", warned: 1, failed: [], waits: "" }, f);
    assert.deepEqual(review(said.passing429), { status: 0, asked: 4, out: "", warned: 0, failed: ["api-429", "api-429"], waits: "60000 60000 " }, `${f}: each PR gets its review, tried twice, and what to say on it`);
  }
});
