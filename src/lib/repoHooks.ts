import type { HooksOff, RepoCut, RepoHooksNotice } from "./ipc";

/** The launcher's line naming what the repo's own Claude Code config runs,
 *  e.g. "This repo's own Claude Code config runs 2 hooks and 1 MCP server.";
 *  "" when all there is to say is `repoHooksIncompleteLine`. */
export function repoHooksLine(notice: RepoHooksNotice, sandboxed: boolean): string {
  const does = doesPhrase(notice);
  if (!does) {
    return notice.wontLoad.length > 0 ? `Some of this repo's own Claude Code files won't load in Claude CLI stages.` : "";
  }
  return `This repo's own Claude Code config ${does}${sandboxed ? ", and it runs inside the sandbox" : ""}.`;
}

/** The command settings of a notice (#1620; none from an older reader). */
function commandSettings(notice: RepoHooksNotice): NonNullable<RepoHooksNotice["commandSettings"]> {
  return notice.commandSettings ?? [];
}

/** The hooks and skill shell commands that run: none of those the user's own
 *  Claude Code settings turn off (#1822). */
function runningHooks(notice: RepoHooksNotice): RepoHooksNotice["hooks"] {
  return notice.hooksOff ? [] : notice.hooks;
}

function runningShells(notice: RepoHooksNotice): RepoHooksNotice["skillShells"] {
  return notice.skillShellsOff ? [] : notice.skillShells;
}

/** "2 hooks and 1 MCP server", or "" when it runs nothing. */
function runsList(notice: RepoHooksNotice): string {
  const running = runningHooks(notice);
  const hooks = running.filter((h) => h.kind !== "status_line").length;
  const status = running.length - hooks;
  const shells = runningShells(notice).length;
  const helpers = commandSettings(notice).filter((s) => s.key !== "env").length;
  const parts = [
    hooks > 0 ? `${hooks} ${hooks === 1 ? "hook" : "hooks"}` : "",
    status > 0 ? "a status line" : "",
    notice.servers.length > 0 ? `${notice.servers.length} MCP ${notice.servers.length === 1 ? "server" : "servers"}` : "",
    shells > 0 ? `${shells} skill shell ${shells === 1 ? "command" : "commands"}` : "",
    helpers > 0 ? `${helpers} helper ${helpers === 1 ? "command" : "commands"}` : "",
  ].filter(Boolean);
  if (parts.length === 0) return "";
  return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0];
}

/** "runs 2 hooks", "runs 1 hook, and sets environment variables", "sets
 *  environment variables", or "" when it does neither. */
function readPhrase(notice: RepoHooksNotice): string {
  const list = runsList(notice);
  const env = commandSettings(notice).some((s) => s.key === "env");
  return [list ? `runs ${list}` : "", env ? "sets environment variables" : ""].filter(Boolean).join(", and ");
}

/** "may load 1 file or folder Octopush didn't read", or "". */
function unreadPhrase(notice: RepoHooksNotice): string {
  const n = notice.unread?.length ?? 0;
  return n > 0 ? `may load ${n} ${n === 1 ? "file or folder" : "files or folders"} Octopush didn't read` : "";
}

/** Both, or "" when there is nothing to approve. */
function doesPhrase(notice: RepoHooksNotice): string {
  return [readPhrase(notice), unreadPhrase(notice)].filter(Boolean).join(", and ");
}

/** Where the notice stands with "Run with these" (#1596): `none` when it runs
 *  nothing to approve (only files that won't load). */
export type RepoHooksApproval = "none" | "pending" | "approved" | "changed";

export function repoHooksApproval(notice: RepoHooksNotice): RepoHooksApproval {
  if (!doesPhrase(notice)) return "none";
  if (notice.acknowledged) return "approved";
  return notice.changedSinceAck ? "changed" : "pending";
}

/** The one mute line of an approved notice: "Runs 2 hooks and 1 MCP server
 *  you approved", then what it may load that wasn't read. */
export function repoHooksApprovedLine(notice: RepoHooksNotice): string {
  const read = readPhrase(notice);
  const line = [read ? `${read} you approved` : "", unreadPhrase(notice)].filter(Boolean).join(", and ");
  return `${line.charAt(0).toUpperCase()}${line.slice(1)}`;
}

