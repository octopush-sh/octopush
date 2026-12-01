import { describe, it, expect } from "vitest";
import {
  AGENT_NAMES,
  SESSION_HEADER_MIN_ROWS,
  SESSION_HEADER_PX,
  sessionHeaderFacts,
  sessionHeaderFits,
  shortPath,
  versionApplies,
  type SessionHeaderInput,
} from "./sessionHeader";

const base: SessionHeaderInput = {
  busy: true,
  command: "claude",
  workspacePath: "/Users/sample-person/code/sample-app/.octopus-worktrees/fix-login",
  installedVersions: { claude: "2.1.330", codex: "0.71.0" },
  model: "claude-opus-5-5",
};

describe("sessionHeaderFacts", () => {
  it("names the agent, its version, its model and the worktree", () => {
    expect(sessionHeaderFacts(base)).toEqual({
      cli: "claude",
      name: "Claude Code",
      version: "2.1.330",
      model: "claude-opus-5-5",
      path: "~/code/sample-app/.octopus-worktrees/fix-login",
      fullPath: base.workspacePath,
    });
  });

  it("gives a plain shell, a dev server or an exited agent no header", () => {
    expect(sessionHeaderFacts({ ...base, busy: false })).toBeNull();
    expect(sessionHeaderFacts({ ...base, command: null })).toBeNull();
    expect(sessionHeaderFacts({ ...base, command: "npm run dev" })).toBeNull();
    expect(sessionHeaderFacts({ ...base, command: "vim notes.md" })).toBeNull();
  });

  it("leaves out a version it doesn't know, rather than guess one", () => {
    const f = sessionHeaderFacts({ ...base, installedVersions: {} })!;
    expect(f.version).toBeNull();
    expect(f.name).toBe("Claude Code");
    expect(sessionHeaderFacts({ ...base, installedVersions: { claude: null } })!.version).toBeNull();
  });

  it("leaves out the installed version when the session may run another copy", () => {
    // npx fetches its own copy of the CLI: the installed version says nothing about it.
    expect(sessionHeaderFacts({ ...base, command: "npx claude" })!.version).toBeNull();
    // Another agent's version is never borrowed.
    expect(sessionHeaderFacts({ ...base, command: "aider", installedVersions: { claude: "2.1.330" } })!.version).toBeNull();
  });

  it("leaves out a model it doesn't know, or a blank one", () => {
    expect(sessionHeaderFacts({ ...base, model: null })!.model).toBeNull();
    expect(sessionHeaderFacts({ ...base, model: "  " })!.model).toBeNull();
  });

  it("names every agent CLI the session roles recognise", () => {
    expect(sessionHeaderFacts({ ...base, command: "codex", model: null })).toMatchObject({
      cli: "codex",
      name: "Codex",
      version: "0.71.0",
      model: null,
    });
    for (const cli of ["claude", "codex", "aider", "gemini", "opencode", "cursor-agent"]) {
      expect(sessionHeaderFacts({ ...base, command: cli })!.name).toBe(AGENT_NAMES[cli]);
    }
  });

  it("matches the installed version only to the bare binary, by any path", () => {
    expect(versionApplies("claude", "claude")).toBe(true);
    expect(versionApplies("/opt/homebrew/bin/claude resume", "claude")).toBe(true);
    expect(versionApplies("npx claude", "claude")).toBe(false);
    expect(versionApplies(null, "claude")).toBe(false);
    expect(versionApplies("", "claude")).toBe(false);
  });
});

describe("shortPath", () => {
  it("shows the home folder as ~, and anything else as it is", () => {
    expect(shortPath("/Users/sample-person/code/x")).toBe("~/code/x");
    expect(shortPath("/Users/sample-person")).toBe("~");
    expect(shortPath("/opt/work/x")).toBe("/opt/work/x");
  });
});

describe("sessionHeaderFits: the header never steals rows when space is short", () => {
  const row = 13 * 1.45;

  it("shows the header only while the pane keeps a full screen of rows beneath it", () => {
    const enough = SESSION_HEADER_PX + 2 * 12 + SESSION_HEADER_MIN_ROWS * row;
    expect(sessionHeaderFits(enough, row, 12)).toBe(true);
    expect(sessionHeaderFits(enough - 1, row, 12)).toBe(false);
  });

  it("folds in a stacked split and in a short window, and shows in a tall pane", () => {
    expect(sessionHeaderFits(320, row, 12)).toBe(false);
    expect(sessionHeaderFits(900, row, 12)).toBe(true);
  });

  it("folds where nothing has been measured yet", () => {
    expect(sessionHeaderFits(0, row)).toBe(false);
    expect(sessionHeaderFits(900, 0)).toBe(false);
  });
});
