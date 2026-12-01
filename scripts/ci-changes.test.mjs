// node --test scripts/ci-changes.test.mjs — the path classifier that lets CI
// skip the macOS backend job (ci.yml `changes`), and the job's wiring.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKEND_PATHS, backendReason, classify, decide } from "./ci-changes.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, "scripts", "ci-changes.mjs");
const A = "a".repeat(40), B = "b".repeat(40);

test("frontend, docs and changesets alone skip the backend", () => {
  const r = classify(["src/components/Rail.tsx", "src/stores/fleet.ts", "docs/FEATURES.md", "whats-new/unreleased/x.md", "package.json", "package-lock.json", ".github/workflows/nightly-build.yml", "scripts/routines/automerge.mjs", "src-tauri-notes.md"]);
  assert.equal(r.rust, false);
  assert.equal(classify([]).rust, false, "an empty diff changes nothing the backend reads");
});

test("anything the Rust build or its tests read runs the backend", () => {
  for (const p of [
    "src-tauri/src/lib.rs", "src-tauri/Cargo.lock", "src-tauri/Cargo.toml", "src-tauri/build.rs", "src-tauri/tauri.conf.json",
    "src-tauri/capabilities/default.json", "src-tauri/icons/icon.icns", "src-tauri/templates/cli-tool.octotemplate.json",
    "src-tauri/tests/fixtures/codex/0.172.0/x.jsonl",
    "Cargo.toml", "Cargo.lock", "rust-toolchain.toml", "rust-toolchain", ".cargo/config.toml", "clippy.toml",
    ".github/workflows/ci.yml", "scripts/ci-changes.mjs",
    "src/lib/codexEffortLevels.json", "src/styles.css", "src/lib/needsYou.fixtures.json", "src/lib/genesis.ts",
    "scripts/record-claude-fixtures.sh", "dist/index.html",
  ]) assert.ok(backendReason(p), p);
  const r = classify(["src/App.tsx", "src-tauri/src/theme.rs"]);
  assert.equal(r.rust, true);
  assert.match(r.reason, /src-tauri\/src\/theme\.rs/);
});

test("matching ignores case and folds look-alikes, as the macOS runner's file system does", () => {
  for (const p of ["SRC-TAURI/src/lib.rs", "Src-Tauri/Cargo.toml", "src/Styles.CSS", "ſrc-tauri/src/lib.rs", ".Cargo/config.toml", "CARGO.LOCK", ".GitHub/Workflows/CI.yml"]) {
    assert.ok(backendReason(p), p);
  }
});

test("push, manual runs and unknown events always run the backend; doubts answer true", () => {
  const never = () => assert.fail("no diff for this event");
  assert.equal(decide("push", {}, never).rust, true);
  assert.equal(decide("workflow_dispatch", {}, never).rust, true);
  assert.equal(decide("schedule", {}, never).rust, true);
  assert.equal(decide("", {}, never).rust, true);
  assert.equal(decide("pull_request", { pull_request: { base: { sha: A }, head: { sha: "main" } } }, never).rust, true, "not a sha");
  assert.equal(decide("merge_group", { merge_group: { base_sha: A } }, never).rust, true, "no head");
  const boom = () => { throw new Error("fatal: bad revision"); };
  const r = decide("pull_request", { pull_request: { base: { sha: A }, head: { sha: B } } }, boom);
  assert.equal(r.rust, true);
  assert.match(r.reason, /bad revision/);
});

test("a pull request is diffed from the merge base, a merge group from its base", () => {
  const calls = [];
  const changed = (...args) => { calls.push(args); return ["src/App.tsx"]; };
  assert.equal(decide("pull_request", { pull_request: { base: { sha: A }, head: { sha: B } } }, changed).rust, false);
  assert.equal(decide("merge_group", { merge_group: { base_sha: A, head_sha: B } }, changed).rust, false);
  assert.deepEqual(calls, [[A, B, true], [A, B, false]]);
});

/** Every path outside src-tauri/ that the crate includes or reads through CARGO_MANIFEST_DIR. */
function rustReadsOutsideCrate() {
  const crate = join(ROOT, "src-tauri");
  const found = new Map();
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === "target" || e.name === "gen") continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".rs")) {
        const text = readFileSync(p, "utf8");
        const add = (base, rel) => {
          const repoRel = relative(ROOT, join(base, rel)).split(sep).join(posix.sep);
          if (!repoRel.startsWith("src-tauri/")) found.set(repoRel, relative(ROOT, p));
        };
        // include_str!/include_bytes!/include! resolve against the file's own folder.
        for (const m of text.matchAll(/\binclude(?:_str|_bytes)?!\s*\(\s*"([^"]+)"/g)) add(dirname(p), m[1]);
        // Path::new(env!("CARGO_MANIFEST_DIR")).join("…"), on one line or several.
        for (const m of text.matchAll(/env!\(\s*"CARGO_MANIFEST_DIR"\s*\)\s*\)?\s*\.join\(\s*"([^"]+)"/g)) add(crate, m[1]);
        // concat!(env!("CARGO_MANIFEST_DIR"), "/…")
        for (const m of text.matchAll(/concat!\(\s*env!\(\s*"CARGO_MANIFEST_DIR"\s*\)\s*,\s*"\/?([^"]+)"/g)) add(crate, m[1]);
      }
    }
  };
  walk(crate);
  return found;
}

