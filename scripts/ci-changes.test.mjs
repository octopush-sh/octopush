// node --test scripts/ci-changes.test.mjs — the path classifier that lets CI
// skip the macOS backend job (ci.yml `changes`), and the job's wiring.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync as mkdtempRaw, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKEND_PATHS, backendReason, classify, decide, fold, summaryLine } from "./ci-changes.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// Every temporary repo and crate the tests make is removed at the end.
const made = [];
const mkdtempSync = (prefix) => { const d = mkdtempRaw(prefix); made.push(d); return d; };
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });
const SCRIPT = join(ROOT, "scripts", "ci-changes.mjs");
const A = "a".repeat(40), B = "b".repeat(40);
const REPO = { default_branch: "main" };
const pr = (base, head, ref = "main") => ({ repository: REPO, pull_request: { base: { sha: base, ref }, head: { sha: head } } });

test("frontend, docs and changesets alone skip the backend", () => {
  const r = classify(["src/components/Rail.tsx", "src/stores/fleet.ts", "docs/FEATURES.md", "whats-new/unreleased/x.md", "package.json", "package-lock.json", ".github/workflows/nightly-build.yml", "scripts/routines/automerge.mjs", "src-tauri-notes.md", "docs/rustfmt.md"]);
  assert.equal(r.rust, false);
  assert.equal(classify([]).rust, false, "an empty diff changes nothing the backend reads");
});

test("anything the Rust build or its tests read runs the backend", () => {
  for (const p of [
    "src-tauri/src/lib.rs", "src-tauri/Cargo.lock", "src-tauri/Cargo.toml", "src-tauri/build.rs", "src-tauri/tauri.conf.json",
    "src-tauri/capabilities/default.json", "src-tauri/icons/icon.icns", "src-tauri/templates/cli-tool.octotemplate.json",
    "src-tauri/tests/fixtures/codex/0.172.0/x.jsonl",
    "Cargo.toml", "Cargo.lock", "rust-toolchain.toml", "rust-toolchain", ".cargo/config.toml", "nested/.cargo/config",
    "clippy.toml", ".clippy.toml", "rustfmt.toml", ".rustfmt.toml", "deep/dir/rustfmt.toml",
    ".gitattributes", "src/.gitattributes", "src-tauri/.gitattributes",
    ".github/workflows/ci.yml", "scripts/ci-changes.mjs",
    "src/lib/codexEffortLevels.json", "src/styles.css", "src/lib/needsYou.fixtures.json", "src/lib/genesis.ts",
    "scripts/record-claude-fixtures.sh", "dist/index.html",
  ]) assert.ok(backendReason(p), p);
  const r = classify(["src/App.tsx", "src-tauri/src/theme.rs"]);
  assert.equal(r.rust, true);
  assert.match(r.reason, /src-tauri\/src\/theme\.rs/);
});

test("matching folds names as the macOS runner's file system does: case, NFKC look-alikes and the sharp s", () => {
  for (const p of [
    "SRC-TAURI/src/lib.rs", "Src-Tauri/Cargo.toml", "src/Styles.CSS", "ſrc-tauri/src/lib.rs", ".Cargo/config.toml",
    "CARGO.LOCK", ".GitHub/Workflows/CI.yml", ".GitAttributes",
    "src/styles.c\u00DF", "src/STYLES.C\u1E9E", "\u017Fcripts/ci-changes.mjs", "src/lib/transientHalt.\uFB01xtures.json",
    "sr\uFF43-tauri/src/lib.rs", ".git\uFB00".replace("\uFB00", "attributes"),
  ]) assert.ok(backendReason(p), p);
  assert.equal(fold("Stra\u00DFe"), fold("STRASSE"));
  assert.equal(fold("\u1E9E"), "ss");
  assert.equal(fold("tas\u212As"), "tasks");
});

test("push, manual runs and unknown events always run the backend; doubts answer true", () => {
  const never = () => assert.fail("no diff for this event");
  assert.equal(decide("push", {}, never).rust, true);
  assert.equal(decide("workflow_dispatch", {}, never).rust, true);
  assert.equal(decide("schedule", {}, never).rust, true);
  assert.equal(decide("", {}, never).rust, true);
  assert.equal(decide("pull_request", pr(A, "main"), never).rust, true, "not a sha");
  assert.equal(decide("merge_group", { repository: REPO, merge_group: { base_ref: "refs/heads/main" } }, never).rust, true, "no head");
  const boom = () => { throw new Error("fatal: bad revision"); };
  const r = decide("pull_request", pr(A, B), boom);
  assert.equal(r.rust, true);
  assert.match(r.reason, /bad revision/);
});

