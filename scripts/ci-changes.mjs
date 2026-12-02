#!/usr/bin/env node
// Does this CI run need the macOS `backend` job (cargo build, test, clippy)?
// ci.yml's `changes` job runs this and hands `rust=true|false` to `backend`.
//
//   node scripts/ci-changes.mjs        (reads GITHUB_EVENT_NAME and GITHUB_EVENT_PATH)
//
// - push (main), workflow_dispatch and any other event: always true. A push to
//   main is the backstop: every merge runs the full backend there.
// - pull_request into the default branch: true when a file the PR changes
//   (base...head, from the merge base) is one the Rust build or its tests
//   read. Into any other branch (a stacked PR): always true. Push CI certifies
//   only main, the base branch's copy of this file belongs to the parent PR,
//   and retargeting the PR later is an `edited` event, which starts no run.
// - merge_group into the default branch: the same, for everything the group
//   would add to it (origin/<base_ref>...head_sha, from their merge base),
//   not only the last entry's changes, whatever the queue's grouping. Into
//   any other branch: always true, as for a stacked PR.
//
// A false "skip" is the only real risk, so every doubt answers true: a git
// error, a missing sha or ref, an unknown event. ci.yml runs the base's copy
// of this file (the PR's base commit; for a merge group, the branch's head),
// never the PR's, so a PR can't change how its own paths are classified, and this file is on the list, so a PR that edits it runs the
// backend. (The PR's own ci.yml does run on pull_request and merge_group:
// that file is on the list too, and .github/ is a human-only area.)
//
// Imports only node: builtins, so ci.yml can run a copy outside the checkout.
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Paths the Rust build or its tests read, as repo-relative files or `dir/`
 * prefixes. Found by reading build.rs, tauri.conf.json, every include_str! /
 * include_bytes! and every CARGO_MANIFEST_DIR join. ci-changes.test.mjs scans
 * the crate again and fails on a read outside src-tauri/ that isn't listed
 * here, on any CARGO_MANIFEST_DIR use it can't resolve unless its whole
 * statement is on that test's allowlist (once), and on a new `..` path.
 */
export const BACKEND_PATHS = [
  // The crate: sources, Cargo.toml/.lock, build.rs, tauri.conf.json (which
  // tauri-build and generate_context! read), capabilities, icons, templates
  // and test fixtures.
  "src-tauri/",
  // The job's own definition, and this classifier.
  ".github/workflows/ci.yml",
  "scripts/ci-changes.mjs",
  // Compiled into the app (orchestrator/cli_runner.rs).
  "src/lib/codexEffortLevels.json",
  // Included by Rust tests, to keep the two sides in step.
  "src/lib/branchName.fixtures.json",
  "src/lib/genesis.ts",
  "src/lib/monogram.ts",
  "src/lib/needsYou.fixtures.json",
  "src/lib/transientHalt.fixtures.json",
  "src/styles.css",
  // Read by a Rust test at run time (claude_code_contract.rs).
  "scripts/record-claude-fixtures.sh",
  // frontendDist: CI stubs it and nothing tracks it, but generate_context!
  // would embed a tracked file there.
  "dist/",
];

/**
 * File and folder names that change a Cargo build wherever they sit: Cargo
 * reads `.cargo/config.toml` in every ancestor of the crate, and a root
 * manifest or toolchain file would take over the build. A `.gitattributes`
 * anywhere can rewrite, on the macOS checkout, the very files Rust reads (an
 * `eol` or `working-tree-encoding` rule), so it counts too.
 */
export const BACKEND_NAMES = [
  "Cargo.toml", "Cargo.lock", "rust-toolchain", "rust-toolchain.toml",
  "clippy.toml", ".clippy.toml", "rustfmt.toml", ".rustfmt.toml",
  ".gitattributes",
];
export const BACKEND_DIRS = [".cargo"];

/**
 * A name as a case-insensitive APFS volume compares it, or wider: the backend
 * runs on macOS, which matches names after Unicode normalization and full case
 * folding (src-tauri/src/name_fold.rs), so `SRC-TAURI/src/lib.rs`, a `ſ` for
 * an `s` or `styles.cß` would land on the files Rust reads. NFKC covers the
 * long s, the Kelvin sign and the ligatures; the sharp s (ß, ẞ) folds to `ss`
 * only under full folding, which toLowerCase doesn't do. Folding more than the
 * file system does only runs the backend more often.
 */
