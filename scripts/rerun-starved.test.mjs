// node --test scripts/rerun-starved.test.mjs — scripts/routines/rerun-starved.sh
// against a stubbed `gh` that answers each REST call from GitHub's recorded
// answers (rerun-starved.fixtures.json), through the script's own --jq filter.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RECORDED = JSON.parse(readFileSync(join(ROOT, "scripts/rerun-starved.fixtures.json"), "utf8"));
const NO_RUNNER = RECORDED.starved.annotations["158584628850"];

/** A recorded run, as a deep copy, with some of its run fields changed. */
const recorded = (name, over = {}) => {
  const r = structuredClone(RECORDED[name]);
  Object.assign(r.run, over);
  return r;
};
const sha = (c) => c.repeat(40);

// The state it answers from: { runs: [recorded…], prs: [head shas], main }, and
//   finishAfter  a run is still going for that many reads of it
//   race         somebody else's re-run lands between this one's check and its POST
//   raceAfter    somebody else's re-run of the first run lands right after that many answers about runs
//   refuse       GitHub refuses the re-run and the run stays as it is
//   unreadable   GETs whose path contains this fail
//   late         what GitHub's answers about jobs lack, one after another: "empty" (no job
//                listed yet), "unsettled" (the backend has no conclusion yet), "" (nothing)
const STUB = `#!/usr/bin/env node
const { readFileSync, writeFileSync, appendFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2), dir = __dirname;
appendFileSync(dir + "/calls.log", args.join(" ").replace(/\\s+/g, " ") + "\\n");
const state = JSON.parse(readFileSync(dir + "/state.json", "utf8"));
const save = () => writeFileSync(dir + "/state.json", JSON.stringify(state));
const fail = (m) => { console.error("gh: " + m); process.exit(1); };
const path = args.find((a) => a.startsWith("repos/"));
const again = (run) => { Object.assign(run, { status: "queued", conclusion: null, run_attempt: run.run_attempt + 1 }); };
const byId = (id) => state.runs.find((r) => String(r.run.id) === id) ?? fail("Not Found (HTTP 404)");
let m, out;
if (args.includes("-X")) {
  m = /^repos\\/o\\/r\\/actions\\/runs\\/(\\d+)\\/rerun-failed-jobs$/.exec(path);
  if (!m || args[args.indexOf("-X") + 1] !== "POST") fail("unexpected write " + args.join(" "));
  const { run } = byId(m[1]);
  if (state.refuse) fail("Server Error (HTTP 502)");
  if (state.race && run.status === "completed") { again(run); save(); }
  if (run.status !== "completed") fail("The workflow run " + run.id + " cannot be rerun; This workflow is already running (HTTP 403)");
  again(run);
  save();
  process.exit(0);
}
if (state.unreadable && path.includes(state.unreadable)) fail("Resource not accessible by integration (HTTP 403)");
const listed = (want) => ({ workflow_runs: state.runs.map((r) => r.run).filter(want).sort((a, b) => (a.created_at < b.created_at ? 1 : -1)) });
if ((m = /actions\\/runs\\?head_sha=([0-9a-f]+)/.exec(path))) out = listed((r) => r.head_sha === m[1]);
else if (/actions\\/workflows\\/release\\.yml\\/runs/.test(path)) out = listed((r) => r.name === "release");
else if ((m = /actions\\/runs\\/(\\d+)(?:\\/attempts\\/(\\d+))?\\/jobs/.exec(path))) {
  // Once a run is re-run its latest jobs are the new attempt's, still queued; an attempt that ended keeps its own.
  const { run, jobs } = byId(m[1]), going = run.status !== "completed" && Number(m[2] ?? run.run_attempt) === run.run_attempt;
  out = { jobs: going ? jobs.map((j) => (j.conclusion === "cancelled" ? { ...j, status: "queued", conclusion: null } : j)) : jobs };
  const late = (state.late ?? []).shift();
  if (late) out.jobs = late === "empty" ? [] : jobs.map((j) => (j.name === "backend" ? { ...j, conclusion: null } : j));
  save();
}
else if ((m = /actions\\/runs\\/(\\d+)$/.exec(path))) {
  out = byId(m[1]).run;
  if (state.finishAfter > 0) { state.finishAfter--; save(); out = { ...out, status: "in_progress", conclusion: null }; }
} else if ((m = /check-runs\\/(\\d+)\\/annotations$/.exec(path))) out = state.runs.map((r) => r.annotations[m[1]]).find(Boolean) ?? [];
else if (/pulls\\?state=open/.test(path)) out = state.prs.map((s) => ({ head: { sha: s } }));
else if (/commits\\/main$/.test(path)) out = { sha: state.main };
else fail("unexpected call " + args.join(" "));
const jq = spawnSync("jq", ["-r", args[args.indexOf("--jq") + 1]], { input: JSON.stringify(out), encoding: "utf8" });
if (jq.status !== 0) fail("jq: " + jq.stderr);
process.stdout.write(jq.stdout);
if (state.raceAfter > 0 && /actions\\//.test(path) && state.runs[0].run.status === "completed") {
  if (--state.raceAfter === 0) again(state.runs[0].run);
  save();
}
`;