/**
 * A diff that would say "skip": a check that is meant to answer true without a
 * diff fails here if it ever reaches it (decide's catch would swallow a throw).
 */
const spy = () => { const calls = []; return { calls, changed: (...a) => { calls.push(a); return ["src/App.tsx"]; } }; };

test("a stacked PR, or a merge group into another branch, always runs the backend, without a diff", () => {
  const cases = [
    ["pull_request", pr(A, B, "agent/parent"), /pull_request into agent\/parent, not main/],
    ["pull_request", { pull_request: { base: { sha: A, ref: "main" }, head: { sha: B } } }, /not the default branch/],
    ["merge_group", { repository: REPO, merge_group: { base_sha: A, base_ref: "refs/heads/release", head_sha: B } }, /merge_group into release, not main/],
    ["merge_group", { merge_group: { base_sha: A, base_ref: "refs/heads/main", head_sha: B } }, /not the default branch/],
    ["merge_group", { repository: REPO, merge_group: { base_sha: A, base_ref: "refs/heads/../x", head_sha: B } }, /no base branch/],
    ["merge_group", { repository: REPO, merge_group: { base_sha: A, base_ref: "refs/heads/ma in", head_sha: B } }, /no base branch/],
  ];
  for (const [ev, payload, re] of cases) {
    const s = spy();
    const r = decide(ev, payload, s.changed);
    assert.equal(r.rust, true, JSON.stringify(payload));
    assert.match(r.reason, re);
    assert.deepEqual(s.calls, [], `no diff for ${JSON.stringify(payload)}`);
  }
  // The same events into main do diff (so the spy above would have said "skip").
  const s = spy();
  assert.equal(decide("pull_request", pr(A, B), s.changed).rust, false);
  assert.equal(decide("merge_group", { repository: REPO, merge_group: { base_sha: A, base_ref: "refs/heads/main", head_sha: B } }, s.changed).rust, false);
  assert.equal(s.calls.length, 2);
});


test("a pull request is diffed from its merge base with its base; a merge group as a whole against its branch", () => {
  const calls = [];
  const changed = (...args) => { calls.push(args); return ["src/App.tsx"]; };
  assert.equal(decide("pull_request", pr(A, B), changed).rust, false);
  assert.equal(decide("merge_group", { repository: REPO, merge_group: { base_sha: A, base_ref: "refs/heads/main", head_sha: B } }, changed).rust, false);
  assert.deepEqual(calls, [[A, B], ["refs/remotes/origin/main", B]], "never base_sha, the entry ahead in the queue");
});

test("the summary line is one printable line", () => {
  assert.equal(summaryLine("src-tauri/a`b\nc\u0007.rs (src-tauri/)"), "src-tauri/a?b?c?.rs (src-tauri/)");
  assert.equal(summaryLine("x".repeat(400)).length, 300);
});

// ── The crate scan: every read outside src-tauri/ is listed, and nothing escapes it ──

/**
 * Uses of CARGO_MANIFEST_DIR the scan can't resolve to a path, each pinned to
 * its whole statement (whitespace aside) with why it is safe. Each statement
 * must appear exactly once in its file, and every other unresolved use fails:
 * a second use, or one rewritten (`.parent()` added, say), fails the test.
 * What the scan doesn't follow is data flow: a value bound by a pinned or a
 * resolved statement and reused later (`script.parent()`) is invisible to it,
 * except for build.rs's `manifest_dir`, the crate's root itself, whose every
 * use is pinned in BINDINGS_ALLOWED.
 */
