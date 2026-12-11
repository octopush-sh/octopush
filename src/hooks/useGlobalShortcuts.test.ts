import { describe, expect, it, vi } from "vitest";
// Vite serves the doc as a string; no Node fs under the app tsconfig.
import features from "../../docs/FEATURES.md?raw";
import { MODES, MODE_SHORTCUTS, type WorkspaceMode } from "../lib/modes";
import { GLOBAL_SHORTCUTS, handleShortcut, matchShortcut, type ShortcutContext } from "./useGlobalShortcuts";

interface Press {
  key: string;
  code?: string;
  meta?: boolean;
  ctrl?: boolean;
  shift?: boolean;
  alt?: boolean;
  defaultPrevented?: boolean;
  target?: EventTarget;
}

function press(p: Press) {
  const e = {
    target: p.target ?? null,
    key: p.key,
    code: p.code ?? "",
    metaKey: p.meta ?? !p.ctrl,
    ctrlKey: p.ctrl ?? false,
    shiftKey: p.shift ?? false,
    altKey: p.alt ?? false,
    defaultPrevented: p.defaultPrevented ?? false,
    preventDefault: vi.fn(),
  };
  return e as unknown as KeyboardEvent & { preventDefault: ReturnType<typeof vi.fn> };
}

function ctx(over: Partial<ShortcutContext> & { modeNow?: WorkspaceMode } = {}): ShortcutContext {
  const { modeNow = "talk", ...rest } = over;
  const active = rest.activeTerminalId ?? (() => "t1");
  return {
    mode: () => modeNow,
    workspaceIds: ["w1", "w2"],
    activeWorkspaceId: "w1",
    hasProject: true,
    selectWorkspace: vi.fn(),
    setMode: vi.fn(),
    toggleMissionControl: vi.fn(),
    toggleLogbook: vi.fn(),
    activeEditorPath: () => "/repo/src/a.ts",
    revealInTree: vi.fn(),
    openCreator: vi.fn(),
    togglePalette: vi.fn(),
    openPrComposer: vi.fn(),
    activeBranch: () => "feat/x",
    openSearch: vi.fn(),
    toggleCompanion: vi.fn(),
    openSettings: vi.fn(),
    toggleSessionSwitcher: vi.fn(),
    toggleConversationSwitcher: vi.fn(),
    newConversation: vi.fn(() => true),
    focusApproval: vi.fn(() => true),
    openBeside: vi.fn(() => true),
    toggleTalkSeat: vi.fn(() => true),
    terminalIds: () => ["t1", "t2", "t3"],
    shownTerminalIds: () => ["t1"],
    activeTerminalId: active,
    // The grid's focused pane holds the active session unless a test shows
    // one on its own.
    paneTerminalId: active,
    setActiveTerminal: vi.fn(),
    stepTerminal: vi.fn(),
    stepPaneFocus: vi.fn(),
    backToGrid: vi.fn(() => false),
    ...rest,
  };
}

const idOf = (p: Press) => matchShortcut(press(p))?.id ?? null;

