// node --test scripts/macos-turn.test.mjs — when a pull request's macOS job may
// start (scripts/macos-turn.mjs), and the wiring of ci.yml's `macos-turn` job:
// however it ends, `backend` runs whenever it is needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { place, macosJob, decide, stillWaits, takeTurn, LOOK_MS, MAX_WAIT_MS, MAX_AHEAD } from "./macos-turn.mjs";
import { makeGh, TURN_JOB } from "./routines/gh.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = "o/r";
const at = (min) => new Date(Date.UTC(2026, 11, 24, 4) + min * 60e3).toISOString().replace(".000Z", "Z");

/** A run as actions/runs lists it, cut to what the script reads. */
const run = (id, over = {}) => ({
  id, path: ".github/workflows/ci.yml", event: "pull_request", head_branch: `someone/pr-${id}`, head_sha: "a".repeat(40),
  created_at: at(id), head_repository: { full_name: REPO }, ...over,
});
const main = (id, over = {}) => run(id, { event: "push", head_branch: "main", ...over });
const linux = (name, status = "completed", conclusion = "success") => ({ name, status, conclusion: status === "completed" ? conclusion : null, labels: ["ubuntu-24.04"] });
const mac = (status, conclusion = null) => ({ name: "backend", status, conclusion, labels: ["macos-15"] });
/** A CI run's jobs with its macOS job at `where`: GitHub lists that one only once `changes` and `macos-turn` have ended. */
const JOBS = {
  changes: [linux("frontend", "in_progress"), linux("changes", "in_progress")],
  turn: [linux("frontend"), linux("changes"), linux(TURN_JOB, "in_progress")],
  queued: [linux("frontend"), linux("changes"), mac("queued")],
  running: [linux("frontend"), linux("changes"), mac("in_progress")],
  done: [linux("frontend", "in_progress"), linux("changes"), mac("completed", "success")],
  skipped: [linux("frontend", "in_progress"), linux("changes"), mac("completed", "skipped")],
  over: [linux("frontend"), linux("changes"), linux(TURN_JOB, "completed", "cancelled")],
};

/** decide() for run 50 among `others`: [run, where its macOS job is]. `asked` collects the runs whose jobs were read. */
const among = (others, own = run(50), asked = []) => decide({
  own, repo: REPO, runs: [own, ...others.map(([r]) => r)],
  jobsOf: (id) => { asked.push(id); return JOBS[others.find(([r]) => r.id === id)[1]]; },
});

// ── Whose run it is ─────────────────────────────────────────────────

test("place: by ref and repository, not by event alone", () => {
  const dispatch = (head_branch) => run(1, { event: "workflow_dispatch", head_branch });
  const fork = { head_repository: { full_name: "stranger/r" } };
  const release = { path: ".github/workflows/release.yml" };
  for (const [r, want] of [
    // The same event, four different callers: a person or the review on main, release-beta.sh, the nightly builder, a person.
    [dispatch("main"), "main"],
    [dispatch("release/v0.4.90"), "a release branch"],
    [dispatch("release-check/v0.4.90"), "a release branch"],
    [dispatch("agent/issue-7-x"), "pr"],
    [dispatch("someone/try-it"), "asked"],
    [dispatch("v0.4.90"), "asked"],
    [main(1), "main"],
    [run(1, { event: "merge_group", head_branch: "gh-readonly-queue/main/pr-7-abc" }), "the merge queue"],
    [run(1, { ...release, event: "workflow_dispatch", head_branch: "v0.4.90" }), "the release build"],
    [run(1, { ...release, event: "push", head_branch: "v0.4.90" }), "the release build"],
    [run(1), "pr"],
    [run(1, { head_branch: "release/v0.4.90" }), "a release branch"],
    // A name can't jump the line: a fork's PR from its own main or release branch, or one that makes release.yml run on it.
    [run(1, { head_branch: "main", ...fork }), "pr"],
    [run(1, { head_branch: "release/v0.4.90", ...fork }), "pr"],
    [run(1, { head_branch: "release/v0.4.90", head_repository: null }), "pr"],
    [run(1, { head_branch: "main" }), "pr"],
    [run(1, release), "pr"],
    [run(1, { path: ".github/workflows/nightly-build.yml", event: "schedule", head_branch: "main" }), null],
  ]) assert.equal(place(r, REPO), want, JSON.stringify(r));
});

