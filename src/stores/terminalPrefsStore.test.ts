import { describe, it, expect, beforeEach } from "vitest";
import { isTerminalGround, useTerminalPrefs } from "./terminalPrefsStore";

const KEY = "octo-terminal-prefs";

beforeEach(() => {
  localStorage.clear();
  useTerminalPrefs.setState({ ground: "theme" });
});

describe("terminalPrefsStore — the terminal ground", () => {
  it("defaults to the theme's own ground, today's behaviour", () => {
    expect(useTerminalPrefs.getState().ground).toBe("theme");
  });

  it("toggles to the other ground and back", () => {
    useTerminalPrefs.getState().toggleGround();
    expect(useTerminalPrefs.getState().ground).toBe("other");
    useTerminalPrefs.getState().toggleGround();
    expect(useTerminalPrefs.getState().ground).toBe("theme");
  });

  it("sets a ground it knows and ignores anything else", () => {
    useTerminalPrefs.getState().setGround("other");
    expect(useTerminalPrefs.getState().ground).toBe("other");
    useTerminalPrefs.getState().setGround("neon" as never);
    expect(useTerminalPrefs.getState().ground).toBe("other");
  });

  it("keeps the choice on this Mac, and only the choice", () => {
    useTerminalPrefs.getState().setGround("other");
    const saved = JSON.parse(localStorage.getItem(KEY)!);
    expect(saved.state).toEqual({ ground: "other" });
  });

  it("reads a saved choice back, and a hand-edited or unknown one as the default", async () => {
    localStorage.setItem(KEY, JSON.stringify({ state: { ground: "other" }, version: 0 }));
    await useTerminalPrefs.persist.rehydrate();
    expect(useTerminalPrefs.getState().ground).toBe("other");

    localStorage.setItem(KEY, JSON.stringify({ state: { ground: "midnight" }, version: 0 }));
    useTerminalPrefs.setState({ ground: "theme" });
    await useTerminalPrefs.persist.rehydrate();
    expect(useTerminalPrefs.getState().ground).toBe("theme");
  });

  it("names its two grounds", () => {
    expect(isTerminalGround("theme")).toBe(true);
    expect(isTerminalGround("other")).toBe(true);
    expect(isTerminalGround("light")).toBe(false);
    expect(isTerminalGround(null)).toBe(false);
  });
});
