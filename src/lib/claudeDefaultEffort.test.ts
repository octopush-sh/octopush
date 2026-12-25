import { describe, expect, it } from "vitest";
import { claudeDefaultEffort, claudeDefaultEffortNote, pinEffortDraft, runsOnClaude56 } from "./claudeDefaultEffort";

describe("runsOnClaude56", () => {
  it("knows Opus 5.6 and Sonnet 5.6 by id, suffix, snapshot, prefix or alias", () => {
    for (const m of ["claude-opus-5-6", "claude-sonnet-5-6", "claude-sonnet-5-6[1m]", "claude-opus-5-6-20261201", "anthropic/claude-sonnet-5-6", "opus", "Sonnet", "opusplan", "sonnet[1m]"]) {
      expect(runsOnClaude56(m), m).toBe(true);
    }
    for (const m of ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5", "haiku", "claude-sonnet-5-60", "gpt-5.5", "default"]) {
      expect(runsOnClaude56(m), m).toBe(false);
    }
  });
});

describe("claudeDefaultEffort", () => {
  const v = "2.1.354";
  it("says medium for a Claude Code CLI stage with no effort on 5.6, from 2.1.354", () => {
    expect(claudeDefaultEffort("cli", "claude-sonnet-5-6", null, null, v)).toBe("medium");
    expect(claudeDefaultEffort("cli", "opus", undefined, null, "2.1.360")).toBe("medium");
    expect(claudeDefaultEffort("cli", "claude-opus-5-6", null, null, "2.2.0")).toBe("medium");
  });

  it("says nothing otherwise", () => {
    // Its own level, an older or unknown Claude Code, a 5.5 model, the API.
    expect(claudeDefaultEffort("cli", "claude-sonnet-5-6", "high", null, v)).toBeNull();
    expect(claudeDefaultEffort("cli", "claude-sonnet-5-6", null, null, "2.1.353")).toBeNull();
    expect(claudeDefaultEffort("cli", "claude-sonnet-5-6", null, null, null)).toBeNull();
    expect(claudeDefaultEffort("cli", "claude-sonnet-5-5", null, null, v)).toBeNull();
    expect(claudeDefaultEffort("api", "claude-sonnet-5-6", null, null, v)).toBeNull();
    // An organization's lock has its own note; a cap below medium moves it.
    expect(claudeDefaultEffort("cli", "claude-sonnet-5-6", null, { locked: "high", max: null }, v)).toBeNull();
    expect(claudeDefaultEffort("cli", "claude-sonnet-5-6", null, { locked: null, max: "low" }, v)).toBeNull();
    expect(claudeDefaultEffort("cli", "claude-sonnet-5-6", null, { locked: null, max: "high" }, v)).toBe("medium");
  });

  it("words the note", () => {
    expect(claudeDefaultEffortNote("medium")).toBe("Effort: Claude Code's default (medium)");
  });
});

describe("pinEffortDraft", () => {
  const stage = (position: number, effort: string | null) => ({
    id: `s${position}`, pipelineId: "p", position, role: "plan", agentModel: "claude-sonnet-5-6", substrate: "cli",
    checkpoint: false, loopTargetPosition: null, loopMaxIterations: 0, loopMode: null, maxIterations: 25,
    posX: null, posY: null, parents: [], tools: null, customName: null, instructions: null, effort,
  });
  const pipeline = (isBuiltin: boolean) => ({
    pipeline: { id: "p", name: "Crew", description: "d", isBuiltin, createdAt: "" },
    stages: [stage(1, null), stage(0, "high")],
  }) as any;

  it("pins the level on that stage only and keeps the rest", () => {
    const d = pinEffortDraft(pipeline(false), 1, "medium");
    expect(d.pipelineId).toBe("p");
    expect(d.name).toBe("Crew");
    expect(d.stages.map((s) => s.effort)).toEqual(["high", "medium"]);
  });

  it("forks a builtin under the builder's copy name", () => {
    expect(pinEffortDraft(pipeline(true), 1, "medium").name).toBe("Crew (custom)");
  });
});
