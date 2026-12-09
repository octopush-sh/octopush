// node --test scripts/routines/chain.test.mjs
//
// The website and Epiku lanes chain themselves (chain.mjs, docs/ROUTINES.md
// "The cycle"): the cap and busy-run decision, what counts as work for the
// builder and for the review, the bounded CI wait, and the chain jobs' shape.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeGh, WEB_REPO, EPIKU_REPO } from "./gh.mjs";
import { CHAIN_DAILY_CAP, CI_WAIT_MINUTES, LANE_WORKFLOWS, dispatchDecision, dispatchIfIdle, isChainedRun, utcDayStart, parsePairs, reviewLeft, waitForCi } from "./chain.mjs";
import { webWork, nextWebJob } from "./jobs.mjs";
import { marker } from "./automerge.mjs";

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
  assert.ok(!isChainedRun(run(1, { event: "schedule" })) && !isChainedRun(run(1, { triggering_actor: { login: "johnatan" } })));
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
  for (const file of ["nightly-build.yml", "ci.yml", "../web-review.yml", "web-review.yml/../promote.yml", ""]) {
    assert.throws(() => dispatchIfIdle(routes([], []).gh, "o/r", file, { now: NOW }), /not a lane workflow/, file);
  }
  assert.deepEqual(LANE_WORKFLOWS[WEB_REPO], ["web-build.yml", "web-review.yml"]);
  assert.deepEqual(LANE_WORKFLOWS[EPIKU_REPO], ["epiku-build.yml", "epiku-review.yml"]);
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

