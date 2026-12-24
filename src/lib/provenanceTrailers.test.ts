import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RunStage } from "./ipc";

const ipcMock = vi.hoisted(() => ({
  listFileEdits: vi.fn(),
  listRuns: vi.fn(),
  listRoles: vi.fn(),
  getMessage: vi.fn(),
  getRun: vi.fn(),
  commitDiff: vi.fn(),
  gitLog: vi.fn(),
}));
vi.mock("./ipc", () => ({ ipc: ipcMock }));

import {
  DEFAULT_TRAILER_FORMAT,
  commitPaths,
  diffSections,
  formatTrailer,
  loadWriters,
  provenanceTrailers,
  stageWriters,
  talkWriters,
  trailerFormatError,
} from "./provenanceTrailers";

const STAGE: RunStage = {
  id: "st", runId: "r1", position: 0, role: "plan", agentModel: "m", substrate: "api",
  checkpoint: false, status: "done", inputTokens: 0, outputTokens: 0, costUsd: 0,
  artifact: null, feedback: null, error: null, startedAt: null, finishedAt: null,
  loopTargetPosition: null, loopMaxIterations: 0, loopMode: null, loopIterations: 0, maxIterations: 25,
  diffSnapshot: null, parents: [], tools: null, customName: null, instructions: null,
  sessionId: null, baselineCommit: null, escalated: false,
};
const stage = (over: Partial<RunStage>): RunStage => ({ ...STAGE, ...over });

