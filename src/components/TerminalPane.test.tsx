/**
 * Tests for TerminalPane.
 *
 * xterm.js requires a browser canvas environment that JSDOM does not provide,
 * so we mock the @xterm/xterm and @xterm/addon-fit packages entirely.
 * This lets us verify:
 *   - onSpawn fires after the PTY session is created.
 *   - onExit fires when the pty://exit event matches this terminal's session.
 *   - The wrapper div has display:none unless shown; only the focused pane takes focus.
 *
 * NOTE: xterm DOM-rendering behaviour (canvas, scroll, font) is skipped here
 * because it requires a real browser environment. Verify those in Playwright/e2e.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, act } from "@testing-library/react";

// ─── JSDOM shims ──────────────────────────────────────────────────
// ResizeObserver is not available in JSDOM. Each observer's callback is kept,
// so a test can report a size the way the browser would.
const roCallbacks: ResizeObserverCallback[] = [];
class ResizeObserverMock {
  constructor(cb: ResizeObserverCallback) {
    roCallbacks.push(cb);
  }
  observe = vi.fn();
  unobserve = vi.fn();
  disconnect = vi.fn();
}
Object.defineProperty(globalThis, "ResizeObserver", {
  writable: true,
  configurable: true,
  value: ResizeObserverMock,
});

// requestAnimationFrame is present in JSDOM but behaves differently — stub it
// so frame callbacks run immediately (avoids timing issues in tests).
Object.defineProperty(globalThis, "requestAnimationFrame", {
  writable: true,
  value: (cb: FrameRequestCallback) => { cb(0); return 0; },
});

// ─── Mock @xterm/xterm ────────────────────────────────────────────
// NOTE: Must use class (constructor), not arrow function, because the component
// uses `new Terminal(...)` which requires a constructable function.

const xtermHoisted = vi.hoisted(() => ({
  /** The row height xterm's render service reports (what the pane reads
   *  after a fit); 0 reads as "not measured yet". */
  cellHeight: 19,
  last: null as unknown as {
    getSelection: ReturnType<typeof vi.fn>;
    options: { fontSize: number; altClickMovesCursor: boolean };
    /** What xterm's `term.modes` reports — set by tests to simulate a program
     *  that turned mouse tracking on. */
    modes: { mouseTrackingMode: string };
    attachCustomKeyEventHandler: ReturnType<typeof vi.fn>;
    input: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
    writeln: ReturnType<typeof vi.fn>;
    /** OSC handlers the component registered, by identifier (52 = clipboard). */
    oscHandlers: Record<number, (data: string) => boolean>;
    /** The `term.onData` callback — what a keystroke or mouse report invokes. */
    dataHandler: ((data: string) => void) | null;
    /** The options passed to `new Terminal(...)`. */
    ctorOptions: Record<string, unknown>;
    /** The rows `term.buffer.active` holds, one text per row. */
    rows: string[];
    /** The link provider the pane registered (file paths). */
    linkProvider: {
      provideLinks(y: number, cb: (links: unknown[] | undefined) => void): void;
    } | null;
  } | null,
  /** The WebLinksAddon the pane loaded: its click handler and options. */
  webLinks: null as null | {
    handler?: (event: Partial<MouseEvent>, uri: string) => void;
    options?: { hover?: () => void; leave?: () => void };
  },
}));

vi.mock("@xterm/xterm", () => {
  class Terminal {
    ctorOptions: Record<string, unknown>;
    oscHandlers: Record<number, (data: string) => boolean> = {};
    dataHandler: ((data: string) => void) | null = null;
    loadAddon = vi.fn();
    open = vi.fn();
    onData = vi.fn((cb: (data: string) => void) => {
      this.dataHandler = cb;
      return { dispose: vi.fn() };
    });
    onResize = vi.fn(() => ({ dispose: vi.fn() }));
    onBell = vi.fn(() => ({ dispose: vi.fn() }));
    writeln = vi.fn();
    // xterm runs a write's callback once that chunk has been parsed; the
    // default mock "parses" instantly. Tests that need a chunk to stay
    // pending override the implementation.
    write = vi.fn((_data: unknown, cb?: () => void) => {
      cb?.();
    });
    focus = vi.fn();
    dispose = vi.fn();
    getSelection = vi.fn(() => "");
    attachCustomKeyEventHandler = vi.fn();
    // Real xterm routes `input(data, true)` through onData, like a keystroke.
    input = vi.fn((data: string) => {
      this.dataHandler?.(data);
    });
    parser = {
      registerOscHandler: vi.fn((ident: number, cb: (data: string) => boolean) => {
        this.oscHandlers[ident] = cb;
        return { dispose: vi.fn() };
      }),
    };
    options = { fontSize: 13, altClickMovesCursor: true };
    modes = { mouseTrackingMode: "none" };
    rows: string[] = [];
    linkProvider: { provideLinks(y: number, cb: (links: unknown[] | undefined) => void): void } | null = null;
    registerLinkProvider = vi.fn((p: NonNullable<Terminal["linkProvider"]>) => {
      this.linkProvider = p;
      return { dispose: vi.fn() };
    });
    // One cell per character, nothing wrapped: enough for the path links.
    buffer = {
      active: {
        getLine: (y: number) => {
          const text = this.rows[y];
          if (text === undefined) return undefined;
          return {
            isWrapped: false,
            length: text.length,
            getCell: (x: number) => ({ getChars: () => text[x] ?? "", getWidth: () => 1 }),
            translateToString: () => text,
          };
        },
        get length() {
          return 0;
        },
      },
    };
    // What the FitAddon and the pane read off xterm's private core: the cell
    // as laid out.
    get _core() {
      return { _renderService: { dimensions: { css: { cell: { width: 8, height: xtermHoisted.cellHeight } } } } };
    }
    constructor(opts: Record<string, unknown>) {
      this.ctorOptions = opts;
      xtermHoisted.last = this;
    }
  }
  return { Terminal };
});

vi.mock("@xterm/addon-fit", () => {
  class FitAddon {
    fit = vi.fn();
    dispose = vi.fn();
  }
  return { FitAddon };
});

vi.mock("@xterm/addon-web-links", () => {
  class WebLinksAddon {
    constructor(
      public handler?: (event: Partial<MouseEvent>, uri: string) => void,
      public options?: { hover?: () => void; leave?: () => void },
    ) {
      xtermHoisted.webLinks = this;
    }
  }
  return { WebLinksAddon };
});

// ─── Mock Tauri event listener ────────────────────────────────────

type EventCallback<T> = (ev: { payload: T }) => void;
const eventListeners: Record<string, EventCallback<unknown>[]> = {};

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(
    (event: string, cb: EventCallback<unknown>) =>
      new Promise<() => void>((resolve) => {
        if (!eventListeners[event]) eventListeners[event] = [];
        eventListeners[event].push(cb);
        resolve(() => {
          eventListeners[event] = eventListeners[event].filter((fn) => fn !== cb);
        });
      }),
  ),
}));

function emitEvent<T>(event: string, payload: T) {
  (eventListeners[event] ?? []).forEach((cb) => cb({ payload }));
}

/** Emits inside act(): the first `pty://data` chunk updates the pane's state
 *  (it retires the "Starting shell" line). */
function emitData(payload: { sessionId: string; bytes: number[]; replay?: boolean; replayEnds?: boolean }) {
  act(() => emitEvent("pty://data", payload));
}

// ─── Mock IPC ─────────────────────────────────────────────────────

// Phase 3: TerminalPane uses spawnOrAttachTerminal instead of createSession.
// The PTY session id is now the terminalId prop itself (not a new UUID).
type SpawnOrAttachResult =
  | { mode: "Spawned"; pid: number }
  | { mode: "Reattached" };

const mockIpc = {
  spawnOrAttachTerminal: vi.fn(
    (_id: string, _cwd: string, _label: string): Promise<SpawnOrAttachResult> =>
      Promise.resolve({ mode: "Spawned", pid: 12345 }),
  ),
  killSession: vi.fn(() => Promise.resolve()),
  resizeSession: vi.fn(() => Promise.resolve()),
  writeTextToSession: vi.fn(() => Promise.resolve()),
  // What a Claude Code session header reads: its version, its usage and
  // whether the user's settings turn hooks off.
  claudeCliVersion: vi.fn(() => Promise.resolve(null)),
  claudeUserHooksOffNote: vi.fn((): Promise<string | null> => Promise.resolve(null)),
  getSessionUsage: vi.fn((_id: string): Promise<unknown> => Promise.resolve(null)),
  onClaudeSessionChanged: vi.fn((_cb: () => void) => Promise.resolve(() => {})),
  onPtySettled: vi.fn(() => Promise.resolve(() => {})),
  onSpendIngested: vi.fn(() => Promise.resolve(() => {})),
  listProviders: vi.fn(() => Promise.resolve([])),
  homeDir: vi.fn(() => Promise.resolve("/Users/sample")),
};

vi.mock("../lib/ipc", () => ({ ipc: mockIpc }));

// ─── Mock toasts ──────────────────────────────────────────────────
// `copyToClipboard` announces program-initiated copies through pushToast.
const toastsMock = vi.hoisted(() => ({ pushToast: vi.fn() }));
vi.mock("./Toasts", () => ({ pushToast: toastsMock.pushToast }));

// ─── Mock the Claude Code waiting notification ────────────────────
const claudeWaitingMock = vi.hoisted(() => ({ notifyClaudeWaiting: vi.fn() }));
vi.mock("../lib/claudeWaiting", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/claudeWaiting")>()),
  notifyClaudeWaiting: claudeWaitingMock.notifyClaudeWaiting,
}));

// ─── Import component after mocks ─────────────────────────────────

const { TerminalPane, RESTARTED_NOTE, HEADER_GLIDE_MS, barrierLine, barrierNote, blindedNote } = await import("./TerminalPane");
const { useTerminalPrefs, TERMINAL_DEFAULTS } = await import("../stores/terminalPrefsStore");
const { useTerminalsStore } = await import("../stores/terminalsStore");

// ─── Tests ────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  useTerminalPrefs.setState({ ...TERMINAL_DEFAULTS });
  roCallbacks.length = 0;
  xtermHoisted.cellHeight = 19;
  // Reset event listeners between tests.
  Object.keys(eventListeners).forEach((k) => delete eventListeners[k]);
  mockIpc.spawnOrAttachTerminal.mockResolvedValue({ mode: "Spawned", pid: 12345 });
});

describe("TerminalPane — clipboard", () => {
  it("copies the xterm selection to the clipboard on right-click", async () => {
    const writeText = vi.fn();
    Object.assign(navigator, { clipboard: { writeText } });
    const { container } = render(
      <TerminalPane terminalId="tc" workspaceId="ws" workspacePath="/p" label="L" shown focused />,
    );
    await act(async () => { await Promise.resolve(); });

    // Selection is non-empty → right-click copies it and suppresses the
    // browser's "copy word under cursor".
    xtermHoisted.last!.getSelection.mockReturnValue("selected text");
    const el = container.querySelector(".xterm-container") as HTMLElement;
    const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    el.dispatchEvent(ev);

    expect(writeText).toHaveBeenCalledWith("selected text");
    expect(ev.defaultPrevented).toBe(true);
  });

  it("does not copy or preventDefault when there is no selection", async () => {
    const writeText = vi.fn();
    Object.assign(navigator, { clipboard: { writeText } });
    const { container } = render(
      <TerminalPane terminalId="tc2" workspaceId="ws" workspacePath="/p" label="L" shown focused />,
    );
    await act(async () => { await Promise.resolve(); });

    xtermHoisted.last!.getSelection.mockReturnValue("");
    const el = container.querySelector(".xterm-container") as HTMLElement;
    const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    el.dispatchEvent(ev);

    expect(writeText).not.toHaveBeenCalled();
    expect(ev.defaultPrevented).toBe(false);
  });
});

// ─── Links: file paths and URLs ───────────────────────────────────

type ProvidedLink = {
  text: string;
  activate: (event: Partial<MouseEvent>, text: string) => void;
  hover?: (event: Partial<MouseEvent>, text: string) => void;
  leave?: (event: Partial<MouseEvent>, text: string) => void;
};

