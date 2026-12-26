import { describe, expect, it } from "vitest";
import {
  RUN_WITH_THESE_TITLE, repoHooksApprovedLine, repoHooksApproval, repoHooksApproves, repoHooksCutLine, repoHooksIncompleteLine, repoHooksItems, repoHooksKeptOff,
  repoHooksLine, repoHooksOffItems, repoHooksOffLine, repoHooksOffTitle, repoHooksRows, repoHooksSkippedLine,
  repoHooksUnreadableLine, repoHooksUnreadableReason, runWithTheseTitle, skippedOnRepoHooks,
} from "./repoHooks";
import type { RepoHooksNotice } from "./ipc";

describe("a Routine skipped on repo hooks (#1620)", () => {
  it("matches only the two skip outcomes the scheduler records", () => {
    expect(skippedOnRepoHooks("repo hooks changed since approved")).toBe(true);
    expect(skippedOnRepoHooks("repo hooks not approved")).toBe(true);
    expect(skippedOnRepoHooks("repo hooks not approved · workspace kept: it has a run")).toBe(true);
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

describe("a Routine whose fire couldn't read its repo hooks (#1620)", () => {
  it("reads the reason from the recorded outcome and says how to fix it", () => {
    const reason = repoHooksUnreadableReason("repo hooks unreadable: .claude/settings.json is over 1 MB");
    expect(reason).toBe(".claude/settings.json is over 1 MB");
    expect(repoHooksUnreadableLine(reason!)).toBe(
      "Can't read this repo's hooks: .claude/settings.json is over 1 MB. Fix the file to run this Routine.",
    );
    expect(repoHooksUnreadableReason("repo hooks unreadable: why · workspace kept: it has a run")).toBe("why");
    expect(repoHooksUnreadableReason("repo hooks not approved")).toBeNull();
    expect(repoHooksUnreadableReason(undefined)).toBeNull();
  });
});

describe("what Octopush didn't read (#1899)", () => {
  const base = { hooks: [], servers: [], skillShells: [], hash: "h", wontLoad: [] };
  const hook = { event: "Stop", matcher: null, kind: "command" as const, runs: "a" };
  const link = { path: ".claude/skills/deploy", why: "is a link that leads outside this worktree" };
  const big = { path: ".claude/commands/big.md", why: "is over 1 MB" };

  it("names each file or folder and why, and asks for its approval", () => {
    const notice = { ...base, unread: [link, big] };
    expect(repoHooksItems(notice)).toEqual([
      "Claude Code may load .claude/skills/deploy, which Octopush didn't read: it is a link that leads outside this worktree",
      "Claude Code may load .claude/commands/big.md, which Octopush didn't read: it is over 1 MB",
    ]);
    expect(repoHooksLine(notice, false)).toBe("This repo's own Claude Code config may load 2 files or folders Octopush didn't read.");
    expect(repoHooksLine({ ...base, hooks: [hook], unread: [link] }, true)).toBe(
      "This repo's own Claude Code config runs 1 hook, and may load 1 file or folder Octopush didn't read, and it runs inside the sandbox.",
    );
    expect(repoHooksApproval(notice)).toBe("pending");
    expect(repoHooksApproval({ ...notice, changedSinceAck: true })).toBe("changed");
    expect(repoHooksApprovedLine({ ...base, hooks: [hook], unread: [link] })).toBe(
      "Runs 1 hook you approved, and may load 1 file or folder Octopush didn't read",
    );
    expect(repoHooksApprovedLine(notice)).toBe("May load 2 files or folders Octopush didn't read");
  });

  it("says when it stopped before it had read everything, with nothing to approve in that alone", () => {
    const incomplete = "there are more than 1000 folders in .claude's skills, commands and agents";
    expect(repoHooksIncompleteLine({ ...base, incomplete })).toBe(
      `Octopush couldn't read all of this repo's own Claude Code files: ${incomplete}. Claude Code may load the rest.`,
    );
    expect(repoHooksIncompleteLine(base)).toBe("");
    expect(repoHooksApproval({ ...base, incomplete })).toBe("none");
    expect(repoHooksLine({ ...base, incomplete }, false)).toBe("");
    expect(repoHooksLine({ ...base, incomplete, hooks: [hook] }, false)).toBe("This repo's own Claude Code config runs 1 hook.");
  });

  it("says approval doesn't cover a change in what it didn't read", () => {
    expect(runWithTheseTitle({ ...base, hooks: [hook] })).toBe(RUN_WITH_THESE_TITLE);
    for (const notice of [{ ...base, unread: [link] }, { ...base, incomplete: "x" }]) {
      expect(runWithTheseTitle(notice)).toBe(`${RUN_WITH_THESE_TITLE} It can't tell when something it didn't read changes.`);
    }
  });
});

describe("command settings (#1620)", () => {
  const base = { hooks: [], servers: [], skillShells: [], hash: "h", wontLoad: [] };
  const helper = { key: "apiKeyHelper", runs: "./scripts/key.sh" };
  const env = { key: "env", runs: "NODE_OPTIONS=--require ./boot.js" };

  it("counts helper commands and says it sets the environment, in plain words", () => {
    expect(repoHooksLine({ ...base, commandSettings: [helper] }, false)).toBe(
      "This repo's own Claude Code config runs 1 helper command.",
    );
    expect(repoHooksLine({ ...base, commandSettings: [env] }, false)).toBe(
      "This repo's own Claude Code config sets environment variables.",
    );
    expect(
      repoHooksLine({ ...base, hooks: [{ event: "Stop", matcher: null, kind: "command", runs: "a" }], commandSettings: [helper, env] }, false),
    ).toBe("This repo's own Claude Code config runs 1 hook and 1 helper command, and sets environment variables.");
    expect(repoHooksApprovedLine({ ...base, commandSettings: [env] })).toBe("Sets environment variables you approved");
    expect(repoHooksItems({
      ...base,
      commandSettings: [
        helper, env, { key: "awsAuthRefresh", runs: "aws sso login" }, { key: "gcpAuthRefresh", runs: "gcloud auth login" },
        { key: "proxyAuthHelper", runs: "./proxy.sh" },
      ],
    })).toEqual([
      "Gets the API key with · ./scripts/key.sh",
      "Sets environment variables · NODE_OPTIONS=--require ./boot.js",
      "Refreshes the AWS sign-in with · aws sso login",
      "Refreshes the Google Cloud sign-in with · gcloud auth login",
      "Gets the proxy sign-in with · ./proxy.sh",
    ]);
  });

  it("needs approval like a hook", () => {
    expect(repoHooksApproval({ ...base, commandSettings: [env] })).toBe("pending");
    expect(repoHooksApproval({ ...base, commandSettings: [helper], acknowledged: false, changedSinceAck: true })).toBe("changed");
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

describe("what the user's own Claude Code settings turn off (#1822)", () => {
  const stop = { event: "Stop", matcher: null, kind: "command" as const, runs: "./stop.sh" };
  const shell = { skill: "deploy", command: "git status" };

  it("asks nothing for hooks that won't run, and lists them under the off line", () => {
    const off = { ...notice([stop], [], [shell]), hooksOff: true, skillShellsOff: true };
    expect(repoHooksApproval(off)).toBe("none");
    expect(repoHooksLine(off, false)).toBe("");
    expect(repoHooksItems(off)).toEqual([]);
    expect(repoHooksOffLine(off)).toBe("Off by your Claude Code settings: these hooks and skill shell commands won't run in this crew.");
    expect(repoHooksOffItems(off)).toEqual(["Stop · ./stop.sh", "Runs as the skill loads · /deploy · git status"]);
  });

  it("still asks for what runs beside them", () => {
    const hooksOff = { ...notice([stop], [{ name: "db", runs: "npx db" }], [shell]), hooksOff: true };
    expect(repoHooksApproval(hooksOff)).toBe("pending");
    expect(repoHooksLine(hooksOff, false)).toBe("This repo's own Claude Code config runs 1 MCP server and 1 skill shell command.");
    expect(repoHooksOffLine(hooksOff)).toBe("Off by your Claude Code settings: these hooks won't run in this crew.");
    expect(repoHooksOffItems(hooksOff)).toEqual(["Stop · ./stop.sh"]);
    const shellsOff = { ...notice([stop], [], [shell]), skillShellsOff: true };
    expect(repoHooksOffLine(shellsOff)).toBe("Off by your Claude Code settings: these skill shell commands won't run in this crew.");
    expect(repoHooksApprovedLine({ ...shellsOff, acknowledged: true })).toBe("Runs 1 hook you approved");
  });

  it("approves what runs, keeps off what doesn't, and names the file that says so", () => {
    const off = { ...notice([stop], [{ name: "db", runs: "npx db" }], [shell]), hooksOff: true, approves: "the rest", offIn: "~/.config/claude/settings.json" };
    expect(repoHooksApproves(off)).toBe("the rest");
    expect(runWithTheseTitle(off)).toBe(
      `${RUN_WITH_THESE_TITLE} What your Claude Code settings turn off isn't part of it: Octopush asks if that comes back on.`,
    );
    expect(repoHooksKeptOff(off)).toEqual({ hooks: true, skillShells: false });
    expect(repoHooksOffTitle(off)).toContain("(disableAllHooks in ~/.config/claude/settings.json)");
    expect(repoHooksOffTitle({ ...off, skillShellsOff: true })).toContain("(disableAllHooks and disableSkillShellExecution in ");
    const on = notice([stop], []);
    expect(repoHooksApproves(on)).toBe(on.hash);
    expect(repoHooksKeptOff(on)).toBeUndefined();
    expect(repoHooksKeptOff(null)).toBeUndefined();
  });

  it("says nothing when the switches are off or the repo has none of those", () => {
    expect(repoHooksOffLine(notice([stop], [], [shell]))).toBe("");
    expect(repoHooksOffLine({ ...notice([], [{ name: "db", runs: "x" }]), hooksOff: true, skillShellsOff: true })).toBe("");
    expect(repoHooksOffItems(notice([stop], [], [shell]))).toEqual([]);
  });
});

describe("what is too long for its row (#1922)", () => {
  const spaces = " ".repeat(4000);

  it("keeps an entry whole for the opened row, and everything it runs in its line", () => {
    const command = `npm run lint${spaces}&& ./second.sh`;
    const lines = `npm test\n${"\n".repeat(3000)}  \n./second.sh`;
    const rows = repoHooksRows(notice([{ event: "Stop", matcher: null, kind: "command", runs: command }], [], [{ skill: "s", command: lines }]));
    expect(rows[0]).toEqual({ whole: `Stop · ${command}`, line: `Stop · ${command}` });
    expect(rows[1]).toEqual({ whole: `Runs as the skill loads · /s · ${lines}`, line: "Runs as the skill loads · /s · npm test; ./second.sh" });
  });

  it("says in a cut row how much is missing and where it is", () => {
    const cut = (more: number, file: string) => ({ cut: { more, file } });
    const long = {
      ...notice([{ event: "Stop", matcher: null, kind: "command", runs: "a", ...cut(1, ".claude/settings.json") }], [{ name: "db", runs: "b", ...cut(20, ".mcp.json") }]),
      commandSettings: [{ key: "apiKeyHelper", runs: "c", ...cut(3, ".claude/settings.json") }],
    };
    expect(repoHooksItems(long)).toEqual([
      "Stop · a… (1 more character in .claude/settings.json)",
      "MCP db · b… (20 more characters in .mcp.json)",
      "Gets the API key with · c… (3 more characters in .claude/settings.json)",
    ]);
    expect(repoHooksCutLine(long)).toBe(
      "Too long to show whole here: read the rest in .claude/settings.json and .mcp.json before you approve. Run with these covers all of it.",
    );
    expect(repoHooksCutLine({ ...long, acknowledged: true })).toBe(
      "Too long to show whole here: the rest is in .claude/settings.json and .mcp.json. You approved all of it.",
    );
    expect(runWithTheseTitle(long)).toBe(`${RUN_WITH_THESE_TITLE} It covers the whole of each command, the part too long to show here included.`);
  });

  it("names three files at most, and says nothing for what is whole or off", () => {
    const skill = (n: number) => ({ skill: `s${n}`, command: "x", cut: { more: 9, file: `.claude/skills/s${n}/SKILL.md` } });
    expect(repoHooksCutLine(notice([], [], [1, 2, 3].map(skill)))).toContain(
      "in .claude/skills/s1/SKILL.md, .claude/skills/s2/SKILL.md and .claude/skills/s3/SKILL.md before",
    );
    const many = notice([], [], [1, 2, 3, 4, 5].map(skill));
    expect(repoHooksCutLine(many)).toContain("in .claude/skills/s1/SKILL.md, .claude/skills/s2/SKILL.md and 3 more files, each named in its row before");
    // Off, it isn't part of what is approved; its row still says so.
    expect(repoHooksCutLine({ ...many, skillShellsOff: true })).toBe("");
    expect(repoHooksOffItems({ ...many, skillShellsOff: true })[4]).toBe("Runs as the skill loads · /s5 · x… (9 more characters in .claude/skills/s5/SKILL.md)");
    expect(repoHooksCutLine(notice([], [{ name: "db", runs: "npx db" }]))).toBe("");
    expect(runWithTheseTitle(notice([], [{ name: "db", runs: "npx db" }]))).toBe(RUN_WITH_THESE_TITLE);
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

  it("puts every other field of an MCP server under it, each in a row of its own (#2092)", () => {
    const db = {
      name: "db", runs: "npx db",
      fields: [
        { name: "env.NODE_OPTIONS", value: "--require ./hook.js" },
        { name: "headersHelper", value: "./scripts/headers.sh\n\n./second.sh" },
        { name: "someday", value: "x".repeat(5), cut: { more: 2, file: ".mcp.json" } },
      ],
    };
    const two = notice([], [db, { name: "docs", runs: "https://d" }]);
    expect(repoHooksRows(two)).toEqual([
      { line: "MCP db · npx db", whole: "MCP db · npx db" },
      { line: "env.NODE_OPTIONS · --require ./hook.js", whole: "env.NODE_OPTIONS · --require ./hook.js", field: true },
      { line: "headersHelper · ./scripts/headers.sh; ./second.sh", whole: "headersHelper · ./scripts/headers.sh\n\n./second.sh", field: true },
      { line: "someday · xxxxx… (2 more characters in .mcp.json)", whole: "someday · xxxxx… (2 more characters in .mcp.json)", field: true },
      { line: "MCP docs · https://d", whole: "MCP docs · https://d" },
    ]);
    expect(repoHooksItems(two).slice(0, 2)).toEqual(["MCP db · npx db", "  env.NODE_OPTIONS · --require ./hook.js"]);
    expect(repoHooksCutLine(two)).toContain("read the rest in .mcp.json before you approve");
    expect(repoHooksLine(two, false)).toBe("This repo's own Claude Code config runs 2 MCP servers.");
  });

  it("says why a config file isn't read, beside what the others run (#2092)", () => {
    const unread = [{ path: ".mcp.json", why: "isn't valid JSON (number out of range at line 3 column 14)", missing: "its MCP servers" }];
    const beside = { ...notice([{ event: "Stop", matcher: null, kind: "command", runs: "a" }], []), unread };
    expect(repoHooksItems(beside)).toEqual([
      "Stop · a",
      "Claude Code may load .mcp.json, which Octopush didn't read: it isn't valid JSON (number out of range at line 3 column 14), so its MCP servers aren't listed here",
    ]);
    expect(repoHooksApproval({ ...notice([], []), unread })).toBe("pending");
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

  it("keeps every entry on one row", () => {
    const rows = repoHooksItems({
      ...notice(
        [{ event: "Stop", matcher: "a\nb", kind: "command", runs: "say one\nsay two" }],
        [{ name: "db", runs: "npx\ndb" }],
        [{ skill: "deploy", command: "one\ntwo", from: "x\ny" }],
      ),
      commandSettings: [{ key: "env", runs: "A=1\n2" }],
      unread: [{ path: "p\nq", why: "is over 1 MB" }],
    });
    expect(rows).toHaveLength(5);
    expect(rows.join("")).not.toContain("\n");
    expect(rows[0]).toBe("Stop a; b · say one; say two");
  });

  it("names where a skill linked inside the repo was read from (#1899)", () => {
    expect(
      repoHooksItems(notice([], [], [
        { skill: "upstash-ratelimit-js", command: "npx upstash", from: ".agents/skills/upstash-ratelimit-js/SKILL.md" },
      ])),
    ).toEqual([
      "Runs as the skill loads · /upstash-ratelimit-js · read from .agents/skills/upstash-ratelimit-js/SKILL.md · npx upstash",
    ]);
  });
});