/** What the launcher says, approved or not, when Octopush stopped before it
 *  had read all of the config (`notice.incomplete`), or "". */
export function repoHooksIncompleteLine(notice: RepoHooksNotice): string {
  return notice.incomplete
    ? `Octopush couldn't read all of this repo's own Claude Code files: ${notice.incomplete}. Claude Code may load the rest.`
    : "";
}

export const REPO_HOOKS_CHANGED_LINE = "This repo's hooks changed since you approved them.";

/** A Routine's `lastOutcome` when its fire skipped on repo hooks nobody
 *  approved (#1620; `routines::HOOKS_CHANGED_LABEL` and
 *  `HOOKS_NOT_APPROVED_LABEL` in Rust). */
const HOOKS_SKIP_OUTCOMES = ["repo hooks changed since approved", "repo hooks not approved"];

/** What a skip adds when its fresh workspace was kept
 *  (`routines::WORKSPACE_KEPT_NOTE` in Rust): not part of the reason. */
export const WORKSPACE_KEPT_NOTE = " · workspace kept: it has a run";

export function skippedOnRepoHooks(lastOutcome: string | null | undefined): boolean {
  return !!lastOutcome && HOOKS_SKIP_OUTCOMES.includes(lastOutcome.replace(WORKSPACE_KEPT_NOTE, ""));
}

/** The line of a Routine whose last fire skipped on them: why, by approval. */
export function repoHooksSkippedLine(notice: RepoHooksNotice): string {
  return repoHooksApproval(notice) === "changed"
    ? "Skipped: this repo's hooks changed since you approved them."
    : "Skipped: this repo's hooks aren't approved yet.";
}
/** A Routine whose repo hooks can't be read in full before its fire (#1620):
 *  the line, and its tooltip. */
export const REPO_HOOKS_UNREADABLE_LINE = "Can't preview this repo's hooks. Each fire checks them in its checkout first.";
export const REPO_HOOKS_UNREADABLE_TITLE =
  "Octopush can't read this Routine's repo hooks in full before it fires: a file over 1 MB, not UTF-8 or not valid JSON, a setting it doesn't know that may run a command, a link that leaves the repository or can't be followed, a linked skill, command or agent with hooks or MCP servers in its frontmatter, more skills, shell commands, folders or files than it reads, links that take too long to follow, a file name that isn't UTF-8, two names told apart only by letter case, or a repository with no commit yet. Each fire reads them in the checkout it runs in, and skips if it can't read them or they run anything you haven't approved.";

/** A Routine's `lastOutcome` when its fire skipped on repo hooks it couldn't
 *  read (#1620; `routines::HOOKS_UNREADABLE_PREFIX` in Rust), then why. */
const HOOKS_UNREADABLE_PREFIX = "repo hooks unreadable: ";

/** Why the Routine's last fire couldn't read its repo hooks, or null. */
export function repoHooksUnreadableReason(lastOutcome: string | null | undefined): string | null {
  if (!lastOutcome?.startsWith(HOOKS_UNREADABLE_PREFIX)) return null;
  return lastOutcome.slice(HOOKS_UNREADABLE_PREFIX.length).replace(WORKSPACE_KEPT_NOTE, "");
}

/** The row line of such a Routine: nothing to approve until the file is fixed. */
export function repoHooksUnreadableLine(reason: string): string {
  return `Can't read this repo's hooks: ${reason}. Fix the file to run this Routine.`;
}

export const RUN_WITH_THESE = "Run with these";
export const RUN_WITH_THESE_TITLE =
  "Approve this version of the repo's hooks and MCP servers for this project. If they change, Octopush asks again.";

/** "Run with these"'s tooltip for `notice`: what Octopush didn't read, it
 *  can't watch for a change either, and what is off isn't approved. */
export function runWithTheseTitle(notice: RepoHooksNotice): string {
  return [
    RUN_WITH_THESE_TITLE,
    notice.unread?.length || notice.incomplete ? "It can't tell when something it didn't read changes." : "",
    repoHooksCutLine(notice) ? "It covers the whole of each command, the part too long to show here included." : "",
    notice.hooksOff || notice.skillShellsOff ? "What your Claude Code settings turn off isn't part of it: Octopush asks if that comes back on." : "",
  ].filter(Boolean).join(" ");
}