describe("TerminalPane — links", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function mountWithRow(id: string, row: string) {
    const onOpenFile = vi.fn();
    const writeText = vi.fn();
    Object.assign(navigator, { clipboard: { writeText } });
    const { container } = render(
      <TerminalPane terminalId={id} workspaceId="ws" workspacePath="/p" label="L" shown focused onOpenFile={onOpenFile} />,
    );
    await act(async () => { await Promise.resolve(); });
    const term = xtermHoisted.last!;
    term.rows = [row];
    let links: ProvidedLink[] = [];
    term.linkProvider!.provideLinks(1, (l) => {
      links = (l ?? []) as ProvidedLink[];
    });
    const el = container.querySelector(".xterm-container") as HTMLElement;
    return { onOpenFile, writeText, term, links, el };
  }

  it("opens a path the terminal printed on ⌘/Ctrl-click, never on a plain click", async () => {
    const { onOpenFile, links } = await mountWithRow("lk1", "error in src/a.ts:12:3 and ~/notes/b.md");
    expect(links.map((l) => l.text)).toEqual(["src/a.ts:12:3", "~/notes/b.md"]);

    links[0].activate({ metaKey: false, ctrlKey: false }, links[0].text);
    await act(async () => { await Promise.resolve(); });
    expect(onOpenFile).not.toHaveBeenCalled();

    links[0].activate({ metaKey: true, ctrlKey: false }, links[0].text);
    links[1].activate({ metaKey: false, ctrlKey: true }, links[1].text);
    await vi.waitFor(() => expect(onOpenFile).toHaveBeenCalledTimes(2));
    expect(onOpenFile).toHaveBeenCalledWith("src/a.ts", 12, 3);
    expect(onOpenFile).toHaveBeenCalledWith("/Users/sample/notes/b.md", undefined, undefined);
  });

  it("opens a URL on ⌘/Ctrl-click only, like a path", async () => {
    await mountWithRow("lk2", "");
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const { handler } = xtermHoisted.webLinks!;
    handler!({ metaKey: false, ctrlKey: false }, "https://example.com/");
    expect(open).not.toHaveBeenCalled();
    handler!({ metaKey: true, ctrlKey: false }, "https://example.com/");
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("on macOS, keeps a Ctrl-click on a link from opening the menu or copying", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const { writeText, term, links, el } = await mountWithRow("lk3", "see src/a.ts");
    term.getSelection.mockReturnValue("selected text");
    const ctrlMenu = () => {
      const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, ctrlKey: true });
      el.dispatchEvent(ev);
      return ev;
    };

    // Over the path link: the Ctrl-click is the link's.
    links[0].hover!({}, links[0].text);
    expect(ctrlMenu().defaultPrevented).toBe(true);
    expect(writeText).not.toHaveBeenCalled();

    // Off it: a Ctrl-click is a secondary click again, and copies.
    links[0].leave!({}, links[0].text);
    ctrlMenu();
    expect(writeText).toHaveBeenCalledWith("selected text");

    // A URL counts the same.
    writeText.mockClear();
    xtermHoisted.webLinks!.options!.hover!();
    expect(ctrlMenu().defaultPrevented).toBe(true);
    expect(writeText).not.toHaveBeenCalled();
  });

  it("leaves a right-click over a link alone off macOS", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const { writeText, term, links, el } = await mountWithRow("lk4", "see src/a.ts");
    term.getSelection.mockReturnValue("selected text");
    links[0].hover!({}, links[0].text);
    el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, ctrlKey: true }));
    expect(writeText).toHaveBeenCalledWith("selected text");
  });
});

// ─── OSC 52 ───────────────────────────────────────────────────────
// `ESC ] 52 ; Pc ; Pd ST`: a program in the PTY asks the terminal to put
// base64(Pd) on the clipboard. The gate's mechanics are proven against the
// real xterm in lib/osc52.test.ts; here we check the pane's wiring and its
// policy, driving the registered handler with the body xterm would pass it
// (`Pc;Pd`).

/** What a program sends: base64 of the UTF-8 bytes. */
function osc52(text: string, pc = "c"): string {
  let bin = "";
  new TextEncoder().encode(text).forEach((b) => {
    bin += String.fromCharCode(b);
  });
  return `${pc};${btoa(bin)}`;
}

async function mountForOsc(id: string, shown = true, focused = shown) {
  const writeText = vi.fn();
  Object.assign(navigator, { clipboard: { writeText } });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  render(
    <TerminalPane terminalId={id} workspaceId="ws" workspacePath="/p" label="L" shown={shown} focused={focused} />,
  );
  await act(async () => { await Promise.resolve(); });
  const term = xtermHoisted.last!;
  const handler = term.oscHandlers[52];
  expect(handler).toBeTypeOf("function");
  return { writeText, term, handler };
}

describe("TerminalPane — OSC 52", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("copies a program's payload as UTF-8 from live output, consumes the sequence, and says so", async () => {
    const { writeText, handler } = await mountForOsc("osc1");
    emitData({ sessionId: "osc1", bytes: [0x41] }); // live output
    expect(handler(osc52("información — Móvil ✓"))).toBe(true);
    expect(writeText).toHaveBeenCalledWith("información — Móvil ✓");
    // Nothing was pressed in Octopush, so the copy is announced.
    await vi.waitFor(() =>
      expect(toastsMock.pushToast).toHaveBeenCalledWith(
        expect.objectContaining({ level: "success", title: "Copied from the terminal" }),
      ),
    );
  });

  it("never copies while replayed scrollback is still being parsed", async () => {
    const { writeText, term, handler } = await mountForOsc("osc2");
    const pending: Array<() => void> = [];
    term.write.mockImplementation((_data: unknown, cb?: () => void) => {
      if (cb) pending.push(cb);
    });

    // The backend tags the replay; a live chunk queued behind it carries no
    // callback and never holds the gate by itself.
    emitData({ sessionId: "osc2", bytes: [0x1b, 0x5d], replay: true });
    emitData({ sessionId: "osc2", bytes: [0x41] });
    expect(pending).toHaveLength(1);

    // xterm is inside the replayed chunk → this OSC 52 is history → ignored.
    expect(handler(osc52("stale"))).toBe(true);
    expect(writeText).not.toHaveBeenCalled();

    // xterm finished the replay → the live chunk's OSC 52 may copy.
    pending[0]();
    expect(handler(osc52("fresh"))).toBe(true);
    expect(writeText).toHaveBeenCalledWith("fresh");
  });

  it("stays shut on a pane whose every chunk is history (a daemon that never marks the replay done)", async () => {
    const { writeText, term, handler } = await mountForOsc("osc3");
    const pending: Array<() => void> = [];
    term.write.mockImplementation((_data: unknown, cb?: () => void) => {
      if (cb) pending.push(cb);
    });
    emitData({ sessionId: "osc3", bytes: [0x41], replay: true });
    expect(handler(osc52("one"))).toBe(true);
    pending.shift()!();
    emitData({ sessionId: "osc3", bytes: [0x42], replay: true });
    expect(handler(osc52("two"))).toBe(true);
    expect(writeText).not.toHaveBeenCalled();
  });

  it("swallows queries, clears and malformed payloads without touching the clipboard", async () => {
    const { writeText, handler } = await mountForOsc("osc4");
    expect(handler("c;?")).toBe(true); // a read request: never answered
    expect(handler("c;")).toBe(true);
    expect(handler("c;%%%not-base64")).toBe(true);
    expect(writeText).not.toHaveBeenCalled();
  });

  it("ignores OSC 52 from a pane that is not on screen", async () => {
    const { writeText, handler } = await mountForOsc("osc5", false);
    expect(handler(osc52("hidden"))).toBe(true);
    expect(writeText).not.toHaveBeenCalled();
  });

  it("ignores OSC 52 from a pane that is shown but not focused", async () => {
    const { writeText, handler } = await mountForOsc("osc5b", true, false);
    expect(handler(osc52("beside"))).toBe(true);
    expect(writeText).not.toHaveBeenCalled();
  });

  it("hands the setup runner's exit report (OSC 6973) to the terminals store", async () => {
    const { useTerminalsStore } = await import("../stores/terminalsStore");
    useTerminalsStore.setState({ setupByTerminal: {} });
    useTerminalsStore.getState().trackSetup("ws", "setup1");
    const { term } = await mountForOsc("setup1");
    const handler = term.oscHandlers[6973];
    expect(handler).toBeTypeOf("function");
    expect(handler("exit=2")).toBe(true);
    expect(useTerminalsStore.getState().setupByTerminal["setup1"]).toEqual({
      workspaceId: "ws",
      status: "failed",
      exitCode: 2,
    });
    // Anything else is consumed and ignored.
    expect(handler("exit=nope")).toBe(true);
    expect(useTerminalsStore.getState().setupByTerminal["setup1"].exitCode).toBe(2);
  });

  it("ignores the setup exit marker in an ordinary terminal", async () => {
    const { useTerminalsStore } = await import("../stores/terminalsStore");
    useTerminalsStore.setState({ setupByTerminal: {} });
    const { term } = await mountForOsc("plain1");
    expect(term.oscHandlers[6973]("exit=1")).toBe(true);
    expect(useTerminalsStore.getState().setupByTerminal["plain1"]).toBeUndefined();
  });

  it("ignores OSC 52 while the Octopush window is not focused", async () => {
    const { writeText, handler } = await mountForOsc("osc6");
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    expect(handler(osc52("background"))).toBe(true);
    expect(writeText).not.toHaveBeenCalled();
  });
});

// ─── Replayed history: xterm's answers stay out of the shell (#1739) ──
// The gate's timing against the real xterm parser is proven in
// lib/osc52.test.ts; here, the pane's wiring: what xterm says on its own
// while history is parsed is dropped, keys are not.

describe("TerminalPane — replayed history", () => {
  async function mountWithPendingWrites(id: string) {
    render(<TerminalPane terminalId={id} workspaceId="ws" workspacePath="/p" label="L" shown focused />);
    await act(async () => { await Promise.resolve(); });
    const term = xtermHoisted.last!;
    const pending: Array<() => void> = [];
    term.write.mockImplementation((_data: unknown, cb?: () => void) => {
      if (cb) pending.push(cb);
    });
    return { term, pending };
  }

  it("never types xterm's answers to replayed queries into the shell; keys and live answers go through", async () => {
    const { term, pending } = await mountWithPendingWrites("rh1");

    // A reattach to a daemon that marks the end of its replay replays a
    // prompt that once asked for the device attributes and the background
    // colour; xterm answers both while parsing it.
    emitData({
      sessionId: "rh1",
      bytes: [...new TextEncoder().encode("\x1b[c\x1b]11;?\x1b\\")],
      replay: true,
      replayEnds: true,
    });
    expect(pending).toHaveLength(1);
    term.dataHandler!("\x1b[?1;2c");
    term.dataHandler!("\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\");
    expect(mockIpc.writeTextToSession).not.toHaveBeenCalled();

    // A key pressed meanwhile is the user's: it reaches the shell.
    term.dataHandler!("l");
    expect(mockIpc.writeTextToSession).toHaveBeenCalledWith("rh1", "l");

    // History parsed: a live program's query gets its answer.
    pending.shift()!();
    term.dataHandler!("\x1b[?1;2c");
    expect(mockIpc.writeTextToSession).toHaveBeenLastCalledWith("rh1", "\x1b[?1;2c");
    expect(mockIpc.writeTextToSession).toHaveBeenCalledTimes(2);
  });

  it("answers a live program on a daemon that doesn't mark the end of its replay", async () => {
    // Such a daemon leaves every chunk of a reattached pane tagged as
    // history, live output included, so nothing there is held back: the
    // running program's queries, mouse-wheel and focus reports reach it.
    const { term, pending } = await mountWithPendingWrites("rh3");
    emitData({ sessionId: "rh3", bytes: [0x1b, 0x5b, 0x63], replay: true });
    emitData({ sessionId: "rh3", bytes: [0x1b, 0x5b, 0x36, 0x6e], replay: true, replayEnds: false });
    expect(pending).toHaveLength(2);
    for (const reply of ["\x1b[?1;2c", "\x1b[2;1R", "\x1b[<65;10;5M", "\x1b[I"]) {
      term.dataHandler!(reply);
      expect(mockIpc.writeTextToSession).toHaveBeenLastCalledWith("rh3", reply);
    }
    expect(mockIpc.writeTextToSession).toHaveBeenCalledTimes(4);
  });

  it("answers live queries at once on a pane with no history", async () => {
    render(<TerminalPane terminalId="rh2" workspaceId="ws" workspacePath="/p" label="L" shown focused />);
    await act(async () => { await Promise.resolve(); });
    emitData({ sessionId: "rh2", bytes: [0x1b, 0x5b, 0x63] });
    xtermHoisted.last!.dataHandler!("\x1b[?1;2c");
    expect(mockIpc.writeTextToSession).toHaveBeenCalledWith("rh2", "\x1b[?1;2c");
  });
});

describe("TerminalPane — native selection override", () => {
  it("lets Option-drag force a native xterm selection while a program owns the mouse", async () => {
    render(
      <TerminalPane terminalId="sel1" workspaceId="ws" workspacePath="/p" label="L" shown focused />,
    );
    await act(async () => { await Promise.resolve(); });
    expect(xtermHoisted.last!.ctorOptions.macOptionClickForcesSelection).toBe(true);
  });

  it("switches alt-click cursor moves off only while a program tracks the mouse", async () => {
    const { container } = render(
      <TerminalPane terminalId="sel2" workspaceId="ws" workspacePath="/p" label="L" shown focused />,
    );
    await act(async () => { await Promise.resolve(); });
    const term = xtermHoisted.last!;
    const el = container.querySelector(".xterm-container") as HTMLElement;

    // A TUI turned mouse tracking on: an Option+click must not become a
    // burst of arrow keys into the program.
    term.modes.mouseTrackingMode = "any";
    el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, altKey: true }));
    expect(term.options.altClickMovesCursor).toBe(false);

    // Back at a plain prompt the shell feature is restored.
    term.modes.mouseTrackingMode = "none";
    el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, altKey: true }));
    expect(term.options.altClickMovesCursor).toBe(true);
  });
});