function run(state, args = [], env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "starved-"));
  writeFileSync(join(dir, "calls.log"), "");
  writeFileSync(join(dir, "state.json"), JSON.stringify({ runs: [], prs: [], main: sha("c"), ...state }));
  writeFileSync(join(dir, "gh"), STUB);
  chmodSync(join(dir, "gh"), 0o755);
  const r = spawnSync("bash", [join(ROOT, "scripts/routines/rerun-starved.sh"), ...args], {
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, OCTOPUSH_ROUTINES_KEEP_PATH: "1", OCTOPUSH_ROUTINE_REPO: "o/r", OCTOPUSH_STARVED_POLL: "0", ...env },
  });
  const calls = readFileSync(join(dir, "calls.log"), "utf8").split("\n").filter(Boolean);
  const runs = JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).runs.map((x) => x.run);
  rmSync(dir, { recursive: true, force: true });
  return { code: r.status, out: r.stdout + r.stderr, calls, reruns: calls.filter((c) => /rerun-failed-jobs/.test(c)), runs };
}

// ── The sweep: the nightly builder's and review's step ──────────────

test("sweep: a starved run on a PR head or main is re-run; healthy ones are left alone", () => {
  const r = run({
    prs: [sha("a"), sha("b")],
    runs: [recorded("starved", { id: 41, head_sha: sha("a"), conclusion: "success" }), recorded("starved", { id: 42, head_sha: sha("b") }), recorded("starved", { id: 43, head_sha: sha("c") })],
  });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.reruns, ["api -X POST repos/o/r/actions/runs/42/rerun-failed-jobs", "api -X POST repos/o/r/actions/runs/43/rerun-failed-jobs"]);
  assert.match(r.out, /2 starved run\(s\) re-run/);
});

test("sweep: a run at the attempt limit is left for a person; one below it is re-run", () => {
  const at = (n) => run({ prs: [sha("a")], runs: [recorded("starved", { id: 7, head_sha: sha("a"), run_attempt: n })] });
  const spent = at(8);
  assert.equal(spent.code, 0, spent.out);
  assert.deepEqual(spent.reruns, []);
  assert.match(spent.out, /starved 8 times/);
  assert.equal(at(7).reruns.length, 1);
});

test("sweep: nothing starved → nothing re-run", () => {
  const r = run({ prs: [sha("a")] });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.reruns, []);
});

