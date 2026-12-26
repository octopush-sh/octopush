import { describe, it, expect } from "vitest";
import {
  haltCause,
  isAccountSwitchRefused,
  isCompactionThrash,
  isCodexSignedOut,
  isDeferredToolUnavailable,
  isGatewayKeyRefused,
  isModelRuleRefused,
  isOpusRetentionRefused,
  isRepoHooksOn,
  isSignInExpired,
  isSkillPromptFailed,
  isSonnetThinkingRefused,
  thrashFiles,
} from "./stageHalt";
import { isTransientHalt } from "./runStatus";

describe("a stage refused by the rule of the model its alias moved to (#1855)", () => {
  // `cli_runner::apply_model_rule_refused`: its line, the marker, the CLI's error.
  const opus =
    "Claude Opus 5.6 requires 30-day data retention, and the API refused this stage with a 400: set ANTHROPIC_DEFAULT_OPUS_MODEL to claude-opus-5-5, or pin the stage to claude-opus-5-5, then run it again.\n(halt: opus_retention_required)\nAPI Error: 400 invalid_request_error\n— stderr —\nrequest timed out";
  const sonnet =
    "Sonnet 5.6 refuses thinking set to disabled or between_tools, and the API refused this stage with a 400: remove the thinking override from CLAUDE_CODE_EXTRA_BODY, or pin the stage to claude-sonnet-5-5, then run it again.\n(halt: sonnet_thinking_refused)\nAPI Error: 400 invalid_request_error\n— stderr —\noverloaded";

  it("names Opus 5.6's retention rule and both fixes", () => {
    expect(isOpusRetentionRefused(opus)).toBe(true);
    expect(isSonnetThinkingRefused(opus)).toBe(false);
    const c = haltCause(opus, 25);
    expect(c.title).toBe("Claude Opus 5.6 requires 30-day data retention");
    expect(c.remedy).toContain("A retry or a stronger model meets the same rule");
    expect(c.remedy).toContain("Set ANTHROPIC_DEFAULT_OPUS_MODEL to claude-opus-5-5");
    expect(c.remedy).toContain("pin this stage to claude-opus-5-5");
    expect(c.preferRerun).toBe(true);
  });

  it("names Sonnet 5.6's thinking rule and both fixes", () => {
    expect(isSonnetThinkingRefused(sonnet)).toBe(true);
    expect(isOpusRetentionRefused(sonnet)).toBe(false);
    const c = haltCause(sonnet, 25);
    expect(c.title).toBe("Sonnet 5.6 refuses this thinking setting");
    expect(c.remedy).toContain("Remove the thinking override from CLAUDE_CODE_EXTRA_BODY");
    expect(c.remedy).toContain("pin this stage to claude-sonnet-5-5");
    expect(c.preferRerun).toBe(true);
  });

  it("is never a transient wait, and the words alone are not the halt", () => {
    expect(isTransientHalt(opus)).toBe(false);
    expect(isTransientHalt(sonnet)).toBe(false);
    expect(isModelRuleRefused("API Error: 400 data retention required")).toBe(false);
    expect(isModelRuleRefused(null)).toBe(false);
    expect(haltCause("API Error: 400 data retention required", 25).title).toBe("API Error: 400 data retention required");
  });

  it("gives way to the repo hooks stop, which comes before any request (#1822)", () => {
    for (const rule of [opus, sonnet]) {
      const both = `This mission ships nothing now. Approve them, then re-run the stage.\n(halt: repo_hooks_on)\n${rule}`;
      expect(isRepoHooksOn(both) && isModelRuleRefused(both)).toBe(true);
      expect(haltCause(both, 25)).toEqual({
        title: "This mission ships nothing now",
        remedy: "Nothing ran. Approve them, then re-run the stage.",
        preferRerun: true,
      });
      expect(isTransientHalt(both)).toBe(false);
    }
  });
});