describe("TerminalPane — zoom", () => {
  // Helper: grab the custom key-event handler the component registered.
  function keyHandler() {
    const calls = xtermHoisted.last!.attachCustomKeyEventHandler.mock.calls;
    return calls[0][0] as (e: Partial<KeyboardEvent>) => boolean;
  }

  async function mounted() {
    const { container } = render(
      <TerminalPane terminalId="tz" workspaceId="ws" workspacePath="/p" label="L" shown focused />,
    );
    await act(async () => { await Promise.resolve(); });
    return container;
  }

  it("increases font size on Cmd/Ctrl + and resets on Cmd/Ctrl 0", async () => {
    await mounted();
    const handler = keyHandler();

    const inc = { type: "keydown", metaKey: true, key: "=", preventDefault: vi.fn() };
    expect(handler(inc)).toBe(false);
    expect(inc.preventDefault).toHaveBeenCalled();
    expect(xtermHoisted.last!.options.fontSize).toBe(14);

    const reset = { type: "keydown", metaKey: true, key: "0", preventDefault: vi.fn() };
    expect(handler(reset)).toBe(false);
    expect(xtermHoisted.last!.options.fontSize).toBe(13);
  });

  it("decreases font size on Cmd/Ctrl - and clamps at the minimum", async () => {
    await mounted();
    const handler = keyHandler();
    // Drive well past the floor; size must clamp, not go below ZOOM_MIN (8).
    for (let i = 0; i < 20; i++) {
      handler({ type: "keydown", ctrlKey: true, key: "-", preventDefault: vi.fn() });
    }
    expect(xtermHoisted.last!.options.fontSize).toBe(8);
  });

  it("does not treat a plain '=' keystroke as zoom", async () => {
    await mounted();
    const handler = keyHandler();
    const ev = { type: "keydown", key: "=", preventDefault: vi.fn() };
    expect(handler(ev)).toBe(true); // forwarded to the PTY
    expect(ev.preventDefault).not.toHaveBeenCalled();
    expect(xtermHoisted.last!.options.fontSize).toBe(13);
  });

  it("sends Option+Left as a word jump (xterm 5's mapping, gone in xterm 6)", async () => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    try {
      await mounted();
      const handler = keyHandler();
      const ev = { type: "keydown", altKey: true, key: "ArrowLeft", preventDefault: vi.fn(), stopPropagation: vi.fn() };
      expect(handler(ev)).toBe(false); // handled — xterm must not also encode it
      expect(ev.preventDefault).toHaveBeenCalled();
      expect(ev.stopPropagation).toHaveBeenCalled();
      expect(xtermHoisted.last!.input).toHaveBeenCalledWith("\x1bb", true);
      // A plain arrow is left to xterm.
      expect(handler({ type: "keydown", key: "ArrowLeft", preventDefault: vi.fn() })).toBe(true);
    } finally {
      platform.mockRestore();
    }
  });

  it("zooms with Ctrl + mouse wheel", async () => {
    const container = await mounted();
    const el = container.querySelector(".xterm-container") as HTMLElement;

    const up = new WheelEvent("wheel", { bubbles: true, cancelable: true, ctrlKey: true, deltaY: -1 });
    el.dispatchEvent(up);
    expect(xtermHoisted.last!.options.fontSize).toBe(14);
    expect(up.defaultPrevented).toBe(true);

    const down = new WheelEvent("wheel", { bubbles: true, cancelable: true, ctrlKey: true, deltaY: 1 });
    el.dispatchEvent(down);
    expect(xtermHoisted.last!.options.fontSize).toBe(13);

    // Without Ctrl, the wheel scrolls normally and font size is untouched.
    const plain = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -1 });
    el.dispatchEvent(plain);
    expect(xtermHoisted.last!.options.fontSize).toBe(13);
    expect(plain.defaultPrevented).toBe(false);
  });
});

describe("TerminalPane — spawn callback", () => {
  it("calls onSpawn after spawnOrAttachTerminal resolves", async () => {
    const onSpawn = vi.fn();
    render(
      <TerminalPane
        terminalId="t1"
        workspaceId="ws-test"
        workspacePath="/path/to/ws"
        label="Main"
        shown focused
        onSpawn={onSpawn}
      />,
    );

    // Wait for the spawnOrAttachTerminal promise to resolve.
    await act(async () => {
      await Promise.resolve();
    });

    expect(mockIpc.spawnOrAttachTerminal).toHaveBeenCalledWith(
      "t1",
      "/path/to/ws",
      "Main",
    );
    expect(onSpawn).toHaveBeenCalledTimes(1);
  });

  it("does not call onSpawn if the component unmounts before spawn resolves", async () => {
    let resolveCreate!: (v: { mode: "Spawned"; pid: number }) => void;
    mockIpc.spawnOrAttachTerminal.mockReturnValueOnce(
      new Promise<{ mode: "Spawned"; pid: number }>((res) => {
        resolveCreate = res;
      }),
    );

    const onSpawn = vi.fn();
    const { unmount } = render(
      <TerminalPane
        terminalId="t-unmount"
        workspaceId="ws-test"
        workspacePath="/ws"
        label="Temp"
        shown focused
        onSpawn={onSpawn}
      />,
    );

    // Unmount before spawn resolves.
    unmount();

    await act(async () => {
      resolveCreate({ mode: "Spawned", pid: 99 });
      await Promise.resolve();
    });

    expect(onSpawn).not.toHaveBeenCalled();
  });
});