test("sweep: a release build that never got a runner is re-run, up to the attempt limit", () => {
  const r = run({ runs: [recorded("releaseStarved")] });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.reruns, ["api -X POST repos/o/r/actions/runs/51127601883/rerun-failed-jobs"], r.out);
  assert.match(r.out, /release run 51127601883: re-ran it/);
  const spent = run({ runs: [recorded("releaseStarved", { run_attempt: 8 })] });
  assert.equal(spent.code, 0, spent.out);
  assert.deepEqual(spent.reruns, []);
  assert.match(spent.out, /51127601883 starved 8 times/);
});

test("sweep: a run rerun-starved.yml got to first fails nothing and gets one new attempt, not two", () => {
  const r = run({ main: RECORDED.starved.run.head_sha, runs: [recorded("starved")], race: true });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /already being re-run/);
  assert.match(r.out, /0 starved run\(s\) re-run/);
  assert.equal(r.runs[0].run_attempt, 2);
});

test("sweep: starved in all but GitHub's words is re-run, up to the attempt limit; not even that is left for a person, and what it can't read for the next sweep", () => {
  for (const name of ["starved", "releaseStarved"]) {
    const rec = recorded(name), state = { main: rec.run.head_sha, runs: [rec] }, job = rec.jobs.find((j) => j.conclusion === "cancelled");
    const unread = run({ ...state, unreadable: "/annotations" });
    assert.deepEqual([unread.code, unread.reruns], [0, []], unread.out);
    assert.match(unread.out, /run 51\d+.*: could not read why its jobs were cancelled, the next sweep looks again/);
    const reworded = [{ annotation_level: "failure", message: "Something else ::error::x" }];
    for (const says of [reworded, []]) {
      rec.annotations = { [job.id]: says };
      const r = run(state);
      assert.deepEqual([r.code, r.reruns.length, r.runs[0].run_attempt], [0, 1, 2], r.out);
      const spent = run({ ...state, runs: [{ ...rec, run: { ...rec.run, run_attempt: 8 } }] });
      assert.deepEqual([spent.code, spent.reruns], [0, []], spent.out);
      assert.match(spent.out, /starved 8 times/);
    }
    // Cancelled after two minutes: GitHub looks for a runner for about 15.
    rec.annotations = { [job.id]: reworded };
    job.completed_at = new Date(Date.parse(job.created_at) + 120e3).toISOString().replace(".000Z", "Z");
    const other = run(state);
    assert.deepEqual([other.code, other.reruns], [0, []], other.out);
    assert.match(other.out, /^::warning::.*Left for a person: https:\/\/github\.com\/o\/r\/actions\/runs\/51\d+\/attempts\/1$/m);
    assert.doesNotMatch(other.out, /::error::/, "what the annotation says is not printed into the log");
  }
});

test("sweep: a superseded run, a hand cancel and a timeout, as recorded, are left alone", () => {
  for (const name of ["superseded", "cancelledByHand", "timedOut"]) {
    const rec = recorded(name), r = run({ main: rec.run.head_sha, runs: [rec] });
    assert.deepEqual([r.code, r.reruns], [0, []], `${name}: ${r.out}`);
  }
});

// ── One run: rerun-starved.yml ──────────────────────────────────────

/** `rerun-starved.sh run` on a recorded run whose commit is still main's head. */
const one = (rec, state = {}, attempt = rec.run.run_attempt, env = {}) =>
  run({ main: rec.run.head_sha, runs: [rec], ...state }, ["run", String(rec.run.id), String(attempt)], env);

test("run: a run whose job GitHub says found no runner is re-run once, for main's head and for an open PR's", () => {
  const main = one(recorded("starved"));
  assert.equal(main.code, 0, main.out);
  assert.deepEqual(main.reruns, ["api -X POST repos/o/r/actions/runs/51332947639/rerun-failed-jobs"]);
  assert.equal(main.runs[0].run_attempt, 2);
  const pr = one(recorded("starved", { event: "pull_request" }), { main: sha("c"), prs: [sha("a"), RECORDED.starved.run.head_sha] });
  assert.equal(pr.code, 0, pr.out);
  assert.equal(pr.reruns.length, 1, pr.out);
});