describe("a skill or command that can't build its prompt (#1669)", () => {
  const failed =
    "The skill /deploy-check couldn't build its prompt: its shell command failed. Fix the skill in .claude/skills (or ask the repo's owner), then re-run.\n(halt: skill_prompt_failed)\nSkill /deploy-check could not build its prompt\n— stderr —\nError: /deploy-check: shell command timed out";

  it("names the skill and its fix, and prefers Re-run", () => {
    expect(isSkillPromptFailed(failed)).toBe(true);
    const c = haltCause(failed, 25);
    expect(c.title).toBe("The skill /deploy-check couldn't build its prompt: its shell command failed");
    expect(c.remedy).toContain("nothing ran");
    expect(c.remedy).toContain("A retry or a stronger model gets the same prompt");
    expect(c.remedy).toContain("Fix the skill in .claude/skills (or ask the repo's owner), then re-run.");
    expect(c.preferRerun).toBe(true);
  });

  it("is never a transient wait, and the words alone are not the halt", () => {
    expect(isTransientHalt(failed)).toBe(false);
    expect(isSkillPromptFailed("Skill /deploy-check could not build its prompt")).toBe(false);
    expect(isSkillPromptFailed(null)).toBe(false);
    // A plain failure still reads as itself.
    expect(haltCause("claude exited with an error\n— stderr —\nboom", 25).title).toBe("claude exited with an error");
  });
});

describe("a gateway refusing the token on Claude Code 2.1.353+ (#1819)", () => {
  // `cli_runner::apply_gateway_key_refused`: its line, the marker, the CLI's error.
  const refused =
    "Your gateway answered 401: Claude Code 2.1.353+ no longer sends ANTHROPIC_AUTH_TOKEN as x-api-key. Set ANTHROPIC_API_KEY to the same token, or add an apiKeyHelper, then run the stage again.\n(halt: gateway_key_refused)\nAPI Error: 401 Unauthorized\n— stderr —\nrequest timed out";

  it("gives a short title and the fix from its first line", () => {
    expect(isGatewayKeyRefused(refused)).toBe(true);
    const c = haltCause(refused, 25);
    expect(c.title).toBe("Your gateway answered 401");
    expect(c.remedy).toContain("A retry or a stronger model sends the same headers");
    expect(c.remedy).toContain(
      "Claude Code 2.1.353+ no longer sends ANTHROPIC_AUTH_TOKEN as x-api-key. Set ANTHROPIC_API_KEY to the same token, or add an apiKeyHelper, then run the stage again.",
    );
  });

  it("is never a transient wait, and the words alone are not the halt", () => {
    expect(isTransientHalt(refused)).toBe(false);
    expect(isGatewayKeyRefused("Your gateway answered 401: request timed out")).toBe(false);
    expect(isGatewayKeyRefused(null)).toBe(false);
    expect(haltCause("API Error: 401 Unauthorized", 25).title).toBe("API Error: 401 Unauthorized");
  });
});

describe("repo hooks the run began with off (#1822)", () => {
  // `launch::refuse_what_came_back`, as Rust writes it.
  const stopped =
    "This run began with the repo's hooks off, as your own Claude Code settings had them, so you weren't asked about them. This mission ships nothing now, which turns hooks on. Approve them, then re-run the stage.\n(halt: repo_hooks_on)";

  it("says why it stopped and what lifts it, and that a re-run is the way on", () => {
    expect(isRepoHooksOn(stopped)).toBe(true);
    expect(haltCause(stopped, 25)).toEqual({
      title: "This run began with the repo's hooks off, as your own Claude Code settings had them, so you weren't asked about them",
      remedy: "Nothing ran. This mission ships nothing now, which turns hooks on. Approve them, then re-run the stage.",
      preferRerun: true,
    });
  });

  it("isn't any error that mentions hooks", () => {
    expect(isRepoHooksOn("the hook said (halt: repo_hooks_on) once")).toBe(false);
    expect(isRepoHooksOn(null)).toBe(false);
  });
});

describe("a resume refused for another account's session (#1530)", () => {
  const refused =
    "This session began on another Claude account or API key, so Claude Code didn't continue it on this one.\n(halt: account_switch_refused)\nclaude stopped early (error_during_execution)\n— stderr —\nPass --allow-account-switch to continue; request timed out";

  it("names the account change and both ways on, never a plain resume", () => {
    expect(isAccountSwitchRefused(refused)).toBe(true);
    const c = haltCause(refused, 25);
    expect(c.title).toBe("This session began on another Claude account or API key");
    expect(c.remedy).toContain("Continue on this account bills the session's remaining turns to the account signed in now");
    expect(c.remedy).toContain("Start this stage fresh");
    expect(c.preferRerun).toBe(true);
  });

  it("is never a transient wait, and the words alone are not the halt", () => {
    expect(isTransientHalt(refused)).toBe(false);
    expect(isAccountSwitchRefused("Pass --allow-account-switch to continue")).toBe(false);
    expect(isAccountSwitchRefused(null)).toBe(false);
  });
});