/** The hash "Run with these" approves: what the notice says runs, and
 *  nothing it says is off (#1822). */
export function repoHooksApproves(notice: RepoHooksNotice): string {
  return notice.approves ?? notice.hash;
}

/** What each command setting does, in plain words (`repo_hooks::COMMAND_SETTINGS`). */
const COMMAND_SETTING_WORDS: Record<string, string> = {
  apiKeyHelper: "Gets the API key with",
  awsAuthRefresh: "Refreshes the AWS sign-in with",
  awsCredentialExport: "Exports AWS credentials with",
  gcpAuthRefresh: "Refreshes the Google Cloud sign-in with",
  otelHeadersHelper: "Gets the telemetry headers with",
  proxyAuthHelper: "Gets the proxy sign-in with",
  env: "Sets environment variables",
};

/** An entry's row: on one line, and as it is written, which the opened row
 *  shows. */
export interface RepoHooksRow {
  line: string;
  whole: string;
  /** It is a field of the MCP server above it. */
  field?: boolean;
}

/** One row per entry, mono:
 *  "PreToolUse Bash · ./scripts/guard.sh",
 *  "Runs as the skill loads · /deploy · git status --short" (a skill linked
 *  inside the repo adds "· read from .agents/skills/deploy/SKILL.md" before
 *  the command, #1899),
 *  "Gets the API key with · ./key.sh", "Claude Code may load
 *  .claude/skills/deploy, which Octopush didn't read: it is a link that
 *  leads outside this worktree". Under an MCP server, a row for each other
 *  field of its entry: "env.NODE_OPTIONS · --max-old-space-size=4096",
 *  "headersHelper · ./scripts/headers.sh" (#2092). One too long to send whole
 *  ends by saying how much is missing, and in which file it is (#1922). */
