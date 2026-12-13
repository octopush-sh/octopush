import type { RepoHooksNotice } from "./ipc";

/** The launcher's line naming what the repo's own Claude Code config runs,
 *  e.g. "This repo's own Claude Code config runs 2 hooks and 1 MCP server." */
export function repoHooksLine(notice: RepoHooksNotice, sandboxed: boolean): string {
  const list = runsList(notice);
  if (!list) {
    return `Some of this repo's own Claude Code files won't load in Claude CLI stages.`;
  }
  return `This repo's own Claude Code config runs ${list}${sandboxed ? ", and it runs inside the sandbox" : ""}.`;
}

/** "2 hooks and 1 MCP server", or "" when it runs nothing. */
function runsList(notice: RepoHooksNotice): string {
  const hooks = notice.hooks.filter((h) => h.kind !== "status_line").length;
  const status = notice.hooks.length - hooks;
  const shells = notice.skillShells.length;
  const parts = [
    hooks > 0 ? `${hooks} ${hooks === 1 ? "hook" : "hooks"}` : "",
    status > 0 ? "a status line" : "",
    notice.servers.length > 0 ? `${notice.servers.length} MCP ${notice.servers.length === 1 ? "server" : "servers"}` : "",
    shells > 0 ? `${shells} skill shell ${shells === 1 ? "command" : "commands"}` : "",
  ].filter(Boolean);
  if (parts.length === 0) return "";
  return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0];
}

/** Where the notice stands with "Run with these" (#1596): `none` when it runs
 *  nothing to approve (only files that won't load). */
export type RepoHooksApproval = "none" | "pending" | "approved" | "changed";

export function repoHooksApproval(notice: RepoHooksNotice): RepoHooksApproval {
  if (!runsList(notice)) return "none";
  if (notice.acknowledged) return "approved";
  return notice.changedSinceAck ? "changed" : "pending";
}

/** The one mute line of an approved notice: "Runs 2 hooks and 1 MCP server you approved". */
export function repoHooksApprovedLine(notice: RepoHooksNotice): string {
  return `Runs ${runsList(notice)} you approved`;
}

export const REPO_HOOKS_CHANGED_LINE = "This repo's hooks changed since you approved them.";

/** A Routine's `lastOutcome` when its fire skipped on repo hooks nobody
 *  approved (#1620; `routines::HOOKS_CHANGED_LABEL` and
 *  `HOOKS_NOT_APPROVED_LABEL` in Rust). */
const HOOKS_SKIP_OUTCOMES = ["repo hooks changed since approved", "repo hooks not approved"];

export function skippedOnRepoHooks(lastOutcome: string | null | undefined): boolean {
  return !!lastOutcome && HOOKS_SKIP_OUTCOMES.includes(lastOutcome);
}

/** The line of a Routine whose last fire skipped on them: why, by approval. */
export function repoHooksSkippedLine(notice: RepoHooksNotice): string {
  return repoHooksApproval(notice) === "changed"
    ? "Skipped: this repo's hooks changed since you approved them."
    : "Skipped: this repo's hooks aren't approved yet.";
}
/** A Routine whose repo hooks can't be read from git before its fire (#1620):
 *  the line, and its tooltip. */
export const REPO_HOOKS_UNREADABLE_LINE = "Can't preview this repo's hooks. Each fire checks them in its checkout first.";
export const REPO_HOOKS_UNREADABLE_TITLE =
  "Octopush can't read this Routine's repo hooks from git before it fires: a link, two names told apart only by letter case, or a repository with no commit yet. Each fire reads them in the checkout it runs in and skips if they run anything you haven't approved.";

export const RUN_WITH_THESE = "Run with these";
export const RUN_WITH_THESE_TITLE =
  "Approve this version of the repo's hooks and MCP servers for this project. If they change, Octopush asks again.";

/** One row per entry, mono: "PreToolUse Bash · ./scripts/guard.sh",
 *  "Runs as the skill loads · /deploy · git status --short" (a fenced
 *  block's lines joined by "; "). */
export function repoHooksItems(notice: RepoHooksNotice): string[] {
  return [
    ...notice.hooks.map((h) => `${h.event}${h.matcher ? ` ${h.matcher}` : ""} · ${h.runs}`),
    ...notice.servers.map((s) => `MCP ${s.name} · ${s.runs}`),
    ...notice.skillShells.map((s) => `Runs as the skill loads · /${s.skill} · ${s.command.split("\n").join("; ")}`),
  ];
}

/** The heading over the files Claude Code won't load (`notice.wontLoad`),
 *  each listed by its path under it. */
export const WONT_LOAD_LINE =
  "Won't load in Claude CLI stages: frontmatter over 64 KB, which Claude Code 2.1.340 and newer skip. Talk still loads the skills and agents among them.";

/** The launcher's opt-in and the line under it. */
export const SKILL_SHELL_OFF_LABEL = "Don't run skill shell commands in crews";
export const SKILL_SHELL_OFF_NOTE =
  "Every Claude Code stage of this project's crews and Routines loads skills and commands without running their shell commands. This covers your own and plugin skills in those stages too.";
