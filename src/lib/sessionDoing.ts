// What a Run session is doing, in one mono phrase — the session tab's title,
// the instant label and a split pane's label say it with the same words — and
// the colour of the status dot its tab carries.

import { ROLE_WORD } from "./sessionRole";
import { describeSetup, type SetupRun } from "./setupRun";
import { claudeWaitingCopy, STOPPED_BY_YOU, type ClaudeWaitReason } from "./claudeWaiting";
import type { TerminalState } from "../stores/terminalsStore";

type Session = Pick<TerminalState, "role" | "busy" | "command" | "failed" | "starting" | "running" | "exited">;

/** How the phrase should read: `live` for a running command, `failed` for a
 *  session that didn't start, `quiet` for everything at rest. */
export type DoingTone = "live" | "failed" | "quiet";

export interface SessionDoing {
  text: string;
  tone: DoingTone;
}

/**
 * The phrase and its tone. In order: a session that didn't start says so; one
 * whose shell hasn't drawn yet is starting; one whose shell exited says so;
 * Claude Code blocked on the user (a prompt, or a turn stopped on an API
 * error) comes before what it runs, then a turn the user stopped ("stopped
 * by you", `stopped`), which no longer reads as running; a setup run
 * speaks for its session until it succeeds; a busy session reports its
 * command — "running" when the platform couldn't resolve one, never the role
 * phrase, which would read "shell at the prompt" while a build runs;
 * otherwise the (sticky) role phrase.
 *
 * "Exited" is the store's `exited` (set by `markRunning` when a PTY that ran
 * stops, kept across a workspace reload, cleared by a spawn) while the
 * session isn't running: a session loaded from the database before its shell
 * spawned never ran, and must not read as ended.
 */
export function sessionDoing(
  session: Session,
  {
    wait,
    setup,
    stopped = false,
  }: { wait?: ClaudeWaitReason | null; setup?: SetupRun | null; stopped?: boolean } = {},
): SessionDoing {
  if (session.failed) return { text: "didn't start", tone: "failed" };
  if (session.starting) return { text: "starting", tone: "quiet" };
  if (!session.running && session.exited) return { text: "exited", tone: "quiet" };
  if (wait) return { text: claudeWaitingCopy(wait), tone: "quiet" };
  if (stopped) return { text: STOPPED_BY_YOU, tone: "quiet" };
  if (setup && setup.status !== "ok") {
    return { text: describeSetup(setup), tone: setup.status === "failed" ? "failed" : "live" };
  }
  if (session.busy) return { text: session.command ?? "running", tone: "live" };
  return { text: ROLE_WORD[session.role], tone: "quiet" };
}

/**
 * The colour of a session tab's status dot (owner feedback on v0.4.169): one
 * state, one colour, the law `StageDots` follows.
 *
 *  - `failed` (rouge): the shell didn't start, or its setup script failed.
 *  - `off` (a hollow ring): nothing lives in it yet or any more: it is
 *    starting, or its shell exited.
 *  - `attention` (brass): Claude Code waits on the user there, or it rang
 *    while it wasn't the session in focus. Brass is what the app spends on
 *    "needs you", and on nothing else in the tabs but the focus underline.
 *
 * In that order, with one exception that follows `sessionDoing`'s words: a
 * shell that didn't start beats everything (nothing can wait in it), but a
 * wait beats a failed setup script, which leaves a working shell (and has
 * already said so in a toast): the wait is the thing to answer now.
 *  - `live` (verdigris): a command or the setup script is running. Running
 *    work is never brass.
 *  - `rest` (mute): at the prompt, or an agent CLI between turns.
 */
export type SessionDotTone = "failed" | "off" | "attention" | "live" | "rest";

export function sessionDotTone(
  session: Session,
  {
    wait,
    setup,
    rang = false,
    stopped = false,
  }: { wait?: ClaudeWaitReason | null; setup?: SetupRun | null; rang?: boolean; stopped?: boolean } = {},
): SessionDotTone {
  const doing = sessionDoing(session, { wait, setup, stopped });
  if (doing.tone === "failed") return "failed";
  if (session.starting || (!session.running && session.exited)) return "off";
  if (wait || rang) return "attention";
  if (doing.tone === "live") return "live";
  return "rest";
}