test("workflows: each lane workflow runs one at a time, keeps its cron, and chains only through chain.mjs from a fresh, read-only job", () => {
  for (const [repo, files] of Object.entries(LANE_WORKFLOWS)) {
    for (const f of files) {
      const t = code(wf(f));
      assert.match(t, new RegExp(`\\nconcurrency:\\n  group: ${f.replace(".yml", "")}\\n  cancel-in-progress: false\\n`), `${f}: never two runs at once; a new one waits`);
      assert.match(t, /\non:\n  schedule:\n    - cron: "[^"]+"\n  workflow_dispatch:\n/, `${f}: the cron stays, as the fallback`);
      assert.equal((t.match(/cron:/g) ?? []).length, 1);
      assert.doesNotMatch(t, /\/dispatches|gh workflow run|workflow_run/, `${f}: workflows are started only through chain.mjs`);
      const chain = job(t, "chain");
      assert.ok(chain, `${f}: a chain job`);
      assert.ok(!job(t.slice(t.indexOf("\n  chain:\n") + 1), "x") && !/\n  [a-z-]+:\n/.test(t.slice(t.indexOf("\n  chain:\n") + 2)), `${f}: the chain job is the last`);
      assert.deepEqual([...new Set([...t.matchAll(/chain\.mjs dispatch ([a-z-]+\.yml)/g)].map((m) => m[1]))].sort(), [...files].sort(), `${f}: it starts its own lane's builder and review, nothing else`);
      assert.equal((chain.match(/chain\.mjs dispatch /g) ?? []).length, 2);
      assert.doesNotMatch(chain, /agent\.mjs|CLAUDE_CODE_OAUTH_TOKEN|frozen-node|octo-check|npm (ci|install)|repository: octopush-sh|git -C|permission-[a-z-]+: write/, `${f}: no agent, no lane code, no write token of the lane`);
      assert.match(chain, new RegExp(`\\n          repositories: ${repo.split("/")[1]}\\n`), `${f}: the read token is the lane's own`);
      assert.match(chain, /\n        if: always\(\) && steps\.read-token\.outputs\.token != ''\n/, `${f}: and it is revoked`);
      // This repo's token: only the last step uses it, after the revoke, and only to start workflows.
      const steps = chain.split("\n      - ").slice(1);
      const last = steps.at(-1);
      assert.ok(chain.indexOf("name: Revoke the read token") < chain.indexOf("chain.mjs dispatch"));
      assert.match(last, /\n          GH_TOKEN: \$\{\{ github\.token \}\}\n/);
      assert.doesNotMatch(last, /outputs\.token|OCTOPUSH_(WEB|EPIKU)_TOKEN/, `${f}: never with the lane's token`);
      assert.match(chain, /\n    permissions:\n(      [a-z-]+: [a-z]+[^\n]*\n)*      actions: write[^\n]*\n/, `${f}: actions: write, for the dispatch`);
      assert.match(chain, /\n    timeout-minutes: (\d+)\n/);
      assert.ok(Number(/\n    timeout-minutes: (\d+)\n/.exec(chain)[1]) >= CI_WAIT_MINUTES + 10, `${f}: the wait fits the job`);
    }
    const [build, review] = files;
    // After a builder run: only when a job was done (published or parked); its PR's CI is waited for.
    const b = code(wf(build)), bc = job(b, "chain");
    assert.match(bc, /\n    needs: build\n/);
    assert.match(bc, /\n    if: github\.ref == 'refs\/heads\/main' && needs\.build\.outputs\.done == 'true'\n/, `${build}: a run that built nothing, or failed to publish, starts nothing`);
    assert.match(bc, /if \[\[ "\$PR" =~ \^\[0-9\]\+\$ \]\]; then node "\$R\/chain\.mjs" --repo "\$[A-Z_]+" wait-ci "\$PR" \|\| true; fi/);
    assert.match(bc, /if node "\$R\/jobs\.mjs" --repo "\$[A-Z_]+" check; then echo "builder=yes" >> "\$GITHUB_OUTPUT"; fi/);
    assert.match(bc, /if node "\$R\/chain\.mjs" --repo "\$[A-Z_]+" review-left; then echo "review=yes" >> "\$GITHUB_OUTPUT"; fi/);
    const bj = job(b, "build");
    assert.match(bj, /\n      done: \$\{\{ steps\.publish\.outputs\.done \}\}\n      pr: \$\{\{ steps\.publish\.outputs\.pr \}\}\n/);
    assert.match(bj, /publish-build\.mjs" "\$KIND" "\$NUM" "\$BRANCH" \| tee "\$RUNNER_TEMP\/publish\.out"\n\s+pr="\$\(grep -oE '(web|epiku)#\[0-9\]\+' "\$RUNNER_TEMP\/publish\.out" \| grep -oE '\[0-9\]\+\$' \| tail -n 1 \|\| true\)"\n\s+echo "pr=\$pr" >> "\$GITHUB_OUTPUT"\n\s+echo "done=true" >> "\$GITHUB_OUTPUT"\n/, `${build}: done only once publishing succeeded (set -e, pipefail)`);
    assert.match(bj, /\n        id: publish\n/);
    // After a review run: whatever it found; a failed review doesn't start another.
    const r = code(wf(review)), rc = job(r, "chain");
    assert.match(rc, /\n    if: \$\{\{ !cancelled\(\) && github\.ref == 'refs\/heads\/main' \}\}\n/);
    assert.match(rc, /node "\$R\/chain\.mjs" --repo "\$[A-Z_]+" wait-ci \|\| true\n/);
    assert.match(rc, /review-left "\$LOOKED"; then echo "review=yes"/);
    assert.match(rc, /REVIEWED: \$\{\{ needs\.review\.result \}\}/);
    assert.match(rc, /if \[ "\$REVIEW" = yes \] && \[ "\$REVIEWED" = success \]; then node scripts\/routines\/chain\.mjs dispatch /);
    assert.match(job(r, "review"), /\n      looked: \$\{\{ steps\.queue\.outputs\.looked \}\}\n/);
  }
});

test("workflows: the review's looked-at list is number:head pairs, which chain.mjs reads back", () => {
  for (const f of ["web-review.yml", "epiku-review.yml"]) {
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