describe("TerminalPane — spawn failure", () => {
  async function mountFailing(error: unknown) {
    mockIpc.spawnOrAttachTerminal.mockRejectedValueOnce(error);
    const onSpawn = vi.fn();
    const onSpawnError = vi.fn();
    const utils = render(
      <TerminalPane
        terminalId="t-fail"
        workspaceId="ws-test"
        workspacePath="/ws"
        label="Main"
        shown focused
        onSpawn={onSpawn}
        onSpawnError={onSpawnError}
      />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    return { ...utils, onSpawn, onSpawnError };
  }

  it("shows a designed error state instead of a raw error line in the terminal", async () => {
    const { getByTestId, getByText, onSpawn, onSpawnError } = await mountFailing(
      "other: daemon unavailable",
    );
    expect(getByTestId("terminal-spawn-failed")).toBeTruthy();
    expect(getByText("Session didn't start")).toBeTruthy();
    expect(getByText("The background terminal service isn't responding.")).toBeTruthy();
    expect(getByText("Try the shell again")).toBeTruthy();
    // Atelier, refined (#1352): a rouge label, not a mono eyebrow, and a ghost
    // everyday button, not a serif phrase.
    expect(getByText("Session didn't start").className).toContain("octo-label");
    expect(getByText("Session didn't start").className).toContain("text-octo-rouge");
    const retry = getByText("Try the shell again").closest("button")!;
    expect(retry.dataset.variant).toBe("ghost");
    expect(retry.className).not.toContain("font-serif");
    expect(retry.getAttribute("data-tour")).toBe("run-spawn-retry");
    expect(onSpawnError).toHaveBeenCalledTimes(1);
    expect(onSpawn).not.toHaveBeenCalled();
    // Nothing is written into xterm itself.
    expect(xtermHoisted.last!.writeln).not.toHaveBeenCalled();
  });

  it("names the real cause when the daemon answered with an OS error", async () => {
    const { getByText, queryByText } = await mountFailing(
      "other: daemon error: spawn: No such file or directory (os error 2)",
    );
    expect(getByText("The shell or the workspace folder couldn't be found.")).toBeTruthy();
    expect(queryByText("The background terminal service isn't responding.")).toBeNull();
  });

  it("keeps the raw error behind a disclosure", async () => {
    const { getByTestId } = await mountFailing(new Error("spawn /bin/zsh: ENOENT"));
    const toggle = getByTestId("terminal-spawn-detail-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(getByTestId("terminal-spawn-detail").textContent).toBe("spawn /bin/zsh: ENOENT");
    act(() => {
      toggle.click();
    });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
  });

  it("tries the shell again and clears the error state once it starts", async () => {
    const { getByText, queryByTestId, onSpawn } = await mountFailing("boom");
    mockIpc.spawnOrAttachTerminal.mockResolvedValueOnce({ mode: "Spawned", pid: 7 });
    await act(async () => {
      getByText("Try the shell again").click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockIpc.spawnOrAttachTerminal).toHaveBeenCalledTimes(2);
    expect(onSpawn).toHaveBeenCalledTimes(1);
    expect(queryByTestId("terminal-spawn-failed")).toBeNull();
  });

  it("does not treat an unexpected resolved value as a failure", async () => {
    mockIpc.spawnOrAttachTerminal.mockResolvedValueOnce(
      null as unknown as { mode: "Spawned"; pid: number },
    );
    const onSpawn = vi.fn();
    const { queryByTestId } = render(
      <TerminalPane terminalId="t-null" workspaceId="ws" workspacePath="/ws" label="L" shown focused onSpawn={onSpawn} />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onSpawn).toHaveBeenCalledTimes(1);
    expect(queryByTestId("terminal-spawn-failed")).toBeNull();
  });
});

describe("TerminalPane — starting line", () => {
  it("names the workspace in the prompt's slot until the PTY's first output", async () => {
    let resolveSpawn!: (v: { mode: "Spawned"; pid: number }) => void;
    mockIpc.spawnOrAttachTerminal.mockReturnValueOnce(
      new Promise<{ mode: "Spawned"; pid: number }>((res) => {
        resolveSpawn = res;
      }),
    );
    const { getByTestId, getByText } = render(
      <TerminalPane
        terminalId="t-start"
        workspaceId="ws"
        workspacePath="/repos/octopush/.worktrees/x"
        workspaceName="run-history-sync"
        label="Main"
        shown focused
      />,
    );
    // Spawn still in flight: never a blank pane.
    expect(getByText("Starting shell in run-history-sync…")).toBeTruthy();
    expect(getByTestId("terminal-starting").dataset.state).toBe("shown");

    // Attached but nothing drawn yet: the line stays.
    await act(async () => {
      resolveSpawn({ mode: "Spawned", pid: 1 });
      await Promise.resolve();
    });
    expect(getByTestId("terminal-starting").dataset.state).toBe("shown");

    // The prompt arrives: the line gives way to it.
    emitData({ sessionId: "t-start", bytes: [0x24, 0x20] });
    const line = getByTestId("terminal-starting");
    expect(line.dataset.state).toBe("hidden");
    expect(line.getAttribute("aria-hidden")).toBe("true");
  });

  it("reports the first output once, so the Companion stops reading starting", async () => {
    const onFirstOutput = vi.fn();
    render(
      <TerminalPane
        terminalId="t-first"
        workspaceId="ws"
        workspacePath="/ws"
        label="Main"
        shown
        focused
        onFirstOutput={onFirstOutput}
      />,
    );
    await act(async () => { await Promise.resolve(); });
    emitData({ sessionId: "someone-else", bytes: [0x41] });
    expect(onFirstOutput).not.toHaveBeenCalled();

    emitData({ sessionId: "t-first", bytes: [0x24, 0x20] });
    emitData({ sessionId: "t-first", bytes: [0x6c, 0x73] });
    expect(onFirstOutput).toHaveBeenCalledTimes(1);
  });

  it("ignores output from other sessions and falls back to the folder name", async () => {
    const { getByTestId, getByText } = render(
      <TerminalPane terminalId="t-start2" workspaceId="ws" workspacePath="/repos/my-app/" label="Main" shown focused />,
    );
    await act(async () => { await Promise.resolve(); });
    expect(getByText("Starting shell in my-app…")).toBeTruthy();
    emitData({ sessionId: "someone-else", bytes: [0x41] });
    expect(getByTestId("terminal-starting").dataset.state).toBe("shown");
  });

  it("gives way to the error state when the spawn is rejected", async () => {
    mockIpc.spawnOrAttachTerminal.mockRejectedValueOnce("boom");
    const { queryByTestId, getByTestId } = render(
      <TerminalPane terminalId="t-start3" workspaceId="ws" workspacePath="/ws" label="Main" shown focused />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getByTestId("terminal-spawn-failed")).toBeTruthy();
    expect(queryByTestId("terminal-starting")).toBeNull();
  });
});

describe("TerminalPane — exit callback", () => {
  it("calls onExit when pty://exit event fires for this session", async () => {
    const onExit = vi.fn();
    render(
      <TerminalPane
        terminalId="t-exit"
        workspaceId="ws-test"
        workspacePath="/ws"
        label="Main"
        shown focused
        onExit={onExit}
      />,
    );

    // Let the event listener attach and spawn resolve.
    // The PTY session id is now the terminalId ("t-exit") directly.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    act(() => {
      emitEvent("pty://exit", { sessionId: "t-exit", code: 0 });
    });

    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it("ignores pty://exit events for other sessions", async () => {
    const onExit = vi.fn();
    render(
      <TerminalPane
        terminalId="t-exit-other"
        workspaceId="ws-test"
        workspacePath="/ws"
        label="Main"
        shown focused
        onExit={onExit}
      />,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    act(() => {
      emitEvent("pty://exit", { sessionId: "different-terminal-id", code: 0 });
    });

    expect(onExit).not.toHaveBeenCalled();
  });
});

describe("TerminalPane — restarted behind the barrier", () => {
  it("says so when pty://restarted fires for this session, and only then", async () => {
    const onExit = vi.fn();
    render(
      <TerminalPane
        terminalId="t-restart"
        workspaceId="ws-test"
        workspacePath="/ws"
        label="Main"
        shown focused
        onExit={onExit}
      />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const term = xtermHoisted.last!;
    act(() => {
      emitEvent("pty://restarted", { sessionId: "another-terminal", cwd: "/ws" });
    });
    expect(term.writeln).not.toHaveBeenCalled();
    act(() => {
      emitEvent("pty://restarted", { sessionId: "t-restart", cwd: "/ws/sub" });
    });
    expect(term.writeln).toHaveBeenCalledTimes(1);
    expect(String(term.writeln.mock.calls[0][0])).toContain(RESTARTED_NOTE);
    expect(onExit).not.toHaveBeenCalled();
  });

  // #1713: the backend already attached the fresh shell when it says so. A
  // pane that spawned or attached again on the event would ask the backend
  // to judge the terminal again, and a restart would feed on itself.
  it("never spawns or attaches again because of pty://restarted", async () => {
    const onSpawn = vi.fn();
    const pane = () => (
      <TerminalPane
        terminalId="t-loop"
        workspaceId="ws-test"
        workspacePath="/ws"
        label="Main"
        shown focused
        onSpawn={onSpawn}
      />
    );
    const { rerender } = render(pane());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockIpc.spawnOrAttachTerminal).toHaveBeenCalledTimes(1);
    expect(onSpawn).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 5; i++) {
      act(() => {
        emitEvent("pty://restarted", { sessionId: "t-loop", cwd: "/ws" });
      });
      emitData({ sessionId: "t-loop", bytes: [36, 32] });
    }
    // A re-render with the store's changes (the job the event clears).
    rerender(pane());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(xtermHoisted.last!.writeln).toHaveBeenCalledTimes(5);
    expect(mockIpc.spawnOrAttachTerminal).toHaveBeenCalledTimes(1);
    expect(onSpawn).toHaveBeenCalledTimes(1);
  });
});

describe("TerminalPane — the barrier's proof (#1787)", () => {
  const barrier = (sessionId: string, state: string, extra: Record<string, unknown> = {}) =>
    act(() => emitEvent("pty://barrier", { sessionId, state, pushHeld: true, late: false, ...extra }));

  it("writes each state's line once, for this terminal only, and nothing for a proven shell", async () => {
    const onSpawn = vi.fn();
    render(
      <TerminalPane terminalId="t-proof" workspaceId="ws-test" workspacePath="/ws" label="Main" shown focused onSpawn={onSpawn} />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const term = xtermHoisted.last!;
    barrier("another-terminal", "unproven");
    barrier("t-proof", "proven");
    expect(term.writeln).not.toHaveBeenCalled();
    barrier("t-proof", "unproven");
    barrier("t-proof", "unproven");
    expect(term.writeln).toHaveBeenCalledTimes(1);
    expect(String(term.writeln.mock.calls[0][0])).toContain("[process barrier not proven: this shell hasn't reported after its startup files.");
    barrier("t-proof", "proven", { late: true });
    expect(term.writeln).toHaveBeenCalledTimes(2);
    expect(String(term.writeln.mock.calls[1][0])).toContain("[process barrier proven.]");
    // A proof only writes its line: it never spawns or attaches again.
    expect(mockIpc.spawnOrAttachTerminal).toHaveBeenCalledTimes(1);
    expect(onSpawn).toHaveBeenCalledTimes(1);
  });

  it("starts again after a restart, which is a new shell", async () => {
    render(<TerminalPane terminalId="t-proof-2" workspaceId="ws-test" workspacePath="/ws" label="Main" shown focused />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const term = xtermHoisted.last!;
    barrier("t-proof-2", "replaced");
    act(() => emitEvent("pty://restarted", { sessionId: "t-proof-2", cwd: "/ws" }));
    barrier("t-proof-2", "replaced");
    const lines = term.writeln.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(lines.filter((l: string) => l.includes("replaced by another program"))).toHaveLength(2);
  });

  it("writes the verdict again in a pane opened again on the same shell", async () => {
    const missing = "its PATH doesn't start with the shims";
    const open = async () => {
      const view = render(<TerminalPane terminalId="t-again" workspaceId="ws-test" workspacePath="/ws" label="Main" shown focused />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      return { view, term: xtermHoisted.last! };
    };
    const first = await open();
    barrier("t-again", "fell", { missing });
    expect(first.term.writeln).toHaveBeenCalledTimes(1);
    first.view.unmount();
    mockIpc.spawnOrAttachTerminal.mockResolvedValueOnce({ mode: "Reattached" } as never);
    const again = await open();
    // The backend tells the new pane once more (`Ledger::rewatch`).
    barrier("t-again", "fell", { missing });
    barrier("t-again", "fell", { missing });
    expect(again.term.writeln).toHaveBeenCalledTimes(1);
    expect(String(again.term.writeln.mock.calls[0][0])).toContain(`[process barrier not held: after this shell's startup files, ${missing}.`);
  });

  it("says what a fallen shell lacks, and whether git push still holds", () => {
    const fell = { sessionId: "t", state: "fell", missing: "its PATH doesn't start with the shims and 1 token is still set", late: false } as const;
    expect(barrierLine({ ...fell, pushHeld: true })).toBe(
      "[process barrier not held: after this shell's startup files, its PATH doesn't start with the shims and 1 token is still set. git push is still refused; gh and the publish and deploy tools may run unchecked here.]",
    );
    expect(barrierLine({ ...fell, pushHeld: false })).toContain("git push, gh and the publish and deploy tools may run unchecked here.]");
    expect(barrierLine({ sessionId: "t", state: "proven", pushHeld: true, late: false })).toBeNull();
    expect(barrierLine({ sessionId: "t", state: "replaced", pushHeld: false, late: false })).toBe(
      "[process barrier not proven: this terminal's shell was replaced by another program.]",
    );
  });

  it("shows an unwrapped shell's line and its proof's line side by side", async () => {
    render(<TerminalPane terminalId="t-both" workspaceId="ws-test" workspacePath="/ws" label="Main" shown focused />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const term = xtermHoisted.last!;
    act(() => emitEvent("pty://barrier", { sessionId: "t-both", state: "unwrapped", shell: "bash" }));
    barrier("t-both", "unproven");
    act(() => emitEvent("pty://barrier", { sessionId: "t-both", state: "unwrapped", shell: "bash" }));
    barrier("t-both", "unproven");
    const lines = term.writeln.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain(barrierNote("bash"));
    expect(lines[1]).toContain("[process barrier not proven: this shell hasn't reported after its startup files.");
  });
});

describe("TerminalPane — the credential blinds (#1790)", () => {
  it("names the tools with no sign-in here and what to do, as the shell starts", async () => {
    expect(blindedNote(["cargo"])).toBe(
      "[cargo finds no sign-in here outside Octopush's check, such as by full path: this mission ships nothing. Run it by name, and a call the check allows uses your own.]",
    );
    expect(blindedNote(["glab", "podman", "cargo"])).toContain("[glab, podman and cargo find no sign-in here");
    render(<TerminalPane terminalId="t-blind" workspaceId="ws-test" workspacePath="/ws" label="Main" shown focused />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const term = xtermHoisted.last!;
    const blinded = (sessionId: string, tools: string[]) => act(() => emitEvent("pty://barrier", { sessionId, state: "blinded", tools }));
    blinded("another-terminal", ["cargo"]);
    blinded("t-blind", ["not a tool\x1b[2J"]);
    expect(term.writeln).not.toHaveBeenCalled();
    blinded("t-blind", ["podman", "cargo"]);
    // It takes nothing from the proof's own line.
    act(() => emitEvent("pty://barrier", { sessionId: "t-blind", state: "unproven", pushHeld: true, late: false }));
    const lines = term.writeln.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain(blindedNote(["podman", "cargo"]));
  });

  it("says a sign-in setting the startup files kept, and what to do, beside any verdict", () => {
    const proof = { sessionId: "t", state: "proven", pushHeld: true, late: false } as const;
    const one =
      "[1 sign-in setting isn't held: this shell's startup files mark it readonly, so cargo, glab or podman may use your sign-in when they run outside Octopush's check. Take the readonly off it there.]";
    expect(barrierLine({ ...proof, blinds: 0 })).toBeNull();
    expect(barrierLine({ ...proof, blinds: 1 })).toBe(one);
    expect(barrierLine({ ...proof, blinds: 2 })).toContain("[2 sign-in settings aren't held: this shell's startup files mark them readonly,");
    const fell = barrierLine({ ...proof, state: "fell", missing: "1 token is still set", blinds: 1 });
    expect(fell).toContain("1 token is still set.");
    expect(fell).toMatch(/run unchecked here\.\] \[1 sign-in setting isn't held/);
  });
});

describe("TerminalPane — what the barrier holds in its shell (#1786)", () => {
  it("the line names the shell and says what still holds", () => {
    // Since #1788 only a shell the barrier doesn't wrap gets the line.
    expect(barrierNote("fish")).toBe(
      "[process barrier: this terminal runs fish. git push is refused here. gh and the publish and deploy tools are checked only while the barrier's folder stays first on PATH, and fish's startup files can move it. A zsh, bash, sh or dash terminal puts it back first after its startup files.]",
    );
    expect(barrierNote("ksh")).toContain("this terminal runs ksh.");
    expect(barrierNote("fish")).toContain("this terminal runs fish.");
    expect(barrierNote("fish")).toContain("and fish's startup files can move it.");
  });

  it("writes the line once per shell, for this session only", async () => {
    render(<TerminalPane terminalId="t-bash" workspaceId="ws-test" workspacePath="/ws" label="Main" shown focused />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const term = xtermHoisted.last!;
    const unwrapped = (sessionId: string, shell = "bash") => act(() => emitEvent("pty://barrier", { sessionId, state: "unwrapped", shell }));
    unwrapped("another-terminal");
    expect(term.writeln).not.toHaveBeenCalled();
    act(() => emitEvent("pty://barrier", { sessionId: "t-bash", state: "proven", shell: "bash" }));
    expect(term.writeln).not.toHaveBeenCalled();
    for (let i = 0; i < 3; i++) unwrapped("t-bash");
    expect(term.writeln).toHaveBeenCalledTimes(1);
    expect(String(term.writeln.mock.calls[0][0])).toContain(barrierNote("bash"));
    // A shell restarted behind the barrier is a new shell: told again, once.
    act(() => emitEvent("pty://restarted", { sessionId: "t-bash", cwd: "/ws" }));
    unwrapped("t-bash", "sh");
    unwrapped("t-bash", "sh");
    expect(term.writeln).toHaveBeenCalledTimes(3);
    expect(String(term.writeln.mock.calls[2][0])).toContain(barrierNote("sh"));
  });

  it("never writes a shell name that isn't a plain word", async () => {
    render(<TerminalPane terminalId="t-odd" workspaceId="ws-test" workspacePath="/ws" label="Main" shown focused />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => emitEvent("pty://barrier", { sessionId: "t-odd", state: "unwrapped", shell: "bash\x1b[2J" }));
    expect(xtermHoisted.last!.writeln).not.toHaveBeenCalled();
  });
});

describe("TerminalPane — shown and focused", () => {
  it("wrapper has display:none when not shown", async () => {
    const { container } = render(
      <TerminalPane
        terminalId="t-hidden"
        workspaceId="ws-test"
        workspacePath="/ws"
        label="Main"
        shown={false}
        focused={false}
      />,
    );
    const wrapper = container.firstChild as HTMLElement;
    expect(wrapper.style.display).toBe("none");
  });

  it("takes keyboard focus only as the focused pane", async () => {
    const props = { terminalId: "t-focus", workspaceId: "ws", workspacePath: "/ws", label: "L" };
    const { rerender } = render(<TerminalPane {...props} shown focused={false} />);
    await act(async () => { await new Promise((r) => setTimeout(r, 80)); });
    const term = xtermHoisted.last! as unknown as { focus: ReturnType<typeof vi.fn> };
    expect(term.focus).not.toHaveBeenCalled();
    rerender(<TerminalPane {...props} shown focused />);
    await act(async () => { await new Promise((r) => setTimeout(r, 80)); });
    expect(term.focus).toHaveBeenCalled();
  });

  it("rings the bell only for a pane that is not on screen", async () => {
    const { useAttentionStore } = await import("../stores/attentionStore");
    const ping = vi.spyOn(useAttentionStore.getState(), "ping");
    const props = { terminalId: "t-bell", workspaceId: "ws", workspacePath: "/ws", label: "L" };
    const { rerender } = render(<TerminalPane {...props} shown focused={false} />);
    const term = xtermHoisted.last! as unknown as { onBell: ReturnType<typeof vi.fn> };
    const bell = term.onBell.mock.calls[0][0] as () => void;
    bell();
    expect(ping).not.toHaveBeenCalled();
    rerender(<TerminalPane {...props} shown={false} focused={false} />);
    bell();
    expect(ping).toHaveBeenCalledWith("ws", "terminal", "t-bell");
    ping.mockRestore();
  });

  it("carries a hook's reason into the flag and notifies only for Claude Code's own signals", async () => {
    const { useAttentionStore } = await import("../stores/attentionStore");
    const ping = vi.spyOn(useAttentionStore.getState(), "ping");
    const notify = claudeWaitingMock.notifyClaudeWaiting;
    const props = { terminalId: "t-hook", workspaceId: "ws", workspacePath: "/ws", label: "L" };
    const { rerender } = render(<TerminalPane {...props} shown={false} focused={false} />);
    emitEvent("pty://attention", { sessionId: "t-hook", reason: "permission" });
    expect(ping).toHaveBeenCalledWith("ws", "terminal", "t-hook", "permission");
    expect(notify).toHaveBeenCalledWith("ws", "permission", false);

    // The daemon's idle ping flags the terminal but sends no notification.
    emitEvent("pty://attention", { sessionId: "t-hook", reason: "idle" });
    expect(ping).toHaveBeenLastCalledWith("ws", "terminal", "t-hook", "idle");
    expect(notify).toHaveBeenCalledTimes(1);
    emitEvent("pty://attention", { sessionId: "other", reason: "input" });
    expect(notify).toHaveBeenCalledTimes(1);

    // On screen: no flag; the notification decides by window focus.
    ping.mockClear();
    rerender(<TerminalPane {...props} shown focused={false} />);
    emitEvent("pty://attention", { sessionId: "t-hook", reason: "input" });
    expect(ping).not.toHaveBeenCalled();
    expect(notify).toHaveBeenLastCalledWith("ws", "input", true);
    ping.mockRestore();
  });

  it("marks an on-screen pane Claude Code waits on, and clears it when the user answers", async () => {
    const { useAttentionStore } = await import("../stores/attentionStore");
    useAttentionStore.setState({ waitingByTerminal: {} });
    const waiting = () => useAttentionStore.getState().waitingByTerminal["t-wait"];
    const props = { terminalId: "t-wait", workspaceId: "ws", workspacePath: "/ws", label: "L" };
    const { rerender, unmount } = render(<TerminalPane {...props} shown focused={false} />);

    act(() => emitEvent("pty://attention", { sessionId: "t-wait", reason: "permission" }));
    expect(waiting()).toBe("permission");
    // The idle guess and a reason-less event (older daemon) change nothing.
    act(() => emitEvent("pty://attention", { sessionId: "t-wait", reason: "idle" }));
    act(() => emitEvent("pty://attention", { sessionId: "t-wait" }));
    expect(waiting()).toBe("permission");

    // A mouse report or one of xterm's own query replies is not an answer.
    const term = xtermHoisted.last!;
    act(() => term.dataHandler?.("\x1b[<64;10;5M"));
    act(() => term.dataHandler?.("\x1b[?1;2c"));
    expect(waiting()).toBe("permission");
    // A keystroke answers it.
    act(() => term.dataHandler?.("y"));
    expect(waiting()).toBeUndefined();

    // Claude Code's Stop hook ends the wait; another session's does not.
    act(() => emitEvent("pty://attention", { sessionId: "t-wait", reason: "input" }));
    act(() => emitEvent("pty://settled", { sessionId: "other" }));
    expect(waiting()).toBe("input");
    act(() => emitEvent("pty://settled", { sessionId: "t-wait" }));
    expect(waiting()).toBeUndefined();

    // Focusing the pane clears it.
    act(() => emitEvent("pty://attention", { sessionId: "t-wait", reason: "permission" }));
    rerender(<TerminalPane {...props} shown focused />);
    expect(waiting()).toBeUndefined();

    // Leaving the screen clears it, and a hidden pane is never marked.
    act(() => emitEvent("pty://attention", { sessionId: "t-wait", reason: "permission" }));
    rerender(<TerminalPane {...props} shown={false} focused={false} />);
    expect(waiting()).toBeUndefined();
    act(() => emitEvent("pty://attention", { sessionId: "t-wait", reason: "permission" }));
    expect(waiting()).toBeUndefined();

    // Closing the session drops it too.
    rerender(<TerminalPane {...props} shown focused={false} />);
    act(() => emitEvent("pty://attention", { sessionId: "t-wait", reason: "input" }));
    expect(waiting()).toBe("input");
    unmount();
    expect(waiting()).toBeUndefined();
  });

  it("reads a turn the user stopped, and one that failed, from Claude Code's hooks", async () => {
    const { useAttentionStore } = await import("../stores/attentionStore");
    useAttentionStore.setState({ waitingByTerminal: {}, waitsByTerminal: {}, stoppedByTerminal: {}, flagsByWs: {} });
    const stopped = () => "t-end" in useAttentionStore.getState().stoppedByTerminal;
    const waiting = () => useAttentionStore.getState().waitingByTerminal["t-end"];
    const props = { terminalId: "t-end", workspaceId: "ws", workspacePath: "/ws", label: "L" };
    const { rerender, unmount } = render(<TerminalPane {...props} shown focused={false} />);
    const term = xtermHoisted.last!;

    // Esc mid-permission-prompt: the wait ends and the session reads stopped by you.
    act(() => emitEvent("pty://attention", { sessionId: "t-end", reason: "permission" }));
    act(() => emitEvent("pty://settled", { sessionId: "t-end", ending: "interrupted" }));
    expect(waiting()).toBeUndefined();
    expect(stopped()).toBe(true);
    // Another session's ending changes nothing; looking at it doesn't either.
    act(() => emitEvent("pty://settled", { sessionId: "other" }));
    rerender(<TerminalPane {...props} shown focused />);
    expect(stopped()).toBe(true);
    // The next prompt typed clears it.
    act(() => term.dataHandler?.("y"));
    expect(stopped()).toBe(false);

    // A turn that ends on an API error waits on the user like a prompt, and
    // replaces "stopped by you".
    rerender(<TerminalPane {...props} shown focused={false} />);
    act(() => emitEvent("pty://settled", { sessionId: "t-end", ending: "interrupted" }));
    act(() => emitEvent("pty://attention", { sessionId: "t-end", reason: "failed-rate-limit" }));
    expect(waiting()).toBe("failed-rate-limit");
    expect(stopped()).toBe(false);
    expect(claudeWaitingMock.notifyClaudeWaiting).toHaveBeenLastCalledWith("ws", "failed-rate-limit", true);
    // A finished turn after it clears both.
    act(() => emitEvent("pty://settled", { sessionId: "t-end" }));
    expect(waiting()).toBeUndefined();
    expect(stopped()).toBe(false);

    // Off screen a failure raises the needs-you flag and the session's wait.
    rerender(<TerminalPane {...props} shown={false} focused={false} />);
    act(() => emitEvent("pty://attention", { sessionId: "t-end", reason: "failed-billing" }));
    expect(useAttentionStore.getState().waitsByTerminal["t-end"]?.reason).toBe("failed-billing");
    expect(useAttentionStore.getState().flagsByWs["ws"]?.reason).toBe("failed-billing");
    // An interrupt off screen raises nothing, and ends that wait.
    act(() => emitEvent("pty://settled", { sessionId: "t-end", ending: "interrupted" }));
    expect(useAttentionStore.getState().waitsByTerminal["t-end"]).toBeUndefined();
    expect(useAttentionStore.getState().flagsByWs["ws"]).toBeUndefined();
    expect(stopped()).toBe(true);
    unmount();
  });

  it("holds the PTY's size while a divider is dragged and sends it on release", async () => {
    const { useTerminalLayoutStore } = await import("../stores/terminalLayoutStore");
    const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
    const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
    try {
      render(<TerminalPane terminalId="t-drag" workspaceId="ws" workspacePath="/ws" label="L" shown focused />);
      await act(async () => { await new Promise((r) => setTimeout(r, 250)); });
      const term = xtermHoisted.last! as unknown as {
        onResize: ReturnType<typeof vi.fn>;
        rows: number;
        cols: number;
      };
      const onResize = term.onResize.mock.calls[0][0] as (s: { rows: number; cols: number }) => void;
      mockIpc.resizeSession.mockClear();

      act(() => useTerminalLayoutStore.getState().setResizing(true));
      term.rows = 30;
      term.cols = 90;
      onResize({ rows: 30, cols: 90 });
      expect(mockIpc.resizeSession).not.toHaveBeenCalled();

      act(() => useTerminalLayoutStore.getState().setResizing(false));
      expect(mockIpc.resizeSession).toHaveBeenCalledTimes(1);
      expect(mockIpc.resizeSession).toHaveBeenCalledWith("t-drag", 30, 90);
    } finally {
      width.mockRestore();
      height.mockRestore();
      useTerminalLayoutStore.setState({ resizing: false });
    }
  });

  it("holds the PTY's size while a mode switch's fold settles: one resize at the end", async () => {
    const { useTerminalLayoutStore } = await import("../stores/terminalLayoutStore");
    const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
    const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
    try {
      render(
        <TerminalPane terminalId="t-fold" workspaceId="ws" workspacePath="/ws" label="L" shown focused layoutVersion={0} />,
      );
      await act(async () => { await new Promise((r) => setTimeout(r, 250)); });
      const term = xtermHoisted.last! as unknown as {
        onResize: ReturnType<typeof vi.fn>;
        rows: number;
        cols: number;
      };
      const onResize = term.onResize.mock.calls[0][0] as (s: { rows: number; cols: number }) => void;
      mockIpc.resizeSession.mockClear();

      act(() => useTerminalLayoutStore.getState().setSettling(true));
      // Each step of the glide refits the pane; none reaches the PTY.
      for (const cols of [100, 95, 91]) {
        term.rows = 30;
        term.cols = cols;
        onResize({ rows: 30, cols });
      }
      await act(async () => { await new Promise((r) => setTimeout(r, 350)); });
      expect(mockIpc.resizeSession).not.toHaveBeenCalled();

      act(() => useTerminalLayoutStore.getState().setSettling(false));
      expect(mockIpc.resizeSession).toHaveBeenCalledTimes(1);
      expect(mockIpc.resizeSession).toHaveBeenCalledWith("t-fold", 30, 91);
      // The pane's own later refits find nothing new to send.
      await act(async () => { await new Promise((r) => setTimeout(r, 350)); });
      expect(mockIpc.resizeSession).toHaveBeenCalledTimes(1);
    } finally {
      width.mockRestore();
      height.mockRestore();
      useTerminalLayoutStore.setState({ settling: false });
    }
  });

  it("wrapper has display:block when shown", async () => {
    const { container } = render(
      <TerminalPane
        terminalId="t-visible"
        workspaceId="ws-test"
        workspacePath="/ws"
        label="Main"
        shown focused
      />,
    );
    const wrapper = container.firstChild as HTMLElement;
    expect(wrapper.style.display).toBe("block");
  });
});

// NOTE: xterm DOM rendering (canvas output, font metrics, scroll position) is
// not tested here — JSDOM lacks the CanvasRenderingContext2D needed by xterm.
// Cover those interactions in Playwright end-to-end tests.

describe("TerminalPane — the terminal ground (#1352, spec §3.11)", () => {
  // jsdom has no stylesheet: the theme ground reads atelier's fallbacks, and
  // the other ground atelier's ivory as the ground and onyx as the ink.
  type Themed = { options: { theme?: { background?: string; foreground?: string } }; dispose: ReturnType<typeof vi.fn> };

  it("opens on the theme's own ground by default", async () => {
    const { container } = render(<TerminalPane terminalId="tg0" workspaceId="ws" workspacePath="/p" label="L" shown focused />);
    await act(async () => { await Promise.resolve(); });
    const theme = xtermHoisted.last!.ctorOptions.theme as { background: string };
    // Atelier's terminal ground is its card (the surface ladder).
    expect(theme.background).toBe("#14110d");
    expect(container.querySelector(".xterm-container")!.getAttribute("data-ground")).toBe("theme");
  });

  it("repaints the live terminal on the other ground, in place, and back", async () => {
    const { container, getByTestId } = render(
      <TerminalPane terminalId="tg1" workspaceId="ws" workspacePath="/p" label="L" shown focused />,
    );
    await act(async () => { await Promise.resolve(); });
    const term = xtermHoisted.last! as unknown as Themed;
    const xc = container.querySelector(".xterm-container") as HTMLElement;

    act(() => useTerminalPrefs.getState().toggleGround());
    expect(term.options.theme?.background).toBe("#f4ecdb");
    expect(term.options.theme?.foreground).toBe("#0c0a08");
    expect(xc.getAttribute("data-ground")).toBe("other");
    // The new ground fades in (the entrance replayed), and the starting line
    // takes the other ground's ink.
    expect(xc.classList.contains("octo-fade-in")).toBe(true);
    expect(getByTestId("terminal-starting").className).toContain("bg-octo-terminal-alt-bg");
    expect(getByTestId("terminal-starting").className).toContain("text-octo-terminal-alt-fg");
    // The same xterm: no remount, no lost scrollback.
    expect(xtermHoisted.last).toBe(term);
    expect(term.dispose).not.toHaveBeenCalled();

    act(() => useTerminalPrefs.getState().toggleGround());
    expect(term.options.theme?.background).toBe("#14110d");
    expect(xc.getAttribute("data-ground")).toBe("theme");
    expect(getByTestId("terminal-starting").className).toContain("bg-octo-terminal-bg");
  });

  it("opens on the other ground when that is the choice, and keeps it across a theme switch", async () => {
    useTerminalPrefs.setState({ ground: "other" });
    render(<TerminalPane terminalId="tg2" workspaceId="ws" workspacePath="/p" label="L" shown focused />);
    await act(async () => { await Promise.resolve(); });
    const term = xtermHoisted.last! as unknown as Themed;
    expect((term as unknown as { ctorOptions: { theme: { background: string } } }).ctorOptions.theme.background).toBe("#f4ecdb");
    act(() => {
      window.dispatchEvent(new CustomEvent("octo:theme"));
    });
    expect(term.options.theme?.background).toBe("#f4ecdb");
  });

  it("stops listening once the pane unmounts", async () => {
    const { unmount } = render(<TerminalPane terminalId="tg3" workspaceId="ws" workspacePath="/p" label="L" shown focused />);
    await act(async () => { await Promise.resolve(); });
    const term = xtermHoisted.last! as unknown as Themed;
    unmount();
    const before = term.options.theme;
    act(() => useTerminalPrefs.getState().toggleGround());
    expect(term.options.theme).toBe(before);
  });
});

// ─── Terminal polish: prefs, padding and the session header ──────

type LiveTerm = {
  options: Record<string, unknown>;
  ctorOptions: Record<string, unknown>;
  open: ReturnType<typeof vi.fn>;
  loadAddon: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
  attachCustomKeyEventHandler: ReturnType<typeof vi.fn>;
};

/** The FitAddon instance the pane loaded (the mock's `fit` is a spy). */
function fitOf(term: LiveTerm): { fit: ReturnType<typeof vi.fn> } {
  return term.loadAddon.mock.calls.map((c) => c[0]).find((a) => a && typeof a.fit === "function");
}

describe("TerminalPane — padding and fit (terminal polish)", () => {
  it("opens xterm in an unpadded host inside the padded box, so the fit counts only real room", async () => {
    const { container } = render(<TerminalPane terminalId="tp-host" workspaceId="ws" workspacePath="/p" label="L" shown focused />);
    await act(async () => { await Promise.resolve(); });
    const term = xtermHoisted.last! as unknown as LiveTerm;
    const host = term.open.mock.calls[0][0] as HTMLElement;
    expect(host.className).toBe("xterm-host");
    // The padding lives on the parent, the box the FitAddon never measures.
    expect(host.parentElement?.classList.contains("xterm-container")).toBe(true);
    expect(container.querySelector(".xterm-container")!.contains(host)).toBe(true);
  });

  it("carries the density on the pane, and changes it live", async () => {
    const { container } = render(<TerminalPane terminalId="tp-density" workspaceId="ws" workspacePath="/p" label="L" shown focused />);
    await act(async () => { await Promise.resolve(); });
    const wrapper = container.firstChild as HTMLElement;
    expect(wrapper.getAttribute("data-density")).toBe("comfortable");
    act(() => useTerminalPrefs.getState().setDensity("roomy"));
    expect(wrapper.getAttribute("data-density")).toBe("roomy");
    expect(wrapper.classList.contains("octo-terminal")).toBe(true);
  });

  it("refits when the host's box changes without the pane's (the header folding, the padding moving)", async () => {
    const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
    const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
    try {
      render(<TerminalPane terminalId="tp-refit" workspaceId="ws" workspacePath="/p" label="L" shown focused />);
      await act(async () => { await new Promise((r) => setTimeout(r, 250)); });
      const term = xtermHoisted.last! as unknown as LiveTerm;
      const fit = fitOf(term).fit;
      fit.mockClear();
      const host = term.open.mock.calls[0][0] as HTMLElement;
      act(() => roCallbacks[0]([{ target: host, contentRect: { height: 500 } } as unknown as ResizeObserverEntry], {} as ResizeObserver));
      await act(async () => { await new Promise((r) => setTimeout(r, 150)); });
      expect(fit).toHaveBeenCalledTimes(1);
    } finally {
      width.mockRestore();
      height.mockRestore();
    }
  });
});

describe("TerminalPane — the terminal prefs, live (terminal polish)", () => {
  it("opens xterm on the prefs: the face, a soft blinking bar, contrast held, bold toward contrast", async () => {
    render(<TerminalPane terminalId="tp-open" workspaceId="ws" workspacePath="/p" label="L" shown focused />);
    await act(async () => { await Promise.resolve(); });
    const o = xtermHoisted.last!.ctorOptions;
    expect(String(o.fontFamily).startsWith('"JetBrains Mono"')).toBe(true);
    expect(o.fontSize).toBe(13);
    expect(o.cursorStyle).toBe("bar");
    expect(o.cursorBlink).toBe(true);
    expect(o.cursorWidth).toBe(2);
    // jsdom: atelier's fallbacks, a text pair far over 7:1, so AA.
    expect(o.minimumContrastRatio).toBe(4.5);
    expect(o.drawBoldTextInBrightColors).toBe(true);
    // jsdom has no canvas: the line height assumes a 1.2em face.
    expect(o.lineHeight).toBeCloseTo(1.45 / 1.2, 3);
  });

  it("applies every change to the live terminal, in place, and refits", async () => {
    const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
    const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
    try {
      render(<TerminalPane terminalId="tp-live" workspaceId="ws" workspacePath="/p" label="L" shown focused />);
      await act(async () => { await new Promise((r) => setTimeout(r, 250)); });
      const term = xtermHoisted.last! as unknown as LiveTerm;
      const fit = fitOf(term).fit;
      fit.mockClear();

      act(() => {
        const s = useTerminalPrefs.getState();
        s.setFont("menlo");
        s.setFontSize(15);
        s.setLineHeight(1.6);
        s.setCursorStyle("block");
        s.setCursorBlink(false);
      });
      expect(String(term.options.fontFamily).startsWith('"Menlo"')).toBe(true);
      expect(term.options.fontSize).toBe(15);
      expect(term.options.lineHeight).toBeCloseTo(1.6 / 1.2, 3);
      expect(term.options.cursorStyle).toBe("block");
      expect(term.options.cursorBlink).toBe(false);
      // Each change refit the pane; none remounted it.
      expect(fit).toHaveBeenCalled();
      expect(xtermHoisted.last).toBe(term);
      expect(term.dispose).not.toHaveBeenCalled();
    } finally {
      width.mockRestore();
      height.mockRestore();
    }
  });

  it("zooms from the Settings size, and ⌘0 returns to it", async () => {
    useTerminalPrefs.setState({ fontSize: 12.5 });
    render(<TerminalPane terminalId="tp-zoom" workspaceId="ws" workspacePath="/p" label="L" shown focused />);
    await act(async () => { await Promise.resolve(); });
    const term = xtermHoisted.last! as unknown as LiveTerm;
    const handler = term.attachCustomKeyEventHandler.mock.calls[0][0] as (e: Partial<KeyboardEvent>) => boolean;
    handler({ type: "keydown", metaKey: true, key: "=", preventDefault: vi.fn() });
    expect(term.options.fontSize).toBe(13.5);
    // A new size in Settings is the zoom's new origin.
    act(() => useTerminalPrefs.getState().setFontSize(14));
    expect(term.options.fontSize).toBe(14);
    handler({ type: "keydown", metaKey: true, key: "=", preventDefault: vi.fn() });
    handler({ type: "keydown", metaKey: true, key: "0", preventDefault: vi.fn() });
    expect(term.options.fontSize).toBe(14);
  });

  it("keeps the cursor still under Reduce motion, whatever the setting says", async () => {
    const original = window.matchMedia;
    window.matchMedia = ((q: string) => ({
      matches: q.includes("reduce"),
      media: q,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
    try {
      render(<TerminalPane terminalId="tp-rm" workspaceId="ws" workspacePath="/p" label="L" shown focused />);
      await act(async () => { await Promise.resolve(); });
      expect(xtermHoisted.last!.ctorOptions.cursorBlink).toBe(false);
    } finally {
      window.matchMedia = original;
    }
  });
});

describe("TerminalPane — the session header (terminal polish)", () => {
  /** One session in the store: an agent CLI holding it, or a shell. */
  function seed(id: string, command: string | null) {
    useTerminalsStore.setState({
      terminalsByWs: {
        ws: [
          {
            id,
            label: "L",
            position: 0,
            running: true,
            busy: command !== null,
            restored: false,
            role: command ? "agent" : "shell",
            agentCli: command,
            command,
            job: command,
            jobReported: true,
          },
        ],
      },
    });
  }

  /** Report the pane's height, as the browser's ResizeObserver would. */
  function paneIs(container: HTMLElement, height: number) {
    const wrapper = container.firstChild as HTMLElement;
    act(() => roCallbacks[0]([{ target: wrapper, contentRect: { height } } as unknown as ResizeObserverEntry], {} as ResizeObserver));
  }

  const headerOpen = (container: HTMLElement) =>
    container.querySelector('[data-testid="session-header"]')?.closest("[aria-hidden]")?.getAttribute("aria-hidden") === "false";

  /** The comfortable density's padding, top and bottom, and the header. */
  const CHROME = 30 + 2 * 12;

  let spies: { mockRestore: () => void }[] = [];
  beforeEach(() => {
    // A pane on screen, so the fits run and xterm's cell is read.
    spies = [
      vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800),
      vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600),
    ];
    // A daemon that reports the foreground job (the header's signal).
    mockIpc.spawnOrAttachTerminal.mockResolvedValue({ mode: "Spawned", pid: 12345, foregroundJob: true } as never);
  });
  afterEach(() => {
    spies.forEach((s) => s.mockRestore());
    useTerminalsStore.setState({ terminalsByWs: {} });
  });

  /** Mount a pane and let its first fits run. */
  async function mount(id: string) {
    const r = render(<TerminalPane terminalId={id} workspaceId="ws" workspacePath="/Users/sample-person/app" label="L" shown focused />);
    await act(async () => { await new Promise((res) => setTimeout(res, 250)); });
    return r;
  }

  it("gives a plain shell session no header", async () => {
    seed("th-shell", null);
    const { container } = await mount("th-shell");
    paneIs(container, 900);
    expect(container.querySelector('[data-testid="session-header"]')).toBeNull();
  });

  it("names the agent in the foreground when the pane has room, omitting what it doesn't know", async () => {
    seed("th-agent", "codex");
    const { container } = await mount("th-agent");
    paneIs(container, 900);
    expect(headerOpen(container)).toBe(true);
    const header = container.querySelector('[data-testid="session-header"]') as HTMLElement;
    expect(header.textContent).toContain("Codex");
    expect(header.textContent).toContain("~/app");
    // No detection ran and Codex reports no model: neither is shown.
    expect(header.querySelector('[data-testid="session-header-version"]')).toBeNull();
    expect(header.querySelector('[data-testid="session-header-model"]')).toBeNull();
  });

  it("never steals rows when space is short: a short pane folds it", async () => {
    seed("th-short", "codex");
    const { container } = await mount("th-short");
    paneIs(container, 320);
    expect(headerOpen(container)).toBe(false);
    paneIs(container, 900);
    expect(headerOpen(container)).toBe(true);
    // A hidden pane measures 0: the header keeps its state for when it returns.
    paneIs(container, 0);
    expect(headerOpen(container)).toBe(true);
  });

  it("counts xterm's own rows: exactly 24 under it shows it, 23 folds it", async () => {
    seed("th-edge", "codex");
    const { container } = await mount("th-edge");
    paneIs(container, CHROME + 24 * 19);
    expect(headerOpen(container)).toBe(true);
    paneIs(container, CHROME + 24 * 19 - 1);
    expect(headerOpen(container)).toBe(false);
  });

  it("counts the rows xterm really draws at a tight line height in a tall face, not the setting's", async () => {
    // At 1.2 the setting asks for 15.6px rows; JetBrains Mono's own box at
    // 13px is about 17px, and xterm never draws rows shorter than the face.
    act(() => useTerminalPrefs.getState().setLineHeight(1.2));
    xtermHoisted.cellHeight = 17;
    seed("th-tight", "codex");
    const { container } = await mount("th-tight");
    // Enough for 24 rows of 15.6px, not for 24 of 17px.
    paneIs(container, CHROME + 24 * 15.6 + 10);
    expect(headerOpen(container)).toBe(false);
    paneIs(container, CHROME + 24 * 17);
    expect(headerOpen(container)).toBe(true);
  });

  it("follows the zoom: taller rows after ⌘= fold a header that fit before", async () => {
    seed("th-zoom", "codex");
    const { container } = await mount("th-zoom");
    paneIs(container, 560);
    expect(headerOpen(container)).toBe(true);
    // Its glide holds the rows (no fit, so no zoom refit either) until it settles.
    await act(async () => { await new Promise((r) => setTimeout(r, HEADER_GLIDE_MS + 30)); });
    const term = xtermHoisted.last! as unknown as { attachCustomKeyEventHandler: ReturnType<typeof vi.fn> };
    const handler = term.attachCustomKeyEventHandler.mock.calls[0][0] as (e: Partial<KeyboardEvent>) => boolean;
    // Two steps up: xterm lays out 23px rows, and 24 of them no longer fit.
    xtermHoisted.cellHeight = 23;
    act(() => {
      handler({ type: "keydown", metaKey: true, key: "=", preventDefault: vi.fn() });
      handler({ type: "keydown", metaKey: true, key: "=", preventDefault: vi.fn() });
    });
    expect(headerOpen(container)).toBe(false);
    // The fold's glide holds the rows: nothing refits until it settles.
    await act(async () => { await new Promise((r) => setTimeout(r, HEADER_GLIDE_MS + 30)); });
    // ⌘0: back to 19px rows, and it returns.
    xtermHoisted.cellHeight = 19;
    act(() => {
      handler({ type: "keydown", metaKey: true, key: "0", preventDefault: vi.fn() });
    });
    expect(headerOpen(container)).toBe(true);
  });

  it("stays folded until xterm has measured its rows", async () => {
    xtermHoisted.cellHeight = 0;
    seed("th-unmeasured", "codex");
    const { container } = await mount("th-unmeasured");
    paneIs(container, 2000);
    expect(headerOpen(container)).toBe(false);
  });

  it("folds when the agent leaves the foreground", async () => {
    seed("th-exit", "codex");
    const { container } = await mount("th-exit");
    paneIs(container, 900);
    expect(headerOpen(container)).toBe(true);
    act(() => seed("th-exit", null));
    expect(headerOpen(container)).toBe(false);
    // Its line leaves with the fold, then the header is gone.
    expect(container.querySelector('[data-testid="session-header"]')).not.toBeNull();
    await act(async () => { await new Promise((r) => setTimeout(r, 450)); });
    expect(container.querySelector('[data-testid="session-header"]')).toBeNull();
  });

  it("never moves the terminal as the header's facts arrive: same slot, no refit, no resize", async () => {
    // The model comes from the session's usage, which answers only later.
    let sessionChanged: () => void = () => {};
    mockIpc.onClaudeSessionChanged.mockImplementationOnce((cb: () => void) => {
      sessionChanged = cb;
      return Promise.resolve(() => {});
    });
    mockIpc.getSessionUsage.mockResolvedValueOnce(null);
    seed("th-slot", "claude");
    const { container } = await mount("th-slot");
    paneIs(container, 900);
    await act(async () => { await new Promise((r) => setTimeout(r, HEADER_GLIDE_MS + 50)); });
    const slot = container.querySelector('[data-testid="session-header-slot"]') as HTMLElement;
    expect(headerOpen(container)).toBe(true);
    expect(slot.querySelector('[data-testid="session-header-model"]')).toBeNull();
    const term = xtermHoisted.last! as unknown as LiveTerm;
    const fit = fitOf(term).fit;
    fit.mockClear();
    mockIpc.resizeSession.mockClear();

    mockIpc.getSessionUsage.mockResolvedValue({ model: "claude-opus-5-5", spentUsd: 0, calls: 1, unpricedCalls: 0, asOf: "" });
    await act(async () => {
      sessionChanged();
      await new Promise((r) => setTimeout(r, HEADER_GLIDE_MS + 50));
    });
    // The model arrived, in the same slot, and the header never glided:
    // nothing refit and the PTY heard nothing.
    expect(slot.querySelector('[data-testid="session-header-model"]')?.textContent).toBe("claude-opus-5-5");
    expect(container.querySelector('[data-testid="session-header-slot"]')).toBe(slot);
    expect(headerOpen(container)).toBe(true);
    expect(fit).not.toHaveBeenCalled();
    expect(mockIpc.resizeSession).not.toHaveBeenCalled();
    // Its box is the header's height whatever it holds, so the line leaving
    // after a fold leaves the box as it was.
    expect(slot.className).toContain("h-[var(--session-header-h)]");
    mockIpc.getSessionUsage.mockResolvedValue(null);
  });

  it("says a Claude Code session started while the user's settings turn hooks off", async () => {
    const line =
      "Your Claude Code settings turn hooks off (disableAllHooks in ~/.claude/settings.json), so Run panes fall back to the terminal bell to notice when Claude waits on you.";
    mockIpc.claudeUserHooksOffNote.mockResolvedValueOnce(line);
    seed("th-hooks-off", "claude");
    const { container } = await mount("th-hooks-off");
    paneIs(container, 900);
    await act(async () => { await new Promise((r) => setTimeout(r, HEADER_GLIDE_MS + 50)); });
    const fact = container.querySelector('[data-testid="session-header-hooks-off"]');
    expect(fact?.textContent).toBe("hooks off");
    expect(fact).toHaveAttribute("title", line);
    expect(fact).toHaveAttribute("data-tour", "run-session-hooks-off");
  });

  it("asks only for a Claude Code session, and says nothing when hooks are on", async () => {
    mockIpc.claudeUserHooksOffNote.mockClear();
    seed("th-hooks-codex", "codex");
    const codex = await mount("th-hooks-codex");
    paneIs(codex.container, 900);
    await act(async () => { await new Promise((r) => setTimeout(r, HEADER_GLIDE_MS + 50)); });
    expect(mockIpc.claudeUserHooksOffNote).not.toHaveBeenCalled();
    expect(codex.container.querySelector('[data-testid="session-header-hooks-off"]')).toBeNull();
  });
});

// ─── The session header holds while the agent does ────────────────
//
// The daemon calls a session busy only while its foreground program has
// written something in the last two seconds, so an agent CLI waiting at its
// prompt reads idle every few seconds. A header that followed `busy` folded,
// the fold resized the PTY, the agent redrew, read busy again, and the header
// reopened: the terminal jumped every few seconds for as long as the session
// stayed open. The header now follows the PTY's foreground job, which the
// daemon reports on every `pty://foreground` event and whenever it changes.
// These tests drive the pane through its own listener, as the daemon does.

describe("TerminalPane — the session header follows the foreground job", () => {
  const LINGER = 1500; // the pane's busy-off linger (BUSY_OFF_LINGER_MS)

  function seedShell(id: string) {
    useTerminalsStore.setState({
      terminalsByWs: {
        ws: [{ id, label: "L", position: 0, running: true, busy: false, restored: false, role: "shell", command: null }],
      },
    });
  }

  type Job = { pgid: number; shell: boolean; command?: string };
  const SHELL: Job = { pgid: 100, shell: true };
  const job = (pgid: number, command: string): Job => ({ pgid, shell: false, command });
  const CLAUDE = job(300, "claude");

  type Fg = { busy: boolean; command?: string | null; job?: Job | null };
  function foreground(id: string, p: Fg) {
    act(() => emitEvent("pty://foreground", { sessionId: id, ...p }));
  }

  const wait = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

  /** The header's glide element, found by where it sits (above the terminal). */
  const reveal = (container: HTMLElement) =>
    container.querySelector(".xterm-container")!.previousElementSibling as HTMLElement;
  const headerOpen = (container: HTMLElement) => reveal(container).getAttribute("aria-hidden") === "false";
  /** The glide's own end, as the browser reports it. */
  const glideEnds = (container: HTMLElement, propertyName = "grid-template-rows") =>
    act(() => {
      reveal(container).dispatchEvent(new TransitionEvent("transitionend", { propertyName, bubbles: true }));
    });

  let spies: { mockRestore: () => void }[] = [];
  let observer: MutationObserver | null = null;
  beforeEach(() => {
    spies = [
      vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800),
      vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600),
    ];
    // A daemon that reports the foreground job.
    mockIpc.spawnOrAttachTerminal.mockResolvedValue({ mode: "Spawned", pid: 12345, foregroundJob: true } as never);
  });
  afterEach(() => {
    spies.forEach((s) => s.mockRestore());
    observer?.disconnect();
    observer = null;
    useTerminalsStore.setState({ terminalsByWs: {} });
  });

  /**
   * Mount a pane on a tall pane and play the browser's part, which jsdom
   * can't: whenever the header opens or folds, the box xterm opens in changes
   * and its ResizeObserver reports it; a fit lays out two rows fewer under an
   * open header. Returns the fit spy.
   */
  async function mount(id: string) {
    const r = render(<TerminalPane terminalId={id} workspaceId="ws" workspacePath="/Users/sample-person/app" label="L" shown focused />);
    await wait(250);
    const term = xtermHoisted.last! as unknown as LiveTerm & { rows?: number; cols?: number };
    const host = term.open.mock.calls[0][0] as HTMLElement;
    const fit = fitOf(term).fit;
    fit.mockImplementation(() => {
      term.rows = headerOpen(r.container) ? 28 : 30;
      term.cols = 100;
    });
    const hostIs = (height: number) =>
      roCallbacks[0]([{ target: host, contentRect: { height } } as unknown as ResizeObserverEntry], {} as ResizeObserver);
    observer = new MutationObserver(() => {
      if (!r.container.querySelector(".xterm-container")) return; // unmounted
      hostIs(headerOpen(r.container) ? 546 : 576);
    });
    observer.observe(reveal(r.container), { attributes: true, attributeFilter: ["aria-hidden", "style"] });
    const wrapper = r.container.firstChild as HTMLElement;
    act(() => roCallbacks[0]([{ target: wrapper, contentRect: { height: 900 } } as unknown as ResizeObserverEntry], {} as ResizeObserver));
    await wait(250);
    return { ...r, fit, hostIs };
  }

  it("never folds for an agent waiting at its prompt: no refit, no PTY resize", async () => {
    seedShell("job-wait");
    const { container, fit } = await mount("job-wait");
    foreground("job-wait", { busy: true, command: "claude", job: CLAUDE });
    expect(headerOpen(container)).toBe(true);
    await wait(HEADER_GLIDE_MS + 150);
    fit.mockClear();
    mockIpc.resizeSession.mockClear();

    // The agent waits at its prompt: idle to the daemon, still the job.
    foreground("job-wait", { busy: false, job: CLAUDE });
    await wait(LINGER + 150);
    expect(headerOpen(container)).toBe(true);
    // Back at work, then quiet again.
    foreground("job-wait", { busy: true, command: "claude", job: CLAUDE });
    foreground("job-wait", { busy: false, job: CLAUDE });
    await wait(HEADER_GLIDE_MS + 150);
    expect(headerOpen(container)).toBe(true);
    expect(fit).not.toHaveBeenCalled();
    expect(mockIpc.resizeSession).not.toHaveBeenCalled();
  });

  it("folds as soon as another job has the terminal: a nested shell, or the next command", async () => {
    seedShell("job-next");
    const { container } = await mount("job-next");
    // A nested shell, the agent run from it, then its prompt again.
    foreground("job-next", { busy: true, command: "bash", job: job(200, "bash") });
    expect(headerOpen(container)).toBe(false);
    foreground("job-next", { busy: true, job: CLAUDE });
    expect(headerOpen(container)).toBe(true);
    foreground("job-next", { busy: false, job: job(200, "bash") });
    expect(headerOpen(container)).toBe(false);
    // `claude; npm run dev`: one job straight after the other, still busy.
    foreground("job-next", { busy: true, job: job(301, "claude") });
    expect(headerOpen(container)).toBe(true);
    foreground("job-next", { busy: true, job: job(400, "npm run dev") });
    expect(headerOpen(container)).toBe(false);
  });

  it("folds when the shell has the terminal back, when the session ends, and when it restarts", async () => {
    seedShell("job-leave");
    const { container } = await mount("job-leave");
    foreground("job-leave", { busy: true, command: "claude", job: CLAUDE });
    foreground("job-leave", { busy: false, job: CLAUDE });
    await wait(LINGER + 150);
    expect(headerOpen(container)).toBe(true);
    // Back at the shell's prompt: it applies at once, linger or not.
    foreground("job-leave", { busy: false, job: SHELL });
    expect(headerOpen(container)).toBe(false);
    await wait(LINGER + 150);
    expect(headerOpen(container)).toBe(false);

    // Another agent, then the session exits.
    foreground("job-leave", { busy: true, command: "codex", job: job(310, "codex") });
    expect(headerOpen(container)).toBe(true);
    act(() => useTerminalsStore.getState().markRunning("ws", "job-leave", false));
    expect(headerOpen(container)).toBe(false);

    // Running again, an agent, then the shell is restarted behind the
    // process barrier: the fresh shell holds the terminal.
    act(() => useTerminalsStore.getState().markRunning("ws", "job-leave", true));
    foreground("job-leave", { busy: true, command: "claude", job: job(320, "claude") });
    expect(headerOpen(container)).toBe(true);
    act(() => emitEvent("pty://restarted", { sessionId: "job-leave", cwd: "/p" }));
    expect(headerOpen(container)).toBe(false);
  });

  it("stays off under a daemon that doesn't report the foreground job", async () => {
    mockIpc.spawnOrAttachTerminal.mockResolvedValue({ mode: "Reattached" } as never);
    seedShell("job-legacy");
    const { container } = await mount("job-legacy");
    foreground("job-legacy", { busy: true, command: "claude" });
    expect(headerOpen(container)).toBe(false);
    foreground("job-legacy", { busy: false });
    await wait(LINGER + 150);
    expect(headerOpen(container)).toBe(false);
    expect(container.querySelector('[data-testid="session-header"]')).toBeNull();
  });

  it("learns the daemon reports the job from an event when asking at attach failed", async () => {
    // The ask at attach failed (it reads as "not reported").
    mockIpc.spawnOrAttachTerminal.mockResolvedValue({ mode: "Spawned", pid: 12345, foregroundJob: false } as never);
    seedShell("job-heal");
    const { container } = await mount("job-heal");
    foreground("job-heal", { busy: true, command: "claude", job: CLAUDE });
    expect(headerOpen(container)).toBe(true);
    expect(useTerminalsStore.getState().getTerminals("ws")[0].jobReported).toBe(true);
  });

  it("never lets a failed ask that answers late undo a job already seen", async () => {
    let answer: (r: unknown) => void = () => {};
    mockIpc.spawnOrAttachTerminal.mockImplementation(
      () => new Promise((resolve) => { answer = resolve; }) as never,
    );
    seedShell("job-late-ask");
    const r = render(<TerminalPane terminalId="job-late-ask" workspaceId="ws" workspacePath="/Users/sample-person/app" label="L" shown focused />);
    await wait(50);
    // The first tick's event arrives before the attach answers.
    foreground("job-late-ask", { busy: false, job: CLAUDE });
    expect(useTerminalsStore.getState().getTerminals("ws")[0].jobReported).toBe(true);
    await act(async () => {
      answer({ mode: "Reattached", foregroundJob: false });
      await Promise.resolve();
    });
    expect(useTerminalsStore.getState().getTerminals("ws")[0].jobReported).toBe(true);
    expect(useTerminalsStore.getState().getTerminals("ws")[0].job).toBe("claude");
    r.unmount();
  });

  it("glides with the rows held, then refits once and resizes the PTY once", async () => {
    seedShell("job-glide");
    const { container, fit, hostIs } = await mount("job-glide");
    fit.mockClear();
    mockIpc.resizeSession.mockClear();

    foreground("job-glide", { busy: true, command: "claude", job: CLAUDE });
    expect(headerOpen(container)).toBe(true);
    // The glide's frames, as a busy WebView paints them: further apart than
    // the ResizeObserver's debounce.
    await wait(130);
    act(() => hostIs(560));
    await wait(130);
    act(() => hostIs(550));
    expect(fit).not.toHaveBeenCalled();
    expect(mockIpc.resizeSession).not.toHaveBeenCalled();
    // No `transitionend` here (jsdom runs no transitions): the timer ends it.
    await wait(HEADER_GLIDE_MS);
    expect(fit).toHaveBeenCalledTimes(1);
    expect(mockIpc.resizeSession).toHaveBeenCalledTimes(1);
    expect(mockIpc.resizeSession).toHaveBeenLastCalledWith("job-glide", 28, 100);

    // The fold is the same: rows held, then one fit and one resize.
    fit.mockClear();
    mockIpc.resizeSession.mockClear();
    foreground("job-glide", { busy: false, job: SHELL });
    expect(headerOpen(container)).toBe(false);
    await wait(130);
    act(() => hostIs(560));
    expect(fit).not.toHaveBeenCalled();
    await wait(HEADER_GLIDE_MS);
    expect(fit).toHaveBeenCalledTimes(1);
    expect(mockIpc.resizeSession).toHaveBeenCalledTimes(1);
    expect(mockIpc.resizeSession).toHaveBeenLastCalledWith("job-glide", 30, 100);
  });

  it("ends the hold on the glide's own transitionend, not on the opacity's", async () => {
    seedShell("job-end");
    const { container, fit } = await mount("job-end");
    fit.mockClear();
    mockIpc.resizeSession.mockClear();
    foreground("job-end", { busy: true, command: "claude", job: CLAUDE });
    await wait(60);
    glideEnds(container, "opacity");
    expect(fit).not.toHaveBeenCalled();
    glideEnds(container);
    expect(fit).toHaveBeenCalledTimes(1);
    expect(mockIpc.resizeSession).toHaveBeenCalledTimes(1);
    // The timer that stood by does nothing more.
    await wait(HEADER_GLIDE_MS + 100);
    expect(fit).toHaveBeenCalledTimes(1);
    expect(mockIpc.resizeSession).toHaveBeenCalledTimes(1);
  });

  it("waits out a glide that started late rather than fit in its middle: one resize", async () => {
    seedShell("job-late");
    const { container, fit, hostIs } = await mount("job-late");
    fit.mockClear();
    mockIpc.resizeSession.mockClear();
    // The browser still runs the glide when the timer first looks.
    let running = true;
    Object.defineProperty(reveal(container), "getAnimations", {
      configurable: true,
      value: () => (running ? [{ transitionProperty: "grid-template-rows", playState: "running" }] : []),
    });
    foreground("job-late", { busy: true, command: "claude", job: CLAUDE });
    await wait(HEADER_GLIDE_MS + 100);
    act(() => hostIs(552));
    await wait(150);
    expect(fit).not.toHaveBeenCalled();
    expect(mockIpc.resizeSession).not.toHaveBeenCalled();
    running = false;
    glideEnds(container);
    expect(fit).toHaveBeenCalledTimes(1);
    await wait(HEADER_GLIDE_MS);
    expect(fit).toHaveBeenCalledTimes(1);
    expect(mockIpc.resizeSession).toHaveBeenCalledTimes(1);
  });

  it("holds nothing under Reduce motion, where the glide is instant", async () => {
    const original = window.matchMedia;
    window.matchMedia = ((q: string) => ({
      matches: q.includes("reduce"),
      media: q,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
    try {
      seedShell("job-prm");
      const { container, fit } = await mount("job-prm");
      fit.mockClear();
      mockIpc.resizeSession.mockClear();
      foreground("job-prm", { busy: true, command: "claude", job: CLAUDE });
      expect(headerOpen(container)).toBe(true);
      await wait(40);
      expect(fit).toHaveBeenCalledTimes(1);
      expect(mockIpc.resizeSession).toHaveBeenCalledTimes(1);
    } finally {
      window.matchMedia = original;
    }
  });
});

describe("TerminalPane — the bundled face (JetBrains Mono)", () => {
  /** document.fonts whose load the test settles by hand. */
  function deferredFonts() {
    const d = { resolve: () => {}, reject: (_e: unknown) => {} };
    const load = vi.fn(
      (_font: string) =>
        new Promise<void>((res, rej) => {
          d.resolve = res;
          d.reject = rej;
        }),
    );
    Object.defineProperty(document, "fonts", { configurable: true, value: { load } });
    return { load, d };
  }

  let spies: { mockRestore: () => void }[] = [];
  beforeEach(() => {
    // A pane on screen, so a refit really fits.
    spies = [
      vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800),
      vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600),
    ];
  });
  afterEach(() => {
    spies.forEach((s) => s.mockRestore());
    delete (document as unknown as { fonts?: unknown }).fonts;
  });

  /** Mount a pane, let its first fits run, and log what follows. */
  async function mount(id: string) {
    const log: string[] = [];
    const r = render(<TerminalPane terminalId={id} workspaceId="ws" workspacePath="/p" label="L" shown focused />);
    const term = xtermHoisted.last! as unknown as { options: Record<string, unknown>; loadAddon: ReturnType<typeof vi.fn> };
    await act(async () => { await new Promise((res) => setTimeout(res, 250)); });
    let size = term.options.fontSize as number;
    Object.defineProperty(term.options, "fontSize", {
      configurable: true,
      get: () => size,
      // Like xterm's own options, a size set to what it is changes nothing.
      set: (v: number) => {
        if (v !== size) log.push(`size ${v}`);
        size = v;
      },
    });
    const fit = (term.loadAddon.mock.calls.map((c) => c[0]).find((a) => a && typeof a.fit === "function") as { fit: ReturnType<typeof vi.fn> }).fit;
    fit.mockImplementation(() => log.push("fit"));
    return { ...r, term, log };
  }

  it("loads the terminal's face, then has xterm measure its cell again, then refits", async () => {
    const { load, d } = deferredFonts();
    const { log } = await mount("tf-face");
    expect(load).toHaveBeenCalledTimes(1);
    // The face at the terminal's size (the mock keeps only its size).
    expect(load.mock.calls[0][0]).toMatch(/^13px /);
    expect(log).toEqual([]);
    await act(async () => {
      d.resolve();
      await new Promise((res) => setTimeout(res, 0));
    });
    // The re-measure alone would leave the old rows and columns: the refit
    // after it is what makes them follow the new cell.
    expect(log).toEqual(["size 14", "size 13", "fit"]);
  });

  it("changes nothing and throws nothing when the face fails to load", async () => {
    const { d } = deferredFonts();
    const { log } = await mount("tf-reject");
    await act(async () => {
      d.reject(new Error("network"));
      await new Promise((res) => setTimeout(res, 0));
    });
    expect(log).toEqual([]);
  });

  it("does nothing when the pane is gone before the face arrives", async () => {
    const { d } = deferredFonts();
    const { log, unmount } = await mount("tf-gone");
    unmount();
    await act(async () => {
      d.resolve();
      await new Promise((res) => setTimeout(res, 0));
    });
    expect(log).toEqual([]);
  });

  it("converts the line height again with the face's own height once it has loaded", async () => {
    // A canvas that measures the fallback face (15px high at 13px) until
    // the bundled face has loaded, then JetBrains Mono's box (1.32em).
    let loaded = false;
    const ctx = {
      font: "",
      measureText: () => ({ width: 7.8, fontBoundingBoxAscent: loaded ? 13.26 : 12, fontBoundingBoxDescent: loaded ? 3.9 : 3 }),
    };
    const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
    const { load, d } = deferredFonts();
    Object.defineProperty(document, "fonts", { configurable: true, value: { load, check: () => loaded } });
    try {
      const { term } = await mount("tf-lineheight");
      const opened = (xtermHoisted.last!.ctorOptions.lineHeight as number);
      expect(opened).toBeCloseTo((1.45 * 13) / 15, 3);
      loaded = true;
      await act(async () => {
        d.resolve();
        await new Promise((res) => setTimeout(res, 0));
      });
      // Rows 1.45x the font size in the face xterm now draws: not the
      // fallback's conversion, which nothing had cached.
      expect(term.options.lineHeight as number).toBeCloseTo((1.45 * 13) / 17.16, 3);
    } finally {
      canvas.mockRestore();
    }
  });

  it("does nothing where the page has no font loading API", async () => {
    const { log } = await mount("tf-none");
    await act(async () => { await new Promise((res) => setTimeout(res, 0)); });
    expect(log).toEqual([]);
    expect(xtermHoisted.last!.options.fontSize).toBe(13);
  });
});
