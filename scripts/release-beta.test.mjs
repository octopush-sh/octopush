// Run with: node --test scripts/release-beta.test.mjs
//
// Drives scripts/routines/release-beta.sh against a throwaway git repo with a
// local bare "origin" (real git, no network) and stubbed `gh` and `npm` on
// PATH. The `gh` stub prints what each REST call's --jq would yield, logs every
// call, and performs the PR merge on the bare origin so tagging is real. With
// STUB_QUEUE=true main has a merge queue: the stub answers the GraphQL calls of
// merge-queue.mjs (the enqueue, then the PR's state) and merges the queued
// head into the origin's main the first time it is asked, as the queue would.
// Where a test is about CI runs themselves (attempts, re-runs, lost runners),
// `withActions` puts a small GitHub Actions in front of that stub.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, cpSync, chmodSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RECORDED = JSON.parse(readFileSync(join(REPO_ROOT, "scripts/rerun-starved.fixtures.json"), "utf8"));
// On main and the release branches ci.yml's macos-turn never runs (scripts/macos-turn.test.mjs).
const TURN_SKIPPED = { id: 78, name: "macos-turn", status: "completed", conclusion: "skipped", steps: [] };
const SLUG = "octo/app";
const GIT_ENV = {
  GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
};

const GH_STUB = `#!/usr/bin/env bash
echo "gh $*" >> "$STUB_LOG"
[[ "\${STUB_GH_FAIL:-0}" == 1 ]] && { echo "gh: HTTP 401" >&2; exit 1; }
args="$*"
case "$args" in
  *"actions/runs?head_sha="*) echo "\${STUB_CI:-success}" ;;
  *"actions/workflows/release.yml/runs"*) echo "\${STUB_RELEASE_BUSY:-0}" ;;
  *"actions/runs?event=merge_group&head_sha="*) echo "\${STUB_MQ_CI:-false}" ;;
  *"rules/branches/main"*)
    case "\${STUB_QUEUE:-false}" in
      true) echo '[{"type":"deletion"},{"type":"merge_queue","parameters":{"merge_method":"MERGE"}},{"type":"required_status_checks","parameters":{"required_status_checks":[{"context":"frontend"},{"context":"backend"},{"context":"repo-rules"},{"context":"sandbox-end"}]}}]' ;;
      partial) echo '[{"type":"merge_queue","parameters":{"merge_method":"MERGE"}}]' ;;
      false) echo '[]' ;;
      *) echo 'not json' ;;
    esac ;;
  *"compare/main..."*)
    s="$(echo "$args" | sed -nE 's#.*compare/main\\.\\.\\.([0-9a-f]{40}).*#\\1#p')"
    printf '{"behind_by":%s}\\n' "$(git -C "$STUB_ORIGIN" rev-list --count "$s..main")" ;;
  "api repos/${SLUG}/pulls/42")
    h="$(git -C "$STUB_ORIGIN" rev-parse "refs/heads/$STUB_BRANCH")"
    printf '{"number":42,"state":"open","draft":false,"node_id":"PR_42","base":{"ref":"main"},"head":{"sha":"%s"}}\\n' "$h" ;;
  *"-X POST graphql"*)
    body="$(cat)"
    case "$body" in
      *enqueuePullRequest*)
        echo "enqueue $body" >> "$STUB_LOG"
        printf '%s' "$body" | sed -nE 's/.*"sha":"([0-9a-f]{40})".*/\\1/p' > "$STUB_LOG.queued"
        echo '{"data":{"enqueuePullRequest":{"mergeQueueEntry":{"state":"QUEUED","position":1}}}}' ;;
      *"mergeQueue(branch"*)
        # Main's queue: each look takes the next line of $STUB_LOG.entries (PR numbers), then it is empty.
        e=""; if [ -s "$STUB_LOG.entries" ]; then e="$(head -n 1 "$STUB_LOG.entries")"; sed -i '1d' "$STUB_LOG.entries"; fi
        nodes="$(for n in $e; do printf '{"pullRequest":{"number":%s}},' "$n"; done)"
        printf '{"data":{"repository":{"mergeQueue":{"entries":{"nodes":[%s]}}}}}\\n' "\${nodes%,}" ;;
      *)
        q="$(cat "$STUB_LOG.queued" 2>/dev/null || true)"
        if [ -z "$q" ]; then
          echo '{"data":{"repository":{"pullRequest":{"state":"OPEN","merged":false,"headRefOid":"0000000000000000000000000000000000000000","mergeCommit":null,"mergeQueueEntry":null}}}}'
        elif [ "\${STUB_QUEUE_OUTCOME:-merge}" = merge ]; then
          if [ ! -s "$STUB_LOG.merged" ]; then
            qw="$(mktemp -d)"
            ( git clone --quiet "$STUB_ORIGIN" "$qw" && cd "$qw" \\
              && git merge --quiet --no-ff "$q" -m "Merged by the queue" && git push --quiet origin HEAD:main && git rev-parse HEAD ) > "$STUB_LOG.merged"
          fi
          printf '{"data":{"repository":{"pullRequest":{"state":"MERGED","merged":true,"headRefOid":"%s","mergeCommit":{"oid":"%s"},"mergeQueueEntry":null}}}}\\n' "$q" "$(cat "$STUB_LOG.merged")"
        else
          printf '{"data":{"repository":{"pullRequest":{"state":"OPEN","merged":false,"headRefOid":"%s","mergeCommit":null,"mergeQueueEntry":null}}}}\\n' "$q"
        fi ;;
    esac ;;
  *"pulls?state=open&head="*)
    if [[ "\${STUB_LOOKUP_FAIL:-0}" == 1 ]]; then echo '{"message":"Server Error","status":"502"}'; echo "gh: Server Error (HTTP 502)" >&2; exit 1; fi
    echo "\${STUB_OPEN_PR:-}" ;;
  *"-X PUT"*"/pulls/"*"/merge"*)
    sha="$(echo "$args" | sed -nE 's/.*sha=([0-9a-f]+).*/\\1/p')"
    work="$(mktemp -d)"
    git clone --quiet "$STUB_ORIGIN" "$work" && cd "$work" \\
      && git merge --quiet --no-ff "$sha" -m "Merge pull request #42 from octo/$STUB_BRANCH" \\
      && git push --quiet origin HEAD:main && git rev-parse HEAD
    ;;
  *"actions/workflows/ci.yml/dispatches"*"ref=release-check/"*)
    # CI "runs" on the pushed commit: its verdict is STUB_CHECK_CI, read back per sha.
    r="$(echo "$args" | sed -nE 's#.*ref=(release-check/[^ ]+).*#\\1#p')"
    s="$(git -C "$STUB_ORIGIN" rev-parse "refs/heads/$r")" && echo "\${STUB_CHECK_CI:-success}" > "$STUB_LOG.ci.$s" ;;
  *"repos/${SLUG}/pulls "*"-f title="*) echo 42 ;;
  *"repos/${SLUG}/releases?per_page="*) printf '%s\\n' \${STUB_PUBLISHED-v0.4.89} ;;
  *) : ;;
esac
`;

const NPM_STUB = `#!/usr/bin/env bash
echo "npm $*" >> "$STUB_LOG"
case "$1" in
  ci) ln -s "$REAL_NODE_MODULES" node_modules ;;
  run) [[ "\${STUB_CLIPS_FAIL:-0}" == 1 ]] && exit 1; : ;;
esac
`;