test("only a pull request's or an agent branch's run waits, whatever is in the way", () => {
  const busy = [[main(1), "running"], [run(2), "queued"], [run(3), "queued"]];
  for (const own of [main(50), run(50, { event: "workflow_dispatch", head_branch: "release/v0.4.90" }), run(50, { event: "merge_group", head_branch: "gh-readonly-queue/main/x" }),
    run(50, { event: "workflow_dispatch", head_branch: "someone/try-it" }), run(50, { head_branch: "release/v0.4.90" })]) {
    const asked = [];
    assert.equal(among(busy, own, asked).go, true, own.head_branch);
    assert.deepEqual(asked, []);
  }
  for (const own of [run(50), run(50, { event: "workflow_dispatch", head_branch: "agent/issue-7-x" })]) assert.equal(among(busy, own).go, false, own.event);
});

// ── What is in the way ──────────────────────────────────────────────

test("macosJob: known by its runner; not listed yet is coming, skipped is over", () => {
  for (const [jobs, want] of [["changes", "coming"], ["turn", "coming"], ["queued", "queued"], ["running", "running"], ["done", "over"], ["skipped", "over"]]) assert.equal(macosJob(JOBS[jobs]), want, jobs);
  assert.equal(macosJob([{ name: "release", status: "queued", labels: ["macos-15"] }]), "queued", "release.yml's job has another name");
  assert.equal(macosJob([linux("backend", "in_progress")]), "coming", "not by the job's name");
  assert.equal(macosJob([mac("completed", "success"), mac("in_progress"), mac("queued")]), "queued", "of several, the one furthest from its end");
});

test("main, a release and the merge queue go first until their macOS job has ended, however new their run", () => {
  const firsts = [main(60), run(60, { event: "workflow_dispatch", head_branch: "release/v0.4.90" }), run(60, { event: "merge_group", head_branch: "gh-readonly-queue/main/x" }),
    run(60, { path: ".github/workflows/release.yml", event: "workflow_dispatch", head_branch: "v0.4.90" })];
  for (const r of firsts) {
    for (const where of ["changes", "queued", "running"]) {
      const d = among([[r, where]]);
      assert.equal(d.go, false, `${r.event} ${where}`);
      assert.equal(d.on.id, 60);
      assert.match(d.why, /^(main|a release branch|the merge queue|the release build) goes first: the macOS job of run 60 is (coming|queued|running)$/);
    }
    // Its Linux jobs still running, or a merge group that touches no Rust: nothing to wait for.
    for (const where of ["done", "skipped"]) assert.equal(among([[r, where]]).go, true, `${r.event} ${where}`);
  }
});

test("of the other pull requests, one may be ahead, not two; only older ones count, and only until they have a runner", () => {
  assert.deepEqual(among([]), { go: true, why: "nothing is ahead" });
  assert.deepEqual(among([[run(1), "queued"]]), { go: true, why: "it is next in line" });
  const two = among([[run(2), "queued"], [run(1), "queued"]]);
  assert.equal(two.go, false);
  assert.equal(two.on.id, 1, "it watches the oldest, which moves first");
  assert.equal(two.why, "older pull requests go first: the macOS job of run 1 is queued");
  assert.equal(among([[run(1), "turn"], [run(2), "queued"]]).go, false, "one that waits for its own turn goes first too");
  assert.equal(among([[run(1), "queued"], [run(2), "running"], [run(3), "done"], [run(4), "skipped"]]).go, true, "a job with a runner, or over, holds nobody");
  assert.equal(among([[run(1), "queued"], [run(51), "queued"], [run(52), "turn"]]).go, true, "newer runs don't count");
  assert.equal(among([[run(1), "queued"], [run(2, { event: "workflow_dispatch", head_branch: "someone/try-it" }), "queued"]]).go, false, "a job started by hand stands in the line too");
  // Created in the same second: by id, so one of the two is always first.
  const same = (id) => run(id, { created_at: at(50) });
  assert.equal(among([[run(1), "queued"], [same(49), "turn"]]).go, false);
  assert.equal(among([[run(1), "queued"], [same(51), "turn"]]).go, true);
});

