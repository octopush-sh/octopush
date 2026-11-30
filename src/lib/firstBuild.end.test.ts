import { describe, it, expect } from "vitest";
import {
  budgetLeft,
  budgetSpentLine,
  changesFeedback,
  changesStillAsked,
  continuedClause,
  finalLine,
  isBudgetPark,
  isUnreachable,
  keptPhrase,
  providerOf,
  raisedBudget,
  reviewerNotes,
  roundEstimate,
  strictAmount,
} from "./firstBuild";
import type { Run, RunStage } from "./ipc";

const run = (over: Partial<Run> = {}): Run => ({
  id: "r1", workspaceId: "w1", pipelineId: "p", task: "t", status: "paused",
  costUsd: 0.62, baselineUsd: 0, referenceModel: null, linkedIssueKey: null,
  createdAt: "t", finishedAt: null, budgetUsd: 2, detached: false, ...over,
});

const stage = (position: number, over: Partial<RunStage> = {}): RunStage => ({
  id: `s${position}`, runId: "r1", position, role: "implement", agentModel: "m", substrate: "api",
  checkpoint: false, status: "done", inputTokens: 0, outputTokens: 0, costUsd: 0,
  artifact: null, feedback: null, error: null, startedAt: "t", finishedAt: null,
  loopTargetPosition: null, loopMaxIterations: 0, loopMode: null, loopIterations: 0,
  diffSnapshot: null, maxIterations: 25, parents: [], tools: null, customName: null, instructions: null,
  sessionId: null, baselineCommit: null, escalated: false, ...over,
});

const FIVE = [
  stage(0), stage(1), stage(2),
  stage(3, { role: "code_review", loopTargetPosition: 2, loopMaxIterations: 2, loopIterations: 1 }),
  stage(4, { role: "test", checkpoint: true, status: "awaiting_checkpoint" }),
];

describe("the end of a First build (#1318, B4)", () => {
  it("says what it took on the final bar", () => {
    expect(finalLine(run(), FIVE, true, 3)).toBe("First build · 5 stages · 1 review loop · 3 steps continued on their own · $0.62 of $2.00");
    expect(finalLine(run(), FIVE, true, 1)).toBe("First build · 5 stages · 1 review loop · 1 step continued on its own · $0.62 of $2.00");
    expect(finalLine(run(), FIVE, true, 0)).toBe("First build · 5 stages · 1 review loop · $0.62 of $2.00");
    // Taken step by step since: no decisions of its own to count.
    expect(finalLine(run(), FIVE, false, 3)).toBe("Build · 5 stages · 1 review loop · $0.62 of $2.00");
    // Loops from rounds since sent back still count.
    expect(finalLine(run(), FIVE, true, 0, 2)).toBe("First build · 5 stages · 3 review loops · $0.62 of $2.00");
    expect(continuedClause(0)).toBeNull();
  });

  it("says what was kept, and what is left", () => {
    expect(keptPhrase(run())).toBe("Kept. $0.62 spent; $1.38 of your budget untouched.");
    expect(keptPhrase(run({ costUsd: 2.4 }))).toBe("Kept. $2.40 spent; $0.00 of your budget untouched.");
    expect(keptPhrase(run({ budgetUsd: null }))).toBe("Kept. $0.62 spent.");
    expect(budgetLeft(run())).toBeCloseTo(1.38);
  });

  it("knows a budget stop from any other park", () => {
    const spent = run({ costUsd: 2 });
    const parked = stage(2, { status: "awaiting_checkpoint", startedAt: null });
    expect(isBudgetPark(spent, parked)).toBe(true);
    expect(isBudgetPark(run(), parked)).toBe(false); // the director's pause
    expect(isBudgetPark(spent, { ...parked, startedAt: "t" })).toBe(false); // a gate
    expect(isBudgetPark(spent, { ...parked, blockedQuestions: { questions: ["?"] } as never })).toBe(false);
    expect(isBudgetPark(spent, null)).toBe(false);
    expect(budgetSpentLine(spent)).toBe("The budget is spent: $2.00 of $2.00.");
    expect(raisedBudget(spent)).toBe(3);
  });

  it("tells an unreachable provider from other halts, and names it", () => {
    for (const e of ["Anthropic API request failed: error sending request", "connection reset by peer", "operation timed out", "Anthropic API error 503: unavailable"]) {
      expect(isUnreachable(e), e).toBe(true);
    }
    for (const e of ["Anthropic API error 429: rate limited", "npm init exited 1", null]) {
      expect(isUnreachable(e), String(e)).toBe(false);
    }
    expect(providerOf("claude-sonnet-4-6")).toBe("Anthropic");
    expect(providerOf("gpt-5")).toBe("OpenAI");
    expect(providerOf("deepseek-chat")).toBe("DeepSeek");
    expect(providerOf("qwen2.5-coder:7b")).toBe("Ollama");
    // A local model named like a hosted one is still local.
    expect(providerOf("gpt-oss:20b")).toBe("Ollama");
    expect(providerOf("deepseek-r1:8b")).toBe("Ollama");
    expect(providerOf("mystery")).toBe("the model's provider");
  });

  it("offers the reviewer's open notes only while it still asked for changes", () => {
    const findings = "Findings:\n- the visit section has no opening hours\n* the hero image has no alt text\n1. links open in the same tab\nnot a note\n- the visit section has no opening hours";
    expect(reviewerNotes(findings)).toEqual([
      "the visit section has no opening hours",
      "the hero image has no alt text",
      "links open in the same tab",
    ]);
    expect(reviewerNotes(Array.from({ length: 9 }, (_, i) => `- note ${i}`).join("\n"))).toHaveLength(6);
    expect(changesStillAsked([{ kind: "notice", text: "Verdict: passed" }, { kind: "notice", text: "Verdict: changes requested" }])).toBe(true);
    expect(changesStillAsked([{ kind: "notice", text: "Verdict: changes requested" }, { kind: "notice", text: "Verdict: passed" }])).toBe(false);
    expect(changesStillAsked([{ kind: "text", text: "Verdict: changes requested" }])).toBe(false);
  });

  it("sends back what was typed, then each chosen note verbatim", () => {
    expect(changesFeedback("  add the hours  ", ["the hero image has no alt text"])).toBe(
      "add the hours\n\nReviewer's notes the director chose:\n- the hero image has no alt text",
    );
    expect(changesFeedback("", ["a"])).toBe("Reviewer's notes the director chose:\n- a");
    expect(changesFeedback("only mine", [])).toBe("only mine");
    expect(changesFeedback(" ", [])).toBe("");
  });

  it("reads an amount strictly", () => {
    expect(strictAmount("3")).toBe(3);
    expect(strictAmount("$4.50")).toBe(4.5);
    for (const no of ["5e2", "3,50", "1.234", "", "abc", "-2", "2."]) expect(strictAmount(no), no).toBeNull();
  });

  it("prices a round of changes from First increment on", () => {
    const per = [
      { position: 0, lowUsd: 0.05, highUsd: 0.1 },
      { position: 2, lowUsd: 0.1, highUsd: 0.25 },
      { position: 3, lowUsd: 0.05, highUsd: 0.15 },
      { position: 4, lowUsd: 0.05, highUsd: 0.1 },
    ];
    const r = roundEstimate(per, 2)!;
    expect(r.low).toBeCloseTo(0.2);
    expect(r.high).toBeCloseTo(0.5);
    expect(roundEstimate([{ position: 2, lowUsd: null, highUsd: null }], 2)).toBeNull();
  });
});