describe("expired Claude sign-in (#1501)", () => {
  const signIn =
    "Claude sign-in expired: run `claude auth login`, then resume.\n(halt: sign_in_expired)\nOAuth token has expired · Please run /login\n— stderr —\nrequest timed out";

  it("says to sign in again, then resume the same session", () => {
    expect(isSignInExpired(signIn)).toBe(true);
    const c = haltCause(signIn, 25);
    expect(c.title).toBe("Claude sign-in expired");
    expect(c.remedy).toContain("Run claude auth login in a terminal, then resume");
    expect(c.command).toBe("claude auth login");
    expect(c.remedy).toContain("Resume checks the sign-in first");
    expect(c.preferRerun).toBeUndefined();
  });

  it("is never a transient wait, and the words alone are not the halt", () => {
    expect(isTransientHalt(signIn)).toBe(false);
    expect(isSignInExpired("OAuth token has expired · Please run /login")).toBe(false);
    expect(isSignInExpired(null)).toBe(false);
  });
});

describe("Codex not signed in (#1529)", () => {
  // `cli_runner::build_codex_outcome` on Codex's "Not logged in" stderr.
  const signedOut =
    "Codex isn't signed in: run `codex login` or set CODEX_API_KEY, then re-run the stage.\n(halt: codex_signed_out)\n— stderr —\nError: Not logged in. Run `codex login` or set CODEX_API_KEY.";

  it("reads as a sign-in problem with its command, and prefers Re-run", () => {
    expect(isCodexSignedOut(signedOut)).toBe(true);
    const c = haltCause(signedOut, 25);
    expect(c.title).toBe("Codex isn't signed in");
    expect(c.remedy).toContain("Run codex login in a terminal, or set CODEX_API_KEY, then re-run the stage.");
    expect(c.command).toBe("codex login");
    expect(c.preferRerun).toBe(true);
    // Not Claude's sign-in halt.
    expect(isSignInExpired(signedOut)).toBe(false);
  });

  it("is never a transient wait, and the words alone are not the halt", () => {
    expect(isTransientHalt(signedOut)).toBe(false);
    expect(isCodexSignedOut("codex exited with an error\n— stderr —\nError: Not logged in.")).toBe(false);
    expect(isCodexSignedOut(null)).toBe(false);
  });
});

describe("compaction thrash (#1455)", () => {
  const named =
    "Claude Code kept compacting: its fixed context (CLAUDE.md, packages/api/CLAUDE.md, ~/.claude/CLAUDE.md, …) leaves too little room.\n(halt: compaction_thrash)\nfile: CLAUDE.md\nfile: packages/api/CLAUDE.md\nfile: ~/.claude/CLAUDE.md\nfile: .claude/rules/testing.md\n— stderr —\nfile: not-a-file.md";
  const oldCli =
    "Claude Code kept compacting: its fixed context leaves too little room. Claude Code before 2.1.335 doesn't name the files; update it to see which ones.\n(halt: compaction_thrash)";

  it("names the files on its line and asks to trim them, then resume", () => {
    expect(isCompactionThrash(named)).toBe(true);
    expect(thrashFiles(named)).toEqual(["CLAUDE.md", "packages/api/CLAUDE.md", "~/.claude/CLAUDE.md", ".claude/rules/testing.md"]);
    const c = haltCause(named, 25);
    expect(c.title).toBe("Claude Code kept compacting: its fixed context (CLAUDE.md, packages/api/CLAUDE.md, ~/.claude/CLAUDE.md, …) leaves too little room");
    expect(c.remedy).toBe(
      "A retry or a bigger model carries the same context and would compact the same way, so the run waits for you. Trim the files it names, or move detail the stage rarely needs out of them, then resume.",
    );
    // Resume is the way on, not a fresh attempt.
    expect(c.preferRerun).toBeUndefined();
  });

  it("says an older Claude Code names no files and recommends 2.1.335", () => {
    expect(thrashFiles(oldCli)).toEqual([]);
    const c = haltCause(oldCli, 25);
    expect(c.title).toBe("Claude Code kept compacting: its fixed context leaves too little room");
    expect(c.remedy).toBe(
      "A retry or a bigger model carries the same context and would compact the same way, so the run waits for you. Claude Code before 2.1.335 doesn't name the files; update it to see which ones. Trim the instruction files, MCP servers and skills every request carries, then resume.",
    );
  });

  it("is never a transient wait, and other errors are not thrashes", () => {
    expect(isTransientHalt(`${named}\nrequest timed out`)).toBe(false);
    expect(isCompactionThrash("Autocompact is thrashing")).toBe(false);
    expect(thrashFiles("file: CLAUDE.md")).toEqual([]);
  });
});