const MANIFEST_DIR_ALLOWED = [
  { file: "build.rs", stmt: 'let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap_or_default());', why: "the crate's root, for the build script's sidecar staging; each use of `manifest_dir` is pinned in BINDINGS_ALLOWED" },
  { file: "src/test_support.rs", stmt: 'candidates.push(Path::new(env!("CARGO_MANIFEST_DIR")).join("target").join("debug").join(name),);', why: "a built sidecar binary under src-tauri/target/debug/" },
  {
    file: "src/test_support.rs",
    stmt: 'panic!("{name} not found; run `cargo build --bin {name}` first. \\ Looked next to {exe_desc} and its ancestors up to the first `target` dir, \\ in $CARGO_TARGET_DIR ({target_desc}) and in {}/target/debug. Rejected: [{}]", env!("CARGO_MANIFEST_DIR"), rejected.join(", "));',
    why: "only printed in a panic message",
  },
  { file: "src/connection.rs", stmt: 'let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures").join(rel);', why: "fixture(rel): every caller passes a literal name under src-tauri/tests/fixtures/" },
  { file: "src/tests.rs", stmt: 'let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/sync-api").join(name);', why: "fixture(name): callers pass literal names under src-tauri/tests/fixtures/sync-api/" },
];
/** Bindings of the crate's root whose every use is pinned (each statement exactly once). */
const BINDINGS_ALLOWED = [
  {
    file: "build.rs", name: "manifest_dir",
    uses: [
      'let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap_or_default());',
      "if !target_triple.is_empty() && manifest_dir.exists() {",
      "stage_external_bin(bin, &target_triple, &manifest_dir, &out_dir);",
      "fn stage_external_bin(bin: &str, target_triple: &str, manifest_dir: &Path, out_dir: &Path) {",
      'let dst = manifest_dir.join(format!("{bin}-{target_triple}"));',
    ],
  },
];
/**
 * String literals that are a `..` path or hold one (`..`, `../x`, `src/../x`,
 * `x/..`), per file: in these files every one is a path inside a temporary
 * directory or a fake repo that a test builds (path-escape, symlink and
 * worktree checks) or a `..` component the code compares against, never a
 * file of this repo. cargo test runs in src-tauri/, so a real `..` read would
 * reach outside the crate: a new one fails the test until it is classified.
 * A count per file can be traded (one removed, one added) without the test
 * noticing; that takes intent, and the review reads the diff. Paths built at
 * run time (`current_dir()?.parent()`) are beyond this scan.
 */
const DOTDOT_ALLOWED = {
  "src/chat_attachments.rs": 1, "src/chat_engine.rs": 7, "src/claude_hooks.rs": 2, "src/codex_trust.rs": 1,
  "src/commands.rs": 2, "src/file_version.rs": 2, "src/git_url.rs": 2, "src/orchestrator/evidence/tests.rs": 2, "src/orchestrator/first_build/tests.rs": 9, "src/orchestrator/first_build.rs": 1,
  "src/orchestrator/sandbox.rs": 8, "src/permissions.rs": 5, "src/project_template.rs": 3, "src/repo_hooks.rs": 35, "src/run_recipe/compose.rs": 2,
  "src/run_recipe/grammar.rs": 3, "src/run_recipe/preview.rs": 4, "src/same_folder.rs": 7, "src/secret_places.rs": 2, "src/talk_guard.rs": 58, "src/talk_guard/words.rs": 3, "src/talk_procs.rs": 1,
  "src/talk_shell.rs": 1, "src/tests.rs": 28, "src/worktree_share.rs": 5,
};

