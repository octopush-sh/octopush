import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RunDetail, RunStage, StageIteration } from "./ipc";

const ipcMock = vi.hoisted(() => ({
  listRuns: vi.fn(),
  listRoles: vi.fn(),
  getRun: vi.fn(),
  listStageIterations: vi.fn(),
  provenanceTrailerFormat: vi.fn(),
  gitLog: vi.fn(),
  commitDiff: vi.fn(),
}));
vi.mock("./ipc", () => ({ ipc: ipcMock }));

import {
  OUTSIDE,
  attributeSnapshots,
  attributeTrailers,
  attributionOf,
  changedByKey,
  changedByLine,
  changedByTitle,
  loadCrewAttribution,
  lastTouchEvidence,
  runSnapshots,
  trailerMatcher,
  trailerModels,
} from "./changedBy";
import { changedByGroups, changedByPathKeys } from "../hooks/useChangedByView";

const STAGE: RunStage = {
  id: "st", runId: "r1", position: 0, role: "plan", agentModel: "m", substrate: "api",
  checkpoint: false, status: "done", inputTokens: 0, outputTokens: 0, costUsd: 0,
  artifact: null, feedback: null, error: null, startedAt: null, finishedAt: null,
  loopTargetPosition: null, loopMaxIterations: 0, loopMode: null, loopIterations: 0, maxIterations: 25,
  diffSnapshot: null, parents: [], tools: null, customName: null, instructions: null,
  sessionId: null, baselineCommit: null, escalated: false,
};
const stage = (over: Partial<RunStage>): RunStage => ({ ...STAGE, ...over });

const ITER: StageIteration = {
  id: "i", runId: "r1", stageId: "st", iteration: 1, role: "implement", agentModel: "m", status: "done",
  artifact: null, error: null, costUsd: 0, inputTokens: 0, outputTokens: 0, closingFeedback: null,
  createdAt: "2026-12-01T10:00:00Z", diffSnapshot: null,
};
const iter = (over: Partial<StageIteration>): StageIteration => ({ ...ITER, ...over });