test("run: a superseded run, a hand cancel and a timeout, as recorded, are left alone", () => {
  for (const name of ["superseded", "cancelledByHand", "timedOut"]) {
    const r = one(recorded(name));
    assert.equal(r.code, 0, `${name}: ${r.out}`);
    assert.deepEqual(r.reruns, [], name);
    assert.match(r.out, /ended "cancelled": not starved/, name);
  }
});

test("run: the annotation decides too: the same cancelled job with no step is left alone for any other reason", () => {
  // Why the job alone isn't enough: the superseded run's backend looks exactly like a starved one.
  const backend = (name) => ({ ...RECORDED[name].jobs.find((j) => j.name === "backend"), id: 0, created_at: "", completed_at: "" });
  assert.deepEqual(backend("superseded"), backend("starved"));
  const because = (annotations) => {
    const rec = recorded("starved");
    rec.annotations = { 158584628850: annotations };
    return one(rec);
  };
  const byHand = RECORDED.cancelledByHand.annotations["141260998711"];
  for (const other of [RECORDED.superseded.annotations["158578946208"], byHand, RECORDED.timedOut.annotations["141255822750"], [], [...NO_RUNNER, ...byHand]]) {
    const r = because(other);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(r.reruns, [], JSON.stringify(other));
    assert.match(r.out, /GitHub doesn't say/);
  }
  assert.equal(because(NO_RUNNER).reruns.length, 1);
});

test("run: starved in all but GitHub's words: a warning names the run, and nothing is re-run", () => {
  const reading = (annotations, waited = 901) => {
    const rec = recorded("starved"), job = rec.jobs.find((j) => j.name === "backend");
    rec.annotations = { [job.id]: annotations };
    job.completed_at = new Date(Date.parse(job.created_at) + waited * 1000).toISOString().replace(".000Z", "Z");
    return one(rec);
  };
  const reworded = [{ annotation_level: "failure", message: "No hosted runner picked up this job ::error::x" }];
  for (const r of [reading(reworded), reading([])]) {
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(r.reruns, []);
    assert.match(r.out, /^::warning::GitHub doesn't say run 51332947639's jobs found no runner, but they look it: .*actions\/runs\/51332947639\/attempts\/1/m);
    assert.doesNotMatch(r.out, /::error::|picked up/, "what the annotation says is not printed into the log");
  }
  // Cancelled sooner or later than GitHub gives up on a runner, or for the reason it knows: no warning.
  for (const r of [reading(reworded, 120), reading(reworded, 3600), reading(NO_RUNNER)]) {
    assert.equal(r.code, 0, r.out);
    assert.doesNotMatch(r.out, /::warning::/);
  }
});

test("run: a job that failed, or ran a step, is a result: nothing is re-run", () => {
  const failed = recorded("starved"), ran = recorded("starved");
  failed.jobs.find((j) => j.name === "frontend").conclusion = "failure";
  ran.jobs.find((j) => j.name === "backend").steps = [{ name: "Set up job", conclusion: "success" }];
  for (const rec of [failed, ran]) {
    const r = one(rec);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(r.reruns, []);
    assert.match(r.out, /really failed/);
  }
});

/** The recorded starved run with a job of ci.yml's that tests nothing in it, ended `conclusion`; `alone`: its backend passed. */
const withHelper = (conclusion, { name = "macos-turn", steps = [], alone = false, says = [] } = {}) => {
  const rec = recorded("starved");
  rec.jobs.push({ id: 77, name, status: "completed", conclusion, created_at: "2026-12-23T12:32:05Z", completed_at: "2026-12-23T12:47:06Z", steps });
  if (alone) Object.assign(rec.jobs.find((j) => j.name === "backend"), { conclusion: "success", steps: [{ name: "cargo test", conclusion: "success" }] });
  rec.annotations["77"] = says;
  return rec;
};
const RAN = [{ name: "Set up job", conclusion: "failure" }];

const HELPERS = ["macos-turn", "rerun-starved"];

test("macos-turn and rerun-starved are never the run's failure: beside a starved backend, however one ended, the run is re-run", () => {
  for (const name of HELPERS) for (const [conclusion, steps] of [["success", RAN], ["skipped", []], ["cancelled", []], ["cancelled", RAN], ["failure", RAN]]) {
    const rec = withHelper(conclusion, { name, steps, says: [{ annotation_level: "failure", message: "The runner has received a shutdown signal." }] });
    const state = { main: rec.run.head_sha, runs: [rec] };
    for (const [how, r] of [["run", one(rec, state)], ["sweep", run(state)]]) {
      assert.equal(r.code, 0, r.out);
      assert.equal(r.reruns.length, 1, `${how}, ${name}, ${conclusion}: ${r.out}`);
    }
  }
  // And it hides nothing: a backend that failed is a result, whatever the other was.
  for (const name of HELPERS) for (const conclusion of ["success", "skipped", "cancelled", "failure"]) {
    const rec = withHelper(conclusion, { name });
    Object.assign(rec.jobs.find((j) => j.name === "backend"), { conclusion: "failure", steps: RAN });
    const state = { main: rec.run.head_sha, runs: [rec] };
    for (const r of [one(rec, state), run(state)]) assert.deepEqual([r.code, r.reruns], [0, []], `${name}, ${conclusion}: ${r.out}`);
  }
  // Nor that GitHub cancelled the backend for another reason, after two minutes.
  for (const name of HELPERS) {
    const rec = withHelper("failure", { name, steps: RAN });
    rec.jobs.find((j) => j.name === "backend").completed_at = "2026-12-23T12:34:05Z";
    rec.annotations["158584628850"] = RECORDED.superseded.annotations["158578946208"];
    for (const r of [one(rec), run({ main: rec.run.head_sha, runs: [rec] })]) assert.deepEqual([r.code, r.reruns], [0, []], `${name}: ${r.out}`);
  }
});

test("a run that lost only its macos-turn is no failure and not green either: re-run, whatever GitHub says ended the job", () => {
  const lost = withHelper("cancelled", { alone: true, says: NO_RUNNER });
  const broke = withHelper("failure", { alone: true, steps: RAN, says: [{ annotation_level: "failure", message: "The runner has received a shutdown signal." }] });
  for (const rec of [lost, broke]) for (const r of [one(rec), run({ main: rec.run.head_sha, runs: [rec] })]) {
    assert.deepEqual([r.code, r.reruns.length], [0, 1], r.out);
  }
});

test("run: a green run, another workflow's, and one that something newer replaced are left alone", () => {
  const newer = (over) => ({ runs: [recorded("starved"), recorded("starved", { id: 9, created_at: "2026-12-23T12:50:00Z", ...over })] });
  for (const [r, why] of [
    [one(recorded("starved", { conclusion: "success" })), /ended "success"/],
    [one(recorded("starved", { path: ".github/workflows/nightly-build.yml" })), /neither ci\.yml's nor release\.yml's/],
    // A newer push to main or to the PR, or a closed PR.
    [one(recorded("starved"), { main: sha("c"), prs: [sha("a")] }), /no longer main's head or an open PR's/],
    // A newer CI run on the same commit.
    [one(recorded("starved"), newer({ status: "in_progress", conclusion: null })), /a newer run replaced it/],
    [one(recorded("starved"), newer({ conclusion: "success" })), /a newer run replaced it/],
  ]) {
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(r.reruns, [], r.out);
    assert.match(r.out, why);
  }
});

test("run: 8 attempts in all, then it says so and leaves the run as it is", () => {
  assert.equal(one(recorded("starved", { run_attempt: 7 })).reruns.length, 1);
  const r = one(recorded("starved", { run_attempt: 8 }));
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.reruns, []);
  assert.match(r.out, /::warning::run 51332947639 never got a runner in 8 attempts/);
});

