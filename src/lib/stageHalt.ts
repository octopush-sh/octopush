import { CLAUDE_LOGIN_COMMAND } from "./claudeLogin";

export interface HaltCause {
  title: string;
  remedy?: string;
  /** A command `remedy` names, set in mono and selectable so it can be copied. */
  command?: string;
  /** Re-run is the primary action even when the session can be resumed. */
  preferRerun?: boolean;
}

/** The markers `parse_cli_result` (cli_runner.rs) puts on a hook-deferred tool call. */
const DEFERRED_MARKERS = ["(terminal_reason: tool_deferred)", "(terminal_reason: tool_deferred_unavailable)"];

/** Whether a stage error is a hook-deferred tool halt (either marker). */
export function isDeferredToolHalt(error: string | null): boolean {
  return !!error && DEFERRED_MARKERS.some((m) => error.includes(m));
}

/** Whether a stage error is a resumed session whose deferred tool is gone:
 *  the halt that can drop the call (`drop_call`). */
export function isDeferredToolUnavailable(error: string | null): boolean {
  return !!error && error.includes(DEFERRED_MARKERS[1]);
}

/** The marker `parse_cli_result` (cli_runner.rs `COMPACTION_THRASH`) puts on a
 *  stage Claude Code gave up on because its auto-compaction kept thrashing. */
const THRASH_MARKER = "(halt: compaction_thrash)";

/** Whether a stage error is a compaction thrash (#1455): the fixed context
 *  every request carries leaves too little room. */
export function isCompactionThrash(error: string | null): boolean {
  return !!error && error.split("\n").includes(THRASH_MARKER);
}

/** The marker `cli_runner::apply_sign_in_expired` (`SIGN_IN_EXPIRED`) puts on
 *  a stage an expired Claude sign-in stopped (#1501). */
const SIGN_IN_MARKER = "(halt: sign_in_expired)";

/** Whether a stage error is an expired Claude sign-in: no retry or model
 *  fixes it; the director signs in again, then resumes. */
export function isSignInExpired(error: string | null): boolean {
  return !!error && error.split("\n").includes(SIGN_IN_MARKER);
}

/** The marker `cli_runner::build_codex_outcome` (`CODEX_SIGNED_OUT`) puts on a
 *  Codex stage that stopped because Codex isn't signed in (#1529). */
const CODEX_SIGNED_OUT_MARKER = "(halt: codex_signed_out)";

/** What to run in a terminal to sign Codex in. */
const CODEX_LOGIN_COMMAND = "codex login";

/** Whether a stage error is Codex's "Not logged in": nothing ran, and no
 *  retry fixes it until Codex is signed in. */
export function isCodexSignedOut(error: string | null): boolean {
  return !!error && error.split("\n").includes(CODEX_SIGNED_OUT_MARKER);
}

/** The marker `cli_runner::apply_account_switch_refused` (`ACCOUNT_SWITCH_REFUSED`)
 *  puts on a stage whose resume Claude Code refused because the session
 *  began on another Claude account or API key (#1530). */
const ACCOUNT_SWITCH_MARKER = "(halt: account_switch_refused)";

/** Whether a stage error is such a refusal: no retry or model fixes it; the
 *  director continues it on this account or starts the stage fresh. */
export function isAccountSwitchRefused(error: string | null): boolean {
  return !!error && error.split("\n").includes(ACCOUNT_SWITCH_MARKER);
}

/** The marker `parse_cli_result` (cli_runner.rs `SKILL_PROMPT_FAILED`) puts on
 *  a stage whose skill or custom command couldn't build its prompt (#1669). */
const SKILL_PROMPT_MARKER = "(halt: skill_prompt_failed)";

/** Whether a stage error is a skill or command that couldn't build its
 *  prompt: no retry or model fixes it; the skill does. */
export function isSkillPromptFailed(error: string | null): boolean {
  return !!error && error.split("\n").includes(SKILL_PROMPT_MARKER);
}

/** The marker `cli_runner::apply_gateway_key_refused` (`GATEWAY_KEY_REFUSED`)
 *  puts on a stage whose gateway answered 401 on Claude Code 2.1.353+, which
 *  no longer sends ANTHROPIC_AUTH_TOKEN as x-api-key (#1819). */
const GATEWAY_KEY_MARKER = "(halt: gateway_key_refused)";

/** Whether a stage error is such a refusal: no retry or model fixes it; the
 *  director sets ANTHROPIC_API_KEY or an apiKeyHelper. */
export function isGatewayKeyRefused(error: string | null): boolean {
  return !!error && error.split("\n").includes(GATEWAY_KEY_MARKER);
}