export const fold = (p) => String(p).normalize("NFKC").toLowerCase().replace(/\u00DF/g, "ss").normalize("NFKC");

/** The reason `path` needs the backend, or null. */
export function backendReason(path) {
  const p = fold(path);
  for (const entry of BACKEND_PATHS) {
    const e = fold(entry);
    if (e.endsWith("/") ? p.startsWith(e) : p === e) return entry;
  }
  const parts = p.split("/");
  const name = parts[parts.length - 1];
  for (const n of BACKEND_NAMES) if (name === fold(n)) return n;
  for (const d of BACKEND_DIRS) if (parts.slice(0, -1).includes(fold(d))) return `${d}/`;
  return null;
}

/** `{ rust, reason }` for a list of changed paths. */
export function classify(paths) {
  for (const path of paths) {
    const why = backendReason(path);
    if (why) return { rust: true, reason: `${path} (${why})` };
  }
  return { rust: false, reason: `none of ${paths.length} changed path(s) is read by the Rust build` };
}

const SHA = /^[0-9a-f]{40}$/;
const BRANCH = /^[A-Za-z0-9._/-]+$/;

/**
 * The decision for an event. `changed(from, to)` lists the paths that differ
 * between `to` and its merge base with `from` (git, in the CLI); it may throw,
 * which answers true.
 */
export function decide(eventName, event, changed) {
  let from, to;
  const defaultBranch = event?.repository?.default_branch;
  if (eventName === "pull_request") {
    const baseRef = event?.pull_request?.base?.ref;
    if (!defaultBranch || baseRef !== defaultBranch) {
      return { rust: true, reason: `pull_request into ${baseRef || "an unknown branch"}, not ${defaultBranch || "the default branch"}: the backend always runs` };
    }
    from = event?.pull_request?.base?.sha;
    to = event?.pull_request?.head?.sha;
    if (!SHA.test(from ?? "") || !SHA.test(to ?? "")) return { rust: true, reason: "pull_request: no base or head sha in the event" };
  } else if (eventName === "merge_group") {
    const baseRef = String(event?.merge_group?.base_ref ?? "").replace(/^refs\/heads\//, "");
    to = event?.merge_group?.head_sha;
    if (!BRANCH.test(baseRef) || baseRef.includes("..") || !SHA.test(to ?? "")) return { rust: true, reason: "merge_group: no base branch or head sha in the event" };
    if (!defaultBranch || baseRef !== defaultBranch) return { rust: true, reason: `merge_group into ${baseRef}, not ${defaultBranch || "the default branch"}: the backend always runs` };
    // The whole group against its branch: base_sha is only the entry ahead.
    from = `refs/remotes/origin/${baseRef}`;
  } else {
    return { rust: true, reason: `${eventName || "unknown event"}: the backend always runs` };
  }
  try {
    return classify(changed(from, to));
  } catch (e) {
    return { rust: true, reason: `${eventName}: could not list the changed paths (${String(e?.message ?? e).split("\n")[0]})` };
  }
}

/** Paths that differ between `to` and its merge base with `from`, from git in `cwd`. */
export function gitChanged(cwd) {
  return (from, to) => {
    // --no-renames lists both sides of a rename (a move out of src-tauri/
    // counts). -z keeps odd names unquoted (a quoted name would match nothing).
    const out = execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", `${from}...${to}`], {
      cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
    });
    return out.split("\0").filter(Boolean);
  };
}

/** One printable line for the run's summary: the reason, without control characters or backticks. */
export const summaryLine = (reason) => String(reason).replace(/[\u0000-\u001f\u007f-\u009f`\u2028\u2029]/g, "?").slice(0, 300);

function main() {
  const eventName = process.env.GITHUB_EVENT_NAME ?? "";
  let event = {};
  try {
    event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH ?? "", "utf8"));
  } catch {
    event = null;
  }
  const result = event ? decide(eventName, event, gitChanged(process.cwd())) : { rust: true, reason: "no event payload" };
  // The reason alone: ci.yml prints "backend runs|skipped: <reason>" in the log and the summary.
  process.stderr.write(`${summaryLine(result.reason)}\n`);
  process.stdout.write(`rust=${result.rust}\n`);
}

const isMain = () => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};
if (process.argv[1] && isMain()) main();