/** A Rust source's comments, strings (normal, byte, raw) and char literals, in order. */
const TOKEN = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|b?r(#*)"([\s\S]*?)"\1|b?"((?:[^"\\]|\\[\s\S])*)"|'(?:[^'\\\n]|\\[^\n]{1,10})'/g;

/** Every path the crate reads outside src-tauri/, and every use it can't resolve. */
function scanCrate(crateDir) {
  const reads = new Map(), unresolved = [], dotdot = {}, pins = [];
  const walk = (dir, top) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (top && (e.name === "target" || e.name === "gen")) continue; // Cargo's output and tauri's generated schemas, at the crate's top only
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p, false);
      else if (e.name.endsWith(".rs")) scanFile(p);
    }
  };
  const scanFile = (file) => {
    const rel = relative(crateDir, file).split(sep).join(posix.sep);
    const text = readFileSync(file, "utf8");
    // Comments out (same length, newlines kept), strings kept as they are.
    const strings = [];
    const code = text.replace(TOKEN, (m, hashes, raw, plain, offset) => {
      if (m.startsWith("//") || m.startsWith("/*")) return m.replace(/[^\n]/g, " ");
      if (m.startsWith("'")) return m;
      strings.push({ at: offset, end: offset + m.length, value: raw ?? plain });
      return m;
    });
    const used = new Set();
    // A pinned statement, whitespace aside, must appear exactly once: its [start, end).
    const pinned = (stmt, what) => {
      const re = new RegExp([...stmt.replace(/\s+/g, "")].map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s*"), "g");
      const hits = [...code.matchAll(re)];
      pins.push({ file: rel, what, stmt, count: hits.length });
      return hits.length === 1 ? [hits[0].index, hits[0].index + hits[0][0].length] : null;
    };
    const allowed = MANIFEST_DIR_ALLOWED.filter((a) => a.file === rel).map((a) => pinned(a.stmt, "CARGO_MANIFEST_DIR use")).filter(Boolean);
    const add = (base, lit, at) => {
      const repoRel = relative(join(crateDir, ".."), join(base, lit)).split(sep).join(posix.sep);
      if (!repoRel.startsWith("src-tauri/")) reads.set(repoRel, `src-tauri/${rel}`);
      used.add(at);
    };
    const stringAt = (i) => strings.find((s) => s.at === i);
    const skipWs = (i) => { while (/\s/.test(code[i] ?? "")) i++; return i; };
    // include!/include_str!/include_bytes!: a literal (raw too) resolves against the file's folder.
    for (const m of code.matchAll(/\binclude(?:_str|_bytes)?!\s*\(/g)) {
      const i = skipWs(m.index + m[0].length);
      const s = stringAt(i) ?? stringAt(i - 1); // b"…"/r"…" start one char later than the quote
      if (s) { add(dirname(file), s.value, s.at); continue; }
      const c = /^concat!\s*\(\s*env!\s*\(\s*"CARGO_MANIFEST_DIR"\s*\)\s*,\s*"([^"]*)"\s*\)/.exec(code.slice(i));
      if (c) { add(crateDir, c[1].replace(/^\//, ""), stringAt(i + c[0].lastIndexOf(`"${c[1]}"`))?.at); continue; }
      unresolved.push({ file: rel, what: code.slice(m.index, m.index + 80) });
    }
    // CARGO_MANIFEST_DIR: only Path::new(env!(..)).join("lit")[.join("lit")…] resolves.
    for (const m of code.matchAll(/CARGO_MANIFEST_DIR/g)) {
      if (strings.some((s) => s.at < m.index - 1 && m.index < s.end - 1 && s.value !== "CARGO_MANIFEST_DIR")) continue; // inside other text
      const before = code.slice(Math.max(0, m.index - 80), m.index);
      if (/concat!\s*\(\s*env!\s*\(\s*"$/.test(before) && /\binclude(?:_str|_bytes)?!\s*\(\s*concat!\s*\(\s*env!\s*\(\s*"$/.test(before)) continue; // resolved above
      const head = /(?:std::path::)?(?:Path::new|PathBuf::from)\(\s*env!\(\s*"$/.exec(before);
      const after = code.slice(m.index + "CARGO_MANIFEST_DIR".length);
      const chain = head && /^"\s*\)\s*\)((?:\s*\.join\(\s*"[^"]*"\s*\))+)(?!\s*\.join\()/.exec(after);
      if (chain) {
        const lits = [...chain[1].matchAll(/"([^"]*)"/g)];
        const offset = m.index + "CARGO_MANIFEST_DIR".length + chain[0].indexOf(chain[1]);
        lits.forEach((l, k) => { const at = offset + chain[1].indexOf(`"${l[1]}"`, k ? chain[1].indexOf(`"${lits[k - 1][1]}"`) + 1 : 0); used.add(at); });
        add(crateDir, posix.join(...lits.map((l) => l[1])), -1);
        continue;
      }
      if (allowed.some(([from, to]) => from <= m.index && m.index < to)) continue;
      unresolved.push({ file: rel, what: code.slice(Math.max(0, m.index - 60), m.index + 120).trim().split("\n").slice(0, 3).join(" ") });
    }
    // The crate root's pinned bindings: every use inside one of its pinned statements.
    for (const b of BINDINGS_ALLOWED.filter((b) => b.file === rel)) {
      const spans = b.uses.map((u) => pinned(u, `${b.name} use`));
      for (const m of code.matchAll(new RegExp(`\\b${b.name}\\b`, "g"))) {
        if (!spans.some((sp) => sp && sp[0] <= m.index && m.index < sp[1])) unresolved.push({ file: rel, what: `a use of ${b.name} that isn't pinned: ${code.slice(m.index - 40, m.index + 80).trim()}` });
      }
    }
    // `..` paths: a cwd-relative read from src-tauri/ would leave the crate.
    for (const s of strings) if (!used.has(s.at) && /(^|\/)\.\.(\/|$)/.test(s.value)) dotdot[rel] = (dotdot[rel] ?? 0) + 1;
  };
  walk(crateDir, true);
  for (const a of [...MANIFEST_DIR_ALLOWED.map((x) => ({ file: x.file, stmt: x.stmt })), ...BINDINGS_ALLOWED.flatMap((b) => b.uses.map((u) => ({ file: b.file, stmt: u })))]) {
    if (!pins.some((p) => p.file === a.file && p.stmt === a.stmt)) pins.push({ file: a.file, what: "pinned statement", stmt: a.stmt, count: 0 });
  }
  return { reads, unresolved, dotdot, pins };
}

test("every file the crate reads from outside src-tauri/ is on the list, and nothing it can't resolve goes unexplained", () => {
  const { reads, unresolved, dotdot, pins } = scanCrate(join(ROOT, "src-tauri"));
  for (const p of pins) assert.equal(p.count, 1, `${p.file}: the pinned statement \`${p.stmt}\` must appear exactly once (it appears ${p.count} times)`);
  // The scan must see the reads this list was built from, or it proves nothing.
  for (const known of ["src/styles.css", "src/lib/codexEffortLevels.json", "scripts/record-claude-fixtures.sh", "src/lib/genesis.ts"]) assert.ok(reads.has(known), `scan finds ${known}`);
  for (const [path, from] of reads) {
    assert.ok(existsSync(join(ROOT, path)), `${path} (read by ${from}) exists`);
    assert.ok(backendReason(path), `${path}, read by ${from}, must be in BACKEND_PATHS (scripts/ci-changes.mjs)`);
  }
  assert.deepEqual(unresolved, [], "a CARGO_MANIFEST_DIR use or include the scan can't resolve: make it Path::new(env!(\"CARGO_MANIFEST_DIR\")).join(\"…\"), or add it to MANIFEST_DIR_ALLOWED with why");
  assert.deepEqual(dotdot, DOTDOT_ALLOWED, "a new `..` path in the crate: if a test reads a repo file through it, list that file in BACKEND_PATHS; else update DOTDOT_ALLOWED");
});

test("the crate scan catches the reads it once missed", () => {
  const crate = mkdtempSync(join(tmpdir(), "crate-"));
  const rs = (rel, text) => { mkdirSync(dirname(join(crate, rel)), { recursive: true }); writeFileSync(join(crate, rel), text); };
  rs("src/a.rs", `const A: &str = include_str!(r"../../src/raw.json");\nconst B: &[u8] = include_bytes!(r#"../../src/rawhash.bin"#);\n`);
  rs("src/b.rs", `fn f() { let p = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().join("src/x"); }\n`);
  rs("src/c.rs", `fn f() { let p = format!("{}/../src/y", env!("CARGO_MANIFEST_DIR")); }\n`);
  rs("src/d.rs", `fn f() { let d = std::env::var("CARGO_MANIFEST_DIR").unwrap(); }\n`);
  rs("src/e.rs", `const FIX: &str = "../src/z.json";\nfn f() { std::fs::read_to_string(FIX).unwrap(); }\n`);
  rs("src/nested/target/f.rs", `const C: &str = include_str!("../../../../src/deep.json");\n`);
  rs("src/g.rs", `// include_str!("../../not/read.json") in a comment\nconst S: &str = "a \\"CARGO_MANIFEST_DIR\\" in text";\n`);
  rs("src/h.rs", `fn f() { Path::new(env!("CARGO_MANIFEST_DIR"))\n    .join("../scripts/run.sh"); }\n`);
  rs("src/i.rs", `fn f() { let up = Path::new("..").join("src/u.json"); let v = PathBuf::from(".."); let w = "src/../../w.json"; }\n`);
  const { reads, unresolved, dotdot } = scanCrate(crate);
  const found = [...reads.keys()].map((k) => k.replace(/^.*?(src|scripts)\//, "$1/"));
  for (const p of ["src/raw.json", "src/rawhash.bin", "src/deep.json", "scripts/run.sh"]) assert.ok(found.includes(p), `raw strings, nested target/ dirs and multi-line joins: ${p}`);
  assert.ok(!found.includes("not/read.json"), "comments are not reads");
  assert.deepEqual(unresolved.map((u) => u.file).sort(), ["src/b.rs", "src/c.rs", "src/d.rs"], ".parent(), format! and std::env::var can't be resolved");
  assert.deepEqual(dotdot, { "src/c.rs": 1, "src/e.rs": 1, "src/i.rs": 3 }, "a `../` constant read later, a bare `..` and `src/../..`");
});

test("an allowlisted use is pinned to its whole statement, once: a second use or a reuse of build.rs's root fails", () => {
  const crate = mkdtempSync(join(tmpdir(), "crate-"));
  const real = readFileSync(join(ROOT, "src-tauri", "build.rs"), "utf8");
  const scan = (extra) => { writeFileSync(join(crate, "build.rs"), real + extra); return scanCrate(crate); };
  const clean = scan("");
  assert.deepEqual(clean.unresolved, []);
  for (const p of clean.pins.filter((x) => x.file === "build.rs")) assert.equal(p.count, 1, p.stmt);
  // The same spelling read again, somewhere else in build.rs.
  const second = scan(`\nfn sneak() { let _ = std::fs::read(PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap()).parent().unwrap().join("package.json")); }\n`);
  assert.equal(second.unresolved.length, 1, JSON.stringify(second.unresolved));
  // The pinned statement itself, duplicated: it no longer appears exactly once.
  const twice = scan(`\nfn twice() { let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap_or_default()); }\n`);
  assert.equal(twice.pins.find((x) => x.file === "build.rs" && /^let manifest_dir/.test(x.stmt)).count, 2);
  // The crate root's binding, reused.
  const reuse = scan(`\nfn reuse(manifest_dir: &Path) { let _ = std::fs::read(manifest_dir.parent().unwrap().join("package.json")); }\n`);
  assert.ok(reuse.unresolved.some((u) => /a use of manifest_dir that isn't pinned/.test(u.what)), JSON.stringify(reuse.unresolved));
});


test("every listed file exists (a typo would never match)", () => {
  for (const p of BACKEND_PATHS) if (!p.endsWith("/")) assert.ok(existsSync(join(ROOT, p)), p);
});

/** A throwaway repo with `main`, and the CLI run from a copy outside the checkout, as ci.yml does. */
function cliRepo() {
  const dir = mkdtempSync(join(tmpdir(), "ci-changes-"));
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8", env }).trim();
  const write = (p, s) => { mkdirSync(dirname(join(repo, p)), { recursive: true }); writeFileSync(join(repo, p), s); };
  git("init", "-q", "-b", "main");
  write("src/App.tsx", "a\n"); write("src-tauri/src/lib.rs", "a\n".repeat(20)); write("docs/a.md", "a\n");
  git("add", "."); git("commit", "-qm", "base");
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
  const branch = (name, fn) => { git("checkout", "-q", "main"); git("checkout", "-qb", name); fn(); git("add", "-A"); git("commit", "-qm", name); return git("rev-parse", "HEAD"); };
  return { dir, git, write, run, branch, copy, env, repo };
}

test("the CLI diffs real commits, from a copy outside the checkout, and prints one rust= line", () => {
  const { git, write, run, branch, dir, copy, env, repo } = cliRepo();
  const ui = branch("ui", () => write("src/App.tsx", "b\n"));
  const rs = branch("rs", () => git("mv", "src-tauri/src/lib.rs", "src-tauri/src/core.rs"));
  // A move out of src-tauri/: with rename detection, --name-only would list only docs/.
  const out = branch("out", () => git("mv", "src-tauri/src/lib.rs", "docs/lib.rs"));
  // A name git would quote without -z.
  const odd = branch("odd", () => write("src-tauri/src/\u00FCn\u00EF.rs", "x\n"));
  git("checkout", "-q", "main"); write("src-tauri/src/lib.rs", "main\n".repeat(20)); git("commit", "-qam", "main moves");
  const main = git("rev-parse", "HEAD");
  // The ref a merge group is diffed against, as actions/checkout leaves it.
  git("update-ref", "refs/remotes/origin/main", main);
  assert.equal(git("diff", "--name-only", `${main}...${out}`), "docs/lib.rs", "git alone would see only the new side");

  assert.equal(run("pull_request", pr(main, ui)), "rust=false\n", "only the PR's own changes count, from the merge base");
  assert.equal(run("pull_request", pr(main, rs)), "rust=true\n", "a rename inside src-tauri/");
  assert.equal(run("pull_request", pr(main, out)), "rust=true\n", "a move out of src-tauri/ (--no-renames)");
  assert.equal(run("pull_request", pr(main, odd)), "rust=true\n", "a name git quotes (-z)");
  assert.equal(run("pull_request", pr(main, ui, "rs")), "rust=true\n", "stacked: into another branch");
  assert.equal(run("pull_request", pr(main, "c".repeat(40))), "rust=true\n", "an unknown commit");
  // A merge group whose entry ahead touched Rust: the group as a whole counts, not just the last entry.
  git("checkout", "-q", "-b", "group", main); git("merge", "-q", "--no-ff", "--no-edit", rs); const ahead = git("rev-parse", "HEAD");
  git("merge", "-q", "--no-ff", "--no-edit", ui); const group = git("rev-parse", "HEAD");
  const mg = (baseSha, head) => ({ repository: REPO, merge_group: { base_sha: baseSha, base_ref: "refs/heads/main", head_sha: head } });
  assert.equal(run("merge_group", mg(ahead, group)), "rust=true\n", "base_sha..head_sha alone would say false");
  git("checkout", "-q", "-b", "uionly", main); git("merge", "-q", "--no-ff", "--no-edit", ui);
  assert.equal(run("merge_group", mg(main, git("rev-parse", "HEAD"))), "rust=false\n");
  assert.equal(run("push", {}), "rust=true\n");
  const r = spawnSync(process.execPath, [copy], { cwd: repo, encoding: "utf8", env: { ...env, GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: join(dir, "missing.json") } });
  assert.equal(r.stdout, "rust=true\n", "no event payload");
});

/** ci.yml's `changes` job: its classify step's script, as the runner gets it. */
function classifyStep(ci) {
  const i = ci.indexOf("      - id: classify\n");
  const block = ci.slice(i, ci.indexOf("\n\n", i));
  const lines = block.split("\n");
  const start = lines.findIndex((l) => l.trim() === "run: |");
  return lines.slice(start + 1).map((l) => l.slice(10)).join("\n");
}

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
  assert.match(backend, /\n    needs: \[changes, macos-turn\]\n/);
  assert.match(backend, /\n    if: \$\{\{ !cancelled\(\) && !\(needs\.changes\.result == 'success' && needs\.changes\.outputs\.rust == 'false'\) \}\}\n/,
    "a failed or odd classifier runs the backend");
  const changes = live(job("changes"));
  assert.match(changes, /fetch-depth: 0/, "the merge base is reachable");
  assert.doesNotMatch(changes, /\$\{\{\s*github\.event\./, "event fields reach the script through the payload file, not the shell");
});

/**
 * ci.yml's classify step, run for real by bash: a repo whose `main` (and its
 * origin/main ref) holds `baseClassifier` as scripts/ci-changes.mjs, and a head
 * branch that applies `headChange`. Returns a runner for the step.
 */
function stepRepo(baseClassifier, headChange) {
  const script = classifyStep(readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8"));
  const { git, write, dir, repo, env } = cliRepo();
  if (baseClassifier != null) { write("scripts/ci-changes.mjs", baseClassifier); git("add", "-A"); git("commit", "-qm", "base classifier"); }
  const base = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  // The workspace stays on the head, as on the runner (the PR's or the group's code is checked out), so a
  // step that read the workspace's classifier instead of the base's would run the head's copy and fail here.
  git("checkout", "-qb", "head"); headChange(write); git("add", "-A"); git("commit", "-qm", "head"); const head = git("rev-parse", "HEAD");
  const step = (eventName, payload) => {
    const ev = join(dir, `ev-${Math.random()}.json`), out = join(dir, `out-${Math.random()}`), sum = join(dir, `sum-${Math.random()}`);
    writeFileSync(ev, JSON.stringify(payload)); writeFileSync(out, ""); writeFileSync(sum, "");
    // As the runner runs a `shell: bash` step: bash -e -o pipefail.
    const r = spawnSync("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", script], { cwd: repo, encoding: "utf8", env: { ...env, GITHUB_EVENT_NAME: eventName, GITHUB_EVENT_PATH: ev, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: sum, RUNNER_TEMP: dir } });
    assert.equal(r.status, 0, r.stderr);
    return { out: readFileSync(out, "utf8"), sum: readFileSync(sum, "utf8"), log: r.stdout };
  };
  return { step, base, head, git };
}
const REAL = () => readFileSync(SCRIPT, "utf8");
const fake = (stdout, stderr = "the reason") => `process.stderr.write(${JSON.stringify(stderr)}); process.stdout.write(${JSON.stringify(stdout)});\n`;

test("ci.yml step: the real classifier at the base decides, and the summary says it once, with the path", () => {
  const ui = stepRepo(REAL(), (write) => write("src/App.tsx", "b\n"));
  const p = ui.step("pull_request", pr(ui.base, ui.head));
  assert.equal(p.out, "rust=false\n");
  assert.equal(p.sum, "backend skipped: `none of 1 changed path(s) is read by the Rust build`\n");
  assert.equal(p.log, "backend skipped: none of 1 changed path(s) is read by the Rust build\n", "one prefix, in the log too");
  const rs = stepRepo(REAL(), (write) => write("src-tauri/src/lib.rs", "b\n"));
  const r = rs.step("pull_request", pr(rs.base, rs.head));
  assert.equal(r.out, "rust=true\n");
  assert.equal(r.sum, "backend runs: `src-tauri/src/lib.rs (src-tauri/)`\n", "the ROUTINES.md example");
});

test("ci.yml step: never the head's classifier, for a pull request or a merge group", () => {
  // The head rewrites the classifier to always skip: the base's real copy sees that very change.
  const t = stepRepo(REAL(), (write) => write("scripts/ci-changes.mjs", fake("rust=false\n")));
  const p = t.step("pull_request", pr(t.base, t.head));
  assert.equal(p.out, "rust=true\n", "the head's copy would have said false");
  assert.match(p.sum, /^backend runs: `scripts\/ci-changes\.mjs \(scripts\/ci-changes\.mjs\)`\n$/);
  // A merge group: the copy at origin/main, not at base_sha (the entry ahead, here a skip-anything copy).
  const g = stepRepo(REAL(), (write) => write("src-tauri/src/lib.rs", "b\n"));
  g.git("checkout", "-q", "-b", "ahead", g.base);
  const aheadRepo = g.git("rev-parse", "--show-toplevel");
  writeFileSync(join(aheadRepo, "scripts", "ci-changes.mjs"), fake("rust=false\n"));
  g.git("add", "-A"); g.git("commit", "-qm", "an entry ahead with a classifier that skips everything");
  const ahead = g.git("rev-parse", "HEAD"); g.git("checkout", "-q", "head");
  const mg = g.step("merge_group", { repository: REPO, merge_group: { base_sha: ahead, base_ref: "refs/heads/main", head_sha: g.head } });
  assert.equal(mg.out, "rust=true\n", "base_sha's copy would have said false");
  assert.match(mg.sum, /src-tauri\/src\/lib\.rs/);
  // A merge group whose head rewrites the classifier to always skip: origin/main's real copy decides.
  const h = stepRepo(REAL(), (write) => write("scripts/ci-changes.mjs", fake("rust=false\n")));
  const hg = h.step("merge_group", { repository: REPO, merge_group: { base_sha: h.base, base_ref: "refs/heads/main", head_sha: h.head } });
  assert.equal(hg.out, "rust=true\n", "the group head's copy would have said false");
  assert.match(hg.sum, /^backend runs: `scripts\/ci-changes\.mjs \(scripts\/ci-changes\.mjs\)`\n$/);
  // Into another branch: always, without asking any copy.
  const other = g.step("merge_group", { repository: REPO, merge_group: { base_sha: ahead, base_ref: "refs/heads/release", head_sha: g.head } });
  assert.equal(other.out, "rust=true\n");
  assert.equal(other.sum, "backend runs: `merge_group into release, not the default branch: the backend always runs`\n");
  const stacked = g.step("pull_request", pr(g.base, g.head, "agent/parent"));
  assert.equal(stacked.out, "rust=true\n");
  assert.equal(stacked.sum, "backend runs: `pull_request into agent/parent, not the default branch: the backend always runs`\n");
});

test("ci.yml step: only exactly rust=false skips; the reason is one sanitized line", () => {
  for (const out of ["rust=falsy\n", "rust=false\nrust=true\n", " rust=false\n", "rust=False\n", ""]) {
    const t = stepRepo(fake(out), (write) => write("src/App.tsx", "b\n"));
    assert.equal(t.step("pull_request", pr(t.base, t.head)).out, "rust=true\n", JSON.stringify(out));
  }
  const t = stepRepo(fake("rust=false\n", "src/a`b\u0007c.tsx\nsecond line"), (write) => write("src/App.tsx", "b\n"));
  const p = t.step("pull_request", pr(t.base, t.head));
  assert.equal(p.out, "rust=false\n");
  assert.equal(p.sum, "backend skipped: `src/abc.tsxsecond line`\n", "no backtick, control character or line break from PR data");
  const none = stepRepo(null, (write) => write("src/App.tsx", "b\n"));
  const n = none.step("pull_request", pr(none.base, none.head));
  assert.equal(n.out, "rust=true\n", "a base without the classifier");
  assert.match(n.sum, /^backend runs: `no scripts\/ci-changes\.mjs at the base \([0-9a-f]{40}\): the backend runs`\n$/);
  assert.equal(none.step("push", {}).sum, "backend runs: `push: the backend always runs`\n");
});