test("run: asked for by the run's own last job, it waits for the run to end, and not for ever", () => {
  const waits = one(recorded("starved"), { finishAfter: 3 });
  assert.equal(waits.code, 0, waits.out);
  assert.equal(waits.reruns.length, 1, waits.out);
  const goesOn = one(recorded("starved"), { finishAfter: 1e6 }, 1, { OCTOPUSH_STARVED_SETTLE: "0" });
  assert.equal(goesOn.code, 0, goesOn.out);
  assert.deepEqual(goesOn.reruns, []);
  assert.match(goesOn.out, /still in_progress/);
});

test("run: two at once start one attempt, and the second is no error", () => {
  const raced = one(recorded("starved"), { race: true });
  assert.equal(raced.code, 0, raced.out);
  assert.match(raced.out, /already being re-run/);
  assert.equal(raced.runs[0].run_attempt, 2);
  // Later still, the run is on its next attempt: this one asked about the last.
  const late = one(recorded("starved", { run_attempt: 2, status: "queued", conclusion: null }), {}, 1);
  assert.equal(late.code, 0, late.out);
  assert.deepEqual(late.reruns, []);
  assert.match(late.out, /on attempt 2, not 1/);
});

test("a re-run that lands between any two reads is left to run: one new attempt, no error, and never \"really failed\"", () => {
  for (const name of ["starved", "releaseStarved"]) {
    for (let raceAfter = 1; raceAfter <= 4; raceAfter++) {
      const state = { main: RECORDED[name].run.head_sha, runs: [recorded(name)], raceAfter };
      for (const [how, r] of [["run", one(recorded(name), state)], ["sweep", run(state)]]) {
        const why = `${how}, ${name}, after read ${raceAfter}: ${r.out}`;
        assert.equal(r.code, 0, why);
        assert.equal(r.runs[0].run_attempt, 2, why);
        assert.doesNotMatch(r.out, /really failed/, why);
      }
    }
  }
});

