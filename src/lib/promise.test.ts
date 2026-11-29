import { describe, it, expect } from "vitest";
import {
  approvalsLine,
  consentLines,
  defaultBudget,
  estimateLine,
  firstBuildRanIn,
  cliLines,
  modelCallsGoTo,
  parseBudget,
  promiseKind,
  quotaLine,
  QUOTA_USED_UP,
  underEstimate,
} from "./promise";
import type { ActiveConnection, Connections, RunDetail, RunEstimate } from "./ipc";

const est = (low: number, high: number, extra: Partial<RunEstimate> = {}): RunEstimate => ({
  estimateUsd: (low + high) / 2,
  baselineUsd: 0,
  lowUsd: low,
  highUsd: high,
  perStage: [{ position: 0, role: "plan", model: "m", lowUsd: low, highUsd: high, samples: 3 } as never],
  ...extra,
});

const conn = (id: ActiveConnection["id"], unattendedCapable = true): ActiveConnection => ({ id, model: null, unattendedCapable });

describe("the promise (#1318, B3)", () => {
  it("defaults the budget to twice the estimate's high end, rounded up to 50 cents, between $1 and $5", () => {
    expect(defaultBudget(est(0.3, 0.9))).toBe(2);
    expect(defaultBudget(est(0.3, 0.76))).toBe(2);
    expect(defaultBudget(est(0.1, 0.2))).toBe(1);
    expect(defaultBudget(est(1, 4))).toBe(5);
    expect(defaultBudget(est(0, 0))).toBe(1);
    // Unavailable, or nothing priced: the floor.
    expect(defaultBudget(null)).toBe(1);
    expect(defaultBudget(est(0, 0, { perStage: [{ position: 0, role: "plan", model: "m", lowUsd: null, highUsd: null } as never] }))).toBe(1);
  });

  it("reads a budget only as a positive amount", () => {
    expect(parseBudget("2.00")).toBe(2);
    expect(parseBudget("$3")).toBe(3);
    for (const none of ["", "0", "-1", "abc"]) expect(parseBudget(none)).toBeNull();
  });

  it("notes a budget under the estimate's low end", () => {
    expect(underEstimate(0.2, est(0.3, 0.9))).toBe(true);
    expect(underEstimate(0.3, est(0.3, 0.9))).toBe(false);
    expect(underEstimate(null, est(0.3, 0.9))).toBe(false);
    expect(underEstimate(0.2, null)).toBe(false);
  });

  it("says what the estimate is, a local model's included", () => {
    expect(estimateLine(est(0.3, 0.9), false, false)).toBe("est. $0.30–$0.90");
    expect(estimateLine(null, true, false)).toBe("est. unavailable");
    expect(estimateLine(null, false, false)).toBe("estimating…");
    expect(estimateLine(null, false, true)).toBe("local model · est. $0.00");
  });

  it("counts the run against Free's cap, and says when it is used up", () => {
    expect(quotaLine({ used: 0, limit: 25, remaining: 25 })).toEqual({ text: "1 of your 25 Free runs this month", usedUp: false });
    expect(quotaLine({ used: 7, limit: 25, remaining: 18 })?.text).toBe("8 of your 25 Free runs this month");
    expect(quotaLine({ used: 25, limit: 25, remaining: 0 })).toEqual({ text: QUOTA_USED_UP, usedUp: true });
    // No cap (Pro), or not read yet: no line.
    expect(quotaLine({ used: 3, limit: null, remaining: null })).toBeNull();
    expect(quotaLine(null)).toBeNull();
  });

  it("promises a First build only on a connection that can build unattended, with every model priced", () => {
    expect(promiseKind(conn("anthropic-key"), true, est(0.3, 0.9))).toBe("first_build");
    expect(promiseKind(conn("anthropic-key"), true, null)).toBe("first_build");
    expect(promiseKind(conn("ollama"), true, est(0, 0))).toBe("first_build");
    expect(promiseKind(conn("claude-code", false), true, null)).toBe("cli");
    expect(promiseKind(conn("anthropic-key"), true, est(0.3, 0.9, { unpricedStages: 1 }))).toBe("unpriced");
    expect(promiseKind(conn("anthropic-key"), false, null)).toBe("gated");
  });

  it("gives the consent in the spec's words, with the reviews' two refinements", () => {
    const lines = consentLines("Anthropic", false);
    expect(lines).toEqual([
      "Writes stay in the project folder, temp files and the build's cache.",
      "It can't read your keys, tokens or keychains outside the project folder.",
      "Its commands have no network except services on this Mac (localhost). If you run a local proxy or Docker's TCP API, they can reach it. Model calls go to Anthropic, as always.",
      "Nothing is pushed, published or deployed.",
      "If the crew needs a credential or anything outside this, it stops and asks you.",
      "Octopush tests this boundary before the crew starts, and shows you the result.",
    ]);
    expect(consentLines("Anthropic", true).at(-1)).toBe("This template needs no downloads.");
  });

  it("says only what its sandbox holds for a CLI sign-in", () => {
    const claude = cliLines("claude-code", false);
    expect(claude[0]).toBe("Writes stay in the project folder, temp files, the build's cache and Claude Code's session records.");
    expect(claude).toContain("With a CLI sign-in, reads and the network are not confined. So the crew stops after each stage and you approve it.");
    // Step by step is how a CLI sign-in builds, for good: nothing promises a later unattended mode.
    expect(claude.join(" ")).not.toMatch(/\byet\b|for now|later|soon/i);
    expect(claude).toContain("The budget is checked at every stage.");
    expect(cliLines("codex", false)[0]).toBe("Writes stay in the project folder, temp files and the build's cache.");
    expect(claude.join(" ")).not.toMatch(/keychains|network except/);
    expect(approvalsLine(4)).toBe("4 approvals");
    expect(approvalsLine(1)).toBe("1 approval");
  });

  it("names where model calls go", () => {
    const report = { providers: [{ provider: "compatible", label: "", other: true, candidates: [{ id: "compatible", detail: "my gateway" }] }] } as unknown as Connections;
    expect(modelCallsGoTo(conn("anthropic-key"), null)).toBe("Anthropic");
    expect(modelCallsGoTo(conn("openai-key"), null)).toBe("OpenAI");
    expect(modelCallsGoTo(conn("deepseek-key"), null)).toBe("DeepSeek");
    expect(modelCallsGoTo(conn("ollama"), null)).toBe("Ollama on this Mac");
    expect(modelCallsGoTo(conn("compatible"), report)).toBe("my gateway");
    expect(modelCallsGoTo(conn("compatible"), null)).toBe("your provider");
  });

  it("brings the promise back as the receipt's third row while the build ran on its own", () => {
    const proof = { kind: "boundary" as const, proven: true, at: "t", profile: "x", probes: [{ probe: "connect", label: "connect to the internet", outcome: "refused" as const, at: "t" }] };
    const detail = (extra: Partial<RunDetail>): RunDetail => ({ run: null, stages: [], firstBuild: true, posture: "first_build", boundaryProof: proof, ...extra });
    expect(firstBuildRanIn(detail({ boundaryRefusals: 2 }))).toEqual({
      label: "Ran in",
      value: "a sandbox on this Mac",
      how: "✓ held · 2 attempts refused",
      tone: "kept",
      title: "connect to the internet · refused",
    });
    expect(firstBuildRanIn(detail({ boundaryRefusals: 0 }))?.how).toBe("✓ held");
    expect(firstBuildRanIn(detail({ boundaryRefusals: 1 }))?.how).toBe("✓ held · 1 attempt refused");
    // Step by step since, or never proven: the gated receipt says what happened.
    expect(firstBuildRanIn(detail({ posture: null }))).toBeNull();
    expect(firstBuildRanIn(detail({ boundaryProof: { ...proof, proven: false } }))).toBeNull();
    expect(firstBuildRanIn(null)).toBeNull();
  });
});