test("a run listed twice counts once, its own never, and another workflow's not at all", () => {
  assert.equal(among([[run(1), "queued"], [run(1), "queued"]]).go, true);
  const own = run(50);
  assert.equal(decide({ own, repo: REPO, runs: [own, own], jobsOf: () => JOBS.queued }).go, true);
  assert.equal(among([[run(1, { path: ".github/workflows/visual-audit.yml" }), "queued"], [run(2), "queued"]]).go, true);
});

test("jobs are read only while they can change the answer", () => {
  const asked = [];
  among([[main(1), "running"], [main(2), "queued"], [run(3), "queued"]], run(50), asked);
  assert.deepEqual(asked, [1]);
  asked.length = 0;
  among([[run(1), "queued"], [run(2), "queued"], [run(3), "queued"], [run(60), "queued"]], run(50), asked);
  assert.deepEqual(asked, [1, 2], "two are enough, and a newer one's are never read");
});

test("the run waited for holds the next look too, until its macOS job moves or the run is over", () => {
  const first = { id: 1, where: "main" }, pr = { id: 2, where: "pr" };
  for (const where of ["changes", "queued", "running"]) assert.equal(stillWaits(first, JOBS[where])?.go, false, where);
  for (const where of ["changes", "turn", "queued"]) assert.deepEqual(stillWaits(pr, JOBS[where])?.on, pr, where);
  assert.equal(stillWaits(pr, JOBS.running), null, "it has its runner");
  for (const where of ["done", "skipped"]) assert.equal(stillWaits(first, JOBS[where]), null, where);
  assert.equal(stillWaits(pr, JOBS.over), null, "cancelled while it waited: its macOS job isn't coming");
});

// ── Many at once ────────────────────────────────────────────────────

/**
 * One macOS runner, `job` minutes a job, first come first served; every waiting
 * run looks in the same instant, once a minute. `arrivals`: [minute, run].
 * Returns when each run went on, the order the runner took them in and the most
 * pull requests that ever stood in GitHub's line.
 */
function simulate(arrivals, { job = 15, until = 600 } = {}) {
  const state = new Map(); // id → { run, where, since }
  const went = new Map(), order = [], line = [];
  let running = null, longest = 0;
  for (let t = 0; t < until; t++) {
    for (const [when, r] of arrivals) if (when === t) state.set(r.id, { run: r, where: "turn" });
    if (running && t - running.since >= job) { state.delete(running.id); running = null; }
    const seen = new Map([...state].map(([id, s]) => [id, JOBS[s.where]])); // one picture for all
    const runs = [...state.values()].map((s) => s.run);
    for (const s of [...state.values()].filter((x) => x.where === "turn")) {
      if (!decide({ own: s.run, repo: REPO, runs, jobsOf: (id) => seen.get(id) }).go) continue;
      s.where = "queued"; went.set(s.run.id, t); line.push(s.run.id);
    }
    if (!running && line.length) { const id = line.shift(); running = { id, since: t }; order.push(id); state.get(id).where = "running"; }
    longest = Math.max(longest, line.filter((id) => place(state.get(id).run, REPO) === "pr").length);
  }
  return { went, order, longest };
}

