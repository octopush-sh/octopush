import { describe, it, expect } from "vitest";
import { CLAUDE_LOGIN_COMMAND } from "./claudeLogin";

/**
 * Every sign-in hint names one command, `CLAUDE_LOGIN_COMMAND` (#1570).
 * Hints once said `claude /login` (a slash command inside a session) or
 * `claude login`, which Claude Code now points to `claude auth login`.
 */
const OTHER_LOGIN = /\bclaude (?:\/login|login)\b/;

/** The lines of `src` that name another sign-in command, comments left out. */
function otherLoginHints(src: string): string[] {
  const hits: string[] = [];
  let inBlock = false;
  for (const raw of src.split("\n")) {
    let line = raw;
    if (inBlock) {
      const end = line.indexOf("*/");
      if (end < 0) continue;
      line = line.slice(end + 2);
      inBlock = false;
    }
    line = line.replace(/\/\*.*?\*\//g, "");
    const open = line.indexOf("/*");
    if (open >= 0) {
      line = line.slice(0, open);
      inBlock = true;
    }
    // A `//` comment: at the line's start or after whitespace (not `https://`).
    line = line.replace(/(^|\s)\/\/.*$/, "$1");
    if (OTHER_LOGIN.test(line)) hits.push(raw.trim());
  }
  return hits;
}

describe("the Claude Code sign-in command", () => {
  it("is claude auth login", () => {
    expect(CLAUDE_LOGIN_COMMAND).toBe("claude auth login");
  });

  it("the scan catches both old spellings and spares comments", () => {
    expect(otherLoginHints('body: "Run claude /login in a terminal",')).toHaveLength(1);
    expect(otherLoginHints("title: `run claude login, then resume`,")).toHaveLength(1);
    expect(otherLoginHints('body: `Run ${CLAUDE_LOGIN_COMMAND} in a terminal`,')).toEqual([]);
    expect(otherLoginHints('"run claude auth login"')).toEqual([]);
    expect(otherLoginHints("// a `claude login` (Pro/Max) CLI")).toEqual([]);
    expect(otherLoginHints('x = 1; // then claude /login')).toEqual([]);
    expect(otherLoginHints("/** signs in (`claude /login`)\n *  then resumes */")).toEqual([]);
    expect(otherLoginHints("/*\n * claude login\n */\nconst a = 1;")).toEqual([]);
    expect(otherLoginHints('/* note */ const s = "claude /login";')).toHaveLength(1);
  });

  it("no source names another one", () => {
    const sources = import.meta.glob("../**/*.{ts,tsx}", {
      eager: true,
      query: "?raw",
      import: "default",
    }) as Record<string, string>;
    const offenders: string[] = [];
    for (const [path, src] of Object.entries(sources)) {
      if (/\.test\.tsx?$/.test(path)) continue;
      for (const hit of otherLoginHints(src)) offenders.push(`${path}: ${hit}`);
    }
    expect(Object.keys(sources).length).toBeGreaterThan(50);
    expect(offenders, "name CLAUDE_LOGIN_COMMAND from src/lib/claudeLogin.ts").toEqual([]);
  });
});