test("run: a starved release build is re-run only while it is the newest release run", () => {
  const r = one(recorded("releaseStarved"), { main: sha("c") });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.reruns.length, 1, r.out);
  const older = one(recorded("releaseStarved"), {
    runs: [recorded("releaseStarved"), recorded("releaseStarved", { id: 9, created_at: "2026-12-22T23:33:51Z", conclusion: "success" })],
  });
  assert.equal(older.code, 0, older.out);
  assert.deepEqual(older.reruns, []);
});

test("run: anything but two numbers reaches neither GitHub nor a shell", () => {
  for (const args of [["run"], ["run", "1"], ["run", "1;id", "1"], ["run", "$(id)", "1"], ["run", "1", "1 2"], ["run", "../../x", "1"], ["run", "01", "1"], ["run", "1\n2", "1"], ["bogus"]]) {
    const r = run({}, args);
    assert.equal(r.code, 2, args.join(" "));
    assert.deepEqual(r.calls, []);
  }
});

test("run: what can't be read, or a refusal that isn't somebody else's re-run, fails the job and re-runs nothing", () => {
  for (const unreadable of ["/annotations", "/jobs", "/pulls", "/commits/main", "actions/runs/51332947639"]) {
    const r = one(recorded("starved"), { unreadable });
    assert.equal(r.code, 2, `${unreadable}: ${r.out}`);
    assert.deepEqual(r.reruns, [], unreadable);
  }
  const r = one(recorded("starved"), { refuse: true });
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /HTTP 502/);
  assert.equal(r.runs[0].run_attempt, 1);
});