test("every file the crate reads from outside src-tauri/ is on the list (a new include fails here)", () => {
  const found = rustReadsOutsideCrate();
  // The scan must see the reads this list was built from, or it proves nothing.
  for (const known of ["src/styles.css", "src/lib/codexEffortLevels.json", "scripts/record-claude-fixtures.sh"]) assert.ok(found.has(known), `scan finds ${known}`);
  for (const [path, from] of found) {
    assert.ok(existsSync(join(ROOT, path)), `${path} (read by ${from}) exists`);
    assert.ok(backendReason(path), `${path}, read by ${from}, must be in BACKEND_PATHS (scripts/ci-changes.mjs)`);
  }
});

test("every listed file exists (a typo would never match)", () => {
  for (const p of BACKEND_PATHS) if (!p.endsWith("/")) assert.ok(existsSync(join(ROOT, p)), p);
});

test("the CLI diffs real commits, from a copy outside the checkout, and prints one rust= line", () => {
  const dir = mkdtempSync(join(tmpdir(), "ci-changes-"));
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8", env }).trim();
  const write = (p, s) => { mkdirSync(dirname(join(repo, p)), { recursive: true }); writeFileSync(join(repo, p), s); };
  git("init", "-q", "-b", "main");
  write("src/App.tsx", "a\n"); write("src-tauri/src/lib.rs", "a\n");
  git("add", "."); git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  git("checkout", "-qb", "ui"); write("src/App.tsx", "b\n"); git("commit", "-qam", "ui");
  const ui = git("rev-parse", "HEAD");
  git("checkout", "-q", "main"); git("checkout", "-qb", "rs"); git("mv", "src-tauri/src/lib.rs", "src-tauri/src/core.rs"); git("commit", "-qm", "rs");
  const rs = git("rev-parse", "HEAD");
  // main moves on with a Rust change: a PR from the old base must not inherit it.
  git("checkout", "-q", "main"); write("src-tauri/src/lib.rs", "main\n"); git("commit", "-qam", "main moves");
  const main = git("rev-parse", "HEAD");

  const copy = join(dir, "elsewhere", "ci-changes.mjs");
  mkdirSync(dirname(copy));
  copyFileSync(SCRIPT, copy);
  const run = (eventName, payload) => {
    const ev = join(dir, `${eventName}-${Math.random()}.json`);
    writeFileSync(ev, JSON.stringify(payload));
    const r = spawnSync(process.execPath, [copy], { cwd: repo, encoding: "utf8", env: { ...env, GITHUB_EVENT_NAME: eventName, GITHUB_EVENT_PATH: ev } });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const pr = (b, h) => ({ pull_request: { base: { sha: b }, head: { sha: h } } });
  assert.equal(run("pull_request", pr(main, ui)), "rust=false\n", "only the PR's own changes count, from the merge base");
  assert.equal(run("pull_request", pr(main, rs)), "rust=true\n", "a rename inside src-tauri/");
  assert.equal(run("merge_group", { merge_group: { base_sha: base, head_sha: ui } }), "rust=false\n");
  assert.equal(run("merge_group", { merge_group: { base_sha: ui, head_sha: main } }), "rust=true\n", "two dots: everything between base and head");
  assert.equal(run("pull_request", pr(main, "c".repeat(40))), "rust=true\n", "an unknown commit");
  assert.equal(run("push", {}), "rust=true\n");
  const r = spawnSync(process.execPath, [copy], { cwd: repo, encoding: "utf8", env: { ...env, GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: join(dir, "missing.json") } });
  assert.equal(r.stdout, "rust=true\n", "no event payload");
});

test("ci.yml: backend is skipped only on an explicit false from the base's classifier", () => {
  const ci = readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
  const job = (name) => {
    const i = ci.indexOf(`\n  ${name}:\n`);
    assert.ok(i >= 0, name);
    const next = ci.slice(i + 1).search(/\n  [a-z-]+:\n/);
    return ci.slice(i, next < 0 ? undefined : i + 1 + next);
  };
  const live = (t) => t.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  assert.match(live(ci), /\non:\n  pull_request:\n  merge_group:\n    types: \[checks_requested\]\n  push:\n    branches: \[main\]\n/);
  assert.match(live(ci), /\n  workflow_dispatch:\n/);
  const backend = live(job("backend"));
  assert.match(backend, /\n    needs: changes\n/);
  assert.match(backend, /\n    if: \$\{\{ !cancelled\(\) && !\(needs\.changes\.result == 'success' && needs\.changes\.outputs\.rust == 'false'\) \}\}\n/,
    "a failed or odd classifier runs the backend");
  const changes = live(job("changes"));
  assert.match(changes, /git show "\$base:scripts\/ci-changes\.mjs" > "\$RUNNER_TEMP\/ci-changes\.mjs"/, "the base's copy, never the PR's");
  assert.doesNotMatch(changes, /node scripts\/ci-changes\.mjs/);
  assert.match(changes, /\[ "\$out" = "rust=false" \] && rust=false/);
  assert.match(changes, /echo "rust=\$rust" >> "\$GITHUB_OUTPUT"/);
  assert.match(changes, /fetch-depth: 0/, "the merge base is reachable");
  assert.doesNotMatch(changes, /\$\{\{\s*github\.event\./, "event fields reach the script through the payload file, not the shell");
});
