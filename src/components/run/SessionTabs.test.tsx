/**
 * Tests for Run's session tabs (the head of the Run card, #1352, and the one
 * row that names a session since the owner's feedback on v0.4.169).
 *
 * The strip reads terminalsStore, terminalLayoutStore and attentionStore
 * directly, so each test seeds the stores and asserts on what a tab actually
 * shows: presence by ink and ground, focus by the underline, the session's
 * state by its dot, and its menu, rename and close.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, act, within } from "@testing-library/react";
import type { SessionRole } from "../../lib/sessionRole";

const mockIpc = {
  listTerminals: vi.fn(),
  createTerminal: vi.fn(),
  renameTerminal: vi.fn<(id: string, label: string) => Promise<void>>(),
  deleteTerminal: vi.fn<(id: string) => Promise<void>>(),
  reorderTerminals: vi.fn<(workspaceId: string, ids: string[]) => Promise<void>>(),
  listPtySessions: vi.fn(),
};
vi.mock("../../lib/ipc", () => ({ ipc: mockIpc }));

const { useTerminalsStore } = await import("../../stores/terminalsStore");
const { useAttentionStore } = await import("../../stores/attentionStore");
const { useTerminalLayoutStore, evenRatios } = await import("../../stores/terminalLayoutStore");
const { useTerminalPrefs } = await import("../../stores/terminalPrefsStore");
const { useThemeStore } = await import("../../stores/themeStore");
const {
  SessionTabs,
  MAX_CELLS,
  NAMED_FRAME_PX,
  CHEVRON_PX,
  SLOT_PX,
  GROUP_GAP_PX,
  reservesSlot,
  TAB_HOVER_MIX,
  LINE_FLOOR_PX,
  LINE_LAST_PX,
  LINE_PAD_PX,
  lineWidth,
  namedCellWidth,
  namedLineWidth,
  planLine,
  visibleSessions,
  groundIsDark,
} = await import("./SessionTabs");

const WS = "ws-line";
const noop = () => {};
const run = () => useTerminalLayoutStore.getState().getRun(WS);

type Seed = {
  id: string;
  label: string;
  role?: SessionRole;
  busy?: boolean;
  command?: string | null;
};

/** Sessions in order, and the panes that show them (default: the first, alone). */
function seed(sessions: Seed[], slots?: (string | null)[], focused = 0) {
  useTerminalsStore.setState({
    terminalsByWs: {
      [WS]: sessions.map((s, i) => ({
        id: s.id,
        label: s.label,
        position: i,
        running: true,
        busy: s.busy ?? false,
        restored: false,
        role: s.role ?? ("shell" as SessionRole),
        command: s.command ?? null,
      })),
    },
  });
  const shown = slots ?? [sessions[0]?.id ?? null];
  act(() =>
    useTerminalsStore
      .getState()
      .updateLayout(WS, (l) => ({ ...l, slots: shown, focused, ratios: evenRatios(shown.length) })),
  );
}

/** Patch one seeded session's live state. */
const patch = (id: string, fields: Record<string, unknown>) =>
  act(() =>
    useTerminalsStore.setState((s) => ({
      terminalsByWs: { ...s.terminalsByWs, [WS]: s.terminalsByWs[WS].map((t) => (t.id === id ? { ...t, ...fields } : t)) },
    })),
  );

function renderTabs(props: { onOpenSwitcher?: () => void; onOpenBeside?: () => void } = {}) {
  return render(
    <SessionTabs workspaceId={WS} onOpenSwitcher={props.onOpenSwitcher ?? noop} onOpenBeside={props.onOpenBeside ?? noop} />,
  );
}

const many = (n: number): Seed[] => Array.from({ length: n }, (_, i) => ({ id: `s${i + 1}`, label: `Session ${i + 1}` }));
const tab = (id: string) => screen.getByTestId(`session-tab-${id}`);
const box = (id: string) => screen.getByTestId(`session-tab-box-${id}`);
const dot = (id: string) => screen.getByTestId(`session-dot-${id}`);
const chevron = (id: string) => screen.getByTestId(`session-chevron-${id}`);
const underline = (id: string) => screen.getByTestId(`session-underline-${id}`);
const menuRows = () => screen.getAllByRole("menuitem").map((m) => m.textContent);
/** Every element reports this client width: the head's track, measured. */
const track = (px: number) => vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(px);
/** A track where `n` sessions are icon tabs, every one of them. */
const iconTrack = (n: number) => track(lineWidth(n, false) + 2 * LINE_PAD_PX);
/** One mouse event with the given button, returned so its default can be read. */
const mouse = (el: Element, type: string, button: number) => {
  const ev = new MouseEvent(type, { bubbles: true, cancelable: true, button });
  act(() => void el.dispatchEvent(ev));
  return ev;
};
/** A full middle (or other button's) click on an element, as WebKit before
 *  Safari 18.2 sends it (no `auxclick`), or, with `aux`, as newer engines
 *  do (`auxclick` after the release). */
const buttonClick = (el: Element, button: number, aux = false) => {
  mouse(el, "mousedown", button);
  mouse(el, "mouseup", button);
  if (aux) mouse(el, "auxclick", button);
};