test("eight that wait at once: never more than two in GitHub's line, in the order they were created, and none is left", () => {
  const prs = [7, 3, 5, 1, 8, 2, 6, 4].map((id) => [5, run(id)]);
  const s = simulate([[0, main(100)], ...prs]);
  assert.deepEqual(s.order, [100, 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(s.longest, MAX_AHEAD + 1);
  assert.equal(s.went.get(1), 15, "they saw main's build end in the same minute, and only two went on");
  assert.equal(s.went.get(2), 15);
  assert.ok(s.went.get(3) > 15);
});

test("main pushed while six wait: it gets the runner before all but the one that has it and the two already in line", () => {
  const s = simulate([...[1, 2, 3, 4, 5, 6].map((id) => [0, run(id)]), [3, main(100)]]);
  assert.deepEqual(s.order, [1, 2, 3, 100, 4, 5, 6]);
});

test("two that wait at once don't wait for each other: the older goes, and the newer behind it", () => {
  const [a, b] = [run(1), run(2)];
  assert.equal(among([[b, "turn"]], a).go, true);
  assert.equal(among([[a, "turn"]], b).go, true);
  // With one more in line, only the older of the two.
  const third = [run(0), "queued"];
  assert.equal(among([third, [b, "turn"]], a).go, true);
  assert.equal(among([third, [a, "turn"]], b).go, false);
});

// ── The wait around it ──────────────────────────────────────────────

/** takeTurn for run 50 on a clock of its own. `world(min)` → { runs: [[run, where]…], fail: /path/, behind }. */
function wait(world, own = run(50)) {
  let t = 0;
  const calls = [], lines = [], sleeps = [];
  const gh = makeGh(([path]) => {
    const w = world(t / 60e3);
    calls.push([t / 60e3, path.replace(`repos/${REPO}/`, "")]);
    if (w.fail?.test(path)) throw Object.assign(new Error("Command failed: gh api"), { stderr: "gh: Server Error (HTTP 502)\n" });
    if (w.garbage?.test(path)) return w.answer ?? "{}";
    const jobs = /actions\/runs\/(\d+)\/jobs/.exec(path);
    if (jobs) return JSON.stringify({ jobs: JOBS[w.runs.find(([r]) => r.id === Number(jobs[1]))?.[1] ?? "over"] });
    if (/\?status=in_progress/.test(path)) return JSON.stringify({ workflow_runs: [own, ...w.runs.filter(([, s]) => s !== "queued").map(([r]) => r)] });
    if (/\?status=queued/.test(path)) return JSON.stringify({ workflow_runs: w.runs.filter(([, s]) => s === "queued").map(([r]) => r) });
    if (/compare\/main\.\.\.a{40}$/.test(path)) return JSON.stringify({ behind_by: w.behind ?? 0 });
    if (/actions\/runs\/50$/.test(path)) return JSON.stringify(own);
    throw new Error(`unexpected ${path}`);
  });
  takeTurn(gh, { repo: REPO, runId: "50", now: () => t, sleep: (ms) => { sleeps.push(ms); t += ms; }, log: (l) => lines.push(l) });
  return { minutes: t / 60e3, calls, lines, sleeps };
}

test("nothing in the way: it goes on at once, with a handful of reads", () => {
  const r = wait(() => ({ runs: [] }));
  assert.equal(r.minutes, 0);
  assert.deepEqual(r.lines, ["0 min: goes on: nothing is ahead"]);
  assert.deepEqual(r.calls.map(([, p]) => p), ["actions/runs/50", `compare/main...${"a".repeat(40)}`, "actions/runs?status=in_progress&per_page=100", "actions/runs?status=queued&per_page=100"]);
});

test("it looks once a minute, says each time what it waits for, and a look at the same run costs one read", () => {
  const r = wait((min) => ({ runs: [[main(60), min < 4 ? "queued" : min < 12 ? "running" : "done"], [run(1), "queued"]] }));
  assert.equal(r.minutes, 12);
  assert.equal(r.lines.length, 13);
  assert.equal(r.lines[0], "0 min: waits: main goes first: the macOS job of run 60 is queued");
  assert.equal(r.lines[4], "4 min: waits: main goes first: the macOS job of run 60 is running");
  assert.equal(r.lines[12], "12 min: goes on: it is next in line");
  assert.ok(r.sleeps.every((ms) => ms === LOOK_MS));
  for (let min = 1; min < 12; min++) assert.deepEqual(r.calls.filter(([m]) => m === min).map(([, p]) => p), ["actions/runs/60/jobs?per_page=100"], `minute ${min}`);
});

test("once the run it waited for is out of the way, it looks at everything again", () => {
  // Main's build ends, and a release's is there by then; that ends, and two older pull requests are left.
  const release = run(70, { path: ".github/workflows/release.yml", event: "workflow_dispatch", head_branch: "v0.4.90" });
  const r = wait((min) => ({ runs: [...(min < 3 ? [[main(60), "running"]] : []), ...(min >= 2 && min < 6 ? [[release, "running"]] : []), [run(1), min < 8 ? "queued" : "running"], [run(2), "queued"]] }));
  assert.deepEqual(r.lines.map((l) => /run (\d+)/.exec(l)?.[1]), ["60", "60", "60", "70", "70", "70", "1", "1", undefined]);
  assert.equal(r.minutes, 8);
});

test("it never waits longer than 45 minutes", () => {
  const r = wait(() => ({ runs: [[main(60), "running"]] }));
  assert.equal(MAX_WAIT_MS, 45 * 60e3);
  assert.equal(r.minutes, 45);
  assert.equal(r.lines.at(-1), "45 min: goes on: 45 minutes is the most it waits");
});

test("GitHub not answering, or answering something else, lets the job through, at any look", () => {
  const busy = { runs: [[main(60), "running"], [run(1), "queued"]] };
  for (const path of [/actions\/runs\/50$/, /status=in_progress/, /status=queued/, /60\/jobs/]) {
    const first = wait(() => ({ ...busy, fail: path }));
    assert.equal(first.minutes, 0, String(path));
    assert.equal(first.lines.at(-1), "0 min: goes on: GitHub didn't answer (Server Error (HTTP 502))");
    for (const answer of ["{}", "null", "", "<html>", "[]", '{"workflow_runs":null,"jobs":null}']) assert.equal(wait(() => ({ ...busy, garbage: path, answer })).minutes, 0, `${path} ${answer}`);
  }
  const later = wait((min) => ({ ...busy, fail: min === 7 ? /jobs/ : undefined }));
  assert.equal(later.minutes, 7);
});

test("a head behind main says so and waits like any other; not knowing changes nothing", () => {
  const r = wait((min) => ({ runs: min < 2 ? [[main(60), "running"]] : [], behind: 3 }));
  assert.equal(r.lines[0], `this head is 3 commit(s) behind main; its CI runs all the same`);
  assert.equal(r.minutes, 2);
  assert.equal(wait((min) => ({ runs: min < 2 ? [[main(60), "running"]] : [], fail: /compare/ })).minutes, 2);
});

test("a run that never waits reads its own run and nothing else", () => {
  const r = wait(() => ({ runs: [[main(60), "running"]] }), run(50, { event: "workflow_dispatch", head_branch: "release/v0.4.90" }));
  assert.equal(r.minutes, 0);
  assert.deepEqual(r.calls.map(([, p]) => p), ["actions/runs/50"]);
});

test("nothing a stranger can name reaches the log", () => {
  const evil = "x\n::error::hello";
  const r = wait((min) => ({ runs: min < 1 ? [[run(1, { head_branch: evil, display_title: evil }), "queued"], [run(2, { head_branch: evil }), "queued"]] : [] }));
  assert.equal(r.minutes, 1);
  assert.doesNotMatch(r.lines.join("\n"), /hello/);
});

// ── ci.yml ──────────────────────────────────────────────────────────

const ci = readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8").split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
const jobText = (name) => {
  const i = ci.indexOf(`\n  ${name}:\n`);
  assert.ok(i >= 0, name);
  const next = ci.slice(i + 1).search(/\n  [a-z-]+:\n/);
  return ci.slice(i, next < 0 ? undefined : i + 1 + next);
};
const ifOf = (name) => /\n    if: (?:\$\{\{ )?(.*?)(?: \}\})?\n/.exec(jobText(name))[1];
/** A job's `if`, as GitHub would answer it. The operators these conditions use mean the same in JavaScript. */
const holds = (name, { needs, github, cancelled = false }) => new Function("needs", "github", "cancelled", "startsWith", `return (${ifOf(name)});`)(needs, github, () => cancelled, (s, p) => s.startsWith(p));

const RESULTS = ["success", "failure", "cancelled", "skipped", "abandoned"];
const EVENTS = [
  // [event, ref, does macos-turn run]
  ["pull_request", "refs/pull/7/merge", true],
  ["workflow_dispatch", "refs/heads/agent/issue-7-x", true],
  ["workflow_dispatch", "refs/heads/main", false],
  ["workflow_dispatch", "refs/heads/release/v0.4.90", false],
  ["workflow_dispatch", "refs/heads/release-check/v0.4.90", false],
  ["workflow_dispatch", "refs/heads/someone/try-it", false],
  ["workflow_dispatch", "refs/tags/v0.4.90", false],
  ["push", "refs/heads/main", false],
  ["merge_group", "refs/heads/gh-readonly-queue/main/pr-7-abc", false],
];

test("ci.yml: backend runs exactly when `changes` doesn't rule it out, whatever became of macos-turn", () => {
  const cond = ifOf("backend");
  assert.doesNotMatch(cond, /macos-turn|always\(\)/, "it doesn't read the wait's result, and a cancelled run doesn't take a macOS runner");
  assert.match(cond, /!cancelled\(\)/, "without a status function GitHub adds success(), and a skipped or failed macos-turn would skip it");
  assert.match(jobText("backend"), /\n    needs: \[changes, macos-turn\]\n/);
  for (const [event_name, ref] of EVENTS) for (const result of RESULTS) for (const rust of ["true", "false", ""]) for (const turn of RESULTS) {
    const needs = { changes: { result, outputs: { rust } }, "macos-turn": { result: turn, outputs: {} } };
    const needed = !(result === "success" && rust === "false");
    assert.equal(holds("backend", { needs, github: { event_name, ref } }), needed, JSON.stringify({ event_name, needs }));
    assert.equal(holds("backend", { needs, github: { event_name, ref }, cancelled: true }), false);
  }
});

test("ci.yml: macos-turn runs for pull requests and agents' branches, when the backend will run, and stops with its run", () => {
  assert.equal(TURN_JOB, "macos-turn");
  assert.match(jobText(TURN_JOB), /\n    needs: changes\n/);
  for (const [event_name, ref, waits] of EVENTS) for (const result of RESULTS) for (const rust of ["true", "false", ""]) {
    const at = { needs: { changes: { result, outputs: { rust } } }, github: { event_name, ref } };
    assert.equal(holds(TURN_JOB, at), waits && !(result === "success" && rust === "false"), JSON.stringify(at));
    assert.equal(holds(TURN_JOB, { ...at, cancelled: true }), false);
  }
  // review-next asks for success(), which a skipped macos-turn would deny it: it must run wherever that one does.
  assert.match(ifOf("review-next"), /^github\.event_name == 'workflow_dispatch' && startsWith\(github\.ref_name, 'agent\/'\) && success\(\)$/);
});

test("ci.yml: whatever happens inside macos-turn it passes, before any limit of GitHub's; losing it never reads as green", () => {
  const job = jobText(TURN_JOB), steps = job.slice(job.indexOf("\n    steps:\n")).split("\n      - ").slice(1);
  assert.equal(steps.length, 2);
  for (const s of steps) assert.match(s, /\n        continue-on-error: true\n/, s);
  assert.doesNotMatch(job, /\n    continue-on-error/, "with it, a run whose backend GitHub skipped with this job could end green");
  const limits = steps.map((s) => Number(/\n        timeout-minutes: (\d+)\n/.exec(s)[1])), whole = Number(/\n    timeout-minutes: (\d+)\n/.exec(job)[1]);
  assert.ok(MAX_WAIT_MS / 60e3 + 4 < limits[1], `${limits[1]}: the last look may take a few minutes more`);
  assert.ok(limits[0] + limits[1] + 2 < whole, `${limits} ${whole}: a job that hits its own limit ends the run "cancelled"`);
  assert.match(jobText("backend"), /\n    timeout-minutes: 45\n/, "the wait takes nothing from the backend's own time");
});

test("ci.yml: macos-turn can only read, and writes nothing of the event into a shell line", () => {
  const job = jobText(TURN_JOB);
  assert.match(job, /\n    runs-on: ubuntu-24\.04\n/);
  assert.match(job, /\n    permissions:\n      actions: read[^\n]*\n      contents: read[^\n]*\n    steps:\n/);
  assert.match(job, /\n          persist-credentials: false\n/);
  assert.deepEqual([...job.matchAll(/\$\{\{ (?!!cancelled)(.*?) \}\}/g)].map((m) => m[1]), ["github.token"]);
  assert.deepEqual([...job.matchAll(/\n\s+(?:- )?run: (.*)/g)].map((m) => m[1]), ["exec node scripts/macos-turn.mjs"]);
  assert.match(jobText("rerun-starved"), /\n    needs: \[[^\]]*\bmacos-turn\b[^\]]*\]\n/, "a run that lost this job to GitHub asks for its re-run");
});

