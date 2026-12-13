import { describe, expect, it } from "vitest";
import {
  repoHooksApprovedLine, repoHooksApproval, repoHooksItems, repoHooksLine, repoHooksSkippedLine, skippedOnRepoHooks,
} from "./repoHooks";
import type { RepoHooksNotice } from "./ipc";

describe("a Routine skipped on repo hooks (#1620)", () => {
  it("matches only the two skip outcomes the scheduler records", () => {
    expect(skippedOnRepoHooks("repo hooks changed since approved")).toBe(true);
    expect(skippedOnRepoHooks("repo hooks not approved")).toBe(true);
    expect(skippedOnRepoHooks("dispatched")).toBe(false);
    expect(skippedOnRepoHooks(null)).toBe(false);
  });

  it("says why by approval", () => {
    const base = { hooks: [{ event: "Stop", matcher: null, kind: "command", runs: "x" }], servers: [], skillShells: [], hash: "h", wontLoad: [] };
    expect(repoHooksSkippedLine({ ...base, acknowledged: false, changedSinceAck: true } as RepoHooksNotice))
      .toBe("Skipped: this repo's hooks changed since you approved them.");
    expect(repoHooksSkippedLine({ ...base, acknowledged: false, changedSinceAck: false } as RepoHooksNotice))
      .toBe("Skipped: this repo's hooks aren't approved yet.");
  });
});

const notice = (
  hooks: RepoHooksNotice["hooks"],
  servers: RepoHooksNotice["servers"],
  skillShells: RepoHooksNotice["skillShells"] = [],
  wontLoad: string[] = [],
): RepoHooksNotice => ({ hooks, servers, skillShells, hash: "h", wontLoad });

describe("repoHooksLine", () => {
  it("counts hooks, the status line and servers", () => {
    const two = notice(
      [
        { event: "PreToolUse", matcher: "Bash", kind: "command", runs: "a" },
        { event: "Stop", matcher: null, kind: "http", runs: "https://x" },
      ],
      [{ name: "db", runs: "npx db" }, { name: "docs", runs: "https://d" }],
    );
    expect(repoHooksLine(two, false)).toBe("This repo's own Claude Code config runs 2 hooks and 2 MCP servers.");
    expect(repoHooksLine(notice([], [{ name: "db", runs: "npx db" }]), false)).toBe("This repo's own Claude Code config runs 1 MCP server.");
    expect(repoHooksLine(notice([{ event: "statusLine", matcher: null, kind: "status_line", runs: "s" }], []), true)).toBe(
      "This repo's own Claude Code config runs a status line, and it runs inside the sandbox.",
    );
  });

  it("counts skill shell commands", () => {
    const one = [{ skill: "deploy", command: "git status" }];
    expect(repoHooksLine(notice([], [], one), false)).toBe("This repo's own Claude Code config runs 1 skill shell command.");
    expect(
      repoHooksLine(notice([{ event: "Stop", matcher: null, kind: "command", runs: "a" }], [{ name: "db", runs: "x" }], [...one, ...one]), false),
    ).toBe("This repo's own Claude Code config runs 1 hook, 1 MCP server and 2 skill shell commands.");
  });

  it("says files won't load when nothing runs", () => {
    const huge = [".claude/skills/huge/SKILL.md"];
    expect(repoHooksLine(notice([], [], [], huge), false)).toBe(
      "Some of this repo's own Claude Code files won't load in Claude CLI stages.",
    );
    // Something runs: the line counts it, and the files are listed apart.
    expect(repoHooksLine(notice([], [{ name: "db", runs: "x" }], [], huge), false)).toBe(
      "This repo's own Claude Code config runs 1 MCP server.",
    );
    expect(repoHooksItems(notice([], [], [], huge))).toEqual([]);
  });
});

describe("repoHooksApproval (#1596)", () => {
  const runs = notice([{ event: "Stop", matcher: null, kind: "command", runs: "a" }], [{ name: "db", runs: "x" }]);

  it("reads the approval state, and has nothing to approve when nothing runs", () => {
    expect(repoHooksApproval(runs)).toBe("pending");
    expect(repoHooksApproval({ ...runs, acknowledged: false, changedSinceAck: false })).toBe("pending");
    expect(repoHooksApproval({ ...runs, acknowledged: true })).toBe("approved");
    expect(repoHooksApproval({ ...runs, acknowledged: false, changedSinceAck: true })).toBe("changed");
    expect(repoHooksApproval({ ...notice([], [], [], ["x"]), acknowledged: false, changedSinceAck: true })).toBe("none");
  });

  it("says what an approved version runs in one line", () => {
    expect(repoHooksApprovedLine(runs)).toBe("Runs 1 hook and 1 MCP server you approved");
    expect(repoHooksApprovedLine(notice([], [], [{ skill: "s", command: "ls" }]))).toBe("Runs 1 skill shell command you approved");
  });
});

describe("repoHooksItems", () => {
  it("names each entry's event, matcher and what it runs", () => {
    expect(
      repoHooksItems(notice(
        [
          { event: "PostToolUse", matcher: null, kind: "mcp_tool", runs: "linter · lint_file" },
          { event: "PreToolUse", matcher: "Bash", kind: "command", runs: "./guard.sh" },
        ],
        [{ name: "db", runs: "npx -y db-mcp" }],
      )),
    ).toEqual(["PostToolUse · linter · lint_file", "PreToolUse Bash · ./guard.sh", "MCP db · npx -y db-mcp"]);
  });

  it("lists skill shell commands as running when the skill loads, after the rest", () => {
    expect(
      repoHooksItems(notice(
        [],
        [{ name: "db", runs: "npx db" }],
        [{ skill: "deploy", command: "git status --short" }, { skill: "db/reset", command: "dropdb app\ncreatedb app" }],
      )),
    ).toEqual([
      "MCP db · npx db",
      "Runs as the skill loads · /deploy · git status --short",
      "Runs as the skill loads · /db/reset · dropdb app; createdb app",
    ]);
  });
});