beforeEach(() => {
  vi.restoreAllMocks();
  useTerminalsStore.setState({ terminalsByWs: {}, activeByWs: {}, setupByTerminal: {} });
  useTerminalLayoutStore.setState({ runByWs: {}, mruByWs: {}, splitByWs: {}, pickPaneByWs: {}, resizing: false });
  useAttentionStore.setState({ flagsByWs: {}, waitsByTerminal: {}, waitingByTerminal: {}, soundEnabled: false });
  useTerminalPrefs.setState({ ground: "theme" });
  useThemeStore.setState({ theme: null });
  vi.clearAllMocks();
  mockIpc.renameTerminal.mockResolvedValue(undefined);
  mockIpc.deleteTerminal.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("SessionTabs — the tabs", () => {
  it("shows one tab per session, in session order: its role icon, its name and a status dot", () => {
    seed([
      { id: "a", label: "zsh" },
      { id: "b", label: "claude", role: "agent" },
      { id: "c", label: "dev", role: "dev" },
    ]);
    renderTabs();
    const tablist = screen.getByRole("tablist", { name: "Terminal sessions" });
    const tabs = within(tablist).getAllByRole("tab");
    expect(tabs.map((c) => c.dataset.testid)).toEqual(["session-tab-a", "session-tab-b", "session-tab-c"]);
    for (const t of tabs) {
      // One glyph (the role icon), then the name in mono, then the dot.
      expect(t.querySelectorAll("svg")).toHaveLength(1);
      expect(t.dataset.named).toBe("true");
      expect(t.parentElement!.className).toContain("h-[26px]");
      expect(t.parentElement!.className).not.toContain("w-[26px]");
    }
    expect(screen.getByTestId("session-name-a")).toHaveTextContent("zsh");
    expect(screen.getByTestId("session-name-b").className).toContain("font-mono");
    expect(tab("b").contains(dot("b"))).toBe(true);
    // The underline spans the named tab, inside its padding.
    expect(underline("a").className).toContain("left-2 right-2");
  });

  it("titles each tab with its name, what it is doing and its ⌘⌥N", () => {
    seed([
      { id: "a", label: "zsh" },
      { id: "b", label: "API server", busy: true, command: "npm run dev", role: "dev" },
    ]);
    renderTabs();
    expect(tab("a")).toHaveAttribute("title", "zsh · shell at the prompt · ⌘⌥1");
    expect(tab("b")).toHaveAttribute("title", "API server · npm run dev · ⌘⌥2");
    expect(screen.getByRole("tab", { name: "API server — npm run dev · ⌘⌥2" })).toBe(tab("b"));
    // A session reattached from the previous run says so while its badge lasts.
    patch("a", { restored: true });
    expect(tab("a")).toHaveAttribute("title", "zsh · shell at the prompt · reattached from the previous run · ⌘⌥1");
  });

  it("keeps a name at the tab's width cap and its full text in the tab's name", () => {
    const long = "a deliberately long session name";
    track(2000);
    seed([{ id: "a", label: long }]);
    renderTabs();
    const name = screen.getByTestId("session-name-a");
    expect(name).toHaveTextContent(long);
    expect(name.className).toContain("max-w-[16ch] truncate");
    expect(tab("a").getAttribute("aria-label")).toContain(long);
  });

  it("names more than four sessions while they fit", () => {
    seed(many(6));
    renderTabs();
    expect(screen.getAllByRole("tab")).toHaveLength(6);
    expect(screen.getByTestId("session-name-s6")).toHaveTextContent("Session 6");
  });

  it("sheds the names, the focused tab's last, then every one when the icons alone fit", () => {
    const labels = ["Session 1", "Session 2", "Session 3"];
    // Three sessions: every named tab keeps the slot glyph's place.
    track(namedLineWidth(labels, false, 1, true) + 2 * LINE_PAD_PX);
    seed(many(3), ["s2"]);
    const { unmount } = renderTabs();
    expect(screen.getByTestId("session-line").dataset.folded).toBe("false");
    // The focused tab keeps its name and its chevron; the others are icons.
    expect(screen.getByTestId("session-name-s2")).toBeInTheDocument();
    expect(chevron("s2")).toBeInTheDocument();
    expect(screen.queryByTestId("session-name-s1")).toBeNull();
    expect(screen.queryByTestId("session-chevron-s1")).toBeNull();
    expect(box("s1").className).toContain("w-[26px]");
    expect(underline("s1").className).toContain("left-[6px] right-[6px]");
    unmount();
    vi.restoreAllMocks();

    iconTrack(3);
    seed(many(3), ["s2"]);
    renderTabs();
    expect(screen.getAllByRole("tab")).toHaveLength(3);
    expect(screen.queryByTestId("session-name-s2")).toBeNull();
    expect(screen.queryByTestId("session-chevron-s2")).toBeNull();
  });

  it("inks a session by presence: ivory on the card's ground in a pane, mute off screen", () => {
    seed([{ id: "a", label: "a" }, { id: "b", label: "b" }, { id: "c", label: "c" }], ["a", "b"], 0);
    renderTabs();
    expect(tab("a").className).toContain("text-octo-ivory");
    // The surface ladder's step above the card's head: the card itself.
    expect(box("a").className).toContain("bg-octo-card");
    expect(box("a").className).toContain("shadow-[var(--lift-soft)]");
    expect(tab("b").className).toContain("text-octo-ivory");
    expect(tab("c").className).toContain("text-octo-mute");
    expect(box("c").className.split(/\s+/)).not.toContain("bg-octo-card");
    expect(box("c").className).toContain("hover:bg-octo-card/50");
    expect(box("c").className).not.toContain("panel-2");
    // Shown is aria-current; selected is the focused pane's session alone.
    expect(tab("a")).toHaveAttribute("aria-current", "true");
    expect(tab("b")).toHaveAttribute("aria-current", "true");
    expect(tab("c")).not.toHaveAttribute("aria-current");
    expect(tab("a")).toHaveAttribute("aria-selected", "true");
    expect(tab("b")).toHaveAttribute("aria-selected", "false");
  });

  it("draws the underline for focus alone: brass under the focused session, never marching", () => {
    seed(
      [
        { id: "idle-focused", label: "one" },
        { id: "busy-hidden", label: "two", busy: true, command: "npm test", role: "test" },
        { id: "idle-hidden", label: "three" },
      ],
      ["idle-focused"],
    );
    renderTabs();
    expect(underline("idle-focused").className).toContain("bg-octo-brass");
    expect(underline("busy-hidden").className).toContain("bg-transparent");
    expect(underline("idle-hidden").className).toContain("bg-transparent");
    // Work is the dot's to say: the focused session starts a command and its
    // underline stays the same solid brass.
    act(() => useTerminalsStore.getState().setBusy(WS, "idle-focused", true, "cargo build"));
    expect(underline("idle-focused").className).toContain("bg-octo-brass");
    expect(dot("idle-focused").dataset.tone).toBe("live");
    expect(document.querySelector(".rail-bar-running, .rail-bar-running-x")).toBeNull();
  });

  it("never turns a busy session's icon brass", () => {
    seed([{ id: "a", label: "a", busy: true, command: "npm run dev", role: "dev" }, { id: "b", label: "b", busy: true }]);
    renderTabs();
    expect(tab("a").className).not.toMatch(/text-octo-brass/);
    expect(tab("b").className).not.toMatch(/text-octo-brass/);
  });
});

describe("SessionTabs — hover stays below the shown tab (the surface ladder)", () => {
  it("puts a hovered tab half the head-to-card step up, under a shown tab, in every built-in theme", async () => {
    const { default: themeRs } = await import("../../../src-tauri/src/theme.rs?raw");
    const { deriveSurfaceLadder } = await import("../../stores/themeStore");
    const { composite, hexToRgb, luminance } = await import("../../lib/contrast");
    const lstar = (rgb: [number, number, number]) => {
      const y = luminance(rgb);
      return y > 216 / 24389 ? 116 * Math.cbrt(y) - 16 : (y * 24389) / 27;
    };
    const names = [...themeRs.matchAll(/^\s*name: "([a-z-]+)"\.into\(\),/gm)].map((m) => m[1]);
    expect(names).toHaveLength(8);
    expect(TAB_HOVER_MIX).toBe(0.5);
    for (const name of names) {
      const start = themeRs.indexOf(`name: "${name}".into(),`);
      const block = themeRs.slice(start, themeRs.indexOf("},", start));
      const field = (k: string) => block.match(new RegExp(`\\b${k}: "(#[0-9a-fA-F]{6})"`))![1];
      const ladder = deriveSurfaceLadder({ name, bg: field("bg"), panel: field("panel"), text: field("text"), border: field("border") } as never);
      const head = hexToRgb(ladder["--color-octo-card-head"])!;
      const card = hexToRgb(ladder["--color-octo-card"])!;
      // `hover:bg-octo-card/50`: the card's ground at 50% over the head.
      const hover = composite(card, TAB_HOVER_MIX, head);
      const [lHead, lHover, lShown] = [lstar(head), lstar(hover), lstar(card)];
      // A visible step up from the head, and a visible step under a shown
      // tab (which in a light theme also carries the soft lift).
      expect(lHover - lHead, `${name}: head to hover`).toBeGreaterThan(0.5);
      expect(lShown - lHover, `${name}: hover to shown`).toBeGreaterThan(0.5);
    }
  });

  it("casts a shown tab on the card and a hovered one on half of it, never panel-2", () => {
    seed([{ id: "a", label: "a" }, { id: "b", label: "b" }]);
    renderTabs();
    expect(box("a").className).toContain("bg-octo-card");
    expect(box("a").className).not.toContain("hover:");
    expect(box("b").className).toContain("hover:bg-octo-card/50");
    expect(box("b").className).not.toMatch(/panel-2/);
  });
});

describe("SessionTabs — the status dot", () => {
  it("is mute at rest, verdigris while a command runs, a ring once the shell exited, rouge if it didn't start", () => {
    seed([
      { id: "a", label: "zsh" },
      { id: "b", label: "claude", role: "agent", busy: true, command: "claude" },
      { id: "c", label: "logs" },
      { id: "d", label: "api" },
    ]);
    patch("c", { running: false, exited: true });
    patch("d", { failed: true, running: false });
    renderTabs();
    expect(dot("a").dataset.tone).toBe("rest");
    expect(dot("a").className).toContain("bg-octo-mute");
    expect(dot("b").dataset.tone).toBe("live");
    expect(dot("b").className).toContain("bg-octo-verdigris");
    expect(dot("c").dataset.tone).toBe("off");
    expect(dot("c").className).toContain("border border-octo-mute");
    expect(dot("c").className).not.toContain("bg-octo");
    expect(dot("d").dataset.tone).toBe("failed");
    expect(dot("d").className).toContain("bg-octo-rouge");
    // A 6px dot beside the name, never pulsing; the words are the tab's.
    expect(dot("a").className).toContain("h-1.5 w-1.5 shrink-0 rounded-full");
    expect(dot("a").className).not.toMatch(/pulse|animate/);
    expect(dot("a")).toHaveAttribute("aria-hidden", "true");
    expect(tab("c")).toHaveAttribute("title", "logs · exited · ⌘⌥3");
    expect(tab("d")).toHaveAttribute("title", "api · didn't start · ⌘⌥4");
  });

  it("keeps the ring of a session that exited across a switch to another workspace and back", async () => {
    const record = (id: string, label: string, position: number) => ({ id, workspaceId: WS, label, position, createdAt: 1 });
    mockIpc.listTerminals.mockImplementation(async (ws: string) =>
      ws === WS ? [record("a", "zsh", 0), record("b", "logs", 1)] : [],
    );
    mockIpc.listPtySessions.mockResolvedValue([]);
    const store = () => useTerminalsStore.getState();
    await act(() => store().loadTerminals(WS));
    // Both shells spawn and draw their prompt; then the second one exits.
    act(() => {
      for (const id of ["a", "b"]) {
        store().markRunning(WS, id, true);
        store().markStarted(WS, id);
      }
      store().markRunning(WS, "b", false);
    });
    renderTabs();
    expect(dot("b").dataset.tone).toBe("off");

    // Away to another workspace and back: Run reloads this one's sessions.
    await act(() => store().loadTerminals("ws-elsewhere"));
    await act(() => store().loadTerminals(WS));
    expect(dot("b").dataset.tone).toBe("off");
    expect(tab("b")).toHaveAttribute("title", "logs · exited · ⌘⌥2");
    expect(dot("a").dataset.tone).toBe("rest");

    // A new shell in it is not exited any more.
    act(() => store().markRunning(WS, "b", true));
    expect(dot("b").dataset.tone).toBe("rest");
    mockIpc.listTerminals.mockReset();
    mockIpc.listPtySessions.mockReset();
  });

  it("is a ring while the shell is starting", () => {
    seed([{ id: "a", label: "zsh" }]);
    patch("a", { starting: true });
    renderTabs();
    expect(dot("a").dataset.tone).toBe("off");
    expect(tab("a")).toHaveAttribute("title", "zsh · starting · ⌘⌥1");
  });

  it("turns brass for every session Claude Code waits in, the focused one too", () => {
    seed([{ id: "a", label: "a", role: "agent" }, { id: "b", label: "b", role: "agent" }, { id: "c", label: "c", role: "agent" }]);
    renderTabs();
    act(() => useAttentionStore.getState().ping(WS, "terminal", "b", "permission"));
    act(() => useAttentionStore.getState().ping(WS, "terminal", "c", "input"));
    // On screen, in focus: the line under the tabs used to say it; the dot does now.
    act(() => useAttentionStore.getState().setShownWaiting("a", "permission"));
    for (const id of ["a", "b", "c"]) {
      expect(dot(id).dataset.tone).toBe("attention");
      expect(dot(id).className).toContain("bg-octo-brass");
    }
    expect(tab("a")).toHaveAttribute("aria-label", "a — waiting on permission · ⌘⌥1");
    expect(tab("c")).toHaveAttribute("aria-label", "c — waiting on your input · ⌘⌥3");
    // The tour points at the first session waiting off focus.
    expect(dot("b")).toHaveAttribute("data-tour", "run-session-waiting");

    act(() => useAttentionStore.getState().clearWait("c"));
    expect(dot("c").dataset.tone).toBe("rest");
    expect(dot("b").dataset.tone).toBe("attention");
  });

  it("turns brass for a session that rang, never for the one in focus, and says so", () => {
    seed([{ id: "a", label: "a" }, { id: "b", label: "b" }, { id: "c", label: "c" }]);
    act(() => useAttentionStore.getState().ping(WS, "terminal", "b"));
    renderTabs();
    expect(dot("b").dataset.tone).toBe("attention");
    expect(dot("c").dataset.tone).toBe("rest");
    // Its name says so: the dot alone is only a colour.
    expect(tab("b")).toHaveAttribute("aria-label", "b — shell at the prompt · rang · ⌘⌥2");

    // Rings in the session in focus are already being looked at.
    act(() => useAttentionStore.getState().ping(WS, "terminal", "a"));
    expect(dot("a").dataset.tone).toBe("rest");
  });

  it("says the setup is running, then marks a failure with its exit code", () => {
    seed([{ id: "s", label: "setup" }, { id: "m", label: "main" }]);
    useTerminalsStore.setState({ setupByTerminal: { s: { workspaceId: WS, status: "running", exitCode: null } } });
    renderTabs();
    expect(tab("s")).toHaveAttribute("aria-label", "setup — setup · running · ⌘⌥1");
    expect(dot("s").dataset.tone).toBe("live");
    expect(box("s")).toHaveAttribute("data-tour", "run-setup-session");

    act(() => useTerminalsStore.getState().reportSetupExit(WS, "s", 1));
    expect(tab("s")).toHaveAttribute("aria-label", "setup — setup failed · exit 1 · ⌘⌥1");
    expect(dot("s").dataset.tone).toBe("failed");
    expect(dot("s").className).toContain("bg-octo-rouge");
  });

  it("says a busy session is running even when the command is unknown", () => {
    seed([{ id: "a", label: "a", busy: true, command: null }]);
    renderTabs();
    expect(tab("a")).toHaveAttribute("aria-label", "a — running · ⌘⌥1");
  });

  it("sits in an icon tab's corner, and only when there is something to say", () => {
    iconTrack(3);
    seed([{ id: "a", label: "a" }, { id: "b", label: "b", busy: true, command: "npm test" }, { id: "c", label: "c" }]);
    act(() => useAttentionStore.getState().ping(WS, "terminal", "c", "permission"));
    renderTabs();
    expect(screen.queryByTestId("session-dot-a")).toBeNull();
    expect(dot("b").className).toContain("absolute right-0.5 top-0.5 h-[5px] w-[5px]");
    expect(dot("b").className).toContain("bg-octo-verdigris");
    expect(dot("c").className).toContain("bg-octo-brass");
  });
});

describe("SessionTabs — the ⌥ peek", () => {
  it("shows icons at rest and the jump numbers while ⌥ is held", () => {
    seed([{ id: "a", label: "a" }, { id: "b", label: "b" }]);
    renderTabs();
    expect(tab("a").querySelector("svg")).not.toBeNull();
    act(() => void fireEvent.keyDown(window, { key: "Alt", altKey: true }));
    expect(tab("a")).toHaveTextContent("1");
    expect(tab("b")).toHaveTextContent("2");
    expect(tab("a").querySelector("svg")).toBeNull();
    act(() => void fireEvent.keyUp(window, { key: "Alt", altKey: false }));
    expect(tab("a").querySelector("svg")).not.toBeNull();
  });

  it("does not flash the numbers on a bare ⌘, and drops them when the window loses focus", () => {
    seed([{ id: "a", label: "a" }]);
    renderTabs();
    act(() => void fireEvent.keyDown(window, { key: "Meta", metaKey: true }));
    expect(tab("a").querySelector("svg")).not.toBeNull();
    act(() => void fireEvent.keyDown(window, { key: "Alt", altKey: true }));
    expect(tab("a")).toHaveTextContent("1");
    act(() => void fireEvent.blur(window));
    expect(tab("a").querySelector("svg")).not.toBeNull();
  });
});

describe("SessionTabs — click, ⌥-click and the one +", () => {
  it("click shows a session off the grid on its own, and the grid keeps its slots", () => {
    seed([{ id: "a", label: "a" }, { id: "b", label: "b" }, { id: "c", label: "c" }], ["a", "b"], 1);
    renderTabs();
    fireEvent.click(tab("c"));
    expect(run().slots).toEqual(["a", "b"]);
    expect(run().focused).toBe(1);
    expect(run().solo).toBe("c");
    expect(useTerminalsStore.getState().getActiveId(WS)).toBe("c");
    // On screen now: the solo session alone. The grid's sessions keep their
    // slot glyph, but not aria-current: they are in the grid, not on screen.
    expect(tab("c")).toHaveAttribute("aria-current", "true");
    expect(tab("c")).toHaveAttribute("aria-selected", "true");
    expect(tab("a")).not.toHaveAttribute("aria-current");
    expect(tab("b")).not.toHaveAttribute("aria-current");
    expect(tab("b")).toHaveAttribute("aria-selected", "false");
    expect(tab("a").getAttribute("aria-label")).toContain("· left pane");
    expect(underline("c")).toHaveAttribute("data-focus", "true");
    expect(underline("b")).toHaveAttribute("data-focus", "false");
    // A click on a session of the grid brings the grid back, its pane focused.
    fireEvent.click(tab("a"));
    expect(run().solo).toBeUndefined();
    expect(run().slots).toEqual(["a", "b"]);
    expect(run().focused).toBe(0);
    expect(tab("a")).toHaveAttribute("aria-current", "true");
    expect(tab("b")).toHaveAttribute("aria-current", "true");
  });

  it("click with one pane shows the session in it, as it always did", () => {
    seed([{ id: "a", label: "a" }, { id: "b", label: "b" }], ["a"]);
    renderTabs();
    fireEvent.click(tab("b"));
    expect(run().slots).toEqual(["b"]);
    expect(run().solo).toBeUndefined();
    // One pane: the glyph's place is kept (two sessions), empty, and nothing
    // about a pane is in the names.
    expect(screen.getByTestId("session-slot-a").querySelector("svg")).toBeNull();
    expect(screen.getByTestId("session-slot-a")).not.toHaveAttribute("data-slot");
    expect(tab("a").getAttribute("aria-label")).not.toContain("pane");
  });

  it("click on a session already on screen only focuses its pane", () => {
    seed([{ id: "a", label: "a" }, { id: "b", label: "b" }], ["a", "b"], 1);
    renderTabs();
    fireEvent.click(tab("a"));
    expect(run().slots).toEqual(["a", "b"]);
    expect(run().focused).toBe(0);
  });

  it("⌥-click opens the session beside up to four panes, then asks which pane it takes", () => {
    seed(many(6), ["s1"]);
    renderTabs();
    fireEvent.click(tab("s2"), { altKey: true });
    expect(run().slots).toEqual(["s1", "s2"]);
    expect(run().focused).toBe(1);
    fireEvent.click(tab("s3"), { altKey: true });
    fireEvent.click(tab("s4"), { altKey: true });
    expect(run().slots).toEqual(["s1", "s2", "s3", "s4"]);
    expect(run().focused).toBe(3);
    // No room left: nothing is replaced until a pane is named.
    fireEvent.click(tab("s5"), { altKey: true });
    expect(run().slots).toEqual(["s1", "s2", "s3", "s4"]);
    const picker = screen.getByRole("menu", { name: "Show in pane" });
    expect(picker.className).toContain("octo-menu-enter");
    expect(within(picker).getAllByRole("menuitem").map((r) => r.textContent)).toEqual([
      "Session 1top-left",
      "Session 2top-right",
      "Session 3bottom-left",
      "Session 4bottom-right",
      "Start a new grid",
    ]);
    // Each row's mini-map fills its own slot.
    [0, 1, 2, 3].forEach((i) =>
      expect(screen.getByTestId(`pane-picker-slot-${i}`).querySelector("svg")).toHaveAttribute("data-slot", String(i)),
    );
    expect(screen.getByTestId("pane-picker-slot-1")).toHaveAttribute(
      "title",
      "Show Session 5 in the top-right pane · Session 2 keeps running",
    );
    // The pick replaces exactly that slot, and the replaced session runs on.
    fireEvent.click(screen.getByTestId("pane-picker-slot-1"));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(run().slots).toEqual(["s1", "s5", "s3", "s4"]);
    expect(run().focused).toBe(1);
    expect(useTerminalsStore.getState().getTerminals(WS)).toHaveLength(6);
    expect(mockIpc.deleteTerminal).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(tab("s5"));
  });

  it("⌥Enter with four panes full opens the same picker; Escape changes nothing", () => {
    seed(many(5), ["s1", "s2", "s3", "s4"], 2);
    renderTabs();
    fireEvent.keyDown(tab("s5"), { key: "Enter", altKey: true });
    expect(screen.getByRole("menu", { name: "Show in pane" })).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(run().slots).toEqual(["s1", "s2", "s3", "s4"]);
    expect(run().focused).toBe(2);
    expect(document.activeElement).toBe(tab("s5"));
  });

  it("opens a new session from its one +, titled New session", async () => {
    seed([{ id: "a", label: "Main" }]);
    mockIpc.createTerminal.mockResolvedValue({ id: "n", label: "Terminal 2", position: 1 });
    renderTabs();
    const adds = screen.getAllByRole("button", { name: "New session" });
    expect(adds).toHaveLength(1);
    const add = adds[0];
    expect(add).toBe(screen.getByTestId("session-new"));
    expect(add).toHaveAttribute("title", "New session");
    expect(add).toHaveAttribute("data-tour", "run-new-session");
    // Right after the tabs, before the view's controls.
    const tablist = screen.getByRole("tablist", { name: "Terminal sessions" });
    expect(tablist.compareDocumentPosition(add) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(add.nextElementSibling).toBe(screen.getByTestId("session-ground"));
    await act(async () => {
      fireEvent.click(add);
    });
    expect(mockIpc.createTerminal).toHaveBeenCalledWith(WS, "Terminal 2");
    expect(useTerminalsStore.getState().getActiveId(WS)).toBe("n");
  });
});

describe("SessionTabs — where each session lives (the slot glyph)", () => {
  it("marks each session of the grid with its slot, in a glyph and in words", () => {
    seed(many(5), ["s1", "s2", "s3", "s4"], 0);
    renderTabs();
    const names = ["top-left", "top-right", "bottom-left", "bottom-right"];
    names.forEach((name, i) => {
      const id = `s${i + 1}`;
      const glyph = screen.getByTestId(`session-slot-${id}`);
      expect(glyph).toHaveAttribute("aria-hidden", "true");
      expect(glyph).toHaveAttribute("data-slot", name);
      const svg = glyph.querySelector("svg");
      expect(svg).toHaveAttribute("data-layout", "four");
      expect(svg).toHaveAttribute("data-slot", String(i));
      expect(svg?.querySelector("rect[data-fill]")).not.toBeNull();
      expect(tab(id)).toHaveAttribute("title", `Session ${i + 1} · shell at the prompt · ${name} pane · ⌘⌥${i + 1}`);
      expect(tab(id)).toHaveAttribute("aria-label", `Session ${i + 1} — shell at the prompt · ${name} pane · ⌘⌥${i + 1}`);
    });
    // A session off the grid keeps the glyph's place, empty, and no pane in its name.
    const off = screen.getByTestId("session-slot-s5");
    expect(off.querySelector("svg")).toBeNull();
    expect(off).not.toHaveAttribute("data-slot");
    expect(off.className).toContain("w-[11px]");
    expect(tab("s5").getAttribute("aria-label")).not.toContain("pane");
    expect(screen.getByTestId("session-slot-s1")).toHaveAttribute("data-tour", "run-session-slot");
    // The demo's click into a solo view lands on the first tab off the grid.
    expect(tab("s5")).toHaveAttribute("data-tour", "run-session-off-grid");
  });

  it("names two and three panes by how they sit", () => {
    seed(many(3), ["s1", "s2"]);
    act(() => useTerminalLayoutStore.getState().setSplit(WS, "stacked"));
    const { unmount } = renderTabs();
    expect(screen.getByTestId("session-slot-s1")).toHaveAttribute("data-slot", "top");
    expect(screen.getByTestId("session-slot-s2")).toHaveAttribute("data-slot", "bottom");
    expect(screen.getByTestId("session-slot-s2").querySelector("svg")).toHaveAttribute("data-layout", "two-stacked");
    unmount();

    seed(many(3), ["s1", "s2", "s3"]);
    act(() => useTerminalLayoutStore.getState().setSplit(WS, "side"));
    renderTabs();
    expect(["s1", "s2", "s3"].map((id) => screen.getByTestId(`session-slot-${id}`).getAttribute("data-slot"))).toEqual([
      "left",
      "top-right",
      "bottom-right",
    ]);
  });

  it("an icon tab says its slot in its instant label and its name", () => {
    // Three icon tabs and the gap between the grid's tabs and the loose one.
    track(lineWidth(3, false) + GROUP_GAP_PX + 2 * LINE_PAD_PX);
    seed(many(3), ["s1", "s2"]);
    renderTabs();
    expect(screen.queryByTestId("session-slot-s2")).toBeNull();
    expect(tab("s2")).toHaveAttribute("aria-label", "Session 2 — shell at the prompt · right pane · ⌘⌥2");
    fireEvent.mouseEnter(box("s2"));
    expect(screen.getByTestId("session-label-slot")).toHaveTextContent("· right pane");
    fireEvent.mouseLeave(box("s2"));
  });

  it("keeps the glyph's place on every named tab while the grid has two or more panes", () => {
    expect(SLOT_PX).toBe(6 + 11);
    expect(namedCellWidth("dev", true)).toBe(namedCellWidth("dev") + SLOT_PX);
    expect(namedLineWidth(["ab", "cd"], false, -1, true)).toBe(namedLineWidth(["ab", "cd"]) + 2 * SLOT_PX);
    expect(namedLineWidth(["ab", "cd"], false, 0, true)).toBe(namedLineWidth(["ab", "cd"], false, 0) + SLOT_PX);
    // Where every name fits without the glyph's place, the slotted strip
    // sheds a step down the ladder rather than overflow.
    const labels = ["alpha", "beta"];
    const tight = namedLineWidth(labels);
    expect(planLine(tight, 2, false, labels, 0).named).toBe("all");
    expect(planLine(tight, 2, false, labels, 0, true).named).toBe("focused");
  });

  it("pops the glyph in as a session enters the grid, and fades it out as it leaves", () => {
    vi.useFakeTimers();
    seed(many(3), ["s1", "s2"]);
    renderTabs();
    fireEvent.click(tab("s3"), { altKey: true });
    const entered = screen.getByTestId("session-slot-s3").querySelector("svg");
    expect(entered).toHaveAttribute("data-slot", "2");
    expect(entered?.getAttribute("class")).toContain("octo-pop-in");
    // A new slot pops in again: the grid of three became two, s2 moved.
    fireEvent.click(chevron("s1"));
    fireEvent.click(screen.getByRole("menuitem", { name: /Leave the view/ }));
    expect(run().slots).toEqual(["s2", "s3"]);
    const moved = screen.getByTestId("session-slot-s2").querySelector("svg");
    expect(moved).toHaveAttribute("data-slot", "0");
    expect(moved?.getAttribute("class")).toContain("octo-pop-in");
    // s1 left: its glyph fades out, then goes.
    const leaving = screen.getByTestId("session-slot-s1").querySelector("svg");
    expect(leaving?.getAttribute("class")).toContain("octo-fade-out");
    act(() => void vi.advanceTimersByTime(120));
    expect(screen.getByTestId("session-slot-s1").querySelector("svg")).toBeNull();
  });

  it("drops a leaving glyph at once under reduced motion", () => {
    const matchMedia = window.matchMedia;
    window.matchMedia = ((q: string) => ({ matches: q.includes("reduce"), media: q, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
    try {
      seed(many(3), ["s1", "s2"]);
      renderTabs();
      fireEvent.click(chevron("s1"));
      fireEvent.click(screen.getByRole("menuitem", { name: /Leave the view/ }));
      expect(screen.getByTestId("session-slot-s1").querySelector("svg")).toBeNull();
    } finally {
      window.matchMedia = matchMedia;
    }
  });

  it("keeps the glyph's place from the second session on, so going to two panes moves no tab", () => {
    expect(reservesSlot(1, 1)).toBe(false);
    expect(reservesSlot(2, 1)).toBe(true);
    expect(reservesSlot(1, 2)).toBe(true);
    seed(many(1), ["s1"]);
    const { unmount } = renderTabs();
    // A lone session in a lone pane: nothing reserved.
    expect(screen.queryByTestId("session-slot-s1")).toBeNull();
    unmount();

    seed(many(2), ["s1"]);
    renderTabs();
    const place = screen.getByTestId("session-slot-s2");
    const before = { box: box("s2").className, place: place.className, named: tab("s2").dataset.named };
    fireEvent.click(tab("s2"), { altKey: true });
    expect(run().slots).toEqual(["s1", "s2"]);
    // The same place, now inked; the tab's own box and naming unchanged.
    expect(screen.getByTestId("session-slot-s2")).toBe(place);
    expect(place.className).toBe(before.place);
    expect(place.querySelector("svg")).not.toBeNull();
    expect(tab("s2").dataset.named).toBe(before.named);
    const sizing = (c: string) =>
      c.split(/\s+/).filter((x) => x && !/^(bg-octo-card|shadow-|hover:)/.test(x)).sort().join(" ");
    expect(sizing(box("s2").className)).toBe(sizing(before.box));
  });

  it("opens Show in pane under a session's tab when ⌘D asks for it", () => {
    seed(many(5), ["s1", "s2", "s3", "s4"], 0);
    act(() => useTerminalsStore.getState().setActive(WS, "s5"));
    renderTabs();
    act(() => void useTerminalsStore.getState().openSoloBeside(WS));
    expect(screen.getByRole("menu", { name: "Show in pane" })).toBeInTheDocument();
    expect(WS in useTerminalLayoutStore.getState().pickPaneByWs).toBe(false);
    fireEvent.click(screen.getByTestId("pane-picker-slot-0"));
    expect(run().slots).toEqual(["s5", "s2", "s3", "s4"]);
    expect(run().solo).toBeUndefined();
  });

  it("gives the keyboard back to the terminal after ⌘D's picker closes, by Escape or by a pick", () => {
    for (const how of ["escape", "pick"] as const) {
      seed(many(5), ["s1", "s2", "s3", "s4"], 0);
      act(() => useTerminalsStore.getState().setActive(WS, "s5"));
      const terminal = document.createElement("textarea");
      terminal.dataset.testid = "stand-in-terminal";
      document.body.appendChild(terminal);
      const { unmount } = renderTabs();
      terminal.focus();
      act(() => void useTerminalsStore.getState().openSoloBeside(WS));
      const picker = screen.getByRole("menu", { name: "Show in pane" });
      expect(picker.contains(document.activeElement)).toBe(true);
      if (how === "escape") {
        fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
        expect(run().solo).toBe("s5");
      } else {
        fireEvent.click(screen.getByTestId("pane-picker-slot-3"));
        expect(run().slots).toEqual(["s1", "s2", "s3", "s5"]);
      }
      expect(screen.queryByRole("menu")).toBeNull();
      expect(document.activeElement).toBe(terminal);
      unmount();
      terminal.remove();
    }
  });

  it("keeps the keyboard's way back when ⌘D comes again while its picker is open", () => {
    seed(many(5), ["s1", "s2", "s3", "s4"], 0);
    act(() => useTerminalsStore.getState().setActive(WS, "s5"));
    const terminal = document.createElement("textarea");
    document.body.appendChild(terminal);
    renderTabs();
    terminal.focus();
    act(() => void useTerminalsStore.getState().openSoloBeside(WS));
    const picker = screen.getByRole("menu", { name: "Show in pane" });
    expect(picker.contains(document.activeElement)).toBe(true);
    // ⌘D again (or a held key repeating) while the picker has the keyboard.
    act(() => void useTerminalsStore.getState().openSoloBeside(WS));
    expect(screen.getAllByRole("menu", { name: "Show in pane" })).toHaveLength(1);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(terminal);
    terminal.remove();
  });

  it("gives the keyboard to the tab when ⌘D comes while nothing has focus", () => {
    for (const how of ["escape", "pick"] as const) {
      seed(many(5), ["s1", "s2", "s3", "s4"], 0);
      act(() => useTerminalsStore.getState().setActive(WS, "s5"));
      const { unmount } = renderTabs();
      (document.activeElement as HTMLElement | null)?.blur();
      expect(document.activeElement).toBe(document.body);
      act(() => void useTerminalsStore.getState().openSoloBeside(WS));
      if (how === "escape") fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      else fireEvent.click(screen.getByTestId("pane-picker-slot-1"));
      expect(screen.queryByRole("menu")).toBeNull();
      // Never <body>: the session's tab has the keyboard.
      expect(document.activeElement).toBe(tab("s5"));
      unmount();
    }
  });

  it("gives the keyboard to the tab when ⌘D comes while another menu of the strip has it", () => {
    for (const other of ["picker", "session menu"] as const) {
      seed(many(6), ["s1", "s2", "s3", "s4"], 0);
      act(() => useTerminalsStore.getState().setActive(WS, "s5"));
      const { unmount } = renderTabs();
      if (other === "picker") {
        // ⌥-click on another session off the grid: its own Show in pane.
        fireEvent.click(tab("s6"), { altKey: true });
        expect(screen.getByRole("menu", { name: "Show in pane" })).toBeInTheDocument();
      } else {
        fireEvent.click(chevron("s1"));
      }
      expect(screen.getByRole("menu").contains(document.activeElement)).toBe(true);
      act(() => void useTerminalsStore.getState().openSoloBeside(WS));
      expect(screen.getAllByRole("menu")).toHaveLength(1);
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      expect(screen.queryByRole("menu")).toBeNull();
      expect(run().solo).toBe("s5");
      // Not the other menu's row, which closed with it.
      expect(document.activeElement).toBe(tab("s5"));
      unmount();
    }
  });

  it("falls back to the tab when the keyboard's old place went while the picker was open", () => {
    seed(many(5), ["s1", "s2", "s3", "s4"], 0);
    act(() => useTerminalsStore.getState().setActive(WS, "s5"));
    const terminal = document.createElement("textarea");
    document.body.appendChild(terminal);
    renderTabs();
    terminal.focus();
    act(() => void useTerminalsStore.getState().openSoloBeside(WS));
    terminal.remove();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(document.activeElement).toBe(tab("s5"));
  });

  it("drops a stale request: the session is no longer shown on its own", () => {
    seed(many(5), ["s1", "s2", "s3", "s4"], 0);
    act(() => useTerminalsStore.getState().setActive(WS, "s5"));
    act(() => void useTerminalsStore.getState().openSoloBeside(WS));
    // The view changed before the strip could answer (it remounts later).
    act(() => void useTerminalsStore.getState().backToGrid(WS));
    renderTabs();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(WS in useTerminalLayoutStore.getState().pickPaneByWs).toBe(false);
  });

  it("opens the picker under the strip's start when the session has no tab", () => {
    track(LINE_LAST_PX);
    const rect = (r: Partial<DOMRect>) => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, ...r }) as DOMRect;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      return this.getAttribute("data-testid") === "session-line" ? rect({ left: 40, bottom: 100 }) : rect({});
    });
    seed(many(5), ["s1", "s2", "s3", "s4"], 0);
    act(() => useTerminalsStore.getState().setActive(WS, "s5"));
    renderTabs();
    // The last rung: the list button alone, no tab for s5.
    expect(screen.queryByTestId("session-tab-box-s5")).toBeNull();
    act(() => void useTerminalsStore.getState().openSoloBeside(WS));
    const picker = screen.getByRole("menu", { name: "Show in pane" });
    expect(picker.style.left).toBe("40px");
    expect(picker.style.top).toBe("106px");
  });

  it("pops the glyph in again when only its slot changes (Swap with…)", () => {
    seed(many(3), ["s1", "s2"]);
    renderTabs();
    const before = screen.getByTestId("session-slot-s1").querySelector("svg");
    expect(before).toHaveAttribute("data-slot", "0");
    fireEvent.click(chevron("s1"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Session 2" }));
    expect(run().slots).toEqual(["s2", "s1"]);
    const after = screen.getByTestId("session-slot-s1").querySelector("svg");
    expect(after).toHaveAttribute("data-slot", "1");
    // A new element, so its entrance plays again.
    expect(after).not.toBe(before);
    expect(after?.getAttribute("class")).toContain("octo-pop-in");
  });

  it("never resizes a tab as its session enters or leaves the grid; the group's gap moves", () => {
    seed(many(4), ["s1", "s2"]);
    renderTabs();
    const before = box("s3").className;
    const slotBefore = screen.getByTestId("session-slot-s3").className;
    expect(box("s3")).toHaveAttribute("data-group-start", "true");
    fireEvent.click(tab("s3"), { altKey: true });
    expect(run().slots).toEqual(["s1", "s2", "s3"]);
    expect(screen.getByTestId("session-slot-s3").querySelector("svg")).not.toBeNull();
    // Same box, same place for the glyph: only the glyph inside it changed.
    expect(screen.getByTestId("session-slot-s3").className).toBe(slotBefore);
    // Presence (the ground) changes, and the gap now sets the grid's tabs
    // apart after it (#1576); nothing that sizes the tab does.
    expect(box("s3")).not.toHaveAttribute("data-group-start");
    expect(box("s4")).toHaveAttribute("data-group-start", "true");
    const layoutClasses = (c: string) =>
      c.split(/\s+/).filter((x) => x && !/^(bg-octo-card|shadow-|hover:|ml-1\.5$)/.test(x)).sort().join(" ");
    expect(layoutClasses(box("s3").className)).toBe(layoutClasses(before));
  });
});

describe("SessionTabs — several grids (#1576)", () => {
  const tabOrderOnScreen = () =>
    screen.getAllByRole("tab").map((t) => t.getAttribute("data-testid")?.replace("session-tab-", ""));

  it("starts a second grid from a loose session's menu; a click on any tab shows its grid unchanged", () => {
    seed(many(7), ["s1", "s2", "s3"], 0);
    renderTabs();
    // Grid 1 on screen; s4 shown on its own over it.
    fireEvent.click(tab("s4"));
    expect(run().solo).toBe("s4");
    fireEvent.click(chevron("s4"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Start a new grid" }));
    expect(run().slots).toEqual(["s4"]);
    expect(run().parked?.[0].slots).toEqual(["s1", "s2", "s3"]);
    // ⌘D's way in: the pairing pick goes in the grid on screen.
    act(() => useTerminalsStore.getState().openBeside(WS, "s5"));
    act(() => useTerminalsStore.getState().openBeside(WS, "s6"));
    expect(run().slots).toEqual(["s4", "s5", "s6"]);

    fireEvent.click(tab("s2"));
    expect(run().slots).toEqual(["s1", "s2", "s3"]);
    expect(useTerminalsStore.getState().getActiveId(WS)).toBe("s2");
    fireEvent.click(tab("s6"));
    expect(run().slots).toEqual(["s4", "s5", "s6"]);
    expect(useTerminalsStore.getState().getActiveId(WS)).toBe("s6");
    expect(run().parked?.map((g) => g.slots)).toEqual([["s1", "s2", "s3"]]);
  });

  it("keeps each grid's tabs together, with its slot glyph, and a gap before the next group", () => {
    seed(many(5), ["s3", "s1"], 0);
    act(() => useTerminalLayoutStore.getState().setSplit(WS, "side"));
    act(() => useTerminalsStore.getState().startGrid(WS, "s4"));
    renderTabs();
    // Grid 1 (s3, s1) in its reading order, then s2 loose, then grid 2, then s5.
    expect(tabOrderOnScreen()).toEqual(["s3", "s1", "s2", "s4", "s5"]);
    expect(["s3", "s1", "s2", "s4", "s5"].map((id) => box(id).getAttribute("data-group-start"))).toEqual([
      null,
      null,
      "true",
      "true",
      "true",
    ]);
    expect(box("s2").className).toContain("ml-1.5");
    // A grid not on screen keeps its glyph, and its tab says where it sits.
    expect(screen.getByTestId("session-slot-s1").getAttribute("data-slot")).toBe("right");
    expect(screen.getByTestId("session-slot-s1").querySelector("svg")).toHaveAttribute("data-slot", "1");
    expect(tab("s1").getAttribute("aria-label")).toContain("right pane of another grid");
    // ⌘⌥N follows the tabs: s1 is the second.
    expect(tab("s1").getAttribute("aria-label")).toContain("⌘⌥2");
    // A session already in a grid has no Start a new grid.
    fireEvent.click(chevron("s1"));
    expect(screen.queryByRole("menuitem", { name: "Start a new grid" })).toBeNull();
  });
});

describe("SessionTabs — the session menu", () => {
  it("shows the chevron on the focused tab always, on another under the pointer or focus", () => {
    seed([{ id: "a", label: "a" }, { id: "b", label: "b" }]);
    renderTabs();
    expect(chevron("a").className).toContain("opacity-100");
    expect(chevron("a")).toHaveAttribute("data-shown", "always");
    // Hidden, it keeps its slot and fades in by opacity alone under the
    // pointer or with the keyboard in the tab (no fade under reduced motion).
    expect(chevron("b").className).toContain("opacity-0");
    expect(chevron("b").className).toMatch(/(^| )w-4( |$)/);
    expect(chevron("b").className).toMatch(/(^| )mr-1( |$)/);
    for (const how of ["group-hover/tab", "group-focus-within/tab"]) {
      expect(chevron("b").className).toContain(`${how}:opacity-100`);
    }
    expect(chevron("b").className).toContain("transition-[opacity,color,background-color]");
    expect(chevron("b").className).toContain("motion-reduce:transition-none");
    expect(chevron("b")).not.toHaveAttribute("data-shown");
    // Inside the tab's box, so the chevron is part of the tab and its ground.
    expect(box("b").contains(chevron("b"))).toBe(true);
    expect(box("b").className).toContain("group/tab");
    // A pointer's way into the menu: titled, but no tab stop (a tablist holds
    // tabs); the keyboard opens the same menu from the tab.
    expect(chevron("b")).toHaveAttribute("title", "Session actions · right-click or ⇧F10");
    expect(chevron("b")).toHaveAttribute("aria-hidden", "true");
    expect(chevron("b").tabIndex).toBe(-1);
    expect(tab("b")).toHaveAttribute("aria-haspopup", "menu");
    expect(tab("b")).toHaveAttribute("aria-keyshortcuts", "Shift+F10");
    // Released tours that pointed at Open beside land on the focused tab's.
    expect(chevron("a")).toHaveAttribute("data-tour", "run-open-beside");
    expect(chevron("b")).not.toHaveAttribute("data-tour");
  });

  it("never moves a tab on hover or focus: no width, padding or margin class toggles", () => {
    seed([{ id: "a", label: "zsh" }, { id: "b", label: "claude" }, { id: "c", label: "tests" }], ["a"]);
    renderTabs();
    // Every class anywhere in a tab (its box, the tab, the chevron, the dot,
    // the underline) that only applies under the pointer or with focus.
    const STATE = /^(hover|focus|focus-visible|focus-within|group-hover\/tab|group-focus-within\/tab|has-\[[^\]]*\]):/;
    // Utilities that change a box's size or place.
    const LAYOUT = /^-?(w|min-w|max-w|h|min-h|max-h|size|p|px|py|pl|pr|pt|pb|m|mx|my|ml|mr|mt|mb|gap|gap-x|inset|left|right|top|bottom|translate-x|translate-y|scale|basis|grow|shrink|flex|hidden|block|inline|contents)(-|$)/;
    for (const id of ["a", "b", "c"]) {
      const classes = [box(id), ...Array.from(box(id).querySelectorAll<HTMLElement>("*"))].flatMap((el) =>
        (el.getAttribute("class") ?? "").split(/\s+/).filter(Boolean),
      );
      const stateful = classes.filter((c) => STATE.test(c)).map((c) => c.replace(/^(?:[^:]*:)+/, ""));
      expect(stateful.filter((u) => LAYOUT.test(u)), `tab ${id}`).toEqual([]);
    }
    // The chevron's slot is there before anything reveals it: the same width
    // and margin on the hidden chevron as on the focused tab's shown one.
    const sizeOf = (el: HTMLElement) =>
      el.className.split(/\s+/).filter((c) => !c.includes(":") && LAYOUT.test(c)).sort().join(" ");
    expect(sizeOf(chevron("b"))).toBe(sizeOf(chevron("a")));
    expect(tab("b").className).toBe(tab("c").className);
  });

  it("opens from the chevron, toggles, and gives the keyboard back to the tab", () => {
    seed([{ id: "a", label: "zsh" }, { id: "b", label: "claude" }]);
    renderTabs();
    fireEvent.click(chevron("b"));
    const menu = screen.getByRole("menu", { name: "Session actions" });
    expect(menu.className).toContain("octo-menu-enter");
    expect(screen.getByTestId("session-menu")).toHaveTextContent("claude");
    // Open, its chevron stays in sight.
    expect(chevron("b").className).toContain("opacity-100");
    expect(chevron("b")).toHaveAttribute("data-shown", "always");
    // Opening is not choosing: the pane keeps its session.
    expect(run().slots).toEqual(["a"]);
    // One real press on the open menu's chevron: closed on mousedown, and the
    // click that follows does not open it again.
    fireEvent.mouseDown(chevron("b"));
    fireEvent.click(chevron("b"), { detail: 1 });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(tab("b"));

    fireEvent.mouseDown(chevron("b"));
    fireEvent.click(chevron("b"), { detail: 1 });
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(tab("b"));
  });

  it("opens from a right-click at the pointer, and from ⇧F10 or the context-menu key", () => {
    seed([{ id: "a", label: "a" }, { id: "b", label: "b" }]);
    renderTabs();
    fireEvent.contextMenu(box("b"), { clientX: 40, clientY: 50 });
    const menu = screen.getByRole("menu", { name: "Session actions" });
    expect(menu.style.left).toBe("40px");
    expect(menu.style.top).toBe("50px");
    // The first row takes the focus; ↓ walks the rows.
    expect(document.activeElement).toBe(screen.getAllByRole("menuitem")[0]);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.activeElement).toBe(tab("b"));

    fireEvent.keyDown(tab("a"), { key: "F10", shiftKey: true });
    expect(screen.getByTestId("session-menu")).toHaveTextContent("a");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.activeElement).toBe(tab("a"));

    fireEvent.keyDown(tab("b"), { key: "ContextMenu" });
    expect(screen.getByTestId("session-menu")).toHaveTextContent("b");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("opens from a right-click on an icon tab, which has no chevron", () => {
    iconTrack(3);
    seed(many(3));
    renderTabs();
    expect(screen.queryByTestId("session-chevron-s2")).toBeNull();
    fireEvent.contextMenu(box("s2"), { clientX: 10, clientY: 10 });
    expect(screen.getByTestId("session-menu")).toHaveTextContent("Session 2");
  });

  it("offers an off-screen session Rename, Open beside and Close, and opens it beside", () => {
    seed([{ id: "a", label: "a" }, { id: "b", label: "b" }, { id: "c", label: "c" }], ["a"]);
    renderTabs();
    fireEvent.click(chevron("b"));
    expect(menuRows()).toEqual(["Renamedouble-click", "Open beside⌥-click", "Close sessionmiddle-click"]);
    expect(screen.getByRole("menu")).not.toHaveTextContent(/Swap with|Leave the view/);
    fireEvent.click(screen.getByRole("menuitem", { name: /Open beside/ }));
    expect(run().slots).toEqual(["a", "b"]);
    expect(useTerminalsStore.getState().getActiveId(WS)).toBe("b");
  });

  it("offers a lone pane's session Open beside…, which asks for the session to pair", () => {
    seed([{ id: "a", label: "a" }, { id: "b", label: "b" }], ["a"]);
    const onOpenBeside = vi.fn();
    renderTabs({ onOpenBeside });
    fireEvent.click(chevron("a"));
    expect(menuRows()).toEqual(["Renamedouble-click", "Open beside…⌘D", "Close sessionmiddle-click"]);
    expect(screen.getByRole("menuitem", { name: /Open beside…/ })).toHaveAttribute(
      "title",
      "Choose a session to sit beside this one · ⌘D",
    );
    fireEvent.click(screen.getByRole("menuitem", { name: /Open beside…/ }));
    expect(onOpenBeside).toHaveBeenCalledTimes(1);
  });

  it("offers Swap with… and Leave the view for a session in a split view", () => {
    seed([{ id: "a", label: "zsh" }, { id: "b", label: "claude" }, { id: "c", label: "dev" }], ["a", "b"], 0);
    renderTabs();
    fireEvent.click(chevron("a"));
    expect(screen.getByRole("menu")).toHaveTextContent("Swap with…");
    expect(screen.getByRole("menuitem", { name: /Leave the view/ })).toHaveTextContent("keeps running");
    // Swapping keeps the focus with its session, and the keyboard on its tab.
    fireEvent.click(screen.getByRole("menuitem", { name: "claude" }));
    expect(run().slots).toEqual(["b", "a"]);
    expect(run().focused).toBe(1);
    expect(useTerminalsStore.getState().getActiveId(WS)).toBe("a");
    expect(document.activeElement).toBe(tab("a"));

    fireEvent.click(chevron("a"));
    fireEvent.click(screen.getByRole("menuitem", { name: /Leave the view/ }));
    expect(run().slots).toEqual(["b"]);
    // Nothing closed.
    expect(useTerminalsStore.getState().getTerminals(WS)).toHaveLength(3);
    expect(mockIpc.deleteTerminal).not.toHaveBeenCalled();
  });

  it("with no room left, a session off the grid offers Show in pane…, and no pane offers to be replaced blind", () => {
    seed(many(5), ["s1", "s2", "s3", "s4"], 0);
    const onOpenBeside = vi.fn();
    renderTabs({ onOpenBeside });
    fireEvent.contextMenu(box("s3"), { clientX: 1, clientY: 1 });
    expect(screen.queryByRole("menuitem", { name: /Open beside|Replace in this pane|Show in pane/ })).toBeNull();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

    fireEvent.contextMenu(box("s5"), { clientX: 1, clientY: 1 });
    expect(menuRows()).toEqual([
      "Renamedouble-click",
      "Show in pane…⌥-click",
      "Start a new grid",
      "Close sessionmiddle-click",
    ]);
    fireEvent.click(screen.getByRole("menuitem", { name: /Show in pane…/ }));
    expect(screen.getByRole("menu", { name: "Show in pane" })).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("pane-picker-slot-3"));
    expect(run().slots).toEqual(["s1", "s2", "s3", "s5"]);
    expect(run().focused).toBe(3);
    expect(onOpenBeside).not.toHaveBeenCalled();
  });

  it("offers Show in pane… beside Open beside while the grid has room, and puts the pick in that pane", () => {
    seed(many(3), ["s1", "s2"], 0);
    renderTabs();
    fireEvent.click(chevron("s3"));
    expect(menuRows()).toEqual([
      "Renamedouble-click",
      "Open beside⌥-click",
      "Show in pane…",
      "Start a new grid",
      "Close sessionmiddle-click",
    ]);
    fireEvent.click(screen.getByRole("menuitem", { name: /Show in pane…/ }));
    expect(within(screen.getByRole("menu", { name: "Show in pane" })).getAllByRole("menuitem").map((r) => r.textContent)).toEqual([
      "Session 1left",
      "Session 2right",
      "Start a new grid",
    ]);
    fireEvent.click(screen.getByTestId("pane-picker-slot-0"));
    expect(run().slots).toEqual(["s3", "s2"]);
  });

  it("from solo, places the session shown on its own and ends the solo view", () => {
    seed(many(5), ["s1", "s2", "s3", "s4"], 0);
    renderTabs();
    fireEvent.click(tab("s5"));
    expect(run().solo).toBe("s5");
    fireEvent.click(chevron("s5"));
    fireEvent.click(screen.getByRole("menuitem", { name: /Show in pane…/ }));
    fireEvent.click(screen.getByTestId("pane-picker-slot-2"));
    expect(run().solo).toBeUndefined();
    expect(run().slots).toEqual(["s1", "s2", "s5", "s4"]);
    expect(useTerminalsStore.getState().getActiveId(WS)).toBe("s5");
  });

  it("offers no Open beside when it could do nothing", () => {
    seed(many(4), ["s1", "s2", "s3", "s4"]);
    renderTabs();
    fireEvent.click(chevron("s1"));
    expect(screen.queryByRole("menuitem", { name: /Open beside|Replace in this pane/ })).toBeNull();
    // No layout choices in a session's menu: they belong to the view.
    expect(screen.queryByRole("menuitemradio")).toBeNull();
  });

  it("goes when its session closes elsewhere", () => {
    seed([{ id: "a", label: "a" }, { id: "b", label: "b" }]);
    renderTabs();
    fireEvent.click(chevron("b"));
    act(() =>
      useTerminalsStore.setState((s) => ({
        terminalsByWs: { ...s.terminalsByWs, [WS]: s.terminalsByWs[WS].filter((t) => t.id !== "b") },
      })),
    );
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

describe("SessionTabs — closing", () => {
  it("closes an idle session at once from its menu, by name, quiet until pointed at", async () => {
    seed([{ id: "a", label: "a" }, { id: "b", label: "b" }], ["a", "b"], 0);
    renderTabs();
    fireEvent.click(chevron("b"));
    // No ellipsis: nothing follows the click.
    const close = screen.getByRole("menuitem", { name: /^Close session(?!…)/ });
    expect(close).toHaveAttribute("title", "Ends the session; it can't be reopened");
    expect(close.className).toContain("text-octo-sage");
    expect(close.className).toContain("hover:text-octo-rouge");
    expect(close.className).toContain("focus-visible:text-octo-rouge");
    await act(async () => {
      fireEvent.click(close);
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mockIpc.deleteTerminal).toHaveBeenCalledWith("b");
    expect(useTerminalsStore.getState().getTerminals(WS).map((t) => t.id)).toEqual(["a"]);
    expect(run().slots).toEqual(["a"]);
  });

  it("asks before closing a session that is busy, and keeps it unless told to close", async () => {
    seed([{ id: "a", label: "a" }, { id: "b", label: "Label b", busy: true, command: "claude", role: "agent" }]);
    renderTabs();
    const openMenu = () => fireEvent.click(chevron("b"));

    openMenu();
    // The ellipsis promises the question that follows.
    const row = screen.getByRole("menuitem", { name: /Close session…/ });
    expect(row).toHaveAttribute("title", "Something is running in it: you are asked before it ends");
    fireEvent.click(row);
    const dialog = screen.getByRole("dialog", { name: "Confirm closing the session" });
    expect(dialog).toHaveTextContent("Close this session while it works?");
    expect(dialog).toHaveTextContent("claude is still running in Label b.");
    expect(mockIpc.deleteTerminal).not.toHaveBeenCalled();
    const keep = screen.getByRole("button", { name: "Keep the session" });
    expect(document.activeElement).toBe(keep);
    fireEvent.click(keep);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mockIpc.deleteTerminal).not.toHaveBeenCalled();

    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: /Close session…/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Close the session" }));
    });
    expect(mockIpc.deleteTerminal).toHaveBeenCalledWith("b");
    expect(useTerminalsStore.getState().getTerminals(WS).map((t) => t.id)).toEqual(["a"]);
  });

  it("asks before closing a session that waits on the user, on screen or off", () => {
    seed([{ id: "a", label: "Label a", role: "agent", command: "claude" }, { id: "b", label: "Label b" }]);
    act(() => useAttentionStore.getState().setShownWaiting("a", "permission"));
    renderTabs();
    fireEvent.click(chevron("a"));
    const item = screen.getByRole("menuitem", { name: /Close session…/ });
    expect(item).toHaveAttribute("title", "Claude Code is waiting on you in it: you are asked before it ends");
    fireEvent.click(item);
    expect(screen.getByRole("dialog")).toHaveTextContent("Close this session while it waits on you?");
    fireEvent.click(screen.getByRole("button", { name: "Keep the session" }));

    act(() => useAttentionStore.getState().ping(WS, "terminal", "b", "input"));
    fireEvent.contextMenu(box("b"), { clientX: 1, clientY: 1 });
    fireEvent.click(screen.getByRole("menuitem", { name: /Close session…/ }));
    expect(screen.getByRole("dialog")).toHaveTextContent("Claude Code is waiting on your input in Label b.");
    expect(mockIpc.deleteTerminal).not.toHaveBeenCalled();
  });

  it("closes with a middle-click on the button's release, with or without auxclick, asking first where Close does", async () => {
    seed([
      { id: "a", label: "a" },
      { id: "b", label: "b" },
      { id: "c", label: "c", busy: true, command: "npm run dev", role: "dev" },
      { id: "d", label: "d" },
    ]);
    renderTabs();
    // The middle button's press doesn't start the browser's autoscroll.
    expect(mouse(box("b"), "mousedown", 1).defaultPrevented).toBe(true);
    // WebKit before Safari 18.2 sends no auxclick: the release closes it.
    await act(async () => {
      mouse(box("b"), "mouseup", 1);
    });
    expect(mockIpc.deleteTerminal).toHaveBeenCalledWith("b");
    expect(screen.queryByTestId("session-tab-b")).toBeNull();

    // A newer engine also sends auxclick: still one close, no second one.
    await act(async () => buttonClick(box("d"), 1, true));
    expect(mockIpc.deleteTerminal).toHaveBeenCalledTimes(2);
    expect(mockIpc.deleteTerminal).toHaveBeenLastCalledWith("d");

    buttonClick(box("c"), 1, true);
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.getByRole("dialog")).toHaveTextContent("Close this session while it works?");
    expect(mockIpc.deleteTerminal).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "Keep the session" }));

    // Another button closes nothing; nor does a release that didn't start as
    // a press on the tab, or a press dragged off it first.
    buttonClick(box("a"), 2, true);
    mouse(box("a"), "mouseup", 1);
    mouse(box("a"), "mousedown", 1);
    fireEvent.mouseLeave(box("a"));
    mouse(box("a"), "mouseup", 1);
    expect(mockIpc.deleteTerminal).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("SessionTabs — rename in place", () => {
  it("renames on double-click: Enter commits, Escape abandons, an empty name is rejected", () => {
    seed([{ id: "a", label: "Label a" }, { id: "b", label: "Label b" }]);
    renderTabs();
    fireEvent.doubleClick(tab("a"));
    const input = () => screen.getByRole("textbox", { name: "Session name" });
    expect(input()).toHaveValue("Label a");
    expect(document.activeElement).toBe(input());
    // Inside the tab's box, in the name's mono.
    expect(box("a").contains(input())).toBe(true);
    expect(input().className).toContain("font-mono");
    fireEvent.change(input(), { target: { value: "  API server  " } });
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(mockIpc.renameTerminal).toHaveBeenCalledWith("a", "API server");
    expect(screen.getByTestId("session-name-a")).toHaveTextContent("API server");
    // The keyboard gets the tab back.
    expect(document.activeElement).toBe(tab("a"));

    fireEvent.doubleClick(tab("a"));
    fireEvent.change(input(), { target: { value: "thrown away" } });
    fireEvent.keyDown(input(), { key: "Escape" });
    expect(screen.getByTestId("session-name-a")).toHaveTextContent("API server");
    expect(document.activeElement).toBe(tab("a"));

    fireEvent.doubleClick(tab("a"));
    fireEvent.change(input(), { target: { value: "   " } });
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(screen.getByTestId("session-name-a")).toHaveTextContent("API server");
    expect(mockIpc.renameTerminal).toHaveBeenCalledTimes(1);
  });

  it("keeps the strip's keys out of the name being typed", () => {
    seed([{ id: "a", label: "a" }, { id: "b", label: "b" }]);
    renderTabs();
    fireEvent.doubleClick(tab("b"));
    const input = screen.getByRole("textbox", { name: "Session name" });
    fireEvent.keyDown(input, { key: "ArrowLeft" });
    fireEvent.keyDown(input, { key: "Home" });
    expect(document.activeElement).toBe(input);
  });

  it("commits when the input loses focus, but not to the pane taking focus as it opens", () => {
    seed([{ id: "a", label: "Label a" }]);
    const now = vi.spyOn(performance, "now").mockReturnValue(1000);
    renderTabs();
    fireEvent.doubleClick(tab("a"));
    const input = () => screen.getByRole("textbox", { name: "Session name" });
    fireEvent.change(input(), { target: { value: "kept" } });
    // 50ms in, the pane hands the keyboard to its terminal: the rename stays.
    now.mockReturnValue(1050);
    fireEvent.blur(input());
    expect(input()).toHaveValue("kept");
    expect(mockIpc.renameTerminal).not.toHaveBeenCalled();
    // Later, the user clicks away: that commits.
    now.mockReturnValue(3000);
    fireEvent.blur(input());
    expect(mockIpc.renameTerminal).toHaveBeenCalledWith("a", "kept");
    expect(screen.getByTestId("session-name-a")).toHaveTextContent("kept");
  });

  it("opens from the menu and with F2", () => {
    seed([{ id: "a", label: "Label a" }, { id: "b", label: "Label b" }]);
    renderTabs();
    fireEvent.click(chevron("b"));
    fireEvent.click(screen.getByRole("menuitem", { name: /Rename/ }));
    expect(screen.getByRole("textbox", { name: "Session name" })).toHaveValue("Label b");
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Session name" }), { key: "Escape" });
    expect(document.activeElement).toBe(tab("b"));
    fireEvent.keyDown(tab("a"), { key: "F2" });
    expect(screen.getByRole("textbox", { name: "Session name" })).toHaveValue("Label a");
  });

  it("renames an icon tab in place too, at a name's width", () => {
    iconTrack(3);
    seed(many(3));
    renderTabs();
    fireEvent.keyDown(tab("s2"), { key: "F2" });
    expect(screen.getByRole("textbox", { name: "Session name" })).toHaveValue("Session 2");
  });
});

describe("SessionTabs — the instant label (icon tabs)", () => {
  it("is for icon tabs only: a named tab has its name on screen and a title", () => {
    seed([{ id: "a", label: "zsh" }, { id: "b", label: "API server" }]);
    const { unmount } = renderTabs();
    fireEvent.mouseEnter(box("b"));
    expect(screen.queryByTestId("session-label")).toBeNull();
    unmount();

    iconTrack(2);
    seed([{ id: "a", label: "zsh" }, { id: "b", label: "API server", busy: true, command: "npm run dev", role: "dev" }]);
    renderTabs();
    // No native tooltip on an icon tab: the instant label says it at once.
    expect(tab("b")).not.toHaveAttribute("title");
    expect(screen.getByRole("tab", { name: "API server — npm run dev · ⌘⌥2" })).toBe(tab("b"));
  });

  it("opens on hover at once: name, what it is doing, the jump key, and nothing to click", () => {
    iconTrack(2);
    seed([{ id: "a", label: "zsh" }, { id: "b", label: "API server", busy: true, command: "npm run dev", role: "dev" }]);
    renderTabs();
    expect(screen.queryByTestId("session-label")).toBeNull();
    fireEvent.mouseEnter(box("b"));
    const label = screen.getByTestId("session-label");
    expect(label).toHaveTextContent("API server");
    expect(label).toHaveTextContent("npm run dev");
    expect(label).toHaveTextContent("⌘⌥2");
    expect(label).toHaveAttribute("aria-hidden", "true");
    expect(label.querySelector("button, a, input")).toBeNull();
    expect(label.className).toContain("octo-fade-in");
    expect(label.className).toContain("pointer-events-none");
  });

  it("moves to the next tab without closing, and fades out after the pointer leaves", () => {
    vi.useFakeTimers();
    iconTrack(2);
    seed([{ id: "a", label: "first" }, { id: "b", label: "second" }]);
    renderTabs();
    fireEvent.mouseEnter(box("a"));
    fireEvent.mouseLeave(box("a"));
    fireEvent.mouseEnter(box("b"));
    act(() => void vi.advanceTimersByTime(500));
    expect(screen.getByTestId("session-label")).toHaveTextContent("second");

    fireEvent.mouseLeave(box("b"));
    act(() => void vi.advanceTimersByTime(90));
    expect(screen.getByTestId("session-label").className).toContain("octo-fade-out");
    act(() => void vi.advanceTimersByTime(130));
    expect(screen.queryByTestId("session-label")).toBeNull();
  });

  it("goes on a click, and when the panes change or the tabs shift under it", () => {
    vi.useFakeTimers();
    // Room for the gap a grid's tabs take once there is one.
    track(lineWidth(3, false) + GROUP_GAP_PX + 2 * LINE_PAD_PX);
    seed([{ id: "a", label: "first" }, { id: "b", label: "second" }, { id: "c", label: "third" }]);
    renderTabs();
    fireEvent.mouseEnter(box("b"));
    fireEvent.click(tab("b"));
    act(() => void vi.advanceTimersByTime(130));
    expect(screen.queryByTestId("session-label")).toBeNull();

    fireEvent.mouseEnter(box("c"));
    expect(screen.getByTestId("session-label")).toHaveTextContent("third");
    act(() => useTerminalsStore.getState().openBeside(WS, "a"));
    act(() => void vi.advanceTimersByTime(130));
    expect(screen.queryByTestId("session-label")).toBeNull();

    fireEvent.mouseEnter(box("c"));
    act(() =>
      useTerminalsStore.setState((s) => ({
        terminalsByWs: { ...s.terminalsByWs, [WS]: s.terminalsByWs[WS].filter((t) => t.id !== "a") },
      })),
    );
    act(() => void vi.advanceTimersByTime(130));
    expect(screen.queryByTestId("session-label")).toBeNull();
  });

  it("opens on keyboard focus, not on the focus a press gives", () => {
    vi.useFakeTimers();
    iconTrack(2);
    seed([{ id: "a", label: "first" }, { id: "b", label: "second" }]);
    renderTabs();
    fireEvent.pointerDown(tab("a"));
    fireEvent.focus(tab("a"));
    expect(screen.queryByTestId("session-label")).toBeNull();
    fireEvent.click(tab("a"));

    fireEvent.focus(tab("b"));
    expect(screen.getByTestId("session-label")).toHaveTextContent("second");
    fireEvent.mouseEnter(box("b"));
    fireEvent.mouseLeave(box("b"));
    act(() => void vi.advanceTimersByTime(500));
    expect(screen.getByTestId("session-label")).toBeInTheDocument();
    fireEvent.blur(tab("b"));
    act(() => void vi.advanceTimersByTime(500));
    expect(screen.queryByTestId("session-label")).toBeNull();
  });
});

describe("SessionTabs — keyboard", () => {
  it("is one tab stop, on the focused session's tab", () => {
    seed([{ id: "a", label: "a" }, { id: "b", label: "b" }, { id: "c", label: "c" }], ["b"]);
    renderTabs();
    const stops = Array.from(screen.getByTestId("session-line").querySelectorAll<HTMLElement>("[data-line-stop]"));
    expect(stops.filter((el) => el.tabIndex === 0)).toEqual([tab("b")]);
    // Tabs, then +, then the ground toggle and the layout button: the
    // chevrons are not stops.
    expect(stops).toHaveLength(6);
  });

  it("moves focus with the arrow keys without switching session, through every control", () => {
    seed([{ id: "a", label: "a" }, { id: "b", label: "b" }]);
    renderTabs();
    tab("a").focus();
    fireEvent.keyDown(tab("a"), { key: "ArrowRight" });
    expect(document.activeElement).toBe(tab("b"));
    expect(useTerminalsStore.getState().getActiveId(WS)).toBe("a");
    fireEvent.keyDown(tab("b"), { key: "End" });
    expect(document.activeElement).toBe(screen.getByTestId("session-layout"));
    fireEvent.keyDown(screen.getByTestId("session-layout"), { key: "ArrowLeft" });
    expect(document.activeElement).toBe(screen.getByTestId("session-ground"));
    fireEvent.keyDown(screen.getByTestId("session-ground"), { key: "ArrowLeft" });
    expect(document.activeElement).toBe(screen.getByTestId("session-new"));
    fireEvent.keyDown(screen.getByTestId("session-new"), { key: "Home" });
    expect(document.activeElement).toBe(tab("a"));
    fireEvent.keyDown(tab("a"), { key: "ArrowLeft" });
    expect(document.activeElement).toBe(tab("a"));
  });

  it("Enter shows the session, ⌥Enter opens it beside", () => {
    seed([{ id: "a", label: "a" }, { id: "b", label: "b" }, { id: "c", label: "c" }]);
    renderTabs();
    fireEvent.keyDown(tab("b"), { key: "Enter" });
    expect(run().slots).toEqual(["b"]);
    fireEvent.keyDown(tab("c"), { key: "Enter", altKey: true });
    expect(run().slots).toEqual(["b", "c"]);
  });

  it("draws the one focus ring around the whole tab, chevron included", () => {
    seed([{ id: "a", label: "a" }]);
    renderTabs();
    expect(box("a").className).toContain("octo-session-tab");
    expect(tab("a").className).toContain("focus-visible:outline-none");
  });
});

describe("SessionTabs — the layout button", () => {
  const open = () => fireEvent.click(screen.getByTestId("session-layout"));
  const item = (name: RegExp | string) => screen.getByRole("menuitemradio", { name });

  it("shows the layout on screen and lists the five, the current one checked", () => {
    seed(many(5), ["s1", "s2"]);
    act(() => useTerminalLayoutStore.getState().setSplit(WS, "side"));
    renderTabs();
    const button = screen.getByTestId("session-layout");
    expect(button).toHaveAttribute("title", "Layout · 2 panes");
    expect(button).toHaveAttribute("aria-haspopup", "menu");
    expect(button.querySelector("svg")).toHaveAttribute("data-layout", "two-side");

    open();
    const menu = screen.getByRole("menu", { name: "Layout" });
    expect(menu.className).toContain("octo-menu-enter");
    expect(screen.getAllByRole("menuitemradio").map((r) => r.textContent)).toEqual([
      "One pane",
      "Two, side by side⌘D",
      "Two, stacked",
      "Three",
      "Four",
    ]);
    expect(item(/Two, side by side/)).toHaveAttribute("aria-checked", "true");
    expect(screen.getAllByRole("menuitemradio").filter((r) => r.getAttribute("aria-checked") === "true")).toHaveLength(1);
  });

  it("a larger layout fills the new panes with the next sessions not on screen, in order", () => {
    seed(many(6), ["s3"]);
    renderTabs();
    open();
    fireEvent.click(item("Three"));
    expect(run().slots).toEqual(["s3", "s1", "s2"]);
    // Focus stays with the session that had it.
    expect(useTerminalsStore.getState().getActiveId(WS)).toBe("s3");
    expect(screen.queryByRole("menu")).toBeNull();

    open();
    fireEvent.click(item("Four"));
    expect(run().slots).toEqual(["s3", "s1", "s2", "s4"]);
  });

  it("a smaller layout takes the trailing panes off screen and closes no session", () => {
    seed(many(4), ["s1", "s2", "s3", "s4"], 0);
    renderTabs();
    open();
    fireEvent.click(item(/Two, side by side/));
    expect(run().slots).toEqual(["s1", "s2"]);
    open();
    fireEvent.click(item("One pane"));
    expect(run().slots).toEqual(["s1"]);
    expect(useTerminalsStore.getState().getTerminals(WS).map((t) => t.id)).toEqual(["s1", "s2", "s3", "s4"]);
    expect(mockIpc.deleteTerminal).not.toHaveBeenCalled();
  });

  it("spares the focused session when it sits in a trailing pane", () => {
    seed(many(4), ["s1", "s2", "s3", "s4"], 3);
    renderTabs();
    open();
    fireEvent.click(item("One pane"));
    expect(run().slots).toEqual(["s4"]);
    expect(useTerminalsStore.getState().getActiveId(WS)).toBe("s4");
  });

  it("the two-pane items set the orientation; Automatic gives the width rule back", () => {
    seed(many(3), ["s1"]);
    renderTabs();
    // One pane: no orientation to make automatic.
    open();
    expect(screen.queryByRole("menuitemcheckbox")).toBeNull();
    fireEvent.click(item("Two, stacked"));
    expect(run().slots).toEqual(["s1", "s2"]);
    expect(run().orientation).toBe("stacked");

    open();
    const auto = screen.getByRole("menuitemcheckbox", { name: "Automatic orientation" });
    expect(auto).toHaveAttribute("aria-checked", "false");
    expect(auto).toHaveAttribute("title", "Side by side while every pane keeps 72 columns, stacked below that");
    fireEvent.click(auto);
    expect(run().orientation).toBe("auto");

    open();
    fireEvent.click(item(/Two, side by side/));
    expect(run().orientation).toBe("side");
  });

  it("leaves the orientation automatic until the user picks one", () => {
    seed(many(4), ["s1"]);
    renderTabs();
    open();
    fireEvent.click(item("Three"));
    expect(run().orientation).toBe("auto");
    open();
    expect(screen.getByRole("menuitemcheckbox", { name: "Automatic orientation" })).toHaveAttribute("aria-checked", "true");
  });

  it("offers only the layouts the sessions can fill: one each, and one empty seat", () => {
    seed(many(2), ["s1"]);
    renderTabs();
    open();
    expect(item("Three")).toBeEnabled();
    expect(item("Four")).toBeDisabled();
    expect(item("Four")).toHaveAttribute("title", "Open another session to fill this layout");
    fireEvent.click(item("Three"));
    // Both sessions, and the seat that invites a third.
    expect(run().slots).toEqual(["s1", "s2", null]);
  });

  it("toggles: a click on the button while its menu is open closes it, and does not reopen it", () => {
    seed(many(4), ["s1"]);
    renderTabs();
    const button = screen.getByTestId("session-layout");
    expect(button).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(button);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    expect(button).toHaveAttribute("aria-expanded", "true");
    // A real press: the menu's outside-press closes it on mousedown, and the
    // click that completes the same press must not open it again.
    // A pointer click carries its click count in `detail`.
    fireEvent.mouseDown(button);
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(button, { detail: 1 });
    expect(screen.queryByRole("menu")).toBeNull();
    // The next press opens it as usual.
    fireEvent.mouseDown(button);
    fireEvent.click(button, { detail: 1 });
    expect(screen.getByRole("menu")).toBeInTheDocument();
  });

  it("opens from the keyboard after a press that closed the menu was dragged off the button", () => {
    seed(many(4), ["s1"]);
    renderTabs();
    const button = screen.getByTestId("session-layout");
    fireEvent.click(button);
    // The press closes the menu on mousedown, then is released elsewhere:
    // the button never gets its click.
    fireEvent.mouseDown(button);
    expect(screen.queryByRole("menu")).toBeNull();
    // Enter or Space on the button: a click with no click count.
    fireEvent.click(button, { detail: 0 });
    expect(screen.getByRole("menu")).toBeInTheDocument();
  });

  it("gives focus back to the button when Escape or a pick closes the menu", () => {
    seed(many(4), ["s1"]);
    renderTabs();
    const button = screen.getByTestId("session-layout");
    fireEvent.click(button);
    expect(document.activeElement).not.toBe(button);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(button);

    fireEvent.click(button);
    fireEvent.click(item("Three"));
    expect(run().slots).toHaveLength(3);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it("reaches every row from the keyboard", () => {
    seed(many(4), ["s1"]);
    renderTabs();
    open();
    expect(document.activeElement).toBe(item("One pane"));
    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(document.activeElement).toBe(item(/Two, side by side/));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

describe("SessionTabs — more sessions than tabs", () => {
  it("turns the last tab into +N past eight sessions, and it opens the switcher", () => {
    seed(many(11));
    const onOpenSwitcher = vi.fn();
    renderTabs({ onOpenSwitcher });
    expect(screen.getAllByRole("tab")).toHaveLength(MAX_CELLS - 1);
    const more = screen.getByTestId("session-more");
    expect(more).toHaveTextContent("+4");
    expect(more).toHaveAttribute("title", "4 more sessions · ⌘⌥K");
    expect(more).toHaveAccessibleName("4 more sessions");
    fireEvent.click(more);
    expect(onOpenSwitcher).toHaveBeenCalledTimes(1);
  });

  it("shows exactly eight tabs for eight sessions", () => {
    seed(many(8));
    renderTabs();
    expect(screen.getAllByRole("tab")).toHaveLength(8);
    expect(screen.queryByTestId("session-more")).toBeNull();
  });

  it("keeps the focused session's tab when it sits past the tabs", () => {
    seed(many(11), ["s10"]);
    renderTabs();
    const ids = screen.getAllByRole("tab").map((c) => c.dataset.testid);
    expect(ids).toEqual(["s1", "s2", "s3", "s4", "s5", "s6", "s10"].map((id) => `session-tab-${id}`));
    expect(underline("s10").className).toContain("bg-octo-brass");
    // No jump key past nine: the name and the title leave it out.
    expect(tab("s10")).toHaveAttribute("aria-label", "Session 10 — shell at the prompt");
    expect(tab("s10")).toHaveAttribute("title", "Session 10 · shell at the prompt");
    expect(screen.getByTestId("session-more")).toHaveTextContent("+4");
  });

  it("carries a hidden session's ring on the +N tab", () => {
    seed(many(11));
    act(() => useAttentionStore.getState().ping(WS, "terminal", "s9", "permission"));
    renderTabs();
    expect(screen.getByTestId("session-more-bell").className).toContain("bg-octo-brass");
    expect(screen.getByTestId("session-more-bell")).toHaveAttribute("data-tour", "run-session-waiting");
    expect(screen.getByTestId("session-more")).toHaveAccessibleName("4 more sessions — a session needs you");
  });
});

describe("SessionTabs — a narrow card", () => {
  it("folds the tabs into one button that opens the switcher; focused tab, + and layout stay", () => {
    track(220);
    seed(many(6), ["s3"]);
    const onOpenSwitcher = vi.fn();
    renderTabs({ onOpenSwitcher });
    expect(screen.getByTestId("session-line").dataset.folded).toBe("true");
    expect(screen.getAllByRole("tab")).toEqual([tab("s3")]);
    const all = screen.getByTestId("session-more");
    expect(all).toHaveTextContent("6 sessions");
    expect(all).toHaveAttribute("title", "All 6 sessions · ⌘⌥K");
    // The button comes first: the tabs folded from the left.
    expect(screen.getByTestId("session-line").firstElementChild).toBe(all);
    expect(screen.getByTestId("session-new")).toBeInTheDocument();
    expect(screen.getByTestId("session-layout")).toBeInTheDocument();
    fireEvent.click(all);
    expect(onOpenSwitcher).toHaveBeenCalledTimes(1);
  });

  it("keeps every tab while the icons fit", () => {
    iconTrack(6);
    seed(many(6));
    renderTabs();
    expect(screen.getByTestId("session-line").dataset.folded).toBe("false");
    expect(screen.getAllByRole("tab")).toHaveLength(6);
    expect(screen.queryByTestId("session-more")).toBeNull();
  });

  it("carries a folded session's ring on the button", () => {
    track(200);
    seed(many(6));
    act(() => useAttentionStore.getState().ping(WS, "terminal", "s4"));
    renderTabs();
    expect(screen.getByTestId("session-more-bell")).toBeInTheDocument();
  });

  it("folds on a ladder: names, the focused name, icons, the fold, the list, the list alone", () => {
    const three = ["zsh", "claude", "dev"];
    const icons = { cells: "all", counter: "none" };
    // Unmeasured (jsdom, a hidden canvas): nothing is decided, names stay.
    expect(planLine(0, 6, false)).toEqual(icons);
    expect(planLine(0, 3, false, three, 0)).toEqual({ ...icons, named: "all" });
    // Every tab named while every named tab fits…
    expect(planLine(namedLineWidth(three), 3, false, three, 1)).toEqual({ ...icons, named: "all" });
    // …a pixel short, the focused one keeps its name and the rest shed…
    expect(planLine(namedLineWidth(three) - 1, 3, false, three, 1)).toEqual({ ...icons, named: "focused" });
    expect(planLine(namedLineWidth(three, false, 1), 3, false, three, 1)).toEqual({ ...icons, named: "focused" });
    // …then the focused name goes too, and every tab stays as an icon.
    expect(planLine(namedLineWidth(three, false, 1) - 1, 3, false, three, 1)).toEqual(icons);
    // With no focused tab to keep, or one tab, there is no middle rung.
    expect(planLine(namedLineWidth(three) - 1, 3, false, three, -1)).toEqual(icons);
    expect(planLine(namedLineWidth(["zsh"]) - 1, 1, false, ["zsh"], 0)).toEqual(icons);
    // More than four sessions keep their names while they fit (the strip is
    // where a name shows now), and past eight beside the +N.
    const five = ["a", "b", "c", "d", "e"];
    expect(planLine(4000, 5, false, five, 0)).toEqual({ ...icons, named: "all" });
    expect(planLine(4000, 7, true, [...five, "f", "g"], 0)).toEqual({ cells: "all", counter: "more", named: "all" });
    // Then the icons fold.
    expect(planLine(lineWidth(6, false), 6, false)).toEqual(icons);
    expect(planLine(lineWidth(7, true), 7, true)).toEqual({ ...icons, counter: "more" });
    expect(planLine(lineWidth(6, false) - 1, 6, false)).toEqual({ cells: "focused", counter: "sessions" });
    // Narrower: the button is an icon beside the focused tab, + and the view's controls.
    for (const width of [150, LINE_FLOOR_PX - 2 * LINE_PAD_PX]) {
      expect(planLine(width, 6, false)).toEqual({ cells: "focused", counter: "list" });
    }
    // Narrower than those: the list button alone, which never goes.
    for (const width of [LINE_FLOOR_PX - 2 * LINE_PAD_PX - 1, 90, 60, LINE_LAST_PX - 2 * LINE_PAD_PX, 1]) {
      expect(planLine(width, 6, false)).toEqual({ cells: "none", counter: "list" });
    }
    // The floor holds the focused rung exactly: the 28px list button, the
    // 26px tab, the 28px +, ground toggle and layout button, the gaps, and
    // the root's 4px padding each side (room for the focus ring). The last
    // rung's is one 28px button and that padding.
    expect(LINE_FLOOR_PX).toBe(28 + 26 + 28 + 28 + 28 + 2 * 4 + 2 * 4);
    expect(LINE_LAST_PX).toBe(28 + 2 * 4);
  });

  it("measures a named tab with its chevron's slot, shown or not", () => {
    // The chevron's slot: 16px and 4px after it, kept on every named tab.
    expect(CHEVRON_PX).toBe(16 + 4);
    // 8px in, the 13px icon, a 6px gap, the name, a 6px gap, the 6px dot, 4px,
    // then the chevron's slot.
    expect(NAMED_FRAME_PX).toBe(8 + 13 + 6 + 6 + 6 + 4 + CHEVRON_PX);
    expect(namedCellWidth("dev")).toBe(Math.ceil(NAMED_FRAME_PX + 3 * 6.9));
    expect(namedCellWidth("x".repeat(40))).toBe(namedCellWidth("x".repeat(16)));
    // The strip is its tabs and its controls: no room set aside for a chevron
    // that grows, since none does.
    const fixed = lineWidth(0, false); // +, the ground toggle, the layout button
    expect(namedLineWidth(["ab", "cd"])).toBe(namedCellWidth("ab") + namedCellWidth("cd") + 2 * 2 + fixed);
    expect(namedLineWidth(["ab", "cd"], false, 0)).toBe(namedCellWidth("ab") + 26 + 2 * 2 + fixed);
    // The named strip is never narrower than the icon strip it sheds to.
    expect(namedLineWidth(["a"])).toBeGreaterThan(lineWidth(1, false));
    expect(namedLineWidth(["a", "b"], false, 0)).toBeLessThan(namedLineWidth(["a", "b"]));
  });

  it("keeps the focused tab, + and the layout button down to the floor", () => {
    track(LINE_FLOOR_PX);
    seed(many(6), ["s3"]);
    renderTabs();
    expect(screen.getAllByRole("tab")).toEqual([tab("s3")]);
    expect(screen.getByTestId("session-more")).toHaveAccessibleName("All 6 sessions");
    expect(screen.getByTestId("session-new")).toBeInTheDocument();
    expect(screen.getByTestId("session-layout")).toBeInTheDocument();
  });

  it("below the floor, keeps the ⌘⌥K list button as the whole strip, in the tab order", () => {
    track(40);
    seed(many(6), ["s3"]);
    act(() => useAttentionStore.getState().ping(WS, "terminal", "s3", "permission"));
    act(() => useAttentionStore.getState().ping(WS, "terminal", "s5", "permission"));
    const onOpenSwitcher = vi.fn();
    renderTabs({ onOpenSwitcher });
    expect(screen.queryAllByRole("tab")).toEqual([]);
    expect(screen.queryByTestId("session-new")).toBeNull();
    expect(screen.queryByTestId("session-layout")).toBeNull();
    const all = screen.getByTestId("session-more");
    expect(screen.getByTestId("session-line").firstElementChild).toBe(all);
    expect(all).toHaveAttribute("title", "All 6 sessions · ⌘⌥K");
    expect(all).toHaveAttribute("tabindex", "0");
    expect(all.querySelector("svg")).not.toBeNull();
    // A waiting session still has a mark to carry it.
    expect(all).toHaveAccessibleName("All 6 sessions — a session needs you");
    fireEvent.click(all);
    expect(onOpenSwitcher).toHaveBeenCalledTimes(1);
  });

  it("closes the layout menu when its button sheds on the last rung", () => {
    // An observer that reports when told to: the card narrowing under the strip.
    const resized: (() => void)[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: (entries: unknown[]) => void) {
          resized.push(() => cb([]));
        }
        observe() {}
        disconnect() {}
      },
    );
    try {
      const width = track(LINE_FLOOR_PX);
      seed(many(4), ["s1"]);
      renderTabs();
      fireEvent.click(screen.getByTestId("session-layout"));
      expect(screen.getByRole("menu")).toBeInTheDocument();
      width.mockReturnValue(40);
      act(() => resized.forEach((cb) => cb()));
      expect(screen.queryByTestId("session-layout")).toBeNull();
      expect(screen.queryByRole("menu")).toBeNull();
      // Wide again: the button is back, its menu stays closed.
      width.mockReturnValue(LINE_FLOOR_PX);
      act(() => resized.forEach((cb) => cb()));
      expect(screen.getByTestId("session-layout")).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByRole("menu")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("names the icon-only sessions button", () => {
    track(160);
    seed(many(6));
    renderTabs();
    const all = screen.getByTestId("session-more");
    expect(all).toHaveAccessibleName("All 6 sessions");
    expect(all).toHaveAttribute("title", "All 6 sessions · ⌘⌥K");
    expect(all.querySelector("svg")).not.toBeNull();
  });
});

describe("SessionTabs — the terminal ground toggle (#1352, spec §3.11)", () => {
  it("sits at the head's right end, before the layout button, named for what it does", () => {
    seed([{ id: "a", label: "a" }]);
    renderTabs();
    const toggle = screen.getByRole("button", { name: "Terminal ground: switch to the other one" });
    expect(toggle).toBe(screen.getByTestId("session-ground"));
    expect(toggle).toHaveAttribute("title", "Terminal ground: switch to the other one");
    expect(toggle).toHaveAttribute("data-tour", "run-terminal-ground");
    expect(toggle.className).toContain("ml-auto");
    expect(toggle.nextElementSibling).toBe(screen.getByTestId("session-layout"));
  });

  it("switches every terminal to the other ground and back, pressed while it is on", () => {
    seed([{ id: "a", label: "a" }]);
    renderTabs();
    const toggle = screen.getByTestId("session-ground");
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(toggle);
    expect(useTerminalPrefs.getState().ground).toBe("other");
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(toggle);
    expect(useTerminalPrefs.getState().ground).toBe("theme");
  });

  it("shows the ground the terminals are on: a moon on a dark one, a sun on a light one", () => {
    const atelier = { name: "atelier", terminalBg: "#0c0a08", text: "#f4ecdb" };
    const vellum = { name: "vellum", terminalBg: "#f2ece0", text: "#2a201a" };
    useThemeStore.setState({ theme: atelier as never });
    seed([{ id: "a", label: "a" }]);
    renderTabs();
    const icon = () => screen.getByTestId("session-ground").querySelector("svg")!.getAttribute("class");
    expect(icon()).toContain("lucide-moon");
    act(() => useTerminalPrefs.getState().toggleGround());
    expect(icon()).toContain("lucide-sun");
    // Vellum turns the other way round.
    act(() => useThemeStore.setState({ theme: vellum as never }));
    expect(icon()).toContain("lucide-moon");
    act(() => useTerminalPrefs.getState().toggleGround());
    expect(icon()).toContain("lucide-sun");
  });

  it("decides dark or light from the ground in use, atelier's before the theme loads", () => {
    expect(groundIsDark("theme", null)).toBe(true);
    expect(groundIsDark("other", null)).toBe(false);
    expect(groundIsDark("theme", { terminalBg: "#f2ece0", text: "#2a201a" })).toBe(false);
    expect(groundIsDark("other", { terminalBg: "#f2ece0", text: "#2a201a" })).toBe(true);
    expect(groundIsDark("other", { terminalBg: "#0d1117", text: "#c9d1d9" })).toBe(false);
  });

  it("sheds with the layout button on the last rung", () => {
    track(40);
    seed(many(3));
    renderTabs();
    expect(screen.queryByTestId("session-ground")).toBeNull();
  });
});

describe("SessionTabs — drag to reorder", () => {
  /** Lay the tab boxes out as the strip does: 26px apart, from x = 0. */
  const layOut = (order: () => string[]) =>
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const id = (this as HTMLElement).dataset?.testid?.match(/^session-tab-box-(.+)$/)?.[1];
      const at = id ? order().indexOf(id) : -1;
      const left = at < 0 ? 0 : at * 26;
      const width = at < 0 ? 0 : 24;
      return { x: left, y: 0, left, top: 0, right: left + width, bottom: at < 0 ? 0 : 24, width, height: at < 0 ? 0 : 24, toJSON: () => ({}) } as DOMRect;
    });
  const order = () => useTerminalsStore.getState().getTerminals(WS).map((t) => t.id);
  const pointer = { isPrimary: true, button: 0, pointerId: 1 };

  /** Press a tab (or anything in it), travel `dx`, let go. */
  async function drag(id: string, dx: number, from: () => Element = () => tab(id)) {
    const start = box(id).getBoundingClientRect().left + 12;
    fireEvent.pointerDown(from(), { ...pointer, clientX: start, clientY: 12 });
    // dnd-kit activates past 5px, then follows the pointer in steps.
    for (const x of [start + 6, start + dx / 2, start + dx]) {
      await act(async () => {
        fireEvent.pointerMove(document, { ...pointer, clientX: x, clientY: 12 });
      });
    }
    await act(async () => {
      fireEvent.pointerUp(document, { ...pointer, clientX: start + dx, clientY: 12 });
    });
    // dnd-kit swallows the click that ends a drag, then lets clicks through
    // again 50ms later.
    await act(() => new Promise((resolve) => setTimeout(resolve, 60)));
  }

  it("moves a tab dropped on another to its place, saves it, and ⌘⌥N follows", async () => {
    mockIpc.reorderTerminals = vi.fn().mockResolvedValue(undefined);
    iconTrack(3);
    seed([{ id: "a", label: "a" }, { id: "b", label: "b" }, { id: "c", label: "c" }]);
    layOut(order);
    renderTabs();
    expect(tab("c").getAttribute("aria-label")).toContain("⌘⌥3");

    await drag("c", -52);

    expect(order()).toEqual(["c", "a", "b"]);
    expect(mockIpc.reorderTerminals).toHaveBeenCalledWith(WS, ["c", "a", "b"]);
    const tabs = within(screen.getByRole("tablist", { name: "Terminal sessions" })).getAllByRole("tab");
    expect(tabs.map((c) => c.dataset.testid)).toEqual(["session-tab-c", "session-tab-a", "session-tab-b"]);
    expect(tab("c").getAttribute("aria-label")).toContain("⌘⌥1");
    expect(tab("a").getAttribute("aria-label")).toContain("⌘⌥2");
    // Dragging is not choosing: the pane keeps its session.
    expect(run().slots).toEqual(["a"]);
  });

  it("cancels a drag on Escape: the order stays, nothing is saved, the pane keeps its session", async () => {
    mockIpc.reorderTerminals = vi.fn().mockResolvedValue(undefined);
    seed([{ id: "a", label: "a" }, { id: "b", label: "b" }, { id: "c", label: "c" }]);
    layOut(order);
    renderTabs();
    const start = box("c").getBoundingClientRect().left + 12;
    fireEvent.pointerDown(tab("c"), { ...pointer, clientX: start, clientY: 12 });
    for (const x of [start - 6, start - 26, start - 52]) {
      await act(async () => {
        fireEvent.pointerMove(document, { ...pointer, clientX: x, clientY: 12 });
      });
    }
    expect(box("c").dataset.dragging).toBe("true");

    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape", code: "Escape" });
    });
    expect(box("c").dataset.dragging).toBeUndefined();
    await act(async () => {
      fireEvent.pointerUp(document, { ...pointer, clientX: start - 52, clientY: 12 });
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 60)));

    expect(order()).toEqual(["a", "b", "c"]);
    expect(mockIpc.reorderTerminals).not.toHaveBeenCalled();
    expect(run().slots).toEqual(["a"]);
  });

  it("starts no drag on a folded strip, from a chevron, or under a rename's caret", async () => {
    mockIpc.reorderTerminals = vi.fn().mockResolvedValue(undefined);
    seed([{ id: "a", label: "a" }, { id: "b", label: "b" }, { id: "c", label: "c" }]);
    layOut(order);
    const { unmount } = renderTabs();
    // A press on the chevron opens the menu; it never picks the tab up.
    await drag("c", -52, () => chevron("c"));
    expect(order()).toEqual(["a", "b", "c"]);
    // Nor does a press in the name being typed.
    fireEvent.doubleClick(tab("b"));
    await drag("b", 52, () => screen.getByRole("textbox", { name: "Session name" }));
    expect(order()).toEqual(["a", "b", "c"]);
    unmount();

    track(200);
    seed(many(6), ["s3"]);
    renderTabs();
    expect(screen.getByTestId("session-line").dataset.folded).toBe("true");
    const start = box("s3").getBoundingClientRect().left + 12;
    fireEvent.pointerDown(tab("s3"), { ...pointer, clientX: start, clientY: 12 });
    for (const x of [start - 6, start - 26, start - 52]) {
      await act(async () => {
        fireEvent.pointerMove(document, { ...pointer, clientX: x, clientY: 12 });
      });
      expect(box("s3").dataset.dragging).toBeUndefined();
    }
    await act(async () => {
      fireEvent.pointerUp(document, { ...pointer, clientX: start - 52, clientY: 12 });
    });
    expect(mockIpc.reorderTerminals).not.toHaveBeenCalled();
  });

  it("changes nothing for a drop off the tabs, or back on its own tab", async () => {
    mockIpc.reorderTerminals = vi.fn().mockResolvedValue(undefined);
    seed([{ id: "a", label: "a" }, { id: "b", label: "b" }, { id: "c", label: "c" }]);
    layOut(order);
    renderTabs();

    // Far past the last tab: it is over nothing.
    await drag("a", 400);
    expect(order()).toEqual(["a", "b", "c"]);
    // A short trip that ends on the tab it started from.
    await drag("b", 8);
    expect(order()).toEqual(["a", "b", "c"]);

    expect(mockIpc.reorderTerminals).not.toHaveBeenCalled();
    expect(run().slots).toEqual(["a"]);
  });

  it("places a tab dropped on a focused session past the tabs at that session's place", async () => {
    mockIpc.reorderTerminals = vi.fn().mockResolvedValue(undefined);
    seed(many(11), ["s10"]);
    // The tabs as drawn: the first six, then the focused session.
    const drawn = ["s1", "s2", "s3", "s4", "s5", "s6", "s10"];
    layOut(() => drawn);
    renderTabs();

    await drag("s2", 5 * 26);

    // Among every session, not only the tabs: s2 takes s10's place in the
    // full order, so it lands just after s10 and goes into +N.
    const moved = ["s1", "s3", "s4", "s5", "s6", "s7", "s8", "s9", "s10", "s2", "s11"];
    expect(order()).toEqual(moved);
    expect(mockIpc.reorderTerminals).toHaveBeenCalledWith(WS, moved);
    const tabs = screen.getAllByRole("tab").map((c) => c.dataset.testid);
    expect(tabs).toEqual(["s1", "s3", "s4", "s5", "s6", "s7", "s10"].map((id) => `session-tab-${id}`));
    expect(screen.getByTestId("session-more")).toHaveTextContent("+4");
    expect(run().slots).toEqual(["s10"]);
  });

  it("keeps a press that barely moves a click", async () => {
    mockIpc.reorderTerminals = vi.fn().mockResolvedValue(undefined);
    seed([{ id: "a", label: "a" }, { id: "b", label: "b" }]);
    layOut(order);
    renderTabs();
    fireEvent.pointerDown(tab("b"), { ...pointer, clientX: 38, clientY: 12 });
    fireEvent.pointerMove(document, { ...pointer, clientX: 40, clientY: 12 });
    fireEvent.pointerUp(document, { ...pointer, clientX: 40, clientY: 12 });
    fireEvent.click(tab("b"));
    expect(order()).toEqual(["a", "b"]);
    expect(mockIpc.reorderTerminals).not.toHaveBeenCalled();
    expect(run().slots).toEqual(["b"]);
  });
});

describe("visibleSessions", () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `s${i + 1}`);

  it("gives every session a tab up to the capacity", () => {
    expect(visibleSessions(ids(8), "s1")).toEqual({ shown: ids(8), more: 0 });
  });

  it("keeps one place for +N past it", () => {
    expect(visibleSessions(ids(9), "s1")).toEqual({ shown: ids(7), more: 2 });
  });

  it("swaps the last tab for the focused session when it is beyond them", () => {
    expect(visibleSessions(ids(12), "s11")).toEqual({ shown: [...ids(6), "s11"], more: 5 });
    expect(visibleSessions(ids(12), null).shown).toEqual(ids(7));
  });
});
