#!/usr/bin/env node
// Run one headless Claude Code agent for a nightly workflow (docs/ROUTINES.md).
//
//   agent.mjs <builder|reviewer|ideas|social> <prompt-file>
//
// The agent gets NO GitHub credential and only the tools its role needs:
//   - its environment is rebuilt from scratch: PATH, HOME, a scratch TMPDIR and
//     the Claude subscription token (CLAUDE_CODE_OAUTH_TOKEN) — nothing else;
//   - `--permission-mode dontAsk` denies every tool call that isn't allowed
//     below; reads of /proc, /sys, /etc, the runner's home and .git/config are
//     denied on top, so the token can't be read back from the process table;
//   - the builder runs checks only through `octo-check` (agent-check.sh installed
//     root-owned outside the checkout), which runs them as a separate
//     unprivileged user with an empty environment;
//   - no settings files (so no hooks or permission rules from the repo) and no
//     MCP servers are loaded (--setting-sources "", --strict-mcp-config); not
//     --bare, which would refuse the subscription token. CLAUDE.md still loads.
// Whatever the agent produces is files under .agent-out/; fixed workflow steps
// validate them, scan them for the token and do the GitHub writes. Those steps
// run copies of these scripts taken before the agent started, and the
// checkout's .git is moved out of the agent's reach first (no planted hooks or
// config can run where the GitHub token is).
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, openSync, closeSync } from "node:fs";
import { join } from "node:path";

export const OUT_DIR = ".agent-out";

/**
 * Tools per role. `tools` is the whole tool set; `allow(cwd)` pre-approves
 * calls — file tools only inside the working directory (an allow-list: with
 * `dontAsk`, a path not listed here is denied, e.g. the runner's action code or
 * tool cache, which run later with a token).
 */
const inside = (cwd) => `/${cwd}/**`; // "//abs/path/**" — an absolute path rule
// Claude Code matches file permissions with two rule kinds: Read(...) covers
// Read/Grep/Glob, Edit(...) covers every tool that writes files (Edit, Write).
// A Write(...) rule matches nothing.
const readHere = (cwd) => [`Read(${inside(cwd)})`];
export const ROLES = {
  builder: {
    model: "claude-opus-5-5",
    tools: ["Read", "Glob", "Grep", "Edit", "Write", "Bash"],
    allow: (cwd) => [...readHere(cwd), `Edit(${inside(cwd)})`, "Bash(octo-check:*)"],
  },
  reviewer: {
    model: "claude-opus-5-5",
    tools: ["Read", "Glob", "Grep", "Write"],
    allow: (cwd) => [...readHere(cwd), `Edit(/${cwd}/${OUT_DIR}/**)`],
  },
  ideas: {
    model: "claude-opus-5-5",
    tools: ["Read", "Glob", "Grep", "Write", "WebSearch", "WebFetch"],
    allow: (cwd) => [...readHere(cwd), `Edit(/${cwd}/${OUT_DIR}/**)`, "WebSearch", "WebFetch"],
  },
  // The community routines (social.yml): research only, like ideas — the web,
  // the checkout read-only, and one output file. No Bash, no GitHub.
  social: {
    model: "claude-opus-5-5",
    tools: ["Read", "Glob", "Grep", "Write", "WebSearch", "WebFetch"],
    allow: (cwd) => [...readHere(cwd), `Edit(/${cwd}/${OUT_DIR}/**)`, "WebSearch", "WebFetch"],
  },
};

/**
 * Paths no agent may read or write, whatever its role: the process table (the
 * token is in claude's own environment), system config, credential files in
 * the home directory (the repo itself lives under it on GitHub runners, so the
 * home as a whole stays readable), the runner's temp dir and git config.
 */