/** The markers `cli_runner::apply_model_rule_refused` puts on a stage the
 *  model its alias moved to refused by rule (#1855): Opus 5.6 without 30-day
 *  data retention (`OPUS_RETENTION_REFUSED`), Sonnet 5.6 with thinking set to
 *  disabled or between_tools (`SONNET_THINKING_REFUSED`). */
const OPUS_RETENTION_MARKER = "(halt: opus_retention_required)";
const SONNET_THINKING_MARKER = "(halt: sonnet_thinking_refused)";

/** Whether a stage error is Opus 5.6's data-retention rule. */
export function isOpusRetentionRefused(error: string | null): boolean {
  return !!error && error.split("\n").includes(OPUS_RETENTION_MARKER);
}

/** Whether a stage error is Sonnet 5.6's thinking rule. */
export function isSonnetThinkingRefused(error: string | null): boolean {
  return !!error && error.split("\n").includes(SONNET_THINKING_MARKER);
}

/** Either rule: no retry or stronger model fixes it; one setting does. */
export function isModelRuleRefused(error: string | null): boolean {
  return isOpusRetentionRefused(error) || isSonnetThinkingRefused(error);
}

/** The marker `launch::refuse_what_came_back` (`REPO_HOOKS_ON`) puts on a
 *  stage that would run repo hooks the run began with off (#1822). */
const REPO_HOOKS_MARKER = "(halt: repo_hooks_on)";

/** Whether a stage error is such a stop: nothing ran, and it goes on once
 *  the director approves the hooks ("Run with these") and re-runs it. */
export function isRepoHooksOn(error: string | null): boolean {
  return !!error && error.split("\n").includes(REPO_HOOKS_MARKER);
}

/** The instruction files a thrash halt names (its `file: ` lines, in order;
 *  `cli_runner::compaction_thrash_files`). Paths only. */
export function thrashFiles(error: string | null): string[] {
  const lines = (error ?? "").split("\n");
  const files: string[] = [];
  for (const line of lines.slice(lines.indexOf(THRASH_MARKER) + 1)) {
    if (!line.startsWith("file: ")) break;
    files.push(line.slice("file: ".length));
  }
  return isCompactionThrash(error) ? files : [];
}

/** A thrash halt's cause. Its first line is "Claude Code kept compacting: …
 *  leaves too little room.", on an old Claude Code followed by the note
 *  that recommends 2.1.335. */
function thrashCause(raw: string): HaltCause {
  const line = raw.split("\n")[0];
  const end = line.indexOf("leaves too little room");
  const title = end < 0 ? line : line.slice(0, end + "leaves too little room".length);
  const note = end < 0 ? "" : line.slice(end + "leaves too little room.".length).trim();
  const again = "A retry or a bigger model carries the same context and would compact the same way, so the run waits for you.";
  const remedy = thrashFiles(raw).length > 0
    ? `${again} Trim the files it names, or move detail the stage rarely needs out of them, then resume.`
    : `${again} ${note ? `${note} ` : ""}Trim the instruction files, MCP servers and skills every request carries, then resume.`;
  return { title, remedy };
}

