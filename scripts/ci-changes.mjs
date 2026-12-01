#!/usr/bin/env node
// Does this CI run need the macOS `backend` job (cargo build, test, clippy)?
// ci.yml's `changes` job runs this and hands `rust=true|false` to `backend`.
//
//   node scripts/ci-changes.mjs        (reads GITHUB_EVENT_NAME and GITHUB_EVENT_PATH)
//
// - push (main), workflow_dispatch and any other event: always true. A push to
//   main is the backstop: every merge runs the full backend there.
// - pull_request: true when a file the PR changes (base...head, from the
//   merge base) is one the Rust build or its tests read.
// - merge_group: the same, for base_sha..head_sha (the group's own changes:
//   the queue tested what sits below it, and drops the group if that fails).
//
// A false "skip" is the only real risk, so every doubt answers true: a git
// error, a missing sha, an unknown event. ci.yml runs the base commit's copy
// of this file, never the PR's, so a change can't decide its own skip; and
// this file is on the list, so a PR that edits it runs the backend.
//
// Imports only node: builtins, so ci.yml can run a copy outside the checkout.
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Paths the Rust build or its tests read, as repo-relative files or `dir/`
 * prefixes. Found by reading build.rs, tauri.conf.json, every include_str! /
 * include_bytes! and every CARGO_MANIFEST_DIR join; ci-changes.test.mjs scans
 * the crate again, so a new include outside src-tauri/ fails CI until it is
 * listed here.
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
 * manifest or toolchain file would take over the build.
 */
export const BACKEND_NAMES = [
  "Cargo.toml", "Cargo.lock", "rust-toolchain", "rust-toolchain.toml",
  "clippy.toml", ".clippy.toml", "rustfmt.toml", ".rustfmt.toml",
];
export const BACKEND_DIRS = [".cargo"];

/**
 * Compared case-folded and NFKC-normalized: the backend runs on macOS, whose
 * file system ignores case, so `SRC-TAURI/src/lib.rs` (or a `ſ` for the `s`)
 * would land in src-tauri/ there. Folding more than the file system does only
 * runs the backend more often.
 */
const fold = (p) => String(p).normalize("NFKC").toLowerCase();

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

/**
 * The decision for an event. `changed(from, to, mergeBase)` lists the paths
 * that differ (git, in the CLI); it may throw, which answers true.
 */
export function decide(eventName, event, changed) {
  let from, to, mergeBase;
  if (eventName === "pull_request") {
    from = event?.pull_request?.base?.sha;
    to = event?.pull_request?.head?.sha;
    mergeBase = true;
  } else if (eventName === "merge_group") {
    from = event?.merge_group?.base_sha;
    to = event?.merge_group?.head_sha;
    mergeBase = false;
  } else {
    return { rust: true, reason: `${eventName || "unknown event"}: the backend always runs` };
  }
  if (!SHA.test(from ?? "") || !SHA.test(to ?? "")) return { rust: true, reason: `${eventName}: no base or head sha in the event` };
  try {
    return classify(changed(from, to, mergeBase));
  } catch (e) {
    return { rust: true, reason: `${eventName}: could not list the changed paths (${String(e?.message ?? e).split("\n")[0]})` };
  }
}

/** Paths that differ between two commits, from git in `cwd`. */
export function gitChanged(cwd) {
  return (from, to, mergeBase) => {
    // --no-renames lists both sides of a rename. -z keeps odd names unquoted.
    const out = execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", mergeBase ? `${from}...${to}` : `${from}..${to}`], {
      cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
    });
    return out.split("\0").filter(Boolean);
  };
}

function main() {
  const eventName = process.env.GITHUB_EVENT_NAME ?? "";
  let event = {};
  try {
    event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH ?? "", "utf8"));
  } catch {
    event = null;
  }
  const result = event ? decide(eventName, event, gitChanged(process.cwd())) : { rust: true, reason: "no event payload" };
  process.stderr.write(`backend ${result.rust ? "runs" : "skipped"}: ${result.reason}\n`);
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
