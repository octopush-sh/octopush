import { describe, it, expect, beforeEach } from "vitest";
import {
  TERMINAL_DEFAULTS,
  TERMINAL_FACE_KEYS,
  isTerminalFaceKey,
  isTerminalGround,
  normalizeFontSize,
  normalizeLineHeight,
  readTerminalPrefs,
  useTerminalPrefs,
} from "./terminalPrefsStore";

const KEY = "octo-terminal-prefs";

beforeEach(() => {
  localStorage.clear();
  useTerminalPrefs.setState({ ...TERMINAL_DEFAULTS });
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

describe("terminalPrefsStore — face, size, line height, cursor and density", () => {
  it("opens on the polished defaults", () => {
    const s = useTerminalPrefs.getState();
    expect({
      font: s.font,
      fontSize: s.fontSize,
      lineHeight: s.lineHeight,
      cursorStyle: s.cursorStyle,
      cursorBlink: s.cursorBlink,
      density: s.density,
    }).toEqual({
      font: "jetbrains-mono",
      fontSize: 13,
      lineHeight: 1.45,
      cursorStyle: "bar",
      cursorBlink: true,
      density: "comfortable",
    });
  });

  it("keeps every choice on this Mac, and only the choices", () => {
    const s = useTerminalPrefs.getState();
    s.setGround("other");
    s.setFont("menlo");
    s.setFontSize(14.5);
    s.setLineHeight(1.6);
    s.setCursorStyle("block");
    s.setCursorBlink(false);
    s.setDensity("roomy");
    const saved = JSON.parse(localStorage.getItem(KEY)!);
    expect(saved.state).toEqual({
      ground: "other",
      font: "menlo",
      fontSize: 14.5,
      lineHeight: 1.6,
      cursorStyle: "block",
      cursorBlink: false,
      density: "roomy",
    });
  });

  it("reads a store written before these fields existed: its ground, and the defaults beside it", async () => {
    localStorage.setItem(KEY, JSON.stringify({ state: { ground: "other" }, version: 0 }));
    await useTerminalPrefs.persist.rehydrate();
    const s = useTerminalPrefs.getState();
    expect(s.ground).toBe("other");
    expect(s.font).toBe(TERMINAL_DEFAULTS.font);
    expect(s.fontSize).toBe(TERMINAL_DEFAULTS.fontSize);
    expect(s.lineHeight).toBe(TERMINAL_DEFAULTS.lineHeight);
    expect(s.cursorStyle).toBe(TERMINAL_DEFAULTS.cursorStyle);
    expect(s.cursorBlink).toBe(TERMINAL_DEFAULTS.cursorBlink);
    expect(s.density).toBe(TERMINAL_DEFAULTS.density);
  });

  it("reads a corrupt value as its own default, field by field, keeping the good ones", async () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({
        state: {
          ground: "other",
          font: "comic-sans",
          fontSize: "13px",
          lineHeight: null,
          cursorStyle: "beam",
          cursorBlink: "yes",
          density: "roomy",
        },
        version: 0,
      }),
    );
    await useTerminalPrefs.persist.rehydrate();
    const s = useTerminalPrefs.getState();
    expect(s.ground).toBe("other");
    expect(s.density).toBe("roomy");
    expect(s.font).toBe("jetbrains-mono");
    expect(s.fontSize).toBe(13);
    expect(s.lineHeight).toBe(1.45);
    expect(s.cursorStyle).toBe("bar");
    expect(s.cursorBlink).toBe(true);
  });

  it("reads storage that is unreadable JSON, or not an object, as the defaults", async () => {
    localStorage.setItem(KEY, "{not json");
    useTerminalPrefs.setState({ density: "roomy" });
    await useTerminalPrefs.persist.rehydrate();
    // Unparseable storage changes nothing: the prefs in memory stand.
    expect(useTerminalPrefs.getState().density).toBe("roomy");
    expect(useTerminalPrefs.getState().font).toBe("jetbrains-mono");
    for (const junk of [null, undefined, 42, "x", []]) {
      expect(readTerminalPrefs(junk), String(junk)).toEqual(TERMINAL_DEFAULTS);
    }
  });

  it("clamps a stored size and line height into range, on the step grid", () => {
    expect(readTerminalPrefs({ fontSize: 99, lineHeight: 0.5 })).toMatchObject({ fontSize: 20, lineHeight: 1.2 });
    expect(readTerminalPrefs({ fontSize: 12.3, lineHeight: 1.47 })).toMatchObject({ fontSize: 12.5, lineHeight: 1.45 });
    expect(normalizeFontSize(Infinity)).toBeNull();
    expect(normalizeLineHeight("1.4")).toBeNull();
  });

  it("cleans a stepper's float drift and ignores values it can't apply", () => {
    const s = useTerminalPrefs.getState();
    s.setLineHeight(1.45 + 0.05);
    expect(useTerminalPrefs.getState().lineHeight).toBe(1.5);
    s.setFontSize(13 + 0.5);
    expect(useTerminalPrefs.getState().fontSize).toBe(13.5);
    s.setFontSize(Number.NaN);
    s.setFont("papyrus" as never);
    s.setCursorStyle("beam" as never);
    s.setDensity("airy" as never);
    s.setCursorBlink("no" as never);
    const after = useTerminalPrefs.getState();
    expect(after.fontSize).toBe(13.5);
    expect(after.font).toBe("jetbrains-mono");
    expect(after.cursorStyle).toBe("bar");
    expect(after.density).toBe("comfortable");
    expect(after.cursorBlink).toBe(true);
  });

  it("keeps a face by its key, JetBrains Mono, SF Mono and Menlo first", () => {
    expect(TERMINAL_FACE_KEYS.slice(0, 3)).toEqual(["jetbrains-mono", "sf-mono", "menlo"]);
    expect(new Set(TERMINAL_FACE_KEYS).size).toBe(TERMINAL_FACE_KEYS.length);
    // A display name is not a key, and an object's own machinery never is.
    for (const junk of ["JetBrains Mono", "constructor", "__proto__", "toString", ""]) {
      expect(isTerminalFaceKey(junk), junk).toBe(false);
      expect(readTerminalPrefs({ font: junk }).font, junk).toBe("jetbrains-mono");
    }
  });
});