/** Map a backend stage error string to a plain-English cause + remedy. */
export function haltCause(error: string | null, maxIterations: number): HaltCause {
  const raw = (error ?? "").trim();
  if (!raw) return { title: "Stage halted" };
  if (isCompactionThrash(raw)) return thrashCause(raw);
  if (isSignInExpired(raw)) {
    return {
      title: "Claude sign-in expired",
      remedy:
        `Claude Code stopped instead of going on with another sign-in. Run ${CLAUDE_LOGIN_COMMAND} in a terminal, then resume: Resume checks the sign-in first and continues the same session, with its spend and checkpoints kept.`,
      command: CLAUDE_LOGIN_COMMAND,
    };
  }
  if (isCodexSignedOut(raw)) {
    return {
      title: "Codex isn't signed in",
      remedy: `Codex stopped before the first turn, so nothing ran. Run ${CODEX_LOGIN_COMMAND} in a terminal, or set CODEX_API_KEY, then re-run the stage.`,
      command: CODEX_LOGIN_COMMAND,
      preferRerun: true,
    };
  }
  if (isAccountSwitchRefused(raw)) {
    return {
      title: "This session began on another Claude account or API key",
      remedy:
        "Claude Code is signed in to a different one now, so it stopped before going on, and nothing ran. Continue on this account bills the session's remaining turns to the account signed in now, and the journal records the change. Start this stage fresh runs it without the session, on the work in the workspace, with any feedback it was given.",
      preferRerun: true,
    };
  }
  if (isSkillPromptFailed(raw)) {
    // "The skill /deploy-check couldn't build its prompt: its shell command
    // failed. Fix the skill in .claude/skills (or ask the repo's owner), then
    // re-run." — the cause ends at the first ". " (a name holds no space).
    const line = raw.split("\n")[0];
    const cut = line.indexOf(". ");
    const fix = cut < 0 ? "Fix the skill, then re-run." : line.slice(cut + 2);
    return {
      title: cut < 0 ? line : line.slice(0, cut),
      remedy: `Claude Code stopped before the first turn, so nothing ran. A retry or a stronger model gets the same prompt, so the run waits for you. ${fix}`,
      preferRerun: true,
    };
  }
  if (isGatewayKeyRefused(raw)) {
    // "Your gateway answered 401: Claude Code 2.1.353+ no longer sends
    // ANTHROPIC_AUTH_TOKEN as x-api-key. Set ANTHROPIC_API_KEY …, then run the
    // stage again." — `GATEWAY_KEY_REFUSED_LINE`; the cause ends at the first ": ".
    const line = raw.split("\n")[0];
    const cut = line.indexOf(": ");
    const fix = cut < 0 ? "Set ANTHROPIC_API_KEY to your gateway token, or add an apiKeyHelper." : line.slice(cut + 2);
    return {
      title: cut < 0 ? "Your gateway answered 401" : line.slice(0, cut),
      remedy: `A retry or a stronger model sends the same headers, so the run waits for you. ${fix}`,
    };
  }
  // Before the model's rule below: this one stops the stage before Claude Code
  // starts, so no request was sent for a rule to refuse.
  if (isRepoHooksOn(raw)) {
    // "This run began with the repo's hooks off, as your own Claude Code
    // settings had them, so you weren't asked about them. This mission ships
    // nothing now, which turns hooks on. Approve them, then re-run the stage."
    const line = raw.split("\n")[0];
    const cut = line.indexOf(". ");
    return {
      title: cut < 0 ? line : line.slice(0, cut),
      remedy: cut < 0 ? undefined : `Nothing ran. ${line.slice(cut + 2)}`,
      preferRerun: true,
    };
  }
  if (isOpusRetentionRefused(raw)) {
    return {
      title: "Claude Opus 5.6 requires 30-day data retention",
      remedy:
        "The opus alias now runs Opus 5.6, and the API refused this stage with a 400 because your organization doesn't keep that retention for it. A retry or a stronger model meets the same rule, so the run waits for you. Set ANTHROPIC_DEFAULT_OPUS_MODEL to claude-opus-5-5 (in your shell profile or the env of ~/.claude/settings.json), or pin this stage to claude-opus-5-5 in its crew, then re-run.",
      preferRerun: true,
    };
  }
  if (isSonnetThinkingRefused(raw)) {
    return {
      title: "Sonnet 5.6 refuses this thinking setting",
      remedy:
        "The sonnet alias now runs Sonnet 5.6, and the API refused this stage with a 400 because CLAUDE_CODE_EXTRA_BODY sets thinking to disabled or between_tools. A retry or a stronger model sends the same setting, so the run waits for you. Remove the thinking override from CLAUDE_CODE_EXTRA_BODY, or pin this stage to claude-sonnet-5-5, which accepts between_tools, then re-run.",
      preferRerun: true,
    };
  }
  if (isDeferredToolHalt(raw)) {
    // The backend's first line is the whole explanation: "<cause>. <remedy>"
    // (the tool name can hold dots, the remedy can't).
    const line = raw.split("\n")[0];
    const cut = line.lastIndexOf(". ");
    return cut < 0
      ? { title: line, preferRerun: true }
      : { title: line.slice(0, cut), remedy: line.slice(cut + 2), preferRerun: true };
  }
  // "Skip Claude Code 2.1.329 on a gateway model: it drops …; 2.1.330
  // restores it. Update Claude Code, then resume or re-run." — the first line
  // `agent_adapter::known_bad_stage_error` puts on a gateway max_tokens failure.
  const knownBad = /^Skip Claude Code (\S+) on a gateway model: it (.+)\. (Update Claude Code, then resume or re-run\.)$/.exec(
    raw.split("\n")[0],
  );
  if (knownBad) {
    return {
      title: `Claude Code ${knownBad[1]} is a release to skip on a gateway model`,
      remedy: `It ${knownBad[2]}. ${knownBad[3]}`,
    };
  }
  // "Claude Code finished but its last output was lost (fixed in Claude Code
  // 2.1.333). …" — `cli_runner::OUTPUT_LOST`, a run that exited 0 with no
  // `result` line on an older CLI (#1360). Its work is done, so a fresh
  // attempt or accepting the work is the way on, not a resume.
  const lost = /^Claude Code finished but its last output was lost \(fixed in Claude Code (\S+)\)/.exec(raw.split("\n")[0]);
  if (lost) {
    return {
      title: "Claude Code finished, but its last output was lost",
      remedy: `The stage's changes are in the workspace. Accept partial work to continue the run from the changes in the workspace, or re-run the stage. Claude Code ${lost[1]} fixes this; update it before the next run.`,
      preferRerun: true,
    };
  }
  if (raw.includes("(plan_limit)")) {
    return {
      title: "Paused by your Claude plan",
      remedy:
        "The stage keeps its spend and its session. Resuming continues the same session once the plan's window resets; nothing you approved is skipped.",
    };
  }
  if (raw.includes("error_max_turns")) {
    return {
      title: `Claude stopped early — it reached the ${maxIterations}-turn limit`,
      remedy: "The partial work is still in the worktree. Resume with more turns, accept the partial work, or discard the changes.",
    };
  }
  if (raw.includes("error_max_budget_usd")) {
    return {
      title: "Claude stopped at the run's budget",
      remedy:
        "The partial work is still in the worktree. Resuming continues the same session within whatever budget is left; if the budget is used up, the run asks you before it continues. You can also accept the partial work or discard the changes.",
    };
  }
  if (raw.includes("could not save its session")) {
    return {
      title: "Claude finished the work but couldn't save its session",
      remedy:
        "The disk or quota is likely full. The changes are in the worktree — free some space, then accept the work or re-run. Re-running starts a fresh session.",
    };
  }
  if (raw.includes("error_during_execution")) {
    return { title: "Claude hit an execution error mid-run", remedy: "Resume or re-run to continue." };
  }
  // "claude timed out — Bash `npm test` gave no result for 11 minutes" (cli_runner.rs `idle_timeout_message`).
  const stalled = /timed out — (.+) gave no result for (\d+ minutes?)/.exec(raw.split("\n")[0]);
  if (stalled) {
    return {
      title: `${stalled[1]} gave no result for ${stalled[2]}`,
      remedy: "Claude Code was still waiting on it. Check why it hangs, then resume or re-run.",
    };
  }
  // "claude timed out — Claude Code was still waiting out an API outage
  // (CLAUDE_CODE_RETRY_WATCHDOG) after 30 minutes" (`retry_watchdog_timeout_message`).
  const outage = /still waiting out an API outage \(CLAUDE_CODE_RETRY_WATCHDOG\) after (\d+ minutes?)/.exec(
    raw.split("\n")[0],
  );
  if (outage) {
    return {
      title: `The API was still down after ${outage[1]}`,
      remedy:
        "Claude Code's unattended retry mode (CLAUDE_CODE_RETRY_WATCHDOG) was still waiting for the API. Check the provider's status, then resume or re-run.",
    };
  }
  // "claude timed out — no output for 16 minutes while waiting on a Bedrock
  // stream (CLAUDE_STREAM_IDLE_TIMEOUT_MS shortens the wait)" (`slow_stream_timeout_message`).
  const bedrock = /no output for (\d+ minutes?) while waiting on a Bedrock stream/.exec(raw.split("\n")[0]);
  if (bedrock) {
    return {
      title: `No answer from Bedrock for ${bedrock[1]}`,
      remedy:
        "Claude Code was still waiting on a slow Bedrock stream. CLAUDE_STREAM_IDLE_TIMEOUT_MS shortens that wait. Check the provider, then resume or re-run.",
    };
  }
  // "claude timed out — no output for 10 minutes after an API retry (overloaded)".
  const retried = /no output for (\d+ minutes?) after an API retry(?: \(([^)]+)\))?/.exec(raw.split("\n")[0]);
  if (retried) {
    return {
      title: `No answer for ${retried[1]} after an API retry${retried[2] ? ` (${retried[2]})` : ""}`,
      remedy: "Claude Code waited out its retry delay and the API still didn't answer. Check the provider, then resume or re-run.",
    };
  }
  // "claude timed out — Claude Code sent no request in 5 minutes", and on a CLI
  // before 2.1.327 or 2.1.333 "; Claude Code 2.1.327 fixes a hang … Claude
  // Code 2.1.333 stops waiting on a slow git status … Update Claude Code".
  const noRequest = /timed out — Claude Code sent no request in (\d+ minutes?)(?:; (.+))?/.exec(raw.split("\n")[0]);
  if (noRequest) {
    return {
      title: `Claude Code sent no request in ${noRequest[1]}`,
      remedy: noRequest[2]
        ? `${noRequest[2]}, then re-run.`
        : "It stalled at start-up, before talking to the API. Check any proxy between Claude Code and the API, then re-run.",
      preferRerun: true,
    };
  }
  if (/no output for/i.test(raw)) {
    return { title: "Claude produced no output and timed out", remedy: "The CLI stalled — resume or re-run." };
  }
  if (/exceeded the .* cap/i.test(raw)) {
    return { title: "Claude ran past the time cap", remedy: "Resume or re-run with more turns." };
  }
  return { title: raw.split("\n")[0] };
}