export function denyRules(runnerTemp = process.env.RUNNER_TEMP, extra = []) {
  const paths = [
    "//proc/**", "//sys/**", "//etc/**", "//root/**",
    "~/.claude/**", "~/.claude.json", "~/.config/**", "~/.ssh/**", "~/.gitconfig", "~/.git-credentials",
    "~/.npmrc", "~/.docker/**", "~/.aws/**",
    ...(runnerTemp ? [`/${runnerTemp}/**`] : []),
    "./.git/config", "./.git/**/config",
    ...extra.map((d) => `./${d}/**`),
  ];
  return paths.flatMap((p) => [`Read(${p})`, `Edit(${p})`]);
}

/**
 * Extra directories of the checkout no file tool may read or write
 * (OCTOPUSH_AGENT_DENY, colon-separated, relative; pure). epiku-build.yml sets
 * `data`: the real project plans, which the checks need on disk (the code
 * imports them) but the agent has no reason to open.
 */
export function extraDeny(value = process.env.OCTOPUSH_AGENT_DENY) {
  const dirs = String(value ?? "").split(":").filter(Boolean);
  for (const d of dirs) if (!/^[A-Za-z0-9_][A-Za-z0-9._-]*(\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/.test(d)) throw new Error("OCTOPUSH_AGENT_DENY takes plain relative directories");
  return dirs;
}

/**
 * The claude CLI arguments for a role (pure, tested). The prompt is not one of
 * them: it goes in on stdin. A prompt carrying a large diff and a long PR
 * thread passes Linux's 128 KiB limit on a single argument (E2BIG), and the
 * agent then never starts.
 */
export function claudeArgs(role, runnerTemp = process.env.RUNNER_TEMP, cwd = process.cwd(), deny = extraDeny()) {
  const r = ROLES[role];
  if (!r) throw new Error(`unknown role "${role}" (${Object.keys(ROLES).join(" | ")})`);
  const settings = { permissions: { allow: r.allow(cwd), deny: denyRules(runnerTemp, deny) } };
  return [
    "-p",
    "--model", process.env.OCTOPUSH_AGENT_MODEL || r.model,
    "--tools", r.tools.join(","),
    "--permission-mode", "dontAsk",
    "--settings", JSON.stringify(settings),
    "--setting-sources", "",
    "--strict-mcp-config",
    "--no-session-persistence",
    "--output-format", "json", // one result object; its permission_denials are summarised
  ];
}

/**
 * A safe summary of the tool calls Claude denied: tool names and counts only
 * (pure, tested). Never a path, pattern or command — those are chosen by the
 * agent and the Actions log is public. The tool name is the model's choice too
 * (it can ask for a tool that doesn't exist, named as it likes), and the result
 * subtype comes out of its run: both are printed only when they are one of the
 * fixed names below.
 */
const KNOWN_TOOLS = new Set(["Read", "Glob", "Grep", "Edit", "Write", "MultiEdit", "NotebookEdit", "Bash", "WebSearch", "WebFetch", "Task", "TodoWrite"]);
const KNOWN_SUBTYPES = new Set(["error_max_turns", "error_during_execution", "error_max_budget_usd", "error"]);
export function denialSummary(resultJson) {
  let r;
  try { r = JSON.parse(resultJson); } catch { return ["(no result object — the agent didn't finish normally)"]; }
  const counts = new Map();
  for (const d of r.permission_denials ?? []) {
    const name = KNOWN_TOOLS.has(d.tool_name) ? d.tool_name : "(other tool)";
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const lines = [...counts].map(([name, n]) => `denied: ${name} ×${n}`);
  if (r.is_error || r.subtype && r.subtype !== "success") lines.push(`result: ${KNOWN_SUBTYPES.has(r.subtype) ? r.subtype : "error"}${Number.isInteger(r.api_error_status) ? ` (API ${r.api_error_status})` : ""}`);
  return lines;
}

/**
 * What to say when the subscription's usage limit ended the run, or null (pure,
 * tested on recorded results: agent-results.fixtures.json). Only the CLI's own
 * field says so: a crash, a missing file, an overloaded API or a passing 429
 * doesn't carry it, and stays a failure.
 */
export function usageLimit(resultJson) {
  let r;
  try { r = JSON.parse(resultJson); } catch { return null; }
  if (r?.is_error !== true || r.api_error !== "usage_limit_reached") return null;
  const resets = / · (resets [A-Za-z0-9:,+/_() -]{1,40})$/.exec(r.result)?.[1];
  return `Claude's usage limit is used up${resets ? `, ${resets}` : ""}: this run stops here and parks nothing`;
}
/**
 * The mark such a run leaves for the job's later steps (publish-build.mjs, the
 * review loops), in the runner's temp dir: new for every job, and closed to the
 * agent. "" outside a runner.
 */
export const usageLimitFile = (env = process.env) => (env.RUNNER_TEMP ? join(env.RUNNER_TEMP, "usage-limit") : "");

/**
 * How a run ended, as a code (pure, tested): what a review with no verdict
 * says on the PR (automerge.mjs REVIEW_FAILURES). Never a word of the transcript.
 */
export function runEnd(resultJson) {
  let r;
  try { r = JSON.parse(resultJson); } catch { return "no-result"; }
  if (r?.is_error && Number.isInteger(r.api_error_status) && r.api_error_status >= 100 && r.api_error_status <= 599) return `api-${r.api_error_status}`;
  if (r?.subtype === "error_max_turns") return "max-turns";
  return r?.is_error || r?.subtype !== "success" ? "error" : "finished";
}

/** The agent's whole environment (pure, tested). */
export function agentEnv(env = process.env) {
  if (!env.CLAUDE_CODE_OAUTH_TOKEN) throw new Error("CLAUDE_CODE_OAUTH_TOKEN is not set");
  const tmp = "/tmp/octopush-agent-tmp";
  return {
    PATH: env.PATH,
    HOME: env.HOME,
    TMPDIR: tmp,
    LANG: "C.UTF-8",
    CI: "true",
    CLAUDE_CODE_OAUTH_TOKEN: env.CLAUDE_CODE_OAUTH_TOKEN,
  };
}

/**
 * One run of `role`'s agent in the current directory. Returns its exit status,
 * whether the usage limit ended it, and how it ended (runEnd).
 */
export function runAgent(role, promptFile) {
  const env = agentEnv();
  mkdirSync(env.TMPDIR, { recursive: true, mode: 0o700 });
  mkdirSync(OUT_DIR, { recursive: true });
  // The agent's transcript goes to a runner-only file, never to the public
  // Actions log (GitHub masks only the exact secret, not an encoded copy).
  const logFile = join(process.env.RUNNER_TEMP || env.TMPDIR, `agent-${role}-${process.pid}.log`);
  const fd = openSync(logFile, "w", 0o600);
  const r = spawnSync("claude", claudeArgs(role), {
    input: readFileSync(promptFile, "utf8"),
    stdio: ["pipe", fd, fd],
    env,
    maxBuffer: 64 * 1024 * 1024,
  });
  closeSync(fd);
  if (r.error) { console.error(`agent: ${r.error.message}`); return { status: 2, limited: false, end: "no-start" }; }
  console.log(`agent ${role} exited ${r.status} (transcript kept on the runner, not printed)`);
  const log = readFileSync(logFile, "utf8");
  for (const line of denialSummary(log)) console.log(`  ${line}`);
  const limit = usageLimit(log);
  if (limit) {
    if (usageLimitFile()) writeFileSync(usageLimitFile(), "");
    console.log(`::warning title=Claude usage limit::${limit}`);
  }
  return { status: r.status ?? 2, limited: !!limit, end: runEnd(log) };
}

function main() {
  const [role, promptFile] = process.argv.slice(2);
  if (!role || !promptFile) { console.error(`usage: agent.mjs <${Object.keys(ROLES).join("|")}> <prompt-file>`); return 64; }
  return runAgent(role, promptFile).status;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(main());