const fileDiff = (path: string, line: string) =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+${line}\n`;

const ROLES = [
  { key: "plan", environment: "worktree" as const },
  { key: "implement", environment: "worktree" as const },
  { key: "review", environment: "worktree" as const },
  { key: "pull_request", environment: "action" as const },
];

// The issue's mixed crew: a Sonnet plan, a Codex implement, an Opus review.
const MIXED_CREW = [
  stage({ position: 0, role: "plan", agentModel: "claude-sonnet-5-5", substrate: "api" }),
  stage({ position: 1, role: "implement", agentModel: "gpt-5.5-codex", substrate: "cli", diffSnapshot: fileDiff("src/a.ts", "new") }),
  stage({ position: 2, role: "review", agentModel: "claude-opus-5-5", substrate: "cli" }),
];

describe("stageWriters", () => {
  it("names only the stages that changed files: a mixed crew yields its implementer", () => {
    expect(stageWriters(MIXED_CREW, ROLES)).toEqual([{ model: "gpt-5.5-codex", tool: "Codex", files: ["src/a.ts"] }]);
  });

  it("names every stage that was writing at the same time, but never one that ships (#1944)", () => {
    const diffSnapshot = fileDiff("src/a.ts", "a1") + fileDiff("src/b.ts", "b1");
    const co = (id: string, position: number) => ({ stageId: id, position, name: id, beside: true });
    // The first to finish has both files in its snapshot; the other adds none.
    const writers = stageWriters(
      [
        stage({ id: "a", position: 1, role: "implement", agentModel: "claude-sonnet-5-5", substrate: "cli", diffSnapshot, coWriters: [co("b", 2), co("ship", 3)] }),
        stage({ id: "b", position: 2, role: "implement", agentModel: "claude-opus-5-5", substrate: "cli", diffSnapshot, coWriters: [co("a", 1)] }),
        stage({ id: "ship", position: 3, role: "pull_request", agentModel: "claude-haiku-5-5" }),
      ],
      ROLES,
    );
    const files = ["src/a.ts", "src/b.ts"];
    expect(writers).toEqual([
      { model: "claude-sonnet-5-5", tool: "Claude Code", files },
      { model: "claude-opus-5-5", tool: "Claude Code", files },
    ]);
  });

  it("gives each stage only the files it changed after the stage before it", () => {
    const one = fileDiff("src/a.ts", "a1");
    const two = one + fileDiff("src/b.ts", "b1");
    const writers = stageWriters(
      [
        stage({ position: 0, role: "implement", agentModel: "claude-sonnet-5-5", substrate: "cli", diffSnapshot: one }),
        stage({ position: 1, role: "implement", agentModel: "claude-opus-5-5", substrate: "cli", diffSnapshot: two }),
        // Same snapshot as before: a stage that touched nothing names nobody.
        stage({ position: 2, role: "implement", agentModel: "claude-haiku-5-5", substrate: "api", diffSnapshot: two }),
      ],
      ROLES,
    );
    expect(writers).toEqual([
      { model: "claude-sonnet-5-5", tool: "Claude Code", files: ["src/a.ts"] },
      { model: "claude-opus-5-5", tool: "Claude Code", files: ["src/b.ts"] },
    ]);
  });

  it("leaves out an Action stage, and names the model a stage really ran on", () => {
    const writers = stageWriters(
      [
        stage({ position: 0, role: "implement", agentModel: "claude-sonnet-5-5", ranModel: "claude-opus-5-5", substrate: "cli", diffSnapshot: fileDiff("a", "1") }),
        stage({ position: 1, role: "pull_request", agentModel: "claude-haiku-5-5", substrate: "cli", diffSnapshot: fileDiff("a", "2") }),
        stage({ position: 2, role: "implement", agentModel: "claude-haiku-5-5", escalated: true, escalateModel: "claude-sonnet-5-5", diffSnapshot: fileDiff("a", "3") }),
      ],
      ROLES,
    );
    expect(writers.map((w) => [w.model, w.tool])).toEqual([
      ["claude-opus-5-5", "Claude Code"],
      ["claude-sonnet-5-5", "Octopush"],
    ]);
  });

  it("names nobody for a stage that finished before the last commit, but still compares with its snapshot", () => {
    const one = fileDiff("src/a.ts", "a1");
    const since = Date.parse("2026-11-28T12:00:00Z");
    const writers = stageWriters(
      [
        stage({ position: 0, role: "implement", agentModel: "claude-sonnet-5-5", finishedAt: "2026-11-28T11:00:00Z", diffSnapshot: one }),
        stage({ position: 1, role: "implement", agentModel: "claude-opus-5-5", finishedAt: "2026-11-28T13:00:00Z", diffSnapshot: one + fileDiff("src/b.ts", "b1") }),
      ],
      ROLES,
      since,
    );
    expect(writers).toEqual([{ model: "claude-opus-5-5", tool: "Octopush", files: ["src/b.ts"] }]);
  });

  it("doesn't credit a file that left the diff (it was committed or put back)", () => {
    const writers = stageWriters(
      [
        stage({ position: 0, role: "implement", agentModel: "m1", diffSnapshot: fileDiff("src/a.ts", "1") }),
        stage({ position: 1, role: "implement", agentModel: "m2", diffSnapshot: "" }),
      ],
      ROLES,
    );
    expect(writers.map((w) => w.model)).toEqual(["m1"]);
  });
});

describe("diffSections", () => {
  it("splits a diff per file", () => {
    const s = diffSections(fileDiff("a.ts", "1") + fileDiff("dir/b.ts", "2"));
    expect([...s.keys()]).toEqual(["a.ts", "dir/b.ts"]);
    expect(s.get("dir/b.ts")).toContain("+2");
  });
  it("names a file git quoted in the header as it is on disk", () => {
    const shot = 'diff --git "a/10.11\\342\\200\\257AM.png" "b/10.11\\342\\200\\257AM.png"\nnew file mode 100644\nindex 0000000..1111111\n';
    expect([...diffSections(shot).keys()]).toEqual(["10.11\u202fAM.png"]);
  });
});

describe("talkWriters", () => {
  it("groups Talk's edits by the turn's model and skips turns with none", () => {
    const edits = [
      { id: 1, workspaceId: "w", filePath: "a.ts", toolName: "edit_file", messageId: 7, createdAt: "t" },
      { id: 2, workspaceId: "w", filePath: "b.ts", toolName: "write_file", messageId: 8, createdAt: "t" },
      { id: 3, workspaceId: "w", filePath: "c.ts", toolName: "write_file", messageId: 9, createdAt: "t" },
      { id: 4, workspaceId: "w", filePath: "d.ts", toolName: "write_file", messageId: null, createdAt: "t" },
    ];
    const modelOf = new Map<number, string | null>([[7, "m1"], [8, "m1"], [9, null]]);
    expect(talkWriters(edits, modelOf)).toEqual([{ model: "m1", tool: "Octopush", files: ["a.ts", "b.ts"] }]);
  });
});

describe("trailers", () => {
  const writers = [
    { model: "gpt-5.5-codex", tool: "Codex", files: ["src/a.ts"] },
    { model: "claude-opus-5-5", tool: "Claude Code", files: ["src/other.ts"] },
    { model: "gpt-5.5-codex", tool: "Codex", files: ["src/b.ts"] },
  ];

  it("makes one default trailer per distinct model that touched a committed file", () => {
    expect(provenanceTrailers(writers, ["src/a.ts", "src/b.ts"], DEFAULT_TRAILER_FORMAT)).toEqual([
      "Assisted-by: gpt-5.5-codex (Codex)",
    ]);
  });

  it("skips a model touching no committed file, and a trailer the message already has", () => {
    expect(provenanceTrailers(writers, ["README.md"], DEFAULT_TRAILER_FORMAT)).toEqual([]);
    const msg = "Fix\n\nassisted-by: gpt-5.5-codex (Codex)\nSigned-off-by: Ada <a@x>";
    expect(provenanceTrailers(writers, ["src/a.ts"], DEFAULT_TRAILER_FORMAT, msg)).toEqual([]);
  });

  it("matches paths exactly: a writer of src/index.ts isn't credited for lib/index.ts", () => {
    const w = [{ model: "m", tool: "t", files: ["src/index.ts"] }];
    expect(provenanceTrailers(w, ["lib/index.ts"], DEFAULT_TRAILER_FORMAT)).toEqual([]);
    expect(provenanceTrailers(w, ["index.ts"], DEFAULT_TRAILER_FORMAT)).toEqual([]);
    expect(provenanceTrailers([{ model: "m", tool: "t", files: ["index.ts"] }], ["src/index.ts"], DEFAULT_TRAILER_FORMAT)).toEqual([]);
    expect(provenanceTrailers(w, ["src/index.ts"], DEFAULT_TRAILER_FORMAT)).toEqual(["Assisted-by: m (t)"]);
  });

  it("follows the project's format", () => {
    expect(formatTrailer("Generated-by: {tool} / {model}", { model: "m", tool: "t" })).toBe("Generated-by: t / m");
  });

  it("refuses a format that isn't a one-line trailer naming the model, and never signs off", () => {
    expect(trailerFormatError(DEFAULT_TRAILER_FORMAT)).toBeNull();
    expect(trailerFormatError("Assisted by {model}")).toMatch(/Key: value/);
    expect(trailerFormatError("Bad key: {model}")).toMatch(/Key: value/);
    expect(trailerFormatError("Assisted-by: x")).toMatch(/\{model\}/);
    expect(trailerFormatError("Assisted-by: {model}\nX: y")).toMatch(/one line/);
    expect(trailerFormatError("Signed-off-by: {model}")).toMatch(/never signs off/);
    expect(formatTrailer("signed-off-by: {model}", { model: "m", tool: "t" })).toBeNull();
  });
});

describe("loading", () => {
  beforeEach(() => {
    for (const f of Object.values(ipcMock)) f.mockReset();
  });

  const commitAt = (iso: string) => ({ sha: "s", shaShort: "s", summary: "", authorName: "", timestampMs: Date.parse(iso) });

  it("reads Talk's edits and the latest runs' stages", async () => {
    ipcMock.gitLog.mockResolvedValue([]);
    ipcMock.listFileEdits.mockResolvedValue([
      { id: 1, workspaceId: "w", filePath: "src/t.ts", toolName: "edit_file", messageId: 7, createdAt: "2026-11-28T09:00:00Z" },
    ]);
    ipcMock.getMessage.mockResolvedValue({ model: "claude-sonnet-5-5" });
    ipcMock.listRuns.mockResolvedValue([{ id: "r1", createdAt: "2026-11-28T10:00:00Z" }]);
    ipcMock.getRun.mockResolvedValue({ run: null, stages: MIXED_CREW });
    ipcMock.listRoles.mockResolvedValue(ROLES);
    const writers = await loadWriters("w", "/w", false);
    expect(ipcMock.getRun).toHaveBeenCalledWith("r1");
    expect(provenanceTrailers(writers, ["src/t.ts", "src/a.ts"], DEFAULT_TRAILER_FORMAT)).toEqual([
      "Assisted-by: claude-sonnet-5-5 (Octopush)",
      "Assisted-by: gpt-5.5-codex (Codex)",
    ]);
  });

  it("names nobody for an edit made before the last commit", async () => {
    ipcMock.gitLog.mockResolvedValue([commitAt("2026-11-28T12:00:00Z")]);
    ipcMock.listFileEdits.mockResolvedValue([
      { id: 1, workspaceId: "w", filePath: "src/a.ts", toolName: "edit_file", messageId: 7, createdAt: "2026-11-28T11:00:00Z" },
      { id: 2, workspaceId: "w", filePath: "src/b.ts", toolName: "edit_file", messageId: 8, createdAt: "2026-11-28T13:00:00Z" },
    ]);
    ipcMock.getMessage.mockImplementation((id: number) => Promise.resolve({ model: id === 7 ? "old-model" : "new-model" }));
    ipcMock.listRuns.mockResolvedValue([]);
    ipcMock.listRoles.mockResolvedValue(ROLES);
    const writers = await loadWriters("w", "/w", false);
    expect(ipcMock.gitLog).toHaveBeenCalledWith("/w", 1, 0);
    expect(ipcMock.getMessage).not.toHaveBeenCalledWith(7);
    // A human's later change to src/a.ts doesn't bring the old model back.
    expect(provenanceTrailers(writers, ["src/a.ts", "src/b.ts"], DEFAULT_TRAILER_FORMAT)).toEqual([
      "Assisted-by: new-model (Octopush)",
    ]);
  });

  it("on an amend, counts from the amended commit's parent", async () => {
    ipcMock.gitLog.mockResolvedValue([commitAt("2026-11-28T12:00:00Z"), commitAt("2026-11-28T10:00:00Z")]);
    ipcMock.listFileEdits.mockResolvedValue([
      { id: 1, workspaceId: "w", filePath: "src/a.ts", toolName: "edit_file", messageId: 7, createdAt: "2026-11-28T11:00:00Z" },
    ]);
    ipcMock.getMessage.mockResolvedValue({ model: "m" });
    ipcMock.listRuns.mockResolvedValue([]);
    ipcMock.listRoles.mockResolvedValue(ROLES);
    const writers = await loadWriters("w", "/w", true);
    expect(ipcMock.gitLog).toHaveBeenCalledWith("/w", 2, 0);
    expect(provenanceTrailers(writers, ["src/a.ts"], DEFAULT_TRAILER_FORMAT)).toEqual(["Assisted-by: m (Octopush)"]);
  });

  it("names nobody when the history can't be read", async () => {
    ipcMock.gitLog.mockRejectedValue(new Error("no repo"));
    ipcMock.listFileEdits.mockResolvedValue([
      { id: 1, workspaceId: "w", filePath: "src/a.ts", toolName: "edit_file", messageId: 7, createdAt: "2026-11-28T11:00:00Z" },
    ]);
    ipcMock.listRuns.mockResolvedValue([]);
    ipcMock.listRoles.mockResolvedValue(ROLES);
    expect(await loadWriters("w", "/w", false)).toEqual([]);
  });

  it("looks up the newest turns first when there are more than it reads", async () => {
    ipcMock.gitLog.mockResolvedValue([]);
    // Oldest first, 60 turns: the newest (id 60) must still be read.
    ipcMock.listFileEdits.mockResolvedValue(Array.from({ length: 60 }, (_, i) => ({
      id: i + 1, workspaceId: "w", filePath: `f${i + 1}.ts`, toolName: "edit_file", messageId: i + 1,
      createdAt: new Date(Date.UTC(2026, 10, 28, 0, i)).toISOString(),
    })));
    ipcMock.getMessage.mockResolvedValue({ model: "m" });
    ipcMock.listRuns.mockResolvedValue([]);
    ipcMock.listRoles.mockResolvedValue(ROLES);
    await loadWriters("w", "/w", false);
    expect(ipcMock.getMessage).toHaveBeenCalledWith(60);
    expect(ipcMock.getMessage).not.toHaveBeenCalledWith(1);
  });

  it("adds the last commit's files on an amend", async () => {
    ipcMock.commitDiff.mockResolvedValue(fileDiff("src/old.ts", "x"));
    expect(await commitPaths("/w", ["src/a.ts"], null)).toEqual(["src/a.ts"]);
    expect(await commitPaths("/w", ["src/a.ts"], "abc1234")).toEqual(["src/a.ts", "src/old.ts"]);
    expect(ipcMock.commitDiff).toHaveBeenCalledWith("/w", "abc1234");
  });
});