const fileDiff = (path: string, line: string) =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+${line}\n`;

const ROLES = [
  { key: "plan", label: "plan", environment: "worktree" as const },
  { key: "implement", label: "implement", environment: "worktree" as const },
  { key: "test", label: "test", environment: "worktree" as const },
  { key: "review", label: "review", environment: "worktree" as const },
  { key: "pull_request", label: "pull request", environment: "action" as const },
];

const detail = (stages: RunStage[], task = "Add login"): RunDetail => ({
  run: { id: "r1", task } as RunDetail["run"],
  stages,
});

// A crew whose implement looped back once: attempt 1 wrote a.ts and b.ts,
// the review sent it back, attempt 2 (on a cheaper local model) rewrote
// a.ts only. The test stage then wrote its test.
const A1 = fileDiff("src/a.ts", "a1") + fileDiff("src/b.ts", "b1");
const A2 = fileDiff("src/a.ts", "a2") + fileDiff("src/b.ts", "b1");
const T1 = A2 + fileDiff("src/a.test.ts", "t1");
const LOOPED = detail([
  stage({ id: "impl", position: 1, role: "implement", agentModel: "qwen3-coder:30b", finishedAt: "2026-12-01T11:00:00Z", diffSnapshot: A2 }),
  stage({ id: "rev", position: 2, role: "review", agentModel: "claude-opus-5-5", finishedAt: "2026-12-01T11:10:00Z" }),
  stage({ id: "tst", position: 3, role: "test", agentModel: "claude-haiku-5-5", finishedAt: "2026-12-01T11:20:00Z", diffSnapshot: T1 }),
]);
const LOOPED_ITERS = {
  impl: [iter({ stageId: "impl", iteration: 1, agentModel: "claude-sonnet-5-5", createdAt: "2026-12-01T10:30:00Z", diffSnapshot: A1 })],
};

describe("attributeSnapshots", () => {
  it("a crew's screenshot, whose name git quotes, is the stage's, not changed outside the crew (#1890)", () => {
    const shot = (id: string) =>
      `diff --git "a/10.11\\342\\200\\257AM.png" "b/10.11\\342\\200\\257AM.png"\nnew file mode 100644\nindex 0000000..${id}\nBinary files /dev/null and "b/10.11\\342\\200\\257AM.png" differ\n`;
    const map = attributeSnapshots(runSnapshots(detail([
      stage({ id: "a", role: "implement", finishedAt: "2026-12-01T10:00:00Z", diffSnapshot: shot("1111111") }),
    ]), {}, ROLES));
    expect(map.get("10.11\u202fAM.png")?.last.stage).toBe("implement");
  });
  it("maps each file to the stage attempt that last changed it, across a loop-back", () => {
    const map = attributeSnapshots(runSnapshots(LOOPED, LOOPED_ITERS, ROLES));
    expect(map.get("src/a.ts")?.last).toMatchObject({ stage: "implement", model: "qwen3-coder:30b", loop: 2 });
    // b.ts was the same in loop 2: loop 1 still wrote it last.
    expect(map.get("src/b.ts")?.last).toMatchObject({ stage: "implement", model: "claude-sonnet-5-5", loop: 1 });
    expect(map.get("src/a.test.ts")?.last).toMatchObject({ stage: "test", model: "claude-haiku-5-5", loop: 1 });
    // The same stage twice is one stage, not "also implement".
    expect(map.get("src/a.ts")?.earlier).toEqual([]);
  });

  it("lets the last of two stages win and keeps the first in the list", () => {
    const one = fileDiff("src/a.ts", "a1");
    const two = fileDiff("src/a.ts", "a-fixed");
    const map = attributeSnapshots(
      runSnapshots(
        detail([
          stage({ id: "s1", position: 1, role: "implement", agentModel: "claude-haiku-5-5", finishedAt: "2026-12-01T11:00:00Z", diffSnapshot: one }),
          stage({ id: "s2", position: 2, role: "test", agentModel: "gpt-5.5-codex", finishedAt: "2026-12-01T11:05:00Z", diffSnapshot: two }),
        ]),
        {},
        ROLES,
      ),
    );
    const a = map.get("src/a.ts")!;
    expect(a.last).toMatchObject({ stage: "test", model: "gpt-5.5-codex" });
    expect(a.earlier).toEqual(["implement"]);
    expect(changedByLine(a)).toBe("test · gpt-5.5-codex · also implement");
  });

  it("names nobody for an Action stage, a pending stage or one with no time", () => {
    const snaps = runSnapshots(
      detail([
        stage({ id: "pr", position: 4, role: "pull_request", finishedAt: "2026-12-01T12:00:00Z", diffSnapshot: fileDiff("x.ts", "1") }),
        stage({ id: "p", position: 1, role: "implement", status: "pending", finishedAt: "2026-12-01T12:00:00Z", diffSnapshot: fileDiff("y.ts", "1") }),
        stage({ id: "n", position: 2, role: "implement", diffSnapshot: fileDiff("z.ts", "1") }),
      ]),
      {},
      ROLES,
    );
    expect(attributeSnapshots(snaps).size).toBe(0);
  });

  it("uses a stage's own name and its escalation model", () => {
    const map = attributeSnapshots(
      runSnapshots(
        detail([
          stage({ id: "s", role: "implement", customName: "Backend", agentModel: "claude-haiku-5-5", escalated: true, escalateModel: "claude-opus-5-5", finishedAt: "2026-12-01T11:00:00Z", diffSnapshot: fileDiff("a.ts", "1") }),
        ]),
        {},
        ROLES,
      ),
    );
    expect(map.get("a.ts")?.last).toMatchObject({ stage: "Backend", model: "claude-opus-5-5" });
  });
});

describe("trailers", () => {
  it("reads the model from the default format and from a custom one", () => {
    expect(trailerModels("Fix\n\nAssisted-by: claude-haiku-5-5 (Claude Code)\nAssisted-by: gpt-5.5 (Codex)\n", ["Assisted-by: {model} ({tool})"])).toEqual([
      "claude-haiku-5-5",
      "gpt-5.5",
    ]);
    expect(trailerModels("Fix\n\nCo-written-with: qwen3-coder:30b via Octopush", ["Co-written-with: {model} via {tool}"])).toEqual(["qwen3-coder:30b"]);
    expect(trailerModels("Assisted-by is mentioned in prose", ["Assisted-by: {model} ({tool})"])).toEqual([]);
    expect(trailerMatcher("Reviewed: yes")).toBeNull();
  });

  it("gives a path its newest commit's models, and nobody when that commit has no trailer", () => {
    const map = attributeTrailers([
      { shortSha: "c3", models: [], paths: ["b.ts"] },
      { shortSha: "c2", models: ["claude-sonnet-5-5", "claude-haiku-5-5"], paths: ["a.ts", "b.ts"] },
      { shortSha: "c1", models: ["gpt-5.5"], paths: ["a.ts", "c.ts"] },
    ]);
    expect(map.get("a.ts")).toEqual({
      last: { stage: null, model: "claude-haiku-5-5", loop: 1, task: null, commit: "c2" },
      earlier: ["claude-sonnet-5-5"],
    });
    expect(map.has("b.ts")).toBe(false);
    expect(map.get("c.ts")?.last.model).toBe("gpt-5.5");
    expect(changedByLine(map.get("c.ts")!)).toBe("gpt-5.5 · from its commit's trailer");
  });

  it("is a fallback for committed work only", () => {
    const data = {
      snapshots: {},
      trailers: { "a.ts": { last: { stage: null, model: "m", loop: 1, task: null, commit: "c1" }, earlier: [] } },
      crew: true,
    };
    expect(attributionOf(data, "a.ts", true)?.last.model).toBe("m");
    expect(attributionOf(data, "a.ts", false)).toBeNull();
  });
});

describe("the line and its groups", () => {
  it("reads loop, vendor and outside the crew", () => {
    const a = { last: { stage: "implement", model: "claude-haiku-5-5", loop: 2, task: "Add login", commit: null }, earlier: [] };
    expect(changedByLine(a)).toBe("implement · claude-haiku-5-5 · loop 2");
    expect(changedByTitle(a)).toBe("Last changed by the implement stage on claude-haiku-5-5 (Anthropic), loop 2, in the run “Add login”.");
    expect(changedByLine(null)).toBe("changed outside the crew");
    expect(changedByKey(null)).toBe(OUTSIDE);
  });

  it("groups files by their last stage, most files first, outside the crew last", () => {
    const touch = (stage: string) => ({ last: { stage, model: "m", loop: 1, task: null, commit: null }, earlier: [] });
    const groups = changedByGroups(
      new Map([
        ["a", touch("test")],
        ["b", null],
        ["c", touch("implement")],
        ["d", touch("implement")],
      ]),
    );
    expect(groups).toEqual([
      { key: "implement", label: "implement", files: 2 },
      { key: "test", label: "test", files: 1 },
      { key: OUTSIDE, label: "outside the crew", files: 1 },
    ]);
    expect(changedByGroups(null)).toEqual([]);
  });

  it("keys each file by its group, null outside the crew (#1581)", () => {
    const touch = (stage: string | null, model = "m") => ({ last: { stage, model, loop: 1, task: null, commit: null }, earlier: [] });
    expect(
      changedByPathKeys(
        new Map([
          ["a", touch("implement")],
          ["b", null],
          ["c", touch(null, "claude-sonnet-5-5")],
        ]),
      ),
    ).toEqual({ a: "implement", b: null, c: "claude-sonnet-5-5" });
    expect(changedByPathKeys(null)).toEqual({});
  });
});

describe("lastTouchEvidence", () => {
  const ran = { checks: [], unbacked: [{ class: "test" as const, state: "not_run" as const }] };
  it("is the evidence of the stage that last changed the diff, not a later reader", () => {
    const withEvidence = detail([
      ...LOOPED.stages.map((s) => (s.id === "tst" ? { ...s, evidence: ran } : s)),
      stage({ id: "rev2", position: 4, role: "review", finishedAt: "2026-12-01T11:30:00Z", diffSnapshot: T1, evidence: null }),
    ]);
    expect(lastTouchEvidence(runSnapshots(withEvidence, LOOPED_ITERS, ROLES))).toEqual({ stage: "test", evidence: ran });
  });

  it("says nothing when that attempt kept no evidence", () => {
    expect(lastTouchEvidence(runSnapshots(LOOPED, LOOPED_ITERS, ROLES))).toBeNull();
    expect(lastTouchEvidence([])).toBeNull();
  });
});

describe("loadCrewAttribution", () => {
  beforeEach(() => {
    Object.values(ipcMock).forEach((m) => m.mockReset());
    ipcMock.listRoles.mockResolvedValue(ROLES);
    ipcMock.provenanceTrailerFormat.mockResolvedValue(null);
  });

  it("reads every stage's archived attempts", async () => {
    ipcMock.listRuns.mockResolvedValue([{ id: "r1", createdAt: "2026-12-01T09:00:00Z" }]);
    ipcMock.getRun.mockResolvedValue(LOOPED);
    ipcMock.listStageIterations.mockImplementation(async (id: string) => (LOOPED_ITERS as Record<string, StageIteration[]>)[id] ?? []);
    const data = await loadCrewAttribution("w1", "/wt", 0);
    expect(data.crew).toBe(true);
    expect(data.snapshots["src/b.ts"].last.loop).toBe(1);
    expect(ipcMock.gitLog).not.toHaveBeenCalled();
  });

  it("falls back to the trailers when the snapshots are gone", async () => {
    ipcMock.listRuns.mockResolvedValue([]);
    ipcMock.gitLog.mockResolvedValue([
      { sha: "c2full", shaShort: "c2", summary: "Fix", authorName: "A", timestampMs: 2, message: "Fix\n\nAssisted-by: qwen3-coder:30b (Octopush)\n" },
      { sha: "c1full", shaShort: "c1", summary: "Init", authorName: "A", timestampMs: 1, message: "Init" },
    ]);
    ipcMock.commitDiff.mockImplementation(async (_p: string, sha: string) => (sha === "c2full" ? fileDiff("a.ts", "1") : fileDiff("b.ts", "1")));
    const data = await loadCrewAttribution("w1", "/wt", 2);
    expect(data.crew).toBe(true);
    expect(data.snapshots).toEqual({});
    expect(data.trailers["a.ts"].last).toMatchObject({ model: "qwen3-coder:30b", commit: "c2" });
    expect(data.trailers["b.ts"]).toBeUndefined();
  });

  it("says there is no crew when nothing was recorded, and reads no commit diff", async () => {
    ipcMock.listRuns.mockResolvedValue([]);
    ipcMock.gitLog.mockResolvedValue([{ sha: "c1full", shaShort: "c1", summary: "Init", authorName: "A", timestampMs: 1, message: "Init" }]);
    const data = await loadCrewAttribution("w1", "/wt", 1);
    expect(data.crew).toBe(false);
    expect(ipcMock.commitDiff).not.toHaveBeenCalled();
  });
});

describe("stages at work side by side (#1944)", () => {
  const both = fileDiff("src/a.ts", "a1") + fileDiff("src/b.ts", "b1");
  const co = (id: string, position: number, beside = true) => [{ stageId: id, position, name: id.toUpperCase(), beside }];

  it("says a change may be the sibling's, and never tells them apart", () => {
    const d = detail([
      stage({ id: "a", position: 1, role: "implement", finishedAt: "2026-12-01T11:00:00Z", diffSnapshot: both, coWriters: co("b", 2) }),
      stage({ id: "b", position: 2, role: "implement", finishedAt: "2026-12-01T11:05:00Z", diffSnapshot: both, coWriters: co("a", 1) }),
    ], "");
    const a = attributeSnapshots(runSnapshots(d, {}, ROLES)).get("src/b.ts")!;
    expect(changedByLine(a)).toBe("implement · m · side by side with B (stage 3)");
    expect(changedByTitle(a)).toContain("B (stage 3) worked in the same worktree at the same time, so the change may come from there.");
  });

  it("carries the sibling with the last touch's evidence, and nothing when it ran alone", () => {
    const evidence = { checks: [], unbacked: [{ class: "test" as const, state: "not_run" as const }] };
    const last = (coWriters: ReturnType<typeof co>) =>
      lastTouchEvidence(runSnapshots(detail([
        stage({ id: "a", position: 1, role: "implement", finishedAt: "2026-12-01T11:00:00Z", diffSnapshot: both, evidence, coWriters }),
      ]), {}, ROLES));
    expect(last(co("b", 2))).toEqual({ stage: "implement", evidence, beside: "B (stage 3)" });
    expect(last(co("b", 2, false))).toEqual({ stage: "implement", evidence });
  });

  it("reads an archived attempt's own record, and says nothing of a stage that only ran after", () => {
    const d = detail([
      stage({ id: "a", position: 1, role: "implement", finishedAt: "2026-12-01T12:00:00Z", diffSnapshot: both, coWriters: co("b", 2, false) }),
    ]);
    const past = { a: [iter({ stageId: "a", diffSnapshot: fileDiff("src/a.ts", "a0"), coWriters: co("b", 2) })] };
    expect(runSnapshots(d, past, ROLES).map((s) => s.beside)).toEqual(["B (stage 3)", null]);
  });
});