// A `gh` that plays GitHub Actions: CI runs with their attempts, jobs and times,
// each answer through the script's own --jq filter (the real jq). Anything else
// goes to the `gh` it was put in front of. withActions sets it up.
const ACTIONS_STUB = String.raw`#!/usr/bin/env node
const { readFileSync, writeFileSync, appendFileSync, existsSync } = require("node:fs");
const { spawnSync, execFileSync } = require("node:child_process");
const args = process.argv.slice(2);
const path = args.find((a) => a.startsWith("repos/")) ?? "";
const s = JSON.parse(readFileSync(__dirname + "/actions.json", "utf8"));
const save = () => writeFileSync(__dirname + "/actions.json", JSON.stringify(s));
const log = () => appendFileSync(process.env.STUB_LOG, "gh " + args.join(" ") + "\n");
const fail = (m) => { save(); console.error("gh: " + m); process.exit(1); };
const clock = existsSync(__dirname + "/clock") ? Number(readFileSync(__dirname + "/clock", "utf8")) : 0;

// A run: { id, branch, sha, event, created, attempts: [what each attempt comes to, the last one repeating], attempt, started }.
const LASTS = { starved: 900, success: 600, failure: 600, slow: 2640 }; // seconds; a "never" doesn't end
const what = (r, n = r.attempt) => r.attempts[Math.min(n, r.attempts.length) - 1];
const end = (r) => r.started + (LASTS[what(r)] ?? Infinity);
const ended = (r) => clock >= end(r);
const starved = (r) => what(r) === "starved" && ended(r);
const again = (r, at) => { r.attempt++; r.started = at; };
const add = (run) => s.runs.push({ id: 100 + s.runs.length, created: clock, started: clock, attempt: 1, event: "workflow_dispatch", ...run });
const headOf = (branch) => execFileSync("git", ["-C", process.env.STUB_ORIGIN, "rev-parse", "refs/heads/" + branch], { encoding: "utf8" }).trim();
// A push to main: the run in progress on its older head is cancelled (ci.yml's concurrency group).
// With a version it is that release, made by hand: its bump, merged and tagged.
const push = (attempts, version) => {
  const g = (args, input) => execFileSync("git", ["-C", process.env.STUB_ORIGIN, ...args], { encoding: "utf8", input }).trim();
  let tree = "main^{tree}";
  if (version) {
    const pkg = g(["hash-object", "-w", "--stdin"], g(["show", "main:package.json"]).replace(/"version": "[^"]+"/, '"version": "' + version + '"') + "\n");
    tree = g(["mktree"], g(["ls-tree", "main"]).replace(/[0-9a-f]{40}(?=\tpackage\.json$)/m, pkg) + "\n");
  }
  const sha = g(["commit-tree", tree, "-p", "main", "-m", version ? "Merge pull request #9 from octo/release/v" + version : "Merge pull request #8 from octo/feature-y"]);
  g(["update-ref", "refs/heads/main", sha]);
  if (version) g(["tag", "v" + version, sha]);
  for (const r of s.runs) if (r.branch === "main" && !ended(r)) r.cancelled = true;
  add({ branch: "main", sha, event: "push", attempts });
};
for (const m of s.moves ?? []) if (!m.done && clock >= m.at) { m.done = true; push(m.attempts, m.release); }
if (s.restless && path.includes("head_sha=")) push(["never"]);
if (s.rerunner) for (const r of s.runs) while (starved(r) && r.attempt < 8 && clock >= end(r) + 10) again(r, end(r) + 10);

const asRun = (r) => ({
  id: r.id, name: "CI", event: r.event, head_branch: r.branch, head_sha: r.sha, run_attempt: r.attempt,
  created_at: new Date(Date.UTC(2026, 11, 1) + r.created * 1000).toISOString().replace(".000Z", "Z"),
  ...(r.parked || r.cancelled ? { status: "completed", conclusion: r.parked ? "action_required" : "cancelled" }
    : ended(r) ? { status: "completed", conclusion: { starved: "failure", slow: "success" }[what(r)] ?? what(r) }
    : { status: "in_progress", conclusion: null }),
});
const asJobs = (r, n) => {
  if (n === r.attempt && !ended(r)) return s.jobs.filter((j) => j.conclusion !== "skipped").map((j) => (j.name === "backend" ? { ...j, status: "queued", conclusion: null } : j));
  if (what(r, n) === "starved") return s.jobs;
  return s.jobs.map((j) => (j.name === "backend" ? { ...j, conclusion: what(r, n) === "failure" ? "failure" : "success", steps: [{ name: "cargo test" }] } : j));
};
// What an answer about an attempt that ended can lack for a while: every job ("empty"), or the backend's conclusion ("unsettled").
const lacking = (r, jobs) => {
  const how = ended(r) ? s.late?.shift() : "";
  return how === "empty" ? [] : how === "unsettled" ? jobs.map((j) => (j.name === "backend" ? { ...j, conclusion: null } : j)) : jobs;
};
const byId = (id) => s.runs.find((r) => String(r.id) === id) ?? fail("Not Found (HTTP 404)");

let m, out, about;
if (args.includes("-X") && path.endsWith("/actions/workflows/ci.yml/dispatches")) {
  log();
  const branch = args.find((a) => a.startsWith("ref=")).slice("ref=".length), check = branch.startsWith("release-check/");
  add({ branch, sha: headOf(branch), attempts: check ? s.check : s.pr, attempt: s.attempt ?? 1, listed: clock + (s.lag ?? 0) });
  if (check && s.mainToo) add({ branch: "main", sha: headOf(branch), event: "push", created: clock + 5, attempts: ["never"] });
  save();
  process.exit(0);
} else if ((m = /\/actions\/runs\/(\d+)\/rerun-failed-jobs$/.exec(path))) {
  log();
  const r = byId(m[1]);
  if (s.refused > 0) { s.refused--; fail("Server Error (HTTP 502)"); }
  if (!ended(r)) fail("The workflow run " + r.id + " cannot be rerun; This workflow is already running (HTTP 403)");
  again(r, clock);
  save();
  process.exit(0);
} else if ((m = /\/actions\/runs\?head_sha=([0-9a-f]{40})/.exec(path))) {
  about = s.runs.filter((r) => r.sha === m[1] && clock >= (r.listed ?? 0));
  out = { workflow_runs: about.map(asRun) };
} else if ((m = /\/actions\/runs\/(\d+)(?:\/attempts\/(\d+))?(\/jobs)?(?:\?|$)/.exec(path))) {
  about = [byId(m[1])];
  out = m[3] ? { jobs: lacking(about[0], asJobs(about[0], Number(m[2] ?? about[0].attempt))) } : asRun(about[0]);
} else {
  const { status } = spawnSync("bash", [__dirname + "/gh-rest", ...args], { stdio: "inherit" });
  // A PR opened with GITHUB_TOKEN: its head gets a second CI run, 5 s newer, parked until somebody approves it.
  const branch = process.env.STUB_BRANCH;
  if (args.some((a) => a.startsWith("title="))) add({ branch, sha: headOf(branch), event: "pull_request", created: clock + 5, attempts: ["never"], parked: true });
  save();
  process.exit(status);
}
log();
const broken = (s.broken ?? []).find((b) => b.times > 0 && new RegExp(b.path).test(path));
// gh prints the body of an error too.
if (broken) { broken.times--; process.stdout.write('{"message": "Server Error", "status": "502"}'); fail("Server Error (HTTP 502)"); }
const jq = spawnSync("jq", ["-r", args[args.indexOf("--jq") + 1]], { input: JSON.stringify(out), encoding: "utf8" });
if (jq.status !== 0) fail("jq: " + jq.stderr);
process.stdout.write(jq.stdout);
// Somebody's re-run lands right after this answer.
for (const r of about) if (r.attempt === 1 && starved(r) && (r.reads = (r.reads ?? 0) + 1) === s.rerunAfterRead) again(r, clock);
save();
`;

// Time is the script's own: this `sleep` moves ACTIONS_STUB's clock and returns at once.
const SLEEP_STUB = `#!/usr/bin/env bash
f="$(dirname "$0")/clock"
echo $(( $(cat "$f" 2>/dev/null || echo 0) + $1 )) > "$f"
`;

const CHANGESET = `---
title: A nicer thing
kind: feature
area: app
---
Something users will notice.
`;

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, env: { ...process.env, ...GIT_ENV }, encoding: "utf8" }).trim();
}

/** A bare origin at v0.4.89 (+ optional commits after the tag) and a "main workspace" clone. */
function fixture({ after = ["Merge pull request #7 from octo/feature-x"] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "release-beta-"));
  const origin = join(dir, "origin.git");
  const seed = join(dir, "seed");
  git(dir, "init", "--quiet", "--bare", "--initial-branch=main", origin);
  git(dir, "clone", "--quiet", origin, seed);
  const put = (rel, text) => { mkdirSync(dirname(join(seed, rel)), { recursive: true }); writeFileSync(join(seed, rel), text); };
  const copy = (rel) => { mkdirSync(dirname(join(seed, rel)), { recursive: true }); copyFileSync(join(REPO_ROOT, rel), join(seed, rel)); };
  for (const f of ["scripts/whats-new.mjs", "scripts/release-lib.mjs", "scripts/routines/lib.sh", "scripts/routines/release-beta.sh", "scripts/routines/merge-queue.mjs", "scripts/routines/gh.mjs"]) copy(f);
  put("package.json", '{\n  "name": "octopush",\n  "version": "0.4.89",\n  "scripts": {\n    "clips:record": "true"\n  }\n}\n');
  put("src-tauri/Cargo.toml", '[package]\nname = "octopush"\nversion = "0.4.89"\n');
  put("src-tauri/Cargo.lock", '[[package]]\nname = "octopush"\nversion = "0.4.89"\n');
  put("src-tauri/tauri.conf.json", '{\n  "productName": "Octopush",\n  "version": "0.4.89"\n}\n');
  put("whats-new/unreleased/README.md", "readme\n");
  put(".gitignore", "node_modules\n");
  git(seed, "add", "-A");
  git(seed, "commit", "--quiet", "-m", "base");
  git(seed, "tag", "-a", "v0.4.89", "-m", "v0.4.89");
  for (const [i, subject] of after.entries()) {
    if (i === 0) put("whats-new/unreleased/a-nicer-thing.md", CHANGESET);
    put(`notes-${i}.txt`, subject);
    git(seed, "add", "-A");
    git(seed, "commit", "--quiet", "-m", subject);
  }
  git(seed, "push", "--quiet", "origin", "main", "--tags");
  const ws = join(dir, "ws");
  git(dir, "clone", "--quiet", origin, ws);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), GH_STUB); chmodSync(join(bin, "gh"), 0o755);
  writeFileSync(join(bin, "npm"), NPM_STUB); chmodSync(join(bin, "npm"), 0o755);
  const log = join(dir, "calls.log");
  writeFileSync(log, "");
  return { dir, origin, ws, bin, log };
}

function routine(fx, cmd, env = {}, args = []) {
  const r = spawnSync("bash", [join(fx.ws, "scripts/routines/release-beta.sh"), cmd, ...args], {
    cwd: fx.ws,
    encoding: "utf8",
    timeout: 60_000,
    env: {
      ...process.env, ...GIT_ENV,
      PATH: `${fx.bin}:${process.env.PATH}`,
      OCTOPUSH_ROUTINES_KEEP_PATH: "1",
      OCTOPUSH_ROUTINE_REPO: SLUG,
      // The same whether or not the suite itself runs in GitHub Actions; a test sets it to say so.
      GITHUB_ACTIONS: "false", GITHUB_STEP_SUMMARY: "",
      OCTOPUSH_RELEASE_CI_POLL: "0",
      OCTOPUSH_RELEASE_CI_TIMEOUT: "0",
      STUB_LOG: fx.log,
      STUB_ORIGIN: fx.origin,
      STUB_BRANCH: "release/v0.4.90",
      REAL_NODE_MODULES: join(REPO_ROOT, "node_modules"),
      TMPDIR: fx.dir,
      ...env,
    },
  });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}`, calls: readFileSync(fx.log, "utf8").split("\n").filter(Boolean) };
}

const originTags = (fx) => git(fx.origin, "tag", "--list");

/**
 * GitHub Actions for a test: ACTIONS_STUB in front of the fixture's `gh`. What
 * each CI run comes to, attempt by attempt (the last one repeats): `starved`
 * after 15 min, `success` or `failure` after 10, `slow` (green after 44) or `never`.
 *   main    main's head (started an hour ago); none by default
 *   pr      the release PR's head: the run release-beta.sh dispatches
 *   check   the release's merge, on release-check/…
 * And what else goes on:
 *   rerunner        rerun-starved.yml re-runs each starved attempt 10 s after it ends
 *   rerunAfterRead  somebody's re-run lands right after that many answers about a starved run
 *   mainToo         a CI run of main's on the merge starts just after the one on release-check/…
 *   broken          [{ path, times }]: GETs that fail; refused: re-run requests that fail
 *   attempt         the attempt those runs are on already
 *   lag             seconds until a run the script dispatches is in GitHub's lists
 *   nights          so many earlier nights' runs on release-check/…, each starved 8 times, or ended as `earlier` says
 *   moves           [{ at, attempts, release }]: main gets a newer commit then, whose CI comes to `attempts`; the older one's run is
 *                   cancelled. With `release`, that commit is this version's release, made by hand and tagged
 *   restless        main moves right before each look at a commit's CI, and no run gets to end
 *   cancelled       main's run was cancelled, and nothing took its place
 *   late            what GitHub's answers about the jobs of an ended run lack, one after another: "empty", "unsettled"
 * `go` runs the script on the simulated clock; the result also has the runs, the
 * re-runs the script asked for, and how long it took on that clock.
 */
function withActions(fx, { main = [], ...scenario }) {
  const sha = git(fx.origin, "rev-parse", "main");
  const runs = main.length ? [{ id: 100, branch: "main", sha, event: "push", created: -3600, started: -3600, attempt: scenario.attempt ?? 1, attempts: main, cancelled: scenario.cancelled }] : [];
  for (let n = scenario.nights ?? 0; n > 0; n--) runs.push({ id: 100 + runs.length, branch: "release-check/v0.4.90", sha, event: "workflow_dispatch", created: -86400 * n, started: -86400 * n, attempt: 8, attempts: [scenario.earlier ?? "starved"] });
  copyFileSync(join(fx.bin, "gh"), join(fx.bin, "gh-rest"));
  writeFileSync(join(fx.bin, "gh"), ACTIONS_STUB);
  writeFileSync(join(fx.bin, "sleep"), SLEEP_STUB); chmodSync(join(fx.bin, "sleep"), 0o755);
  writeFileSync(join(fx.bin, "actions.json"), JSON.stringify({ runs, jobs: [...RECORDED.starved.jobs, TURN_SKIPPED], ...scenario }));
  return (cmd, env = {}) => {
    const r = routine(fx, cmd, { OCTOPUSH_DISPATCH: "1", GH_TOKEN: "", OCTOPUSH_RELEASE_CI_POLL: "900", OCTOPUSH_RELEASE_CI_TIMEOUT: "2700", ...env });
    return {
      ...r,
      runs: JSON.parse(readFileSync(join(fx.bin, "actions.json"), "utf8")).runs,
      asked: r.calls.filter((c) => /\/rerun-failed-jobs/.test(c)),
      took: existsSync(join(fx.bin, "clock")) ? Number(readFileSync(join(fx.bin, "clock"), "utf8")) : 0,
    };
  };
}

test("check: nothing since the latest tag → exit 1", () => {
  const fx = fixture({ after: [] });
  const r = routine(fx, "check");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /nothing to release since v0\.4\.89/);
  rmSync(fx.dir, { recursive: true, force: true });
});

test("check: only a release bump since the tag → exit 1", () => {
  const fx = fixture({ after: ["chore: release v0.4.90", "Merge pull request #9 from octo/release/v0.4.90"] });
  const r = routine(fx, "check");
  assert.equal(r.code, 1, r.out);
  rmSync(fx.dir, { recursive: true, force: true });
});

test("check: CI pending on main → exit 1", () => {
  const fx = fixture();
  const r = routine(fx, "check", { STUB_CI: "pending" });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /is pending/);
  rmSync(fx.dir, { recursive: true, force: true });
});

test("check: main's CI still running waits for it; one that lost its runner is re-run", () => {
  const fx = fixture();
  const r = withActions(fx, { main: ["starved", "success"] })("check", { OCTOPUSH_RELEASE_MAIN_CI_WAIT: "60" });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /re-running it \(1\)/);
  assert.equal(r.asked.length, 1, r.calls.join("\n"));
  assert.ok(r.took >= 600, "it waited for the second attempt to end");
  rmSync(fx.dir, { recursive: true, force: true });
});

test("check: main moves during the wait → it waits for the new head's CI, not for the cancelled run (#2128)", () => {
  const fx = fixture();
  const old = git(fx.origin, "rev-parse", "main");
  // The merge comes 4 minutes in, and another one after that; the last head's CI takes 10 minutes.
  const r = withActions(fx, { main: ["never"], moves: [{ at: 240, attempts: ["never"] }, { at: 600, attempts: ["success"] }] })("check", { OCTOPUSH_RELEASE_MAIN_CI_WAIT: "60", OCTOPUSH_RELEASE_CI_POLL: "120" });
  const head = git(fx.origin, "rev-parse", "main");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, new RegExp(`main moved to ${head} during the wait`));
  assert.match(r.out, /3 change\(s\) on main since v0\.4\.89, CI green/, "what landed meanwhile counts");
  assert.deepEqual(r.runs.map((x) => [x.sha === old, x.sha === head, x.cancelled ?? false]), [[true, false, true], [false, false, true], [false, true, false]]);
  assert.ok(r.took >= 1200 && r.took <= 1320, `${r.took} s: as long as the last head's CI, no longer`);
  rmSync(fx.dir, { recursive: true, force: true });

  // The new head is judged like any other: red is red, and one that lost its runner is re-run.
  for (const [attempts, code, says] of [[["failure"], 1, /is failure — waiting/], [["starved", "success"], 0, /re-running it \(1\)/]]) {
    const fy = fixture();
    const n = withActions(fy, { main: ["never"], moves: [{ at: 60, attempts }] })("check", { OCTOPUSH_RELEASE_MAIN_CI_WAIT: "60", OCTOPUSH_RELEASE_CI_POLL: "120" });
    assert.equal(n.code, code, n.out);
    assert.match(n.out, says);
    rmSync(fy.dir, { recursive: true, force: true });
  }
});