/** The step as the runner has it: only the files the job checks out, and a `gh` that answers from `answers`. */
function checkout(answers) {
  const dir = mkdtempSync(join(tmpdir(), "macos-turn-"));
  const files = /sparse-checkout: \|\n((?: {12}\S+\n)+)/.exec(jobText(TURN_JOB))[1].trim().split(/\s+/);
  for (const f of files) { mkdirSync(dirname(join(dir, f)), { recursive: true }); copyFileSync(join(ROOT, f), join(dir, f)); }
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "answers.json"), JSON.stringify(answers));
  writeFileSync(join(dir, "bin", "gh"), `#!/usr/bin/env node
const [, path] = process.argv.slice(2);
const hit = Object.entries(JSON.parse(require("node:fs").readFileSync(${JSON.stringify(join(dir, "answers.json"))}, "utf8"))).find(([k]) => path.includes(k));
if (!hit) { console.error("gh: Not Found (HTTP 404)"); process.exit(1); }
console.log(JSON.stringify(hit[1]));
`);
  chmodSync(join(dir, "bin", "gh"), 0o755);
  // As the runner runs it: bash -e on a file with the line in it.
  writeFileSync(join(dir, "step.sh"), `${/\n        run: (.*)/.exec(jobText(TURN_JOB))[1]}\n`);
  return { dir, args: ["-e", join(dir, "step.sh")], opts: { cwd: dir, encoding: "utf8", env: { PATH: `${join(dir, "bin")}:${process.env.PATH}`, GITHUB_REPOSITORY: REPO, GITHUB_RUN_ID: "50" } } };
}

