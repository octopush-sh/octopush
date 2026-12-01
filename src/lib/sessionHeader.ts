//! The session header: the slim line at the top of an agent session's pane
//! that says which agent runs there, its version, its model and the
//! worktree. Every value comes from something Octopush already knows; a value
//! it doesn't know is left out, never guessed. Pure, for the tests.

import { agentCliForCommand } from "./sessionRole";

/** The agent CLIs `sessionRole` recognises, by the name each goes by. */
export const AGENT_NAMES: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  aider: "Aider",
  gemini: "Gemini CLI",
  opencode: "opencode",
  "cursor-agent": "Cursor Agent",
};

export interface SessionHeaderFacts {
  /** The agent CLI's key (`claude`, `codex`, …). */
  cli: string;
  /** Its name, as the product calls itself. */
  name: string;
  /** `x.y.z`, only when it is the version of the binary the session runs. */
  version: string | null;
  /** The model, only when Octopush has read it for this session. */
  model: string | null;
  /** The worktree, with the home folder as `~`. */
  path: string;
  /** The worktree in full, for the tooltip. */
  fullPath: string;
}

/** What is known about one agent session, from wherever Octopush learned it. */
export interface SessionHeaderInput {
  /** The session is busy: something other than its shell holds the PTY. */
  busy: boolean;
  /** The daemon's argv summary of what holds it (`claude`, `npx codex`). */
  command: string | null;
  workspacePath: string;
  /** The installed CLI's version, by CLI key, as Octopush's own probe found
   *  it (`claude --version`, the connect panel's detection). */
  installedVersions: Partial<Record<string, string | null>>;
  /** The model of the session's last prompt (Claude Code's session usage). */
  model: string | null;
}

/** `/Users/me/x` as `~/x`, the way a shell prompt shows it. */
export function shortPath(path: string): string {
  const m = /^\/Users\/[^/]+(\/.*)?$/.exec(path);
  return m ? `~${m[1] ?? ""}` : path;
}

/**
 * Whether the installed version describes what this session runs: only when
 * the agent is the command itself, by its bare name, as the probe ran it. A
 * runner that fetches its own copy (`npx codex`, `bunx …`) may run another
 * version, so it gets none.
 */
export function versionApplies(command: string | null, cli: string): boolean {
  const first = command?.trim().split(/\s+/)[0];
  if (!first) return false;
  const bin = (first.split("/").pop() ?? first).toLowerCase().replace(/\.(exe|cmd|bat)$/, "");
  return bin === cli;
}

/**
 * The header's facts, or null when the pane runs no agent CLI right now (a
 * plain shell, a dev server, an agent that has exited): those panes get no
 * header. Never fills a gap: an unknown version or model is null.
 */
export function sessionHeaderFacts(input: SessionHeaderInput): SessionHeaderFacts | null {
  if (!input.busy) return null;
  const cli = agentCliForCommand(input.command);
  if (!cli) return null;
  const installed = input.installedVersions[cli];
  const version = installed && versionApplies(input.command, cli) ? installed : null;
  const model = input.model && input.model.trim() ? input.model.trim() : null;
  return {
    cli,
    name: AGENT_NAMES[cli] ?? cli,
    version,
    model,
    path: shortPath(input.workspacePath),
    fullPath: input.workspacePath,
  };
}

/** The header's height in CSS pixels (styles.css `--session-header-h`). */
export const SESSION_HEADER_PX = 30;

/** The fewest rows a terminal keeps under the header: a classic 24-row
 *  screen, the height agent CLIs lay their UI out for. */
export const SESSION_HEADER_MIN_ROWS = 24;

/**
 * Whether the header fits: the pane keeps at least `SESSION_HEADER_MIN_ROWS`
 * rows beneath it. Decided on the pane's own height, which the header doesn't
 * change, so showing or folding it can never flip the answer back.
 */
export function sessionHeaderFits(paneHeight: number, rowHeight: number, padY = 0): boolean {
  if (!(paneHeight > 0) || !(rowHeight > 0)) return false;
  return paneHeight - SESSION_HEADER_PX - 2 * padY >= SESSION_HEADER_MIN_ROWS * rowHeight;
}