describe("matchShortcut", () => {
  it.each<[Press, string | null]>([
    [{ key: "1" }, "workspace-n"],
    [{ key: "9" }, "workspace-n"],
    [{ key: "1", ctrl: true }, "workspace-n"],
    [{ key: "0" }, null],
    [{ key: "1", shift: true }, "mode-run-talk-review"],
    [{ key: "!", shift: true }, "mode-run-talk-review"],
    [{ key: "#", shift: true, alt: true }, "mode-run-talk-review"],
    [{ key: "D", shift: true }, "mode-direct"],
    [{ key: "m", shift: true }, "mission-control"],
    [{ key: "L", shift: true }, "logbook"],
    [{ key: "E", shift: true }, "reveal-in-tree"],
    [{ key: "n" }, "new-workspace"],
    [{ key: "n", alt: true }, "new-conversation"],
    // macOS: ⌥N is a dead key; the code decides.
    [{ key: "Dead", code: "KeyN", alt: true }, "new-conversation"],
    [{ key: "n", alt: true, shift: true }, null],
    [{ key: "N", shift: true }, null],
    [{ key: "k" }, "palette"],
    [{ key: "p" }, "file-finder"],
    [{ key: "F", shift: true }, "text-search"],
    [{ key: "\\" }, "companion"],
    [{ key: "\\", shift: true, alt: true }, "companion"],
    [{ key: "," }, "settings"],
    [{ key: "T", shift: true }, "settings-usage"],
    [{ key: "t" }, null],
    [{ key: "k", alt: true }, "switcher"],
    // Option remapped the printed character; the physical key still counts.
    [{ key: "˚", code: "KeyK", alt: true }, "switcher"],
    [{ key: "k", alt: true, shift: true }, null],
    [{ key: "a", alt: true }, "focus-approval"],
    // macOS: ⌥A prints "å"; the code decides.
    [{ key: "å", code: "KeyA", alt: true }, "focus-approval"],
    [{ key: "a" }, null],
    [{ key: "a", alt: true, shift: true }, null],
    [{ key: "ArrowLeft", alt: true }, "session-step"],
    [{ key: "ArrowRight", alt: true }, "session-step"],
    [{ key: "ArrowRight" }, null],
    // macOS: ⌘⌥1 prints "¡" — the code decides.
    [{ key: "¡", code: "Digit1", alt: true }, "session-n"],
    [{ key: "3", alt: true }, "session-n"],
    [{ key: "1", alt: true, shift: true }, "mode-run-talk-review"],
    [{ key: "[", code: "BracketLeft" }, "pane-focus"],
    // Spanish layout: the physical key prints a grave accent.
    [{ key: "`", code: "BracketLeft" }, "pane-focus"],
    [{ key: "+", code: "BracketRight" }, "pane-focus"],
    // ⌘⌥[ / ⌘⌥] stay the editor's fold keys.
    [{ key: "[", code: "BracketLeft", alt: true }, null],
  ])("%o → %s", (p, id) => {
    expect(idOf(p)).toBe(id);
  });

  it("needs ⌘ or Ctrl", () => {
    expect(idOf({ key: "k", meta: false })).toBeNull();
    expect(idOf({ key: "1", meta: false, alt: true, code: "Digit1" })).toBeNull();
  });

  it("gives every shortcut a unique id", () => {
    const ids = GLOBAL_SHORTCUTS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("handleShortcut", () => {
  it("ignores a key something closer already handled", () => {
    const c = ctx();
    const e = press({ key: "L", shift: true, defaultPrevented: true });
    handleShortcut(e, c);
    expect(c.toggleLogbook).not.toHaveBeenCalled();
    expect(e.preventDefault).not.toHaveBeenCalled();
  });

  it("switches to workspace N, and leaves the key alone when there is none", () => {
    const c = ctx();
    const e = press({ key: "2" });
    handleShortcut(e, c);
    expect(c.selectWorkspace).toHaveBeenCalledWith("w2");
    expect(e.preventDefault).toHaveBeenCalled();

    const none = press({ key: "5" });
    handleShortcut(none, c);
    expect(none.preventDefault).not.toHaveBeenCalled();
  });

  it.each<[string, WorkspaceMode]>([
    ["1", "run"], ["!", "run"], ["2", "talk"], ["@", "talk"], ["3", "review"], ["#", "review"],
  ])("⌘⇧%s → %s", (key, mode) => {
    const c = ctx();
    handleShortcut(press({ key, shift: true }), c);
    expect(c.setMode).toHaveBeenCalledWith(mode);
  });

  it("⌘⇧N picks the Nth mode of the switcher, the one its tooltip names", () => {
    MODES.slice(0, 3).forEach((mode, i) => {
      const c = ctx();
      handleShortcut(press({ key: String(i + 1), shift: true }), c);
      expect(c.setMode).toHaveBeenCalledWith(mode);
      expect(MODE_SHORTCUTS[mode]).toBe(`⌘⇧${i + 1}`);
    });
  });

  it("runs the plain global shortcuts", () => {
    const c = ctx();
    handleShortcut(press({ key: "d", shift: true }), c);
    expect(c.setMode).toHaveBeenCalledWith("direct");
    handleShortcut(press({ key: "M", shift: true }), c);
    expect(c.toggleMissionControl).toHaveBeenCalled();
    handleShortcut(press({ key: "k" }), c);
    expect(c.togglePalette).toHaveBeenCalled();
    handleShortcut(press({ key: "p" }), c);
    expect(c.openSearch).toHaveBeenCalledWith("files");
    expect(c.openPrComposer).not.toHaveBeenCalled();
    handleShortcut(press({ key: "P", shift: true }), c);
    expect(c.openPrComposer).toHaveBeenCalledTimes(1);
    expect(c.openSearch).toHaveBeenCalledTimes(1);
    handleShortcut(press({ key: "f", shift: true }), c);
    expect(c.openSearch).toHaveBeenCalledWith("text");
    handleShortcut(press({ key: "\\" }), c);
    expect(c.toggleCompanion).toHaveBeenCalled();
    handleShortcut(press({ key: "," }), c);
    expect(c.openSettings).toHaveBeenCalledWith("general");
    handleShortcut(press({ key: "t", shift: true }), c);
    expect(c.openSettings).toHaveBeenCalledWith("usage");
  });

  it("leaves ⌘⇧P to a focused editor or terminal", () => {
    for (const cls of ["cm-editor", "xterm"]) {
      const host = document.createElement("div");
      host.className = cls;
      const inner = document.createElement("textarea");
      host.appendChild(inner);
      const c = ctx();
      const e = press({ key: "P", shift: true, target: inner });
      handleShortcut(e, c);
      expect(c.openPrComposer).not.toHaveBeenCalled();
      expect(e.preventDefault).not.toHaveBeenCalled();
    }
    const c = ctx();
    handleShortcut(press({ key: "P", shift: true, target: document.createElement("div") }), c);
    expect(c.openPrComposer).toHaveBeenCalledTimes(1);
  });

  it.each<[string, Partial<ShortcutContext>]>([
    ["no active workspace", { activeWorkspaceId: null }],
    ["an unknown branch", { activeBranch: () => null }],
    ["a detached HEAD", { activeBranch: () => "HEAD" }],
  ])("does nothing on ⌘⇧P with %s", (_label, over) => {
    const c = ctx(over);
    const e = press({ key: "P", shift: true });
    handleShortcut(e, c);
    expect(c.openPrComposer).not.toHaveBeenCalled();
    expect(e.preventDefault).not.toHaveBeenCalled();
  });

  it("claims ⌘N even without a project, but opens the creator only with one", () => {
    const without = ctx({ hasProject: false });
    const e = press({ key: "n" });
    handleShortcut(e, without);
    expect(without.openCreator).not.toHaveBeenCalled();
    expect(e.preventDefault).toHaveBeenCalled();

    const c = ctx();
    handleShortcut(press({ key: "n" }), c);
    expect(c.openCreator).toHaveBeenCalled();
  });

  it("⌘⌥N starts a new conversation in any mode, and leaves the key alone when it can't", () => {
    for (const modeNow of ["talk", "run", "review", "direct"] as const) {
      const c = ctx({ modeNow });
      const e = press({ key: "Dead", code: "KeyN", alt: true });
      handleShortcut(e, c);
      expect(c.newConversation).toHaveBeenCalledTimes(1);
      expect(c.openCreator).not.toHaveBeenCalled();
      expect(e.preventDefault).toHaveBeenCalled();
    }
    const cant = ctx({ newConversation: vi.fn(() => false) });
    const e = press({ key: "n", alt: true });
    handleShortcut(e, cant);
    expect(e.preventDefault).not.toHaveBeenCalled();
    // ⌘N stays New workspace.
    const c = ctx();
    handleShortcut(press({ key: "n" }), c);
    expect(c.openCreator).toHaveBeenCalled();
    expect(c.newConversation).not.toHaveBeenCalled();
  });

  it("⌘⌥A focuses the oldest approval card in Talk only, and leaves the key alone when none waits", () => {
    const talk = ctx({ modeNow: "talk" });
    const e = press({ key: "å", code: "KeyA", alt: true });
    handleShortcut(e, talk);
    expect(talk.focusApproval).toHaveBeenCalledTimes(1);
    expect(e.preventDefault).toHaveBeenCalled();

    const none = ctx({ modeNow: "talk", focusApproval: vi.fn(() => false) });
    const n = press({ key: "a", alt: true });
    handleShortcut(n, none);
    expect(none.focusApproval).toHaveBeenCalledTimes(1);
    expect(n.preventDefault).not.toHaveBeenCalled();

    // The cards are Talk's: elsewhere a hidden card is never focused.
    for (const modeNow of ["run", "review", "direct"] as const) {
      const other = ctx({ modeNow });
      const o = press({ key: "a", alt: true });
      handleShortcut(o, other);
      expect(other.focusApproval).not.toHaveBeenCalled();
      expect(o.preventDefault).not.toHaveBeenCalled();
    }
  });

  it("⌘⌥K lists sessions in Run, conversations in Talk, and nothing elsewhere", () => {
    const run = ctx({ modeNow: "run" });
    handleShortcut(press({ key: "k", alt: true }), run);
    expect(run.toggleSessionSwitcher).toHaveBeenCalledTimes(1);
    expect(run.toggleConversationSwitcher).not.toHaveBeenCalled();

    const talk = ctx({ modeNow: "talk" });
    const t = press({ key: "˚", code: "KeyK", alt: true });
    handleShortcut(t, talk);
    expect(talk.toggleConversationSwitcher).toHaveBeenCalledTimes(1);
    expect(talk.toggleSessionSwitcher).not.toHaveBeenCalled();
    expect(t.preventDefault).toHaveBeenCalled();

    for (const modeNow of ["review", "direct"] as const) {
      const other = ctx({ modeNow });
      const o = press({ key: "k", alt: true });
      handleShortcut(o, other);
      expect(other.toggleSessionSwitcher).not.toHaveBeenCalled();
      expect(other.toggleConversationSwitcher).not.toHaveBeenCalled();
      expect(o.preventDefault).not.toHaveBeenCalled();
    }

    const none = ctx({ modeNow: "talk", activeWorkspaceId: null });
    const n = press({ key: "k", alt: true });
    handleShortcut(n, none);
    expect(none.toggleConversationSwitcher).not.toHaveBeenCalled();
    expect(n.preventDefault).not.toHaveBeenCalled();
  });

  it("reveals the open file only in Review, and claims ⌘⇧E everywhere", () => {
    const talk = ctx();
    const e = press({ key: "e", shift: true });
    handleShortcut(e, talk);
    expect(talk.revealInTree).not.toHaveBeenCalled();
    expect(e.preventDefault).toHaveBeenCalled();

    const review = ctx({ modeNow: "review" });
    handleShortcut(press({ key: "E", shift: true }), review);
    expect(review.revealInTree).toHaveBeenCalledWith("/repo/src/a.ts");

    const noFile = ctx({ modeNow: "review", activeEditorPath: () => null });
    handleShortcut(press({ key: "E", shift: true }), noFile);
    expect(noFile.revealInTree).not.toHaveBeenCalled();
  });

  describe("Run-mode session shortcuts", () => {
    it("do nothing outside Run and leave the key alone", () => {
      const c = ctx({ modeNow: "talk" });
      for (const p of [
        { key: "ArrowRight", alt: true },
        { key: "¡", code: "Digit1", alt: true },
      ]) {
        const e = press(p);
        handleShortcut(e, c);
        expect(e.preventDefault).not.toHaveBeenCalled();
      }
      expect(c.toggleSessionSwitcher).not.toHaveBeenCalled();
      expect(c.setActiveTerminal).not.toHaveBeenCalled();
    });

    it("⌘⌥K toggles the switcher, needing a workspace", () => {
      const c = ctx({ modeNow: "run" });
      const e = press({ key: "˚", code: "KeyK", alt: true });
      handleShortcut(e, c);
      expect(c.toggleSessionSwitcher).toHaveBeenCalled();
      expect(e.preventDefault).toHaveBeenCalled();

      const none = ctx({ modeNow: "run", activeWorkspaceId: null });
      const e2 = press({ key: "k", alt: true });
      handleShortcut(e2, none);
      expect(none.toggleSessionSwitcher).not.toHaveBeenCalled();
      expect(e2.preventDefault).not.toHaveBeenCalled();
    });

    it("⌘⌥←/→ step through sessions, wrapping", () => {
      const c = ctx({ modeNow: "run" });
      handleShortcut(press({ key: "ArrowLeft", alt: true }), c);
      expect(c.stepTerminal).toHaveBeenLastCalledWith("t3");
      handleShortcut(press({ key: "ArrowRight", alt: true }), c);
      expect(c.stepTerminal).toHaveBeenLastCalledWith("t2");

      const last = ctx({ modeNow: "run", activeTerminalId: () => "t3", shownTerminalIds: () => ["t3"] });
      handleShortcut(press({ key: "ArrowRight", alt: true }), last);
      expect(last.stepTerminal).toHaveBeenLastCalledWith("t1");
    });

    it("⌘⌥←/→ skip sessions shown in another pane", () => {
      const c = ctx({ modeNow: "run", shownTerminalIds: () => ["t1", "t2"] });
      handleShortcut(press({ key: "ArrowRight", alt: true }), c);
      expect(c.stepTerminal).toHaveBeenLastCalledWith("t3");
      const both = ctx({ modeNow: "run", terminalIds: () => ["t1", "t2"], shownTerminalIds: () => ["t1", "t2"] });
      handleShortcut(press({ key: "ArrowRight", alt: true }), both);
      expect(both.stepTerminal).not.toHaveBeenCalled();
    });

    it("⌘⌥←/→ on a focused empty seat step through the sessions off the grid and come back to the seat", () => {
      // Grid: t1 and an empty seat (focused); t2 and t3 off the grid.
      let active: string | null = null;
      const backToGrid = vi.fn(() => {
        active = null;
        return true;
      });
      const c = ctx({
        modeNow: "run",
        shownTerminalIds: () => ["t1", null],
        activeTerminalId: () => active,
        paneTerminalId: () => null,
        backToGrid,
      });
      const right = () => handleShortcut(press({ key: "ArrowRight", alt: true }), c);
      right();
      expect(c.stepTerminal).toHaveBeenLastCalledWith("t2");
      active = "t2";
      right();
      expect(c.stepTerminal).toHaveBeenLastCalledWith("t3");
      active = "t3";
      // Past the last session: the seat, with the grid back.
      right();
      expect(backToGrid).toHaveBeenCalledTimes(1);
      expect(c.stepTerminal).toHaveBeenCalledTimes(2);
      // ← from the seat goes to the last one.
      handleShortcut(press({ key: "ArrowLeft", alt: true }), c);
      expect(c.stepTerminal).toHaveBeenLastCalledWith("t3");
      // A seat with nothing off the grid: nothing to step to.
      const none = ctx({
        modeNow: "run",
        terminalIds: () => ["t1"],
        shownTerminalIds: () => ["t1", null],
        activeTerminalId: () => null,
        paneTerminalId: () => null,
      });
      const e = press({ key: "ArrowRight", alt: true });
      handleShortcut(e, none);
      expect(e.preventDefault).not.toHaveBeenCalled();
    });

    it("⌘D opens beside in Run and toggles the seat in Talk, by physical key, and leaves the key alone elsewhere", () => {
      const c = ctx({ modeNow: "run" });
      const e = press({ key: "d", code: "KeyD" });
      handleShortcut(e, c);
      expect(c.openBeside).toHaveBeenCalledTimes(1);
      expect(c.toggleTalkSeat).not.toHaveBeenCalled();
      expect(e.preventDefault).toHaveBeenCalled();
      // ⌘⇧D stays Direct.
      expect(idOf({ key: "D", code: "KeyD", shift: true })).toBe("mode-direct");

      const talk = ctx({ modeNow: "talk" });
      const t = press({ key: "d", code: "KeyD" });
      handleShortcut(t, talk);
      expect(talk.toggleTalkSeat).toHaveBeenCalledTimes(1);
      expect(talk.openBeside).not.toHaveBeenCalled();
      expect(t.preventDefault).toHaveBeenCalled();

      for (const modeNow of ["review", "direct"] as const) {
        const other = ctx({ modeNow });
        const o = press({ key: "d", code: "KeyD" });
        handleShortcut(o, other);
        expect(other.openBeside).not.toHaveBeenCalled();
        expect(other.toggleTalkSeat).not.toHaveBeenCalled();
        expect(o.preventDefault).not.toHaveBeenCalled();
      }

      // Nothing to open beside: the key is left alone.
      const none = ctx({ modeNow: "run", openBeside: vi.fn(() => false) });
      const n = press({ key: "d", code: "KeyD" });
      handleShortcut(n, none);
      expect(n.preventDefault).not.toHaveBeenCalled();

      // A focused editor that handled ⌘D (next occurrence) keeps it.
      const ed = ctx({ modeNow: "run" });
      handleShortcut(press({ key: "d", code: "KeyD", defaultPrevented: true }), ed);
      expect(ed.openBeside).not.toHaveBeenCalled();
    });

    it("⌘[ / ⌘] move focus between panes, only with two or more", () => {
      const c = ctx({ modeNow: "run", shownTerminalIds: () => ["t1", "t2"] });
      handleShortcut(press({ key: "[", code: "BracketLeft" }), c);
      expect(c.stepPaneFocus).toHaveBeenLastCalledWith(-1);
      const e = press({ key: "]", code: "BracketRight" });
      handleShortcut(e, c);
      expect(c.stepPaneFocus).toHaveBeenLastCalledWith(1);
      expect(e.preventDefault).toHaveBeenCalled();

      const one = ctx({ modeNow: "run" });
      const e1 = press({ key: "]", code: "BracketRight" });
      handleShortcut(e1, one);
      expect(one.stepPaneFocus).not.toHaveBeenCalled();
      expect(e1.preventDefault).not.toHaveBeenCalled();
    });

    it("⌘[ / ⌘] go back to the grid while a session is shown on its own", () => {
      for (const key of ["[", "]"]) {
        const c = ctx({ modeNow: "run", shownTerminalIds: () => ["t1", "t2"], backToGrid: vi.fn(() => true) });
        const e = press({ key, code: key === "[" ? "BracketLeft" : "BracketRight" });
        handleShortcut(e, c);
        expect(c.backToGrid).toHaveBeenCalledTimes(1);
        // Back to the pane that had the focus: no step on top of it.
        expect(c.stepPaneFocus).not.toHaveBeenCalled();
        expect(e.preventDefault).toHaveBeenCalled();
      }
    });

    it("⌘⌥←/→ from a session shown on its own cycle back round to the grid's focused pane", () => {
      // Grid: t1 (focused) and t2; t3 and t4 off the grid; t3 shown on its own.
      const c = ctx({
        modeNow: "run",
        terminalIds: () => ["t1", "t2", "t3", "t4"],
        shownTerminalIds: () => ["t1", "t2"],
        activeTerminalId: () => "t3",
        paneTerminalId: () => "t1",
      });
      handleShortcut(press({ key: "ArrowRight", alt: true }), c);
      expect(c.stepTerminal).toHaveBeenLastCalledWith("t4");
      // Back: the focused pane's session, never t2, which another pane holds.
      handleShortcut(press({ key: "ArrowLeft", alt: true }), c);
      expect(c.stepTerminal).toHaveBeenLastCalledWith("t1");
    });

    it("⌘⌥←/→ leave the key alone with fewer than two sessions", () => {
      const c = ctx({ modeNow: "run", terminalIds: () => ["t1"] });
      const e = press({ key: "ArrowRight", alt: true });
      handleShortcut(e, c);
      expect(c.stepTerminal).not.toHaveBeenCalled();
      expect(e.preventDefault).not.toHaveBeenCalled();
    });

    it("⌘⌥N jumps to the Nth session by physical key", () => {
      const c = ctx({ modeNow: "run" });
      const e = press({ key: "™", code: "Digit2", alt: true });
      handleShortcut(e, c);
      expect(c.setActiveTerminal).toHaveBeenCalledWith("t2");
      expect(e.preventDefault).toHaveBeenCalled();

      const beyond = press({ key: "9", alt: true });
      handleShortcut(beyond, c);
      expect(c.setActiveTerminal).toHaveBeenCalledTimes(1);
      expect(beyond.preventDefault).toHaveBeenCalled();
    });

    it("⌘⌥N never switches workspace", () => {
      const c = ctx({ modeNow: "run" });
      handleShortcut(press({ key: "1", alt: true }), c);
      expect(c.selectWorkspace).not.toHaveBeenCalled();
      expect(c.setActiveTerminal).toHaveBeenCalledWith("t1");
    });
  });
});

describe("FEATURES.md Appendix C", () => {
  const start = features.indexOf("## Appendix C");
  const appendix = features.slice(start, features.indexOf("\n## ", start + 1));

  it("lists every global shortcut's key caps", () => {
    expect(start).toBeGreaterThan(-1);
    const missing = GLOBAL_SHORTCUTS.flatMap((s) => s.chords).filter(
      (chord) => !appendix.includes("`" + chord + "`"),
    );
    expect(missing).toEqual([]);
  });

  it("names the module that owns them", () => {
    expect(appendix).toContain("src/hooks/useGlobalShortcuts.ts");
  });
});