test("a job list that is empty, or has a job that hasn't settled, says nothing yet: no re-run, and never \"really failed\"", () => {
  const rec = recorded("starved"), state = { main: rec.run.head_sha, runs: [rec] };
  // The second: only the look at why GitHub cancelled the jobs gets the empty list.
  for (const late of [["empty"], ["", "empty"], ["unsettled"]]) {
    const r = one(rec, { late });
    assert.deepEqual([r.code, r.reruns], [2, []], `${late}: ${r.out}`);
    assert.doesNotMatch(r.out, /really failed/, `${late}`);
    const swept = run({ ...state, late });
    assert.deepEqual([swept.code, swept.reruns], [0, []], `${late}: ${swept.out}`);
  }
});

// ── The workflows ───────────────────────────────────────────────────

const workflow = (f) => readFileSync(join(ROOT, ".github/workflows", f), "utf8").split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");

test("rerun-starved.yml runs main's script on two numbers, with no more rights than it needs", () => {
  const live = workflow("rerun-starved.yml");
  assert.match(live, /\non:\n  workflow_run:\n    workflows: \[CI, release\]\n    types: \[completed\]\n  workflow_dispatch:\n/);
  assert.match(live, /\npermissions: \{\}/);
  assert.match(live, /\n    permissions:\n      actions: write[^\n]*\n      contents: read[^\n]*\n      checks: read[^\n]*\n      pull-requests: read[^\n]*\n    steps:\n/);
  assert.match(live, /\n    if: github\.ref == 'refs\/heads\/main' && /, "a dispatch from another branch runs nothing");
  assert.match(live, /uses: actions\/checkout@[0-9a-f]{40} # v[\d.]+\n        with:\n          ref: main\n          persist-credentials: false\n/, "main's scripts, a pinned action, no token on disk");
  assert.equal((live.match(/uses:/g) ?? []).length, 1);
  assert.deepEqual([...live.matchAll(/\n\s+(?:- )?run: (.*)/g)].map((m) => m[1]), ['bash scripts/routines/rerun-starved.sh run "$RUN_ID" "$ATTEMPT"'], "nothing of the event is written into a shell line");
  const event = [...live.matchAll(/github\.event\.workflow_run\.(\w+)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(event)].sort(), ["conclusion", "id", "run_attempt"], "no branch, title or commit of the run");
  assert.doesNotMatch(live, /secrets\./);
});

test("ci.yml: a push cancels the run before it on its ref; a re-run, which can be an older commit's, waits for the one going", () => {
  assert.match(workflow("ci.yml"), /\nconcurrency:\n  group: ci-\$\{\{ github\.ref \}\}\n  cancel-in-progress: \$\{\{ github\.run_attempt < 2 \}\}\n/);
});

test("ci.yml and release.yml ask for their own run, in a job that holds only actions: write and can't fail the run", () => {
  for (const [file, needs, when] of [["ci.yml", "[frontend, changes, macos-turn, backend, repo-rules, sandbox-end]", "contains(needs.*.result, 'abandoned')"], ["release.yml", "release", "needs.release.result == 'abandoned'"]]) {
    const live = workflow(file), at = live.indexOf("\n  rerun-starved:\n");
    assert.ok(at > 0, file);
    const job = live.slice(at);
    assert.ok(job.includes(`\n    needs: ${needs}\n`), file);
    // Not 'cancelled': a dependent job reads a job without a runner as "abandoned" (CI run 51353423176).
    assert.ok(job.includes(`\n    if: always() && ${when}\n`), file);
    assert.match(job, /\n    permissions:\n      actions: write\n    steps:\n/, file);
    assert.match(job, /-f ref=main -f "inputs\[run_id\]=\$GITHUB_RUN_ID" -f "inputs\[attempt\]=\$GITHUB_RUN_ATTEMPT"/, file);
    assert.match(job, /\|\| echo "::warning::/, `${file}: a refused dispatch is a warning, so the run still reads as starved`);
    assert.doesNotMatch(job, /secrets\.|uses:|\$\{\{ (?!github\.token)/, file);
  }
});