test("the step, from the files the job checks out: its turn, or no answer from GitHub, and it exits 0", () => {
  const free = checkout({ "actions/runs/50": run(50), "compare/": { behind_by: 0 }, "?status=": { workflow_runs: [] } });
  const r = spawnSync("bash", free.args, free.opts);
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, "0 min: goes on: nothing is ahead\n", ""]);
  const none = checkout({});
  const n = spawnSync("bash", none.args, none.opts);
  assert.deepEqual([n.status, n.stdout], [0, "0 min: goes on: GitHub didn't answer (Not Found (HTTP 404))\n"]);
  for (const c of [free, none]) rmSync(c.dir, { recursive: true, force: true });
});

test("a cancelled run ends the wait: the runner's SIGINT to the step's process is enough", async () => {
  const c = checkout({ "actions/runs/50": run(50), "compare/": { behind_by: 0 }, "?status=in_progress": { workflow_runs: [main(60)] }, "?status=queued": { workflow_runs: [] }, "actions/runs/60/jobs": { jobs: JOBS.running } });
  const p = spawn("bash", c.args, { ...c.opts, stdio: ["ignore", "pipe", "inherit"], detached: true });
  // Its whole group, so that a wait which outlives the signal fails here and doesn't hang.
  const late = setTimeout(() => process.kill(-p.pid, "SIGKILL"), 10_000);
  let said = "";
  p.stdout.on("data", (d) => { said += d; if (/waits: main goes first/.test(said)) p.kill("SIGINT"); });
  // "close": every process that holds its output has ended, not only the first one.
  const how = await new Promise((done) => p.on("close", (code, signal) => done(signal ?? code)));
  clearTimeout(late);
  assert.equal(how, "SIGINT", said);
  rmSync(c.dir, { recursive: true, force: true });
});
