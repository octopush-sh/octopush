/** Claude Code hook signals: the reason filter, the shared copy, and the
 *  notification decision. */
import { describe, it, expect } from "vitest";
import {
  claudeWaitReason,
  claudeWaitingCopy,
  claudeWaitingSentence,
  decideClaudeWaitingNotification,
  isClaudeFailure,
} from "./claudeWaiting";
import type { PtyAttentionReason } from "./types";

describe("claudeWaitReason", () => {
  it("keeps only the hooks' own reasons", () => {
    expect(claudeWaitReason("permission")).toBe("permission");
    expect(claudeWaitReason("input")).toBe("input");
    expect(claudeWaitReason("failed-rate-limit")).toBe("failed-rate-limit");
    expect(claudeWaitReason("idle")).toBeNull();
    expect(claudeWaitReason("failed-bogus" as PtyAttentionReason)).toBeNull();
    expect(claudeWaitReason(null)).toBeNull();
    expect(claudeWaitReason(undefined)).toBeNull();
  });
});

describe("claudeWaitingCopy", () => {
  it("names what Claude Code is waiting on", () => {
    expect(claudeWaitingCopy("permission")).toBe("waiting on permission");
    expect(claudeWaitingCopy("input")).toBe("waiting on your input");
  });

  it("names why a turn stopped on an API error, never the error's text", () => {
    expect(claudeWaitingCopy("failed-rate-limit")).toBe("stopped: rate limit");
    expect(claudeWaitingCopy("failed-billing")).toBe("stopped: billing error");
    expect(claudeWaitingCopy("failed-auth")).toBe("stopped: sign-in failed");
    expect(claudeWaitingCopy("failed-server")).toBe("stopped: server error");
    expect(claudeWaitingCopy("failed-output-limit")).toBe("stopped: output limit");
    expect(claudeWaitingCopy("failed-unknown")).toBe("stopped: error");
    expect(isClaudeFailure("failed-server")).toBe(true);
    expect(isClaudeFailure("permission")).toBe(false);
    expect(isClaudeFailure("toString")).toBe(false);
  });

  it("reads as a sentence about Claude Code", () => {
    expect(claudeWaitingSentence("permission")).toBe("Claude Code is waiting on permission.");
    expect(claudeWaitingSentence("failed-rate-limit")).toBe("Claude Code stopped: rate limit.");
  });
});

describe("decideClaudeWaitingNotification", () => {
  it("names the workspace and the reason", () => {
    expect(decideClaudeWaitingNotification("permission", "checkout-flow", false)).toEqual({
      title: "Claude Code needs you",
      body: "checkout-flow — waiting on permission",
    });
    expect(decideClaudeWaitingNotification("input", null, false)?.body).toBe("a workspace — waiting on your input");
    expect(decideClaudeWaitingNotification("failed-billing", "ws", false)?.body).toBe("ws — stopped: billing error");
  });

  it("stays quiet while the user is looking at the terminal", () => {
    expect(decideClaudeWaitingNotification("permission", "ws", true)).toBeNull();
  });
});