export function repoHooksRows(notice: RepoHooksNotice): RepoHooksRow[] {
  return [
    ...runningHooks(notice).map(hookItem).map(row),
    ...notice.servers.flatMap(serverRows),
    ...runningShells(notice).map(shellItem).map(row),
    ...commandSettings(notice).map((s) => row(`${COMMAND_SETTING_WORDS[s.key] ?? s.key} · ${s.runs}${cutNote(s)}`)),
    ...(notice.unread ?? []).map((u) => row(`Claude Code may load ${u.path}, which Octopush didn't read: it ${u.why}${u.missing ? `, so ${u.missing} aren't listed here` : ""}`)),
  ];
}

/** `repoHooksRows`, each on its one line, a server's fields indented. */
export function repoHooksItems(notice: RepoHooksNotice): string[] {
  return repoHooksRows(notice).map((r) => (r.field ? `  ${r.line}` : r.line));
}

function serverRows(s: RepoHooksNotice["servers"][number]): RepoHooksRow[] {
  return [
    row(`MCP ${s.name} · ${s.runs}${cutNote(s)}`),
    ...(s.fields ?? []).map((f) => ({ ...row(`${f.name} · ${f.value}${cutNote(f)}`), field: true })),
  ];
}

function hookItem(h: RepoHooksNotice["hooks"][number]): string {
  return `${h.event}${h.matcher ? ` ${h.matcher}` : ""} · ${h.runs}${cutNote(h)}`;
}

function shellItem(s: RepoHooksNotice["skillShells"][number]): string {
  return `Runs as the skill loads · /${s.skill}${s.from ? ` · read from ${s.from}` : ""} · ${s.command}${cutNote(s)}`;
}

function cutNote({ cut }: { cut?: RepoCut }): string {
  return cut ? `… (${cut.more} more ${cut.more === 1 ? "character" : "characters"} in ${cut.file})` : "";
}

/** `whole` as a row. Its line breaks (a fenced block's; a name's come written
 *  out from Rust) become "; ", and blank lines go, so nothing after them is
 *  pushed out of the line. */
function row(whole: string): RepoHooksRow {
  const lines = whole.split("\n");
  return { whole, line: lines.length > 1 ? lines.filter((l) => l.trim()).join("; ") : whole };
}

/** What the notice says, on an amber line of its own, when some of what runs
 *  is too long to show whole (#1922), or "": the files to read before
 *  approving, since "Run with these" covers all of it. */
export function repoHooksCutLine(notice: RepoHooksNotice): string {
  const servers = notice.servers.flatMap((s) => [s, ...(s.fields ?? [])]);
  const running = [...runningHooks(notice), ...servers, ...runningShells(notice), ...commandSettings(notice)];
  const files = [...new Set(running.flatMap((r) => (r.cut ? [r.cut.file] : [])))];
  if (files.length === 0) return "";
  const named = files.length > 3 ? [...files.slice(0, 2), `${files.length - 2} more files, each named in its row`] : files;
  const list = named.length > 1 ? `${named.slice(0, -1).join(", ")} and ${named[named.length - 1]}` : named[0];
  return notice.acknowledged
    ? `Too long to show whole here: the rest is in ${list}. You approved all of it.`
    : `Too long to show whole here: read the rest in ${list} before you approve. Run with these covers all of it.`;
}

/** What a run begun on `notice` keeps off (`ipc.startRun`), so the launcher's
 *  "won't run in this crew" holds to its end; undefined when nothing is. */
export function repoHooksKeptOff(notice: RepoHooksNotice | null): HooksOff | undefined {
  return notice?.hooksOff || notice?.skillShellsOff
    ? { hooks: !!notice.hooksOff, skillShells: !!notice.skillShellsOff }
    : undefined;
}

/** The launcher's line over what the user's own Claude Code settings turn off
 *  (#1822): "Off by your Claude Code settings: these hooks won't run in this
 *  crew.", or "" when they turn nothing of this repo's off. Only for a run
 *  that keeps them off itself (`repoHooksKeptOff`). */
export function repoHooksOffLine(notice: RepoHooksNotice): string {
  const hooks = notice.hooksOff && notice.hooks.length > 0;
  const shells = notice.skillShellsOff && notice.skillShells.length > 0;
  const what = hooks && shells ? "hooks and skill shell commands" : hooks ? "hooks" : shells ? "skill shell commands" : "";
  return what ? `Off by your Claude Code settings: these ${what} won't run in this crew.` : "";
}

/** That line's tooltip: the switches that are on, and the file they are in. */
export function repoHooksOffTitle(notice: RepoHooksNotice): string {
  const keys = [notice.hooksOff ? "disableAllHooks" : "", notice.skillShellsOff ? "disableSkillShellExecution" : ""].filter(Boolean);
  return `Your own Claude Code settings (${keys.join(" and ")} in ${notice.offIn ?? "your settings.json"}) turn these off, and from Claude Code 2.1.353 they win over the repo's settings. A run you begin keeps them off to its end, even if you turn them back on meanwhile.`;
}

/** The heading over the same rows beside "Run with these" outside a crew (a
 *  Routine's row, Readiness): they aren't part of what it approves. */
export const REPO_HOOKS_OFF_ROWS_LINE = "Off by your Claude Code settings, so not part of this approval:";

/** The rows of what the user's own settings turn off, as `repoHooksRows`
 *  writes them. */
export function repoHooksOffRows(notice: RepoHooksNotice): RepoHooksRow[] {
  return [
    ...(notice.hooksOff ? notice.hooks.map(hookItem) : []),
    ...(notice.skillShellsOff ? notice.skillShells.map(shellItem) : []),
  ].map(row);
}

/** `repoHooksOffRows`, each on its one line. */
export function repoHooksOffItems(notice: RepoHooksNotice): string[] {
  return repoHooksOffRows(notice).map((r) => r.line);
}

/** The heading over the files Claude Code won't load (`notice.wontLoad`),
 *  each listed by its path under it. */
export const WONT_LOAD_LINE =
  "Won't load in Claude CLI stages: frontmatter over 64 KB, which Claude Code 2.1.340 and newer skip. Talk still loads the skills and agents among them.";

/** The launcher's opt-in and the line under it. */
export const SKILL_SHELL_OFF_LABEL = "Don't run skill shell commands in crews";
export const SKILL_SHELL_OFF_NOTE =
  "Every Claude Code stage of this project's crews and Routines loads skills and commands without running their shell commands. This covers your own and plugin skills in those stages too.";