describe("haltCause", () => {
  it("names a Claude Code release to skip on a gateway max_tokens failure", () => {
    const c = haltCause(
      "Skip Claude Code 2.1.329 on a gateway model: it drops the retry gateway models need when a max_tokens error names a lower limit; 2.1.330 restores it. Update Claude Code, then resume or re-run.\nAPI Error: 400 max_tokens: 64000 > 32768",
      25,
    );
    expect(c.title).toBe("Claude Code 2.1.329 is a release to skip on a gateway model");
    expect(c.remedy).toBe(
      "It drops the retry gateway models need when a max_tokens error names a lower limit; 2.1.330 restores it. Update Claude Code, then resume or re-run.",
    );
    expect(c.preferRerun).toBeUndefined();
    // The CLI's own max_tokens error, on any other release, reads as itself.
    expect(haltCause("API Error: 400 max_tokens: 64000 > 32768", 25).title).toBe("API Error: 400 max_tokens: 64000 > 32768");
  });
  it("explains a turn-budget halt", () => {
    const c = haltCause("claude stopped early (error_max_turns) — review…", 25);
    expect(c.title).toContain("turn limit");
    expect(c.title).toContain("25");
  });
  it("explains a budget stop as a budget stop, not a crash", () => {
    const c = haltCause(
      "budget reached mid-stage — Claude Code stopped at the run's remaining budget (error_max_budget_usd, $1.27 reported) — resume…",
      25,
    );
    expect(c.title).toBe("Claude stopped at the run's budget");
    expect(c.remedy).toMatch(/Resum/);
    // A sibling in a parallel batch can stop while the run is still under
    // budget, so the remedy must not promise a budget gate on every Resume.
    expect(c.remedy).toContain("within whatever budget is left");
    expect(c.remedy).not.toMatch(/approve the budget gate/);
  });
  it("explains a finished stage whose session could not be saved", () => {
    const c = haltCause(
      "Claude Code finished the work but exited with an error — it could not save its session (disk full or quota?). The changes are in the worktree; free space, then accept or re-run.\n— stderr —\nENOSPC\n1.2 GB free on the worktree's volume",
      25,
    );
    expect(c.title).toBe("Claude finished the work but couldn't save its session");
    expect(c.remedy).toMatch(/free some space/);
    // The session is cleared, so the bar offers only Re-run — the copy must not promise Resume.
    expect(c.remedy).toMatch(/Re-running starts a fresh session/);
    expect(c.remedy).not.toMatch(/Resum/);
  });
  it("names a finished run whose last output Claude Code lost, not a crash (#1360)", () => {
    const error =
      "Claude Code finished but its last output was lost (fixed in Claude Code 2.1.333). The stage's changes are in the workspace.";
    const c = haltCause(error, 25);
    expect(c.title).toBe("Claude Code finished, but its last output was lost");
    expect(c.remedy).toMatch(/changes are in the workspace/);
    // Names the halt panel's real button, and promises only what it does.
    expect(c.remedy).toMatch(/Accept partial work to continue the run from the changes in the workspace/);
    expect(c.remedy).not.toMatch(/reviews the diff/);
    expect(c.remedy).toMatch(/Claude Code 2\.1\.333 fixes this/);
    expect(c.preferRerun).toBe(true);
    // It's a finished stage, never a wait-and-resume.
    expect(isTransientHalt(error)).toBe(false);
    // The crash wording stays its own.
    expect(haltCause("claude produced no result: Killed: 9", 25).title).toBe("claude produced no result: Killed: 9");
  });
  it("explains a hook-deferred tool call and prefers Re-run", () => {
    const c = haltCause(
      "A hook paused echo (MCP server fixture-srv) before it ran. Resume once it may run, or re-run the stage.\n(terminal_reason: tool_deferred)",
      25,
    );
    expect(c.title).toBe("A hook paused echo (MCP server fixture-srv) before it ran");
    expect(c.remedy).toBe("Resume once it may run, or re-run the stage.");
    expect(c.preferRerun).toBe(true);
  });
  it("explains a resumed session whose deferred tool is gone", () => {
    const error =
      "The resumed session was waiting to run mcp__a.b__c, which isn't available anymore. Reconnect it and resume, drop the call and continue, or re-run the stage fresh.\n(terminal_reason: tool_deferred_unavailable)\n— stderr —\nexit 1";
    const c = haltCause(error, 25);
    expect(c.title).toBe("The resumed session was waiting to run mcp__a.b__c, which isn't available anymore");
    expect(c.remedy).toBe("Reconnect it and resume, drop the call and continue, or re-run the stage fresh.");
    expect(c.preferRerun).toBe(true);
    expect(isDeferredToolUnavailable(error)).toBe(true);
  });
  it("keeps the paused call's preview whole in the title, dots and all (#973)", () => {
    const error =
      "A hook paused Bash · npm publish --tag beta. && echo done. before it ran. Resume once it may run, or re-run the stage.\n(terminal_reason: tool_deferred)";
    const c = haltCause(error, 25);
    expect(c.title).toBe("A hook paused Bash · npm publish --tag beta. && echo done. before it ran");
    expect(c.remedy).toBe("Resume once it may run, or re-run the stage.");
    // A paused call whose tool is still there has nothing to drop.
    expect(isDeferredToolUnavailable(error)).toBe(false);
    expect(isDeferredToolUnavailable(null)).toBe(false);
  });
  it("prefers Resume for other halts", () => {
    expect(haltCause("claude stopped early (error_max_turns) — review…", 25).preferRerun).toBeFalsy();
    // Text alone, without the backend's marker, is not a deferred halt.
    expect(haltCause("A hook paused Edit before it ran. Resume once it may run.", 25).preferRerun).toBeFalsy();
  });
  it("explains an idle timeout", () => {
    expect(haltCause("claude timed out — no output for 5 minutes", 25).title).toMatch(/no output/i);
  });
  it("names the command an idle timeout waited on", () => {
    const c = haltCause("claude timed out — Bash `npm test` gave no result for 11 minutes", 25);
    expect(c.title).toBe("Bash `npm test` gave no result for 11 minutes");
    expect(c.remedy).toMatch(/still waiting on it/);
  });
  it("names the API retry an idle timeout followed", () => {
    const c = haltCause("claude timed out — no output for 10 minutes after an API retry (overloaded)", 25);
    expect(c.title).toBe("No answer for 10 minutes after an API retry (overloaded)");
    expect(c.remedy).toMatch(/retry delay/);
    expect(haltCause("claude timed out — no output for 6 minutes after an API retry", 25).title).toBe(
      "No answer for 6 minutes after an API retry",
    );
  });
  it("names a Bedrock stream that stayed silent past Claude Code's wait", () => {
    const c = haltCause(
      "claude timed out — no output for 16 minutes while waiting on a Bedrock stream (CLAUDE_STREAM_IDLE_TIMEOUT_MS shortens the wait)\nlast lines…",
      25,
    );
    expect(c.title).toBe("No answer from Bedrock for 16 minutes");
    expect(c.remedy).toMatch(/CLAUDE_STREAM_IDLE_TIMEOUT_MS/);
  });
  it("names an outage Claude Code's retry watchdog was still waiting out", () => {
    const c = haltCause(
      "claude timed out — Claude Code was still waiting out an API outage (CLAUDE_CODE_RETRY_WATCHDOG) after 30 minutes\nlast lines…",
      25,
    );
    expect(c.title).toBe("The API was still down after 30 minutes");
    expect(c.remedy).toMatch(/CLAUDE_CODE_RETRY_WATCHDOG/);
  });
  it("names a stall before the first request, and the update that fixes it", () => {
    const hint =
      "Claude Code 2.1.327 fixes a hang before the first request when a model's settings fetch stalls (for example at a proxy). Update Claude Code";
    const old = haltCause(`claude timed out — Claude Code sent no request in 5 minutes; ${hint}\nlast lines…`, 25);
    expect(old.title).toBe("Claude Code sent no request in 5 minutes");
    expect(old.remedy).toBe(`${hint}, then re-run.`);
    expect(old.preferRerun).toBe(true);
    // #1424: 2.1.327–2.1.332 still waits on a slow git status in a big repo.
    const git = "Claude Code 2.1.333 stops waiting on a slow git status after 30 seconds. Update Claude Code";
    const slowGit = haltCause(`claude timed out — Claude Code sent no request in 10 minutes; ${git}`, 25);
    expect(slowGit.title).toBe("Claude Code sent no request in 10 minutes");
    expect(slowGit.remedy).toBe(`${git}, then re-run.`);
    const current = haltCause("claude timed out — Claude Code sent no request in 5 minutes", 25);
    expect(current.title).toBe("Claude Code sent no request in 5 minutes");
    expect(current.remedy).toMatch(/proxy/);
    expect(current.remedy).not.toMatch(/2\.1\.327/);
  });
  it("falls back to the first line", () => {
    expect(haltCause("something weird\nsecond line", 25).title).toBe("something weird");
  });
  it("handles null", () => {
    expect(haltCause(null, 25).title).toBe("Stage halted");
  });
});