test("check, run: a release made by hand during the wait leaves nothing to cut, and no red run (#2128)", () => {
  const scenario = { main: ["never"], moves: [{ at: 240, attempts: ["success"], release: "0.4.90" }] };
  const env = { OCTOPUSH_RELEASE_MAIN_CI_WAIT: "60", OCTOPUSH_RELEASE_CI_POLL: "120" };
  const says = /nothing to release since v0\.4\.90, which landed during the wait/;
  const fx = fixture();
  const c = withActions(fx, scenario)("check", env);
  assert.equal(c.code, 1, c.out);
  assert.match(c.out, says);
  rmSync(fx.dir, { recursive: true, force: true });

  const fy = fixture(), summary = join(fy.dir, "summary");
  const r = withActions(fy, scenario)("run", { ...env, GITHUB_STEP_SUMMARY: summary });
  assert.equal(r.code, 0, r.out);
  assert.match(readFileSync(summary, "utf8"), /^\*\*No beta after all\*\*: nothing to release since v0\.4\.90, which landed during the wait\n$/);
  assert.equal(originTags(fy), "v0.4.89\nv0.4.90", "no empty release after it");
  assert.equal(git(fy.origin, "branch", "--list"), "* main");
  assert.deepEqual(r.calls.filter((x) => /^npm|dispatches|\/pulls/.test(x)), []);
  rmSync(fy.dir, { recursive: true, force: true });

  // Something else landed after that release: there is a beta to cut, and it counts from there.
  const fz = fixture();
  const more = withActions(fz, { main: ["never"], moves: [...scenario.moves, { at: 300, attempts: ["success"] }] })("check", env);
  assert.equal(more.code, 0, more.out);
  assert.match(more.out, /1 change\(s\) on main since v0\.4\.90, CI green/);
  rmSync(fz.dir, { recursive: true, force: true });
});

test("check: a new head has all its re-runs, whatever the older one used (#2128)", () => {
  const fx = fixture();
  const r = withActions(fx, { main: ["starved", "never"], moves: [{ at: 60, attempts: ["starved", "success"] }] })("check", { OCTOPUSH_RELEASE_MAIN_CI_WAIT: "60", OCTOPUSH_RELEASE_CI_POLL: "120", OCTOPUSH_RELEASE_CI_STARVED_RETRIES: "1" });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.asked.map((c) => /runs\/(\d+)\//.exec(c)[1]), ["100", "101"], "one each");
  rmSync(fx.dir, { recursive: true, force: true });
});

/** A `git` or a `gh` that hangs from its `nth` call that matches `pattern` (a bash glob) on. */
function hangs(fx, name, pattern, nth) {
  const real = existsSync(join(fx.bin, name)) ? join(fx.bin, `${name}-real`) : execFileSync("bash", ["-c", `command -v ${name}`], { encoding: "utf8" }).trim();
  if (existsSync(join(fx.bin, name))) copyFileSync(join(fx.bin, name), real);
  writeFileSync(join(fx.bin, name), `#!/usr/bin/env bash\ncase " $* " in ${pattern}) echo x >> "${fx.dir}/${name}-calls"; [ "$(wc -l < "${fx.dir}/${name}-calls")" -lt ${nth} ] || /bin/sleep 50 ;; esac\nexec "${real}" "$@"\n`);
  chmodSync(join(fx.bin, name), 0o755);
}

test("check, run: a git or a gh that hangs is cut soon after the wait's limit, and that is an error with its reason (#2128)", () => {
  const env = { OCTOPUSH_RELEASE_MAIN_CI_WAIT: "2", OCTOPUSH_RELEASE_CHECK_GRACE: "1" };
  for (const [name, cmd, tool, pattern, nth] of [
    ["the first fetch", "check", "git", '*" fetch "*', 1],
    ["a fetch of the wait", "check", "git", '*" fetch "*', 2],
    ["a look at main's CI", "check", "gh", '*"head_sha="*', 1],
    ["the check of `run`", "run", "gh", '*"head_sha="*', 1],
  ]) {
    const fx = fixture(), summary = join(fx.dir, "summary");
    const go = withActions(fx, { main: ["never"] });
    hangs(fx, tool, pattern, nth);
    const from = Date.now(), r = go(cmd, { ...env, GITHUB_STEP_SUMMARY: summary }), took = (Date.now() - from) / 1000;
    assert.equal(r.code, 2, `${name}: ${r.out}`);
    assert.match(r.out, /^git or GitHub didn't answer, and the check was cut after \d+ min$/m, name);
    assert.ok(took >= 2 && took < 20, `${name}: ${took} s`);
    if (cmd === "run") assert.match(readFileSync(summary, "utf8"), /^\*\*No beta after all\*\*: git or GitHub didn't answer/);
    assert.equal(originTags(fx), "v0.4.89");
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("nightly-release: the check's own limit comes first, then its step's, and the job has room for every step", () => {
  const wf = readFileSync(join(REPO_ROOT, ".github/workflows/nightly-release.yml"), "utf8");
  const sh = readFileSync(join(REPO_ROOT, "scripts/routines/release-beta.sh"), "utf8");
  const minutes = [...wf.matchAll(/\n( +)timeout-minutes: (\d+)/g)].map((m) => [m[1].length, Number(m[2])]);
  const [job] = minutes.filter(([i]) => i === 4).map(([, n]) => n), steps = minutes.filter(([i]) => i === 8).map(([, n]) => n);
  const check = Number(/- name: Anything to release\?\n(?: [^\n]*\n)*? {8}timeout-minutes: (\d+)\n/.exec(wf)?.[1]);
  const wait = Number(/CI_TIMEOUT < (\d+) \?/.exec(sh)[1]), grace = Number(/OCTOPUSH_RELEASE_CHECK_GRACE:-(\d+)/.exec(sh)[1]);
  assert.equal(wait, 1800);
  assert.ok(wait + grace + 10 < check * 60 && check * 60 <= wait + 300, `the wait ${wait} s, cut ${grace} s later, then the step at ${check} min`);
  assert.equal(steps.length, 3);
  assert.ok(steps.reduce((a, b) => a + b) + 5 <= job && job < 360, `${steps} in ${job}`);
});

test("check: a wait that ends with no result is its own exit, never a day with nothing to release (#2128)", () => {
  for (const [name, scenario, state] of [
    ["a cancelled run and no newer head", { main: ["never"], cancelled: true }, "none"],
    ["a run that doesn't end", { main: ["never"] }, "pending"],
    ["no run at all", {}, "none"],
    ["a main that moves at every look", { main: ["never"], restless: true }, "none"],
  ]) {
    const fx = fixture(), from = Date.now();
    const r = withActions(fx, scenario)("check", { OCTOPUSH_RELEASE_MAIN_CI_WAIT: "2" });
    assert.equal(r.code, 3, `${name}: ${r.out}`);
    assert.match(r.out, new RegExp(`CI on main \\([0-9a-f]{40}\\) is ${state}, and the wait for it is over .*: gave up with \\d+ change\\(s\\) since v0\\.4\\.89 unreleased`), name);
    assert.doesNotMatch(r.out, /nothing to release/, name);
    const took = (Date.now() - from) / 1000;
    assert.ok(took >= 1 && took < 20, `${name}: one limit for all of it (${took} s)`);
    if (scenario.restless) assert.ok(r.runs.length > 2, "main did move, again and again");
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("check: a fetch that fails during the wait means \"look again\", at the commit it knows", () => {
  const fx = fixture();
  const real = execFileSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  // The second fetch, the first one of the wait, fails.
  writeFileSync(join(fx.bin, "git"), `#!/usr/bin/env bash\ncase " $* " in *" fetch "*) echo x >> "${fx.dir}/fetches"; [ "$(wc -l < "${fx.dir}/fetches")" = 2 ] && { echo "fatal: unable to access" >&2; exit 128; } ;; esac\nexec "${real}" "$@"\n`);
  chmodSync(join(fx.bin, "git"), 0o755);
  const r = withActions(fx, { main: ["never"], moves: [{ at: 60, attempts: ["success"] }] })("check", { OCTOPUSH_RELEASE_MAIN_CI_WAIT: "60", OCTOPUSH_RELEASE_CI_POLL: "120" });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /git fetch origin failed — looking at the same commit again/);
  rmSync(fx.dir, { recursive: true, force: true });
});

/** nightly-release.yml's "Anything to release?" step, run as it is written there. */
function checkStep(fx, env = {}, scenario = null) {
  const wf = readFileSync(join(REPO_ROOT, ".github/workflows/nightly-release.yml"), "utf8");
  const step = wf.slice(wf.indexOf("- name: Anything to release?"));
  const run = /\n {8}run: \|\n((?: {10}.*\n|\n)+)/.exec(step)[1].replace(/^ {10}/gm, "");
  if (scenario) withActions(fx, scenario);
  const output = join(fx.dir, "output"), summary = join(fx.dir, "summary");
  for (const f of [output, summary]) writeFileSync(f, "");
  const r = spawnSync("bash", ["-e", "-c", run], {
    cwd: fx.ws, encoding: "utf8", timeout: 60_000,
    env: {
      ...process.env, ...GIT_ENV, PATH: `${fx.bin}:${process.env.PATH}`, OCTOPUSH_ROUTINES_KEEP_PATH: "1", OCTOPUSH_ROUTINE_REPO: SLUG, GH_TOKEN: "",
      GITHUB_ACTIONS: "true", OCTOPUSH_RELEASE_CI_POLL: "0", STUB_LOG: fx.log, STUB_ORIGIN: fx.origin, STUB_BRANCH: "release/v0.4.90",
      GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, ...env,
    },
  });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}`, output: readFileSync(output, "utf8"), summary: readFileSync(summary, "utf8") };
}

/** The fixture's script stops with a 1 and not a word right after `line`. */
function dies(fx, line) {
  const f = join(fx.ws, "scripts/routines/release-beta.sh"), text = readFileSync(f, "utf8");
  assert.equal(text.split(`\n${line}\n`).length, 2, line);
  writeFileSync(f, text.replace(`\n${line}\n`, `\n${line}\nexit 1\n`));
}

test("run: a check that ends with a 1 and no reason is an error, not a day with nothing to cut (#2128)", () => {
  const fx = fixture(), summary = join(fx.dir, "summary");
  dies(fx, "should_release() {");
  const r = routine(fx, "run", { GITHUB_STEP_SUMMARY: summary });
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /the check ended \(exit 1\) without a reason/);
  assert.match(readFileSync(summary, "utf8"), /^\*\*No beta after all\*\*: the check failed, see the log\n$/);
  rmSync(fx.dir, { recursive: true, force: true });
});

test("nightly-release: a check that gave up isn't green and says why; only a day with none to cut reads as one (#2128)", () => {
  for (const [name, after, env, scenario, green, go, says] of [
    ["changes, CI green", undefined, {}, null, true, "go=1\n", /^Cutting a beta: 1 change\(s\) on main since v0\.4\.89, CI green\n$/],
    ["nothing since the tag", [], {}, null, true, "", /^No beta this time: nothing to release since v0\.4\.89\n$/],
    ["main is red", undefined, { STUB_CI: "failure" }, null, true, "", /^No beta this time: CI on main \([0-9a-f]{40}\) is failure — waiting\n$/],
    ["the wait gave up", undefined, { OCTOPUSH_RELEASE_MAIN_CI_WAIT: "1" }, { main: ["never"], cancelled: true }, false, "", /^\*\*No beta, though there is something to release\*\*: CI on main \([0-9a-f]{40}\) is none, .* gave up with 1 change\(s\)/],
    ["git hangs", undefined, { OCTOPUSH_RELEASE_MAIN_CI_WAIT: "1", OCTOPUSH_RELEASE_CHECK_GRACE: "1" }, { main: ["never"] }, false, "", /^\*\*The check failed\*\* \(exit 2\): git or GitHub didn't answer, and the check was cut after \d+ min\n$/],
    ["the script died with a 1", undefined, { OCTOPUSH_RELEASE_MAIN_CI_WAIT: "0" }, null, false, "", /^\*\*The check failed\*\* \(exit 2\): see the log\n$/],
    ["the script died before its check", undefined, {}, null, false, "", /^\*\*The check failed\*\* \(exit 2\): see the log\n$/],
    ["GitHub can't be read", undefined, { STUB_GH_FAIL: "1", OCTOPUSH_RELEASE_MAIN_CI_WAIT: "0" }, null, false, "", /^\*\*The check failed\*\* \(exit 2\): see the log\n$/],
  ]) {
    const fx = fixture(after ? { after } : {});
    if (name === "git hangs") hangs(fx, "git", '*" fetch "*', 1);
    if (name === "the script died with a 1") dies(fx, "should_release() {");
    if (name === "the script died before its check") dies(fx, "set -euo pipefail");
    const r = checkStep(fx, env, scenario);
    assert.equal(r.code === 0, green, `${name}: ${r.out}`);
    assert.equal(r.output, go, name);
    assert.match(r.summary, says, name);
    if (name === "the wait gave up") assert.match(r.out, /^::error title=nightly-release::CI on main /m);
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("run: main moved after the check and its CI gives no answer → nothing is cut, and the summary says why (#2128)", () => {
  const fx = fixture();
  const summary = join(fx.dir, "summary");
  const r = withActions(fx, { main: ["never"], cancelled: true })("run", { OCTOPUSH_RELEASE_MAIN_CI_WAIT: "1", GITHUB_STEP_SUMMARY: summary });
  assert.equal(r.code, 3, r.out);
  assert.match(readFileSync(summary, "utf8"), /^\*\*No beta after all\*\*: CI on main \([0-9a-f]{40}\) is none, and the wait for it is over/);
  assert.equal(git(fx.origin, "branch", "--list", "release/*"), "", "no release branch");
  rmSync(fx.dir, { recursive: true, force: true });
});

test("check: a release run in progress → exit 1", () => {
  const fx = fixture();
  const r = routine(fx, "check", { STUB_RELEASE_BUSY: "1" });
  assert.equal(r.code, 1, r.out);
  rmSync(fx.dir, { recursive: true, force: true });
});

test("check: gh error → exit 2 (for check and run)", () => {
  const fx = fixture();
  assert.equal(routine(fx, "check", { STUB_GH_FAIL: "1" }).code, 2);
  const r = routine(fx, "run", { STUB_GH_FAIL: "1" });
  assert.equal(r.code, 2, r.out);
  assert.equal(originTags(fx), "v0.4.89");
  rmSync(fx.dir, { recursive: true, force: true });
});

test("check: changes + green CI + idle release → exit 0", () => {
  const fx = fixture();
  const r = routine(fx, "check");
  assert.equal(r.code, 0, r.out);
  rmSync(fx.dir, { recursive: true, force: true });
});

test("run: collect → bump → PR → wait → merge → tag, then nothing left to do", () => {
  const fx = fixture();
  const r = routine(fx, "run");
  assert.equal(r.code, 0, r.out);

  // The release commit (on the PR branch, merged into main) has notes + bump.
  const files = git(fx.origin, "show", "--name-only", "--format=%s%n%b", "main^2");
  assert.match(files, /^chore: release v0\.4\.90/);
  assert.doesNotMatch(files, /Co-Authored-By/, "no trailers unless OCTOPUSH_RELEASE_TRAILERS is set");
  assert.match(files, /whats-new\/0\.4\.90\/notes\.md/);
  assert.match(files, /whats-new\/0\.4\.90\/a-nicer-thing\.md/);
  for (const f of ["package.json", "src-tauri/Cargo.toml", "src-tauri/Cargo.lock", "src-tauri/tauri.conf.json"]) {
    assert.match(files, new RegExp(f.replace(/\./g, "\\.")));
    assert.match(git(fx.origin, "show", `main:${f}`), /0\.4\.90/);
  }
  assert.match(git(fx.origin, "show", "main:whats-new/0.4.90/notes.md"), /A nicer thing/);

  // Annotated tag on the merge commit, pushed.
  assert.equal(git(fx.origin, "rev-parse", "v0.4.90^{commit}"), git(fx.origin, "rev-parse", "main"));
  assert.equal(git(fx.origin, "cat-file", "-t", "v0.4.90"), "tag");

  // Order of operations.
  const head = git(fx.origin, "rev-parse", "main^2");
  const at = (re) => {
    const i = r.calls.findIndex((c) => re.test(c));
    assert.ok(i >= 0, `missing call ${re}\n${r.calls.join("\n")}`);
    return i;
  };
  const order = [
    at(/^npm ci/),
    at(/^npm run clips:record -- 0\.4\.90/),
    at(/^gh api repos\/octo\/app\/pulls -f title=chore: release v0\.4\.90/),
    at(/issues\/42\/labels -f labels\[\]=release/),
    at(new RegExp(`actions/runs\\?head_sha=${head}`)),
    at(new RegExp(`-X PUT repos/octo/app/pulls/42/merge -f merge_method=merge -f sha=${head}`)),
  ];
  assert.deepEqual([...order].sort((a, b) => a - b), order, r.calls.join("\n"));
  assert.match(r.out, /releases\/tag\/v0\.4\.90/);
  // The temp worktree is gone.
  assert.equal(git(fx.ws, "worktree", "list").split("\n").length, 1);

  // Re-run: nothing new since v0.4.90.
  const again = routine(fx, "check");
  assert.equal(again.code, 1, again.out);
  rmSync(fx.dir, { recursive: true, force: true });
});

test("run: clips failing is not fatal", () => {
  const fx = fixture();
  const r = routine(fx, "run", { STUB_CLIPS_FAIL: "1" });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /clips:record failed/);
  assert.equal(git(fx.origin, "cat-file", "-t", "v0.4.90"), "tag");
  rmSync(fx.dir, { recursive: true, force: true });
});

test("run: CI fails on the PR → exit 2, no tag, PR commented and closed", () => {
  const fx = fixture();
  // Main's CI is green (so check passes) but the PR's CI fails: the stub
  // answers per call, so flip it after the check by making every CI read
  // "failure" except the first one.
  const ghFlip = join(fx.bin, "gh");
  writeFileSync(ghFlip, GH_STUB.replace(
    '*"actions/runs?head_sha="*) echo "${STUB_CI:-success}" ;;',
    '*"actions/runs?head_sha="*) if grep -q head_sha "$STUB_LOG.seen" 2>/dev/null; then echo failure; else echo head_sha > "$STUB_LOG.seen"; echo success; fi ;;',
  ));
  const r = routine(fx, "run");
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /CI failed on the release PR/);
  assert.equal(originTags(fx), "v0.4.89");
  assert.equal(git(fx.ws, "tag", "--list", "v0.4.90"), "");
  assert.ok(r.calls.some((c) => /issues\/42\/comments/.test(c)), r.calls.join("\n"));
  assert.ok(r.calls.some((c) => /-X PATCH repos\/octo\/app\/pulls\/42 -f state=closed/.test(c)), r.calls.join("\n"));
  assert.ok(!r.calls.some((c) => /\/merge/.test(c)));
  rmSync(fx.dir, { recursive: true, force: true });
});

test("run: a PR CI that only lost its runner is re-run, then the release goes on", () => {
  const fx = fixture();
  const r = withActions(fx, { main: ["success"], pr: ["starved", "success"] })("run");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /re-running it \(1\)/);
  assert.equal(r.asked.length, 1, r.calls.join("\n"));
  assert.match(originTags(fx), /v0\.4\.90/);
  rmSync(fx.dir, { recursive: true, force: true });
});

test("run: the lookup of an open release PR fails → stops, and the error's text is never used as a PR number", () => {
  const fx = fixture();
  const r = routine(fx, "run", { STUB_LOOKUP_FAIL: "1" });
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /could not look up an existing PR for release\/v0\.4\.90/);
  assert.deepEqual(r.calls.filter((c) => /Server Error|\/comments|state=closed|-f title=/.test(c)), [], "nothing is commented on, closed or opened");
  rmSync(fx.dir, { recursive: true, force: true });
});

test("run: re-run after a merged-but-untagged release only tags", () => {
  const fx = fixture();
  // Simulate: the merge landed, the tag push never happened.
  const first = routine(fx, "run");
  assert.equal(first.code, 0, first.out);
  git(fx.origin, "tag", "-d", "v0.4.90");
  git(fx.ws, "tag", "-d", "v0.4.90");
  writeFileSync(fx.log, "");
  const r = routine(fx, "run");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /already merged/);
  assert.equal(git(fx.origin, "rev-parse", "v0.4.90^{commit}"), git(fx.origin, "rev-parse", "main"));
  assert.ok(!r.calls.some((c) => /-f title=/.test(c)), "no second PR");
  assert.ok(existsSync(fx.ws));
  rmSync(fx.dir, { recursive: true, force: true });
});

/** A stub line that pushes one more commit (with a changeset) to the bare origin's main, as a merge landing would. */
const MOVE_MAIN = (slug, title) => `( w="$(mktemp -d)"; git clone --quiet "$STUB_ORIGIN" "$w" && cd "$w" && mkdir -p whats-new/unreleased \\
  && printf -- '---\\ntitle: ${title}\\nkind: fix\\narea: app\\n---\\nIt landed while CI ran.\\n' > whats-new/unreleased/${slug}.md \\
  && git add -A && git commit --quiet -m "Merge pull request #8 from octo/${slug}" && git push --quiet origin HEAD:main ) >/dev/null 2>&1`;
const CI_LINE = '*"actions/runs?head_sha="*) echo "${STUB_CI:-success}" ;;';
/** CI reads: the first is main's (the check); on read number `at` (or every read from it, with `always`) main moves. */
const moveMainOnCi = (fx, { at = 1, always = false } = {}) => writeFileSync(join(fx.bin, "gh"), GH_STUB.replace(CI_LINE,
  `*"actions/runs?head_sha="*) n=$(cat "$STUB_LOG.n" 2>/dev/null || echo 0); echo $((n + 1)) > "$STUB_LOG.n"
    if [ "$n" ${always ? "-ge" : "-eq"} ${at} ]; then ${MOVE_MAIN("landed-meanwhile-$n", "Landed meanwhile $n")}; fi; echo success ;;`));

test("run: main moved while CI ran → the release is cut again from the new main, tested, merged and tagged", () => {
  const fx = fixture();
  moveMainOnCi(fx);
  const r = routine(fx, "run");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /main moved to [0-9a-f]{40} while CI ran on [0-9a-f]{40} — cutting v0\.4\.90 again from it \(1 of 1\)/);
  const head = git(fx.origin, "rev-parse", "main^2");
  const puts = r.calls.filter((c) => /-X PUT .*\/merge/.test(c));
  assert.equal(puts.length, 1, r.calls.join("\n"));
  assert.match(puts[0], new RegExp(`sha=${head} `), "the head CI ran on last is the one merged");
  assert.equal(git(fx.origin, "rev-parse", "main^{tree}"), git(fx.origin, "rev-parse", "main^2^{tree}"), "the tagged merge is exactly the tested tree");
  assert.equal(git(fx.origin, "rev-parse", "v0.4.90^{commit}"), git(fx.origin, "rev-parse", "main"));
  const notes = git(fx.origin, "show", "main:whats-new/0.4.90/notes.md");
  assert.match(notes, /A nicer thing/);
  assert.match(notes, /Landed meanwhile/, "what landed meanwhile is in the release and its notes");
  assert.ok(r.calls.some((c) => /-X PATCH repos\/octo\/app\/pulls\/42 -f body=/.test(c)), "the PR's description follows the new cut");
  rmSync(fx.dir, { recursive: true, force: true });
});

test("run: main keeps moving → stops after the allowed re-cuts: no merge, no tag, PR closed", () => {
  const fx = fixture();
  moveMainOnCi(fx, { always: true });
  const r = routine(fx, "run");
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /stopping so nothing untested is tagged/);
  assert.ok(!r.calls.some((c) => /\/merge/.test(c)), r.calls.join("\n"));
  assert.equal(originTags(fx), "v0.4.89");
  assert.ok(r.calls.some((c) => /-X PATCH repos\/octo\/app\/pulls\/42 -f state=closed/.test(c)));
  const calm = fixture();
  assert.equal(routine(calm, "run", { OCTOPUSH_RELEASE_RECUTS: "0" }).code, 0, "with no move, RECUTS=0 changes nothing");
  rmSync(fx.dir, { recursive: true, force: true });
  rmSync(calm.dir, { recursive: true, force: true });
});

/** CI per commit: `$STUB_LOG.ci.<sha>` when it exists (the release-check dispatch writes it), else STUB_CI. */
const PER_SHA_CI = `*"actions/runs?head_sha="*) s="$(echo "$args" | sed -nE 's/.*head_sha=([0-9a-f]+).*/\\1/p')"; if [ -f "$STUB_LOG.ci.$s" ]; then cat "$STUB_LOG.ci.$s"; else echo "\${STUB_CI:-success}"; fi ;;`;
const RACE = (stub) => stub.replace('    work="$(mktemp -d)"', `    if [ ! -f "$STUB_LOG.raced" ]; then touch "$STUB_LOG.raced"; ${MOVE_MAIN("raced", "Raced the merge")}; fi
    work="$(mktemp -d)"`);
const checkRuns = (r) => r.calls.filter((c) => /ci\.yml\/dispatches -f ref=release-check\/v0\.4\.90/.test(c));
const branches = (fx) => git(fx.origin, "branch", "--list");

test("run: main moved during the merge → CI runs on that merge commit, on its own branch, and it is tagged once green", () => {
  const fx = fixture();
  writeFileSync(join(fx.bin, "gh"), RACE(GH_STUB.replace(CI_LINE, PER_SHA_CI)));
  const r = routine(fx, "run");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /main moved during the merge: [0-9a-f]{40} is not the tree CI tested on [0-9a-f]{40} — running CI on the merge itself/);
  const merge = git(fx.origin, "rev-parse", "main");
  assert.notEqual(git(fx.origin, "rev-parse", `${merge}^{tree}`), git(fx.origin, "rev-parse", `${merge}^2^{tree}`), "the race really happened");
  assert.equal(checkRuns(r).length, 1, r.calls.join("\n"));
  assert.equal(git(fx.origin, "rev-parse", "v0.4.90^{commit}"), merge, "tagged after CI passed on that exact commit");
  assert.doesNotMatch(branches(fx), /release-check/, "the check branch is removed");
  rmSync(fx.dir, { recursive: true, force: true });
});

test("run: that merge is red → v0.4.90 is abandoned (never a v tag); the next run releases v0.4.91 from main and carries 0.4.90's notes", () => {
  const fx = fixture();
  writeFileSync(join(fx.bin, "gh"), RACE(GH_STUB.replace(CI_LINE, PER_SHA_CI)));
  const r = routine(fx, "run", { STUB_CHECK_CI: "failure" });
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /v0\.4\.90 abandoned: CI failed on its merge/);
  assert.deepEqual(originTags(fx).split("\n").sort(), ["abandoned/v0.4.90", "v0.4.89"]);
  const merge = git(fx.origin, "rev-parse", "main");
  assert.equal(git(fx.origin, "rev-parse", "abandoned/v0.4.90^{commit}"), merge);

  // Still red: nothing is cut (main's own CI gate holds again once the version is spent).
  writeFileSync(fx.log, "");
  const waiting = routine(fx, "check", { STUB_CI: "failure" });
  assert.equal(waiting.code, 1, waiting.out);
  assert.match(waiting.out, /CI on main \([0-9a-f]{40}\) is failure — waiting/);

  // A fix lands and main is green: the next release takes the number after it.
  const seed = join(fx.dir, "seed");
  git(seed, "pull", "--quiet", "origin", "main");
  mkdirSync(join(seed, "whats-new/unreleased"), { recursive: true });
  writeFileSync(join(seed, "whats-new/unreleased/main-green.md"), "---\ntitle: Main green again\nkind: fix\narea: app\n---\nThe fix.\n");
  git(seed, "add", "-A"); git(seed, "commit", "--quiet", "-m", "Merge pull request #13 from octo/fix-main");
  git(seed, "push", "--quiet", "origin", "main");
  const next = routine(fx, "run", { STUB_BRANCH: "release/v0.4.91" });
  assert.equal(next.code, 0, next.out);
  assert.match(next.out, /v0\.4\.90 was abandoned \(CI failed on its merge\) — releasing v0\.4\.91 from main/);
  assert.match(next.out, /collecting changesets for 0\.4\.91 \(since v0\.4\.89; carrying 0\.4\.90, never published\)/);
  assert.equal(git(fx.origin, "rev-parse", "v0.4.91^{commit}"), git(fx.origin, "rev-parse", "main"));
  const notes = git(fx.origin, "show", "main:whats-new/0.4.91/notes.md");
  assert.match(notes, /also ships the changes of 0\.4\.90, whose build failed, so it was never published/);
  assert.match(notes, /A nicer thing/, "0.4.90's own changes reach a published release");
  assert.match(notes, /Main green again/);
  assert.doesNotMatch(originTags(fx), /^v0\.4\.90$/m);
  rmSync(fx.dir, { recursive: true, force: true });
});

/** A release merged but untagged (its tag push "failed"), with per-commit CI. Returns the merge and the PR head. */
function mergedUntagged() {
  const fx = fixture();
  const first = routine(fx, "run");
  assert.equal(first.code, 0, first.out);
  git(fx.origin, "tag", "-d", "v0.4.90"); git(fx.ws, "tag", "-d", "v0.4.90");
  writeFileSync(fx.log, "");
  writeFileSync(join(fx.bin, "gh"), GH_STUB.replace(CI_LINE, PER_SHA_CI));
  return { fx, merge: git(fx.origin, "rev-parse", "main"), head: git(fx.origin, "rev-parse", "main^2") };
}

test("resume: a merge with no CI of its own but the exact tree of a green head is tagged without running CI again", () => {
  const { fx, merge, head } = mergedUntagged();
  writeFileSync(`${fx.log}.ci.${head}`, "success");
  const r = routine(fx, "run", { STUB_CI: "none" });   // nothing ran on the merge, nor on main's head (it is the merge)
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /v0\.4\.90 is merged on main but not tagged — verifying it/, "the check doesn't wait for main's own CI");
  assert.match(r.out, new RegExp(`already merged \\(${merge}; the merge ${merge} has the tree CI passed on \\(${head}\\)\\)`));
  assert.equal(checkRuns(r).length, 0, "no second CI");
  assert.equal(git(fx.origin, "rev-parse", "v0.4.90^{commit}"), merge);
  rmSync(fx.dir, { recursive: true, force: true });
});

test("resume: the same tree, but the head's CI failed → not tagged on that; CI runs on the merge itself first", () => {
  const { fx, merge, head } = mergedUntagged();
  writeFileSync(`${fx.log}.ci.${head}`, "failure");
  const r = routine(fx, "run", { STUB_CI: "none" });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /v0\.4\.90 is merged \([0-9a-f]{40}\) but untested: CI is failure on the merge [0-9a-f]{40} and its tree is not one CI passed on — running CI on that commit/);
  assert.equal(checkRuns(r).length, 1, r.calls.join("\n"));
  assert.equal(git(fx.origin, "rev-parse", "v0.4.90^{commit}"), merge);

  const red = mergedUntagged();
  writeFileSync(`${red.fx.log}.ci.${red.head}`, "failure");
  const r2 = routine(red.fx, "run", { STUB_CI: "none", STUB_CHECK_CI: "failure" });
  assert.equal(r2.code, 2, r2.out);
  assert.match(r2.out, /v0\.4\.90 abandoned/);
  assert.doesNotMatch(originTags(red.fx), /^v0\.4\.90$/m);
  rmSync(fx.dir, { recursive: true, force: true });
  rmSync(red.fx.dir, { recursive: true, force: true });
});

test("run: a version that was tagged but never published (its build failed) is carried into the next notes", () => {
  const fx = fixture({ after: [] });
  const seed = join(fx.dir, "seed");
  const put = (rel, text) => { mkdirSync(dirname(join(seed, rel)), { recursive: true }); writeFileSync(join(seed, rel), text); };
  // An old release's changesets (published long ago, beyond the releases page): never carried.
  put("whats-new/0.4.88/old-thing.md", "---\ntitle: Old news\nkind: fix\narea: app\n---\nShipped in 0.4.88.\n");
  put("whats-new/0.4.88/notes.md", "## Octopush 0.4.88\n");
  // v0.4.90: collected and tagged, but release.yml failed — no GitHub release.
  put("whats-new/0.4.90/failed-thing.md", "---\ntitle: Shipped by no one yet\nkind: feature\narea: app\n---\nThe v0.4.90 build never published this.\n");
  put("whats-new/0.4.90/notes.md", "## Octopush 0.4.90\n\n### Features\n\n- **Shipped by no one yet** — The v0.4.90 build never published this.\n");
  for (const f of ["package.json", "src-tauri/Cargo.toml", "src-tauri/Cargo.lock", "src-tauri/tauri.conf.json"]) put(f, readFileSync(join(seed, f), "utf8").replace("0.4.89", "0.4.90"));
  git(seed, "add", "-A"); git(seed, "commit", "--quiet", "-m", "chore: release v0.4.90");
  git(seed, "tag", "-a", "v0.4.90", "-m", "v0.4.90");
  put("whats-new/unreleased/the-fix.md", "---\ntitle: The fix\nkind: fix\narea: app\n---\nWhat made the build pass again.\n");
  git(seed, "add", "-A"); git(seed, "commit", "--quiet", "-m", "Merge pull request #12 from octo/the-fix");
  git(seed, "push", "--quiet", "origin", "main", "--tags");
  const r = routine(fx, "run", { STUB_BRANCH: "release/v0.4.91", STUB_PUBLISHED: "v0.4.89" });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /collecting changesets for 0\.4\.91 \(since v0\.4\.89; carrying 0\.4\.90, never published\)/);
  const notes = git(fx.origin, "show", "main:whats-new/0.4.91/notes.md");
  assert.match(notes, /This release also ships the changes of 0\.4\.90, whose build failed, so it was never published\./);
  assert.match(notes, /Shipped by no one yet/);
  assert.match(notes, /The fix/);
  assert.doesNotMatch(notes, /Old news|0\.4\.88/, "only versions after the last published release");
  assert.ok(existsSync(fx.ws));
  assert.equal(git(fx.origin, "rev-parse", "v0.4.91^{commit}"), git(fx.origin, "rev-parse", "main"));

  // Published after all (a starved build re-ran): nothing is carried.
  const fx2 = fixture();
  const plain = routine(fx2, "run", { STUB_PUBLISHED: "v0.4.89" });
  assert.match(plain.out, /collecting changesets for 0\.4\.90 \(since v0\.4\.89\)/);
  assert.doesNotMatch(git(fx2.origin, "show", "main:whats-new/0.4.90/notes.md"), /also ships/);
  rmSync(fx.dir, { recursive: true, force: true });
  rmSync(fx2.dir, { recursive: true, force: true });
});

test("after an abandon, a releases API that fails still gives --since a real tag", () => {
  const fx = fixture();
  writeFileSync(join(fx.bin, "gh"), RACE(GH_STUB.replace(CI_LINE, PER_SHA_CI)));
  assert.equal(routine(fx, "run", { STUB_CHECK_CI: "failure" }).code, 2);
  assert.match(originTags(fx), /abandoned\/v0\.4\.90/);
  const seed = join(fx.dir, "seed");
  git(seed, "pull", "--quiet", "origin", "main");
  writeFileSync(join(seed, "fix.txt"), "fix");
  git(seed, "add", "-A"); git(seed, "commit", "--quiet", "-m", "Merge pull request #13 from octo/fix-main");
  git(seed, "push", "--quiet", "origin", "main");
  writeFileSync(join(fx.bin, "gh"), RACE(GH_STUB.replace(CI_LINE, PER_SHA_CI))
    .replace(`*"repos/${SLUG}/releases?per_page="*)`, `*"repos/${SLUG}/releases?per_page="*) echo "gh: HTTP 502" >&2; exit 1 ;; *"never-matches"*)`));
  const r = routine(fx, "run", { STUB_BRANCH: "release/v0.4.91" });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /could not list the published releases/);
  assert.match(r.out, /collecting changesets for 0\.4\.91 \(since v0\.4\.89\)/, "the newest real tag, not the abandoned version");
  assert.equal(git(fx.origin, "rev-parse", "v0.4.91^{commit}"), git(fx.origin, "rev-parse", "main"));
  rmSync(fx.dir, { recursive: true, force: true });
});

// ── main's merge queue (docs/ROUTINES.md "The merge queue") ──────────────────

const enqueues = (r) => r.calls.filter((c) => c.startsWith("enqueue "));
const queueEnv = (fx) => ({ ...process.env, PATH: `${fx.bin}:${process.env.PATH}`, STUB_LOG: fx.log, STUB_ORIGIN: fx.origin, STUB_BRANCH: "release/v0.4.90", STUB_QUEUE: "true", GITHUB_ACTIONS: "true", OCTOPUSH_QUEUE_TOKEN: "app-token" });
/** The workflow's enqueue step: merge-queue.mjs with the App's token, `--contains-main`. */
const workflowEnqueue = (fx, head, extra = {}) => spawnSync(process.execPath, [join(fx.ws, "scripts/routines/merge-queue.mjs"), "--repo", SLUG, "enqueue", "42", head, "--contains-main"], { encoding: "utf8", env: { ...queueEnv(fx), ...extra } });
/** `run` with a handoff, the workflow's enqueue, then `land`. */
function handedOver(fx, env = {}) {
  const handoff = join(fx.dir, "handoff");
  const r = routine(fx, "run", { STUB_QUEUE: "true", OCTOPUSH_RELEASE_HANDOFF: handoff, ...env });
  assert.equal(r.code, 0, r.out);
  const [pr, head, version] = readFileSync(handoff, "utf8").trim().split(" ");
  return { r, pr, head, version };
}

test("queue: in Actions the run stops once CI is green on the head and hands the PR over; `land` waits for the queue and tags what it merged", () => {
  const fx = fixture();
  const { r, head } = handedOver(fx);
  assert.match(r.out, /main's merge queue: on/);
  assert.equal(head, git(fx.origin, "rev-parse", "refs/heads/release/v0.4.90"));
  assert.ok(!r.calls.some((c) => /\/merge\b/.test(c)), "no direct merge");
  assert.equal(enqueues(r).length, 0, "the workflow enqueues, with the App's token, in its own step");
  assert.ok(!r.calls.some((c) => /pulls\/42 -f state=closed/.test(c)), "the PR stays open for the next steps");
  assert.equal(originTags(fx), "v0.4.89");

  const q = workflowEnqueue(fx, head);
  assert.equal(q.status, 0, q.stdout + q.stderr);
  assert.match(q.stdout, /queued #42 at [0-9a-f]{7} in main's merge queue/);
  writeFileSync(fx.log, "");
  const land = routine(fx, "land", { STUB_QUEUE: "true", STUB_MQ_CI: "true" }, ["42", head, "0.4.90"]);
  assert.equal(land.code, 0, land.out);
  const merge = git(fx.origin, "rev-parse", "main");
  assert.equal(git(fx.origin, "rev-parse", "main^2"), head, "the queue merged exactly the queued head");
  assert.equal(git(fx.origin, "rev-parse", "v0.4.90^{commit}"), merge, "the commit the queue landed is tagged");
  assert.match(land.out, new RegExp(`merged PR #42 as ${merge} \\(main's merge queue\\)`));
  assert.match(land.out, /A nicer thing/, "the notes are printed");
  assert.ok(land.calls.some((c) => /-X DELETE repos\/octo\/app\/git\/refs\/heads\/release\/v0\.4\.90/.test(c)), "the release branch is removed");
  rmSync(fx.dir, { recursive: true, force: true });
});

test("queue: the merge group's green run counts even while the push it caused is still running on the same commit", () => {
  const fx = fixture();
  const { head } = handedOver(fx);
  assert.equal(workflowEnqueue(fx, head).status, 0);
  // Newest run on the landed commit: the push to main, still running. The group's run: green.
  const land = routine(fx, "land", { STUB_QUEUE: "true", STUB_MQ_CI: "true", STUB_CI: "pending" }, ["42", head, "0.4.90"]);
  assert.equal(land.code, 0, land.out);
  assert.match(land.out, /the merge queue's CI passed on [0-9a-f]{40}/);
  assert.equal(checkRuns(land).length, 0, "no third CI");
  assert.equal(git(fx.origin, "rev-parse", "v0.4.90^{commit}"), git(fx.origin, "rev-parse", "main"));
  rmSync(fx.dir, { recursive: true, force: true });
});

test("queue: a landed commit with no green CI of its own is verified first: green → tagged, red → abandoned", () => {
  for (const [verdict, code] of [["success", 0], ["failure", 2]]) {
    const fx = fixture();
    writeFileSync(join(fx.bin, "gh"), GH_STUB.replace(CI_LINE, PER_SHA_CI));
    const { head } = handedOver(fx);
    assert.equal(workflowEnqueue(fx, head).status, 0);
    const land = routine(fx, "land", { STUB_QUEUE: "true", STUB_MQ_CI: "false", STUB_CI: "none", STUB_CHECK_CI: verdict }, ["42", head, "0.4.90"]);
    assert.equal(land.code, code, land.out);
    assert.match(land.out, /running CI on that commit/);
    assert.equal(checkRuns(land).length, 1, land.calls.join("\n"));
    const merge = git(fx.origin, "rev-parse", "main");
    if (verdict === "success") assert.equal(git(fx.origin, "rev-parse", "v0.4.90^{commit}"), merge);
    else {
      assert.match(land.out, /v0\.4\.90 abandoned/);
      assert.deepEqual(originTags(fx).split("\n").sort(), ["abandoned/v0.4.90", "v0.4.89"]);
    }
    assert.ok(!land.calls.some((c) => /pulls\/42 -f state=closed/.test(c)), "a merged PR is never closed");
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("queue: out of budget, `land` stops with no verdict instead of being killed: merged, untagged, and the next run tags it", () => {
  const fx = fixture();
  writeFileSync(join(fx.bin, "gh"), GH_STUB.replace(CI_LINE, PER_SHA_CI));
  const { head } = handedOver(fx);
  assert.equal(workflowEnqueue(fx, head).status, 0);
  // The check CI never reports (STUB_CHECK_CI pending) and the budget is spent at once.
  const land = routine(fx, "land", { STUB_QUEUE: "true", STUB_CI: "none", STUB_CHECK_CI: "pending", OCTOPUSH_RELEASE_LAND_BUDGET: "1", OCTOPUSH_RELEASE_CI_TIMEOUT: "3600" }, ["42", head, "0.4.90"]);
  assert.equal(land.code, 2, land.out);
  assert.match(land.out, /out of time waiting for CI on release-check\/v0\.4\.90/);
  assert.match(land.out, /did not give a verdict \(timeout or no runner\): not tagged — the next run checks it again/);
  assert.equal(originTags(fx), "v0.4.89", "neither tagged nor abandoned");
  assert.doesNotMatch(branches(fx), /release-check/, "the check branch is removed");
  // The next run: merged but untagged → verified and tagged.
  writeFileSync(fx.log, "");
  const next = routine(fx, "run", { STUB_QUEUE: "true", STUB_CI: "none", STUB_MQ_CI: "true" });
  assert.equal(next.code, 0, next.out);
  assert.match(next.out, /v0\.4\.90 already merged/);
  assert.equal(git(fx.origin, "rev-parse", "v0.4.90^{commit}"), git(fx.origin, "rev-parse", "main"));
  rmSync(fx.dir, { recursive: true, force: true });
});

test("queue: in Actions an enqueue without the App's token is refused (a GITHUB_TOKEN enqueue starts no merge_group run)", () => {
  const fx = fixture();
  const { head } = handedOver(fx);
  const q = workflowEnqueue(fx, head, { OCTOPUSH_QUEUE_TOKEN: "" });
  assert.equal(q.status, 1);
  assert.match(q.stdout, /OCTOPUSH_QUEUE_TOKEN is not set/);
  assert.ok(!readFileSync(fx.log, "utf8").includes("enqueue "), "no mutation was sent");
  rmSync(fx.dir, { recursive: true, force: true });
});

test("queue: main moving after the hand-over keeps the release out of the queue (its notes would miss what landed)", () => {
  const fx = fixture();
  const { head } = handedOver(fx);
  const seed = join(fx.dir, "seed");
  git(seed, "pull", "--quiet", "origin", "main");
  writeFileSync(join(seed, "late.txt"), "late"); git(seed, "add", "-A"); git(seed, "commit", "--quiet", "-m", "Merge pull request #9 from octo/late");
  git(seed, "push", "--quiet", "origin", "main");
  const q = workflowEnqueue(fx, head);
  assert.equal(q.status, 1);
  assert.match(q.stdout, /main moved: [0-9a-f]{7} is 1 commit\(s\) behind it/);
  assert.ok(!readFileSync(fx.log, "utf8").includes("enqueue "));
  rmSync(fx.dir, { recursive: true, force: true });
});

test("queue: outside Actions (no handoff) the run enqueues itself, pinned to the head CI passed on, and lands it", () => {
  const fx = fixture();
  const r = routine(fx, "run", { STUB_QUEUE: "true", STUB_MQ_CI: "true" });
  assert.equal(r.code, 0, r.out);
  const head = git(fx.origin, "rev-parse", "main^2");
  const sent = enqueues(r);
  assert.equal(sent.length, 1, r.calls.join("\n"));
  const body = JSON.parse(sent[0].slice("enqueue ".length));
  assert.deepEqual(body.variables, { id: "PR_42", sha: head }, "expectedHeadOid is the tested head");
  assert.match(body.query, /expectedHeadOid: \$sha/);
  assert.ok(!r.calls.some((c) => /-X PUT/.test(c)), "never a direct merge");
  assert.ok(r.calls.some((c) => /compare\/main\.\.\.[0-9a-f]{40}/.test(c)), "only while the head contains main");
  assert.equal(git(fx.origin, "rev-parse", "v0.4.90^{commit}"), git(fx.origin, "rev-parse", "main"));
  rmSync(fx.dir, { recursive: true, force: true });
});

test("queue: main moving while CI runs cuts the release again, so its notes list what landed", () => {
  const fx = fixture();
  moveMainOnCi(fx);
  const r = routine(fx, "run", { STUB_QUEUE: "true", STUB_MQ_CI: "true" });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /main moved to [0-9a-f]{40} while CI ran on [0-9a-f]{40} — cutting v0\.4\.90 again from it \(1 of 1\)/);
  assert.match(git(fx.origin, "show", "main:whats-new/0.4.90/notes.md"), /Landed meanwhile/);
  assert.equal(enqueues(r).length, 1, "enqueued once, after the second cut");
  assert.equal(git(fx.origin, "rev-parse", "v0.4.90^{commit}"), git(fx.origin, "rev-parse", "main"));
  rmSync(fx.dir, { recursive: true, force: true });
});

test("queue: PRs already in the queue land first; the release waits for it to empty, then checks main", () => {
  const fx = fixture();
  writeFileSync(`${fx.log}.entries`, "77 78\n78\n");
  const r = routine(fx, "run", { STUB_QUEUE: "true", STUB_MQ_CI: "true" });
  assert.equal(r.code, 0, r.out);
  assert.equal(readFileSync(`${fx.log}.entries`, "utf8"), "", "it looked until the queue was empty");
  assert.equal(git(fx.origin, "rev-parse", "v0.4.90^{commit}"), git(fx.origin, "rev-parse", "main"));
  // A queue that doesn't empty in time: no enqueue, the PR is closed, the next run starts over.
  const stuck = fixture();
  writeFileSync(`${stuck.log}.entries`, "77\n".repeat(50));
  const s = routine(stuck, "run", { STUB_QUEUE: "true", OCTOPUSH_RELEASE_QUEUE_DRAIN: "0" });
  assert.equal(s.code, 2, s.out);
  assert.match(s.out, /main's merge queue didn't empty within 0 min/);
  assert.match(s.out, /still holds #77/);
  assert.equal(enqueues(s).length, 0);
  assert.ok(s.calls.some((c) => /-X PATCH repos\/octo\/app\/pulls\/42 -f state=closed/.test(c)));
  rmSync(fx.dir, { recursive: true, force: true });
  rmSync(stuck.dir, { recursive: true, force: true });
});

test("queue: a PR that leaves the queue unmerged is not tagged; it is commented and closed", () => {
  const fx = fixture();
  const r = routine(fx, "run", { STUB_QUEUE: "true", STUB_QUEUE_OUTCOME: "drop" });
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /left the merge queue without merging/);
  assert.match(r.out, /PR #42 did not merge through main's merge queue/);
  assert.equal(originTags(fx), "v0.4.89");
  assert.ok(r.calls.some((c) => /-X PATCH repos\/octo\/app\/pulls\/42 -f state=closed/.test(c)), r.calls.join("\n"));
  rmSync(fx.dir, { recursive: true, force: true });
});

test("queue: a merged-but-untagged release is found by its release commit, whatever the queue's merge message", () => {
  const fx = fixture();
  assert.equal(routine(fx, "run", { STUB_QUEUE: "true", STUB_MQ_CI: "true" }).code, 0);
  assert.equal(git(fx.origin, "log", "-1", "--format=%s", "main"), "Merged by the queue");
  git(fx.origin, "tag", "-d", "v0.4.90"); git(fx.ws, "tag", "-d", "v0.4.90");
  writeFileSync(fx.log, "");
  const r = routine(fx, "run", { STUB_QUEUE: "true", STUB_MQ_CI: "true" });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /v0\.4\.90 already merged/);
  assert.equal(git(fx.origin, "rev-parse", "v0.4.90^{commit}"), git(fx.origin, "rev-parse", "main"));
  assert.equal(enqueues(r).length, 0);
  rmSync(fx.dir, { recursive: true, force: true });
});

test("queue: rules that can't be read, or a queue that doesn't require CI's checks, stop the run before anything is cut", () => {
  for (const [rules, re] of [["maybe", /can't tell whether main has a merge queue/], ["partial", /doesn't require CI's checks/]]) {
    const fx = fixture();
    const r = routine(fx, "run", { STUB_QUEUE: rules });
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, re);
    assert.ok(!r.calls.some((c) => /-f title=/.test(c)), "no PR opened");
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

// ── A CI that never got a runner, and who re-runs it ─────────────────────────

/** The fixture `make` builds, built once and copied for each test that asks. */
function template(make) {
  let first;
  after(() => { if (first) rmSync(first.dir, { recursive: true, force: true }); });
  return () => {
    first ??= make();
    const dir = mkdtempSync(join(tmpdir(), "release-beta-"));
    cpSync(first.dir, dir, { recursive: true });
    const [origin, ws, bin, log] = ["origin.git", "ws", "bin", "calls.log"].map((f) => join(dir, f));
    git(ws, "remote", "set-url", "origin", origin);
    return { dir, origin, ws, bin, log };
  };
}
const unreleased = template(fixture);
const mergedOnly = template(() => mergedUntagged().fx);

/** The three places that wait for a CI: a run that has it come to `attempts`, whatever else goes on, and what a green end looks like. */
const WAITS = {
  "the release PR's CI": (attempts, scenario = {}, env = {}) => {
    const fx = unreleased();
    const r = withActions(fx, { main: ["success"], pr: attempts, ...scenario })("run", env);
    return { fx, r, ci: r.runs.find((x) => x.branch === "release/v0.4.90" && !x.parked), green: r.code === 0 && /^v0\.4\.90$/m.test(originTags(fx)) };
  },
  "CI on the release's merge": (attempts, scenario = {}, env = {}) => {
    const fx = mergedOnly(), merge = git(fx.origin, "rev-parse", "main");
    const r = withActions(fx, { check: attempts, ...scenario })("run", env);
    return { fx, r, ci: r.runs.find((x) => x.branch === "release-check/v0.4.90"), green: r.code === 0 && git(fx.origin, "rev-parse", "v0.4.90^{commit}") === merge };
  },
  "main's CI": (attempts, scenario = {}, env = {}) => {
    const fx = unreleased();
    const r = withActions(fx, { main: attempts, ...scenario })("check", { OCTOPUSH_RELEASE_MAIN_CI_WAIT: "60", ...env });
    return { fx, r, ci: r.runs[0], green: r.code === 0 };
  },
};
const RELEASE_WAITS = Object.entries(WAITS).slice(0, 2);
const gone = (fx) => rmSync(fx.dir, { recursive: true, force: true });
/** Nothing was merged or tagged, nor the version given up. */
const untouched = (fx, r, why) => {
  assert.equal(originTags(fx), "v0.4.89", `${why}: no v tag, no abandoned tag`);
  assert.ok(!r.calls.some((c) => /-X PUT/.test(c)), why);
};

test("starved: re-runs somebody else asks for between two looks get the full CI timeout each, beside the PR's parked run", () => {
  // With looks 290 s apart, none falls in the 10 s between an attempt starving and rerun-starved.yml's re-run.
  const env = { OCTOPUSH_RELEASE_CI_POLL: "290" };
  for (const [name, wait] of RELEASE_WAITS) {
    for (const attempts of [["starved", "slow"], ["starved", "starved", "starved", "starved", "success"]]) {
      const { fx, r, ci, green } = wait(attempts, { rerunner: true }, env);
      const why = `${name}, ${attempts}: ${r.out}`;
      assert.ok(green, why);
      assert.deepEqual([ci.attempt, r.asked.length], [attempts.length, 0], why);
      assert.ok(r.took > 2700, `${why}: longer in all than one CI timeout (${r.took} s)`);
      if (name === "the release PR's CI") {
        const parked = r.runs.find((x) => x.parked);
        assert.ok(parked.sha === ci.sha && parked.created > ci.created, "the parked run is the head's newest");
      }
      gone(fx);
    }
    // An attempt that doesn't end still runs out of time: its own, not the first one's.
    const { fx, r, ci } = wait(["starved", "never"], { rerunner: true }, env);
    assert.equal(r.code, 2, `${name}: ${r.out}`);
    assert.match(r.out, /CI did not finish within 45 min \(last: pending\)/);
    assert.equal(ci.attempt, 2);
    assert.ok(r.took >= 910 + 2700 && r.took <= 910 + 2700 + 2 * 290, `${name}: ${r.took} s`);
    untouched(fx, r, name);
    gone(fx);
  }
});

test("starved: a re-run that lands between two reads of one look is never taken for a failed CI", () => {
  for (const [name, wait] of Object.entries(WAITS)) {
    for (const rerunAfterRead of [1, 2, 3]) {
      const { fx, r, ci, green } = wait(["starved", "success"], { rerunAfterRead });
      const why = `${name}, after read ${rerunAfterRead}: ${r.out}`;
      assert.ok(green, why);
      assert.equal(ci.attempt, 2, `${why}: one re-run, whoever was first`);
      assert.doesNotMatch(r.out, /CI failed|is failure|abandoned/, why);
      gone(fx);
    }
    // The attempt that re-run started is a result like any other.
    const { fx, r, green } = wait(["starved", "failure"], { rerunAfterRead: 1 });
    assert.ok(!green, name);
    assert.match(r.out, /CI failed on the release PR|abandoned: CI failed on its merge|CI on main \([0-9a-f]{40}\) is failure/, name);
    assert.equal(r.asked.length, 0, name);
    gone(fx);
  }
});

test("starved: GitHub failing to answer means \"look again\", not red, and not for ever", () => {
  for (const [name, wait] of Object.entries(WAITS)) {
    const once = ["head_sha=", "/jobs", "/actions/runs/\\d+$"].map((path) => ({ broken: [{ path, times: 1 }] }));
    for (const scenario of [...once, { refused: 1 }]) {
      const { fx, r, green } = wait(["starved", "success"], scenario, { OCTOPUSH_RELEASE_MAIN_CI_WAIT: "60" });
      assert.ok(green, `${name}, ${JSON.stringify(scenario)}: ${r.out}`);
      gone(fx);
    }
    for (const attempts of [["starved"], ["failure"]]) {
      const { fx, r } = wait(attempts, { broken: [{ path: "/jobs", times: 1e9 }] }, { OCTOPUSH_RELEASE_MAIN_CI_WAIT: "1" });
      assert.equal(r.code, 2, `${name}: ${r.out}`);
      assert.match(r.out, /CI did not finish within 45 min \(last: unreadable\)|could not read CI status for main/, name);
      assert.doesNotMatch(r.out, /CI failed|abandoned/, name);
      untouched(fx, r, name);
      gone(fx);
    }
  }
});

test("starved: a CI that really failed is red at the first look after it ends, and never re-run", () => {
  for (const [name, wait] of Object.entries(WAITS)) {
    const { fx, r, green } = wait(["failure"], {}, { OCTOPUSH_RELEASE_CI_POLL: "60" });
    assert.ok(!green, name);
    assert.match(r.out, /CI failed on the release PR|abandoned: CI failed on its merge|CI on main \([0-9a-f]{40}\) is failure/, name);
    assert.equal(r.asked.length, 0, name);
    assert.equal(r.took, name === "main's CI" ? 0 : 600, name);
    assert.doesNotMatch(originTags(fx), /^v0\.4\.90$/m, name);
    gone(fx);
  }
});

test("starved: 8 attempts in all, then no verdict: nothing is tagged and the version isn't given up", () => {
  for (const [name, wait] of Object.entries(WAITS)) {
    const { fx, r, ci } = wait(["starved"]);
    assert.equal(r.code, name === "main's CI" ? 3 : 2, `${name}: ${r.out}`);
    assert.deepEqual([ci.attempt, r.asked.length], [8, 7], name);
    assert.match(r.out, /CI run 10\d only lost its runner, and 7 re-run|CI on main \([0-9a-f]{40}\) is starved/, name);
    untouched(fx, r, name);
    gone(fx);
    // Somebody else had them already: GitHub's count is the one that says so.
    const spent = wait(["starved"], { attempt: 8 });
    assert.equal(spent.r.code, r.code, `${name}: ${spent.r.out}`);
    assert.match(spent.r.out, /run 10\d starved 8 times/, name);
    assert.deepEqual([spent.ci.attempt, spent.r.asked.length], [8, 0], name);
    untouched(spent.fx, spent.r, name);
    gone(spent.fx);
  }
});

test("starved: an earlier night's spent run on the merge is never read as tonight's, however late GitHub lists that one", () => {
  const wait = (attempts, scenario = {}) => WAITS["CI on the release's merge"](attempts, { nights: 2, lag: 40, ...scenario }, { OCTOPUSH_RELEASE_CI_POLL: "30" });
  const ok = wait(["starved", "success"]);
  assert.ok(ok.green, ok.r.out);
  assert.deepEqual(ok.r.runs.map((x) => x.attempt), [8, 8, 2], "only tonight's run is re-run");
  gone(ok.fx);
  const red = wait(["failure"]);
  assert.match(red.r.out, /abandoned: CI failed on its merge/, "tonight's result is a result");
  gone(red.fx);
  const never = wait(["success"], { lag: 1e9 });
  assert.equal(never.r.code, 2, never.r.out);
  assert.match(never.r.out, /CI did not finish within 45 min \(last: none\)/);
  untouched(never.fx, never.r, "a run GitHub never lists");
  gone(never.fx);
});

test("starved: the earlier runs that can't be read cost three tries, not the night, and never a tag without a green run", () => {
  // Two reads come before the note: is the merge, or the head it has the tree of, tested already?
  const wait = (attempts, reads, lag, more = {}) => WAITS["CI on the release's merge"](attempts, { nights: 2, lag, broken: [{ path: "head_sha=", times: 2 + reads }], ...more }, { OCTOPUSH_RELEASE_CI_POLL: "30" });
  const tries = (r) => (r.out.match(/could not read the runs on release-check\/v0\.4\.90 \(try \d of 3\)/g) ?? []).length;
  // Read at the second or third try, or not at all but tonight's run is listed at once: a night like any other.
  for (const [reads, lag] of [[1, 40], [2, 40], [3, 0]]) {
    const { fx, r, green } = wait(["success"], reads, lag);
    assert.ok(green, `${reads}: ${r.out}`);
    assert.equal(tries(r), reads, r.out);
    assert.equal(r.took, reads * 30 + 600, `${reads}: 30 s after each try that failed, then CI's 10 min`);
    gone(fx);
  }
  // Not at all, and an earlier night's spent run is listed first: no verdict. Nor can what follows be read: the same.
  for (const [reads, why] of [[3, /run 101 starved 8 times/], [1e9, /CI did not finish within 45 min \(last: unreadable\)/]]) {
    const { fx, r } = wait(["success"], reads, 40);
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, why);
    assert.deepEqual([tries(r), r.runs.length, r.asked.length], [3, 3, 0], r.out);
    untouched(fx, r, `${reads}`);
    gone(fx);
  }
  // Not at all, and an earlier night's red run of that commit is listed first: the version is given up on it.
  const red = wait(["success"], 3, 40, { earlier: "failure" });
  assert.match(red.r.out, /v0\.4\.90 abandoned: CI failed on its merge/);
  assert.equal(originTags(red.fx), "abandoned/v0.4.90\nv0.4.89", red.r.out);
  gone(red.fx);
});

test("starved: a job list that is empty, or has a job that hasn't settled, means \"look again\" before a version is given up", () => {
  const wait = WAITS["CI on the release's merge"];
  for (const how of ["empty", "unsettled"]) {
    const once = wait(["starved", "success"], { late: [how] });
    assert.ok(once.green, `${how}: ${once.r.out}`);
    gone(once.fx);
    const red = wait(["failure", "success"], { late: [how] });
    assert.match(red.r.out, /abandoned: CI failed on its merge/, `${how}: the second look says what it was`);
    assert.equal(red.r.asked.length, 0, `${how}: a failure isn't re-run`);
    gone(red.fx);
    const ever = wait(["failure"], { late: Array(99).fill(how) });
    assert.equal(ever.r.code, 2, ever.r.out);
    assert.match(ever.r.out, /CI did not finish within 45 min \(last: unreadable\)/, how);
    untouched(ever.fx, ever.r, how);
    gone(ever.fx);
  }
});

test("starved: the job that asks for the re-run is never why a version is given up, nor hides a failure", () => {
  const jobs = [...RECORDED.starved.jobs, { id: 79, name: "rerun-starved", status: "completed", conclusion: "failure", steps: [{ name: "Ask for the re-run" }] }];
  const lost = WAITS["CI on the release's merge"](["starved", "success"], { jobs });
  assert.ok(lost.green, lost.r.out);
  gone(lost.fx);
  const red = WAITS["CI on the release's merge"](["failure"], { jobs });
  assert.match(red.r.out, /abandoned: CI failed on its merge/);
  gone(red.fx);
});

test("starved: CI on the release's merge is judged by its own run, not by a newer one of main's on the same commit", () => {
  const { fx, r, ci, green } = WAITS["CI on the release's merge"](["starved", "success"], { mainToo: true });
  assert.ok(green, r.out);
  assert.deepEqual([ci.attempt, r.asked.length], [2, 1], r.out);
  gone(fx);
});
