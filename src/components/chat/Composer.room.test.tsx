/**
 * The Talk composer's room (#1714): the draft grows with its text up to 45%
 * of the canvas and scrolls after that, shrinking back once sent; its top
 * edge takes a height of the person's choosing (one line to 70%, kept per
 * window, double-click fits the draft again); ⌘⌥E or Maximize2 opens it in a
 * sheet with the same text and caret, whose Send is the composer's own; a
 * seeded brief opens readable, at its start. Nothing is ever sent by itself.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, act, within, waitFor } from "@testing-library/react";

const ipcMock = vi.hoisted(() => ({
  getThreadPermissionMode: vi.fn(async () => ({ stored: "edit", effective: "edit", forced: false })),
  setThreadPermissionMode: vi.fn(),
  getWorkspaceHandoff: vi.fn(),
  clearWorkspaceHandoff: vi.fn(async () => true),
}));
vi.mock("../../lib/ipc", () => ({
  // Everything else the Composer reads answers with nothing.
  ipc: new Proxy(ipcMock as Record<string, unknown>, {
    get: (target, name: string) => target[name] ?? (async () => []),
  }),
}));

// The caret is brought into view explicitly (#1717): the real helper, watched.
const caretScroll = vi.hoisted(() => ({ calls: [] as { el: HTMLTextAreaElement; pos: number | undefined }[] }));
vi.mock("../../lib/caretScroll", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../lib/caretScroll")>();
  return {
    ...real,
    scrollCaretIntoView: (el: HTMLTextAreaElement, pos?: number) => {
      caretScroll.calls.push({ el, pos });
      real.scrollCaretIntoView(el, pos);
    },
  };
});

import { Composer } from "./Composer";
import { ModalShell } from "../ModalShell";
import { useChatStore } from "../../stores/chatStore";
import { useHandoffStore, resetHandoffStoreForTests } from "../../stores/handoffStore";
import { usePermissionModeStore } from "../../stores/permissionModeStore";
import { useComposerPrefs } from "../../stores/composerPrefsStore";

const AT = "2026-12-14T10:00:00Z";
const LINE = 21; // 14px × 1.5
const PAD = 20; // 14px above, 6px below

/** jsdom lays nothing out: a draft's text is as tall as its lines, its box
 *  as tall as its style says, and its scroll offset is kept. */
const scrollTops = new WeakMap<Element, number>();
const protoDescriptors: Record<string, PropertyDescriptor | undefined> = {};
function layOut() {
  for (const key of ["scrollHeight", "offsetHeight", "scrollTop"]) {
    protoDescriptors[key] = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, key);
  }
  Object.defineProperty(HTMLTextAreaElement.prototype, "scrollHeight", {
    configurable: true,
    get(this: HTMLTextAreaElement) {
      return Math.max(52, this.value.split("\n").length * LINE + PAD);
    },
  });
  Object.defineProperty(HTMLTextAreaElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: HTMLTextAreaElement) {
      return parseFloat(this.style.height) || 52;
    },
  });
  Object.defineProperty(HTMLTextAreaElement.prototype, "scrollTop", {
    configurable: true,
    get(this: HTMLTextAreaElement) {
      return scrollTops.get(this) ?? 0;
    },
    set(this: HTMLTextAreaElement, v: number) {
      scrollTops.set(this, v);
    },
  });
}
function restoreLayout() {
  for (const [key, d] of Object.entries(protoDescriptors)) {
    if (d) Object.defineProperty(HTMLTextAreaElement.prototype, key, d);
    else delete (HTMLTextAreaElement.prototype as unknown as Record<string, unknown>)[key];
  }
}

function setCanvas(h: number) {
  Object.defineProperty(window, "innerHeight", { configurable: true, value: h });
  window.dispatchEvent(new Event("resize"));
}

function textarea(): HTMLTextAreaElement {
  return screen.getByRole("combobox") as HTMLTextAreaElement;
}
function height(): number {
  return parseFloat(textarea().style.height);
}
function handle(): HTMLElement {
  return screen.getByRole("separator", { name: "Resize the draft" });
}
function sheet(): HTMLElement | null {
  return screen.queryByRole("dialog", { name: "The draft, expanded" });
}
function sheetInput(): HTMLTextAreaElement {
  return within(sheet() as HTMLElement).getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
}
const lines = (n: number, word = "line") => Array.from({ length: n }, (_, i) => `${word} ${i + 1}`).join("\n");

type SendOpts = { onDispatched?: () => void; onRefused?: () => void };
const send = vi.fn(async (_ws: string, _path: string, _content: string, _sp?: string, opts?: SendOpts) => {
  opts?.onDispatched?.();
  return true;
});
const runShell = vi.fn(async () => "ran" as const);

beforeEach(() => {
  layOut();
  setCanvas(1000); // the cap: 450px; a chosen height: 52–700px
  localStorage.clear();
  useComposerPrefs.setState({ heightByWindow: {} });
  send.mockClear();
  runShell.mockClear();
  caretScroll.calls.length = 0;
  ipcMock.getWorkspaceHandoff.mockReset();
  ipcMock.clearWorkspaceHandoff.mockClear();
  resetHandoffStoreForTests();
  usePermissionModeStore.setState({ byThread: {} });
  useChatStore.setState({
    activeThreadByWs: { w1: "t1", w2: "t2" },
    streamingByWs: {},
    composerSeedByWs: {},
    composerBriefByWs: {},
    attachmentsByWs: {},
    send,
    runShell,
  } as never);
});

afterEach(() => restoreLayout());

async function handOver(brief: string) {
  ipcMock.getWorkspaceHandoff.mockImplementation(async (id: string) => (id === "w1" ? { brief, handoffAt: AT } : null));
  useHandoffStore.getState().apply({
    workspaces: [
      {
        workspaceId: "w1",
        projectId: "p1",
        projectName: "sample-project",
        projectPath: "/tmp/sample-project",
        name: "sample-mission",
        branch: "sample-branch",
        preview: brief.split("\n")[0],
        handoffAt: AT,
      },
    ],
    runs: [],
  });
  await act(async () => {
    await useHandoffStore.getState().take("w1");
  });
}

describe("Composer room — fitting the draft", () => {
  it("grows with the draft up to 45% of the canvas, then scrolls; back to one line after Send", async () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    expect(height()).toBe(52);
    fireEvent.change(textarea(), { target: { value: lines(3) } });
    expect(height()).toBe(3 * LINE + PAD);
    fireEvent.change(textarea(), { target: { value: lines(40) } });
    expect(height()).toBe(450);
    // A smaller window: the cap follows the canvas.
    act(() => setCanvas(800));
    expect(height()).toBe(360);
    await act(async () => {
      fireEvent.keyDown(textarea(), { key: "Enter" });
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(textarea().value).toBe("");
    expect(height()).toBe(52);
    // Sending glides it down; typing never glides.
    expect(textarea()).toHaveClass("octo-glide-height");
    fireEvent.change(textarea(), { target: { value: lines(2) } });
    expect(textarea()).not.toHaveClass("octo-glide-height");
  });

  it("takes its shares of the canvas left after the composer's own chrome, so the bar stays in view", () => {
    const { container } = render(<Composer workspaceId="w1" workspacePath="/ws" />);
    // The lines above the card, the images, the chips and the bar: 400px.
    const root = container.firstElementChild as HTMLElement;
    Object.defineProperty(root, "offsetHeight", { configurable: true, get: () => textarea().offsetHeight + 400 });
    fireEvent.change(textarea(), { target: { value: lines(40) } });
    expect(height()).toBe(270); // 45% of 600, not of 1000
    fireEvent.pointerDown(handle(), { button: 0, pointerId: 1, clientY: 600 });
    fireEvent.pointerMove(handle(), { pointerId: 1, clientY: -2000 });
    fireEvent.pointerUp(handle(), { pointerId: 1 });
    expect(height()).toBe(420); // 70% of 600
    expect(height() + 400).toBeLessThanOrEqual(1000);
    expect(handle()).toHaveAttribute("aria-valuemax", "42");
  });
});

describe("Composer room — the top edge", () => {
  it("is a horizontal separator named and titled, reading the draft's share of the canvas", () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    const h = handle();
    expect(h).toHaveAttribute("aria-orientation", "horizontal");
    expect(h).toHaveAttribute("title", "Drag to resize · Double-click to fit the draft");
    expect(h).toHaveAttribute("tabindex", "0");
    expect(h).toHaveAttribute("aria-valuenow", "5");
    expect(h).toHaveAttribute("aria-valuemin", "5");
    expect(h).toHaveAttribute("aria-valuemax", "70");
    expect(h).toHaveAttribute("aria-valuetext", "Fits the draft, 5% of the canvas");
    expect(h).toHaveAttribute("data-tour", "talk-composer-resize");
  });

  it("drags between one line and 70% of the canvas, and keeps the height for this window", () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    fireEvent.pointerDown(handle(), { button: 0, pointerId: 1, clientY: 600 });
    fireEvent.pointerMove(handle(), { pointerId: 1, clientY: 400 });
    expect(height()).toBe(252);
    // Nothing is stored until the drag ends.
    expect(useComposerPrefs.getState().heightByWindow).toEqual({});
    fireEvent.pointerMove(handle(), { pointerId: 1, clientY: -2000 });
    expect(height()).toBe(700);
    fireEvent.pointerUp(handle(), { pointerId: 1 });
    expect(useComposerPrefs.getState().heightByWindow).toEqual({ main: 700 });
    expect(handle()).toHaveAttribute("aria-valuetext", "70% of the canvas");
    // A text longer than the chosen height scrolls inside it.
    fireEvent.change(textarea(), { target: { value: lines(60) } });
    expect(height()).toBe(700);
    // And never below one line.
    fireEvent.pointerDown(handle(), { button: 0, pointerId: 1, clientY: 100 });
    fireEvent.pointerMove(handle(), { pointerId: 1, clientY: 3000 });
    fireEvent.pointerUp(handle(), { pointerId: 1 });
    expect(height()).toBe(52);
    expect(useComposerPrefs.getState().heightByWindow).toEqual({ main: 52 });
  });

  it("a press that never moves chooses nothing, and a drag over an open brief starts from the height shown", async () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    fireEvent.pointerDown(handle(), { button: 0, pointerId: 1, clientY: 600 });
    fireEvent.pointerUp(handle(), { pointerId: 1 });
    expect(useComposerPrefs.getState().heightByWindow).toEqual({});
    await act(async () => {
      useChatStore.getState().seedComposer("w1", lines(40), { brief: true });
    });
    expect(height()).toBe(450);
    fireEvent.pointerDown(handle(), { button: 0, pointerId: 1, clientY: 600 });
    fireEvent.pointerMove(handle(), { pointerId: 1, clientY: 610 });
    expect(height()).toBe(440);
    fireEvent.pointerUp(handle(), { pointerId: 1 });
    expect(useComposerPrefs.getState().heightByWindow).toEqual({ main: 440 });
  });

  it("moves with ↑ / ↓ while focused (⇧ for a finer step), inside its bounds", () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    handle().focus();
    fireEvent.keyDown(handle(), { key: "ArrowUp" });
    expect(height()).toBe(102); // 5% of the canvas
    expect(textarea()).toHaveClass("octo-glide-height");
    fireEvent.keyDown(handle(), { key: "ArrowUp", shiftKey: true });
    expect(height()).toBe(112); // 1%
    fireEvent.keyDown(handle(), { key: "ArrowDown" });
    expect(height()).toBe(62);
    for (let i = 0; i < 5; i++) fireEvent.keyDown(handle(), { key: "ArrowDown" });
    expect(height()).toBe(52);
    for (let i = 0; i < 30; i++) fireEvent.keyDown(handle(), { key: "ArrowUp", repeat: i > 0 });
    expect(height()).toBe(700);
    expect(handle()).toHaveAttribute("aria-valuenow", "70");
    expect(useComposerPrefs.getState().heightByWindow).toEqual({ main: 700 });
    // The arrows never walk the prompt history from here.
    expect(textarea().value).toBe("");
  });

  it("double-click (or ↵ on it) fits the draft to its text again", () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    fireEvent.change(textarea(), { target: { value: lines(5) } });
    handle().focus();
    fireEvent.keyDown(handle(), { key: "ArrowUp" });
    fireEvent.keyDown(handle(), { key: "ArrowUp" });
    expect(height()).toBe(5 * LINE + PAD + 100);
    fireEvent.doubleClick(handle());
    expect(height()).toBe(5 * LINE + PAD);
    expect(useComposerPrefs.getState().heightByWindow).toEqual({});
    expect(handle()).toHaveAttribute("aria-valuetext", "Fits the draft, 13% of the canvas");
    fireEvent.keyDown(handle(), { key: "ArrowUp" });
    expect(useComposerPrefs.getState().heightByWindow).toEqual({ main: 175 });
    fireEvent.keyDown(handle(), { key: "Enter" });
    expect(useComposerPrefs.getState().heightByWindow).toEqual({});
    expect(height()).toBe(5 * LINE + PAD);
  });
});

describe("Composer room — the chosen height, kept", () => {
  async function rehydrate(stored: unknown) {
    localStorage.setItem("octo-composer-prefs", JSON.stringify(stored));
    await act(async () => {
      await useComposerPrefs.persist.rehydrate();
    });
  }

  it("is written to the UI preferences and read back for this window", async () => {
    const { unmount } = render(<Composer workspaceId="w1" workspacePath="/ws" />);
    handle().focus();
    fireEvent.keyDown(handle(), { key: "ArrowUp" });
    unmount();
    const saved = JSON.parse(localStorage.getItem("octo-composer-prefs") ?? "{}");
    expect(saved.state.heightByWindow).toEqual({ main: 102 });
    useComposerPrefs.setState({ heightByWindow: {} });
    await rehydrate(saved);
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    expect(height()).toBe(102);
  });

  it("reads preferences saved before it (no entry) as fitting the draft", async () => {
    await rehydrate({ state: {}, version: 0 });
    expect(useComposerPrefs.getState().heightByWindow).toEqual({});
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    expect(height()).toBe(52);
    expect(handle()).toHaveAttribute("aria-valuetext", "Fits the draft, 5% of the canvas");
  });

  it("reads anything that isn't a height as fitting the draft, and another window's height as not its own", async () => {
    await rehydrate({ state: { heightByWindow: { main: "tall", side: -3, quick: 300 } }, version: 0 });
    expect(useComposerPrefs.getState().heightByWindow).toEqual({ quick: 300 });
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    expect(height()).toBe(52);
    await rehydrate({ state: { heightByWindow: [400] }, version: 0 });
    expect(useComposerPrefs.getState().heightByWindow).toEqual({});
  });

  it("holds a kept height inside a smaller canvas", async () => {
    await rehydrate({ state: { heightByWindow: { main: 680 } }, version: 0 });
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    expect(height()).toBe(680);
    act(() => setCanvas(600));
    expect(height()).toBe(420); // 70% of 600
  });
});

describe("Composer room — the draft expanded", () => {
  it("opens from Maximize2 with the same text and caret; Esc returns with the edits and the caret", () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    fireEvent.change(textarea(), { target: { value: "first line\nsecond line" } });
    textarea().setSelectionRange(3, 3);
    const expand = screen.getByRole("button", { name: "Expand the draft ⌘⌥E" });
    expect(expand).toHaveAttribute("title", "Expand the draft ⌘⌥E");
    expect(expand).toHaveAttribute("data-tour", "talk-composer-expand");
    fireEvent.click(expand);
    expect(sheet()).not.toBeNull();
    expect(sheetInput().value).toBe("first line\nsecond line");
    expect(sheetInput().selectionStart).toBe(3);
    expect(document.activeElement).toBe(sheetInput());
    // ↵ is a new line here: nothing is sent.
    fireEvent.keyDown(sheetInput(), { key: "Enter" });
    expect(send).not.toHaveBeenCalled();
    fireEvent.change(sheetInput(), { target: { value: "first line\nsecond line\nthird line" } });
    sheetInput().setSelectionRange(14, 14);
    expect(textarea().value).toBe("first line\nsecond line\nthird line");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(sheet()).toBeNull();
    expect(textarea().value).toBe("first line\nsecond line\nthird line");
    expect(document.activeElement).toBe(textarea());
    expect(textarea().selectionStart).toBe(14);
    expect(send).not.toHaveBeenCalled();
  });

  it("⌘⌥E opens it from the composer and returns from the sheet; Done returns too", () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    fireEvent.change(textarea(), { target: { value: "a draft" } });
    textarea().setSelectionRange(2, 2);
    fireEvent.keyDown(textarea(), { key: "Dead", code: "KeyE", metaKey: true, altKey: true });
    expect(sheet()).not.toBeNull();
    expect(sheetInput().selectionStart).toBe(2);
    // A held chord's repeats don't toggle it back.
    fireEvent.keyDown(sheetInput(), { key: "Dead", code: "KeyE", metaKey: true, altKey: true, repeat: true });
    expect(sheet()).not.toBeNull();
    fireEvent.keyDown(sheetInput(), { key: "Dead", code: "KeyE", metaKey: true, altKey: true });
    expect(sheet()).toBeNull();
    expect(document.activeElement).toBe(textarea());
    fireEvent.keyDown(textarea(), { key: "e", code: "KeyE", metaKey: true, altKey: true });
    fireEvent.click(within(sheet() as HTMLElement).getByRole("button", { name: "Done" }));
    expect(sheet()).toBeNull();
    expect(textarea().value).toBe("a draft");
    expect(send).not.toHaveBeenCalled();
  });

  it("sends through the composer's Send (⌘↵ or Send), returning empty; a held ⌘↵'s repeats never send", async () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    fireEvent.change(textarea(), { target: { value: "Ship it" } });
    fireEvent.click(screen.getByRole("button", { name: "Expand the draft ⌘⌥E" }));
    await act(async () => {
      fireEvent.keyDown(sheetInput(), { key: "Enter", metaKey: true, repeat: true });
    });
    expect(send).not.toHaveBeenCalled();
    expect(sheet()).not.toBeNull();
    await act(async () => {
      fireEvent.keyDown(sheetInput(), { key: "Enter", metaKey: true });
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith("w1", "/ws", "Ship it", undefined, expect.anything());
    expect(sheet()).toBeNull();
    expect(textarea().value).toBe("");
    expect(document.activeElement).toBe(textarea());
    // The sheet's Send button is the composer's Send too.
    fireEvent.change(textarea(), { target: { value: "Again" } });
    fireEvent.click(screen.getByRole("button", { name: "Expand the draft ⌘⌥E" }));
    await act(async () => {
      fireEvent.click(within(sheet() as HTMLElement).getByRole("button", { name: "Send (⌘↵)" }));
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith("w1", "/ws", "Again", undefined, expect.anything());
  });

  it("keeps the composer's rules: a `$ …` brief goes to the agent, and a `$` draft holding a brief runs nothing", async () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    await handOver("$ rm -rf build");
    fireEvent.click(screen.getByRole("button", { name: "Expand the draft ⌘⌥E" }));
    // The sheet says where the draft came from.
    expect(sheet()).toHaveTextContent("Written by an agent through Octopush's MCP server.");
    await act(async () => {
      fireEvent.keyDown(sheetInput(), { key: "Enter", metaKey: true });
    });
    expect(runShell).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith("w1", "/ws", "$ rm -rf build", undefined, expect.anything());
    expect(sheet()).toBeNull();

    expect(ipcMock.clearWorkspaceHandoff).toHaveBeenCalledWith("w1", AT);
    resetHandoffStoreForTests();
    send.mockClear();
    ipcMock.clearWorkspaceHandoff.mockClear();
    fireEvent.change(textarea(), { target: { value: "$ git status" } });
    await handOver("Add a dark mode toggle.");
    expect(textarea().value).toBe("$ git status\n\nAdd a dark mode toggle.");
    fireEvent.click(screen.getByRole("button", { name: "Expand the draft ⌘⌥E" }));
    await act(async () => {
      fireEvent.click(within(sheet() as HTMLElement).getByRole("button", { name: "Send (⌘↵)" }));
    });
    expect(runShell).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    // Nothing ran: the sheet stays, and its line says why.
    expect(sheet()).not.toBeNull();
    expect(sheetInput().value).toBe("$ git status\n\nAdd a dark mode toggle.");
    await waitFor(() => expect(sheet()).toHaveTextContent("Nothing ran: this draft holds an agent's brief"));
    expect(ipcMock.clearWorkspaceHandoff).not.toHaveBeenCalled();
  });

  it("shows the images going with the draft, and closes on an image-only send", async () => {
    useChatStore.setState({ attachmentsByWs: { w1: [{ mediaType: "image/png", data: "aGVsbG8=", name: "shot.png" }] } } as never);
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    fireEvent.click(screen.getByRole("button", { name: "Expand the draft ⌘⌥E" }));
    const s = sheet() as HTMLElement;
    expect(within(s).getByRole("button", { name: "Preview shot.png" })).toBeInTheDocument();
    expect(within(s).getByRole("button", { name: "Remove shot.png" })).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(within(s).getByRole("button", { name: "Send (⌘↵)" }));
    });
    expect(send).toHaveBeenCalledWith("w1", "/ws", "", undefined, expect.anything());
    expect(sheet()).toBeNull();
    expect(document.activeElement).toBe(textarea());
  });

  it("⌘⌥E returns from anywhere on the sheet: its Done and Send too", () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    fireEvent.change(textarea(), { target: { value: "a draft" } });
    for (const name of ["Done", "Send (⌘↵)"]) {
      fireEvent.click(screen.getByRole("button", { name: "Expand the draft ⌘⌥E" }));
      const button = within(sheet() as HTMLElement).getByRole("button", { name });
      button.focus();
      fireEvent.keyDown(button, { key: "Dead", code: "KeyE", metaKey: true, altKey: true });
      expect(sheet()).toBeNull();
      expect(textarea().value).toBe("a draft");
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("⌘⌥E does nothing while another dialog is open", () => {
    render(
      <>
        <Composer workspaceId="w1" workspacePath="/ws" />
        <ModalShell onClose={() => {}} ariaLabel="Another dialog">
          <p>Something else</p>
        </ModalShell>
      </>,
    );
    fireEvent.keyDown(textarea(), { key: "Dead", code: "KeyE", metaKey: true, altKey: true });
    expect(sheet()).toBeNull();
  });

  it("closes on a workspace switch", () => {
    const { rerender } = render(<Composer workspaceId="w1" workspacePath="/ws" />);
    fireEvent.change(textarea(), { target: { value: "a draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Expand the draft ⌘⌥E" }));
    expect(sheet()).not.toBeNull();
    rerender(<Composer workspaceId="w2" workspacePath="/ws2" />);
    expect(sheet()).toBeNull();
  });

  it("brings the caret into view when it opens and when the focus comes back", () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    fireEvent.change(textarea(), { target: { value: lines(40) } });
    textarea().setSelectionRange(200, 200);
    fireEvent.click(screen.getByRole("button", { name: "Expand the draft ⌘⌥E" }));
    expect(caretScroll.calls).toEqual([{ el: sheetInput(), pos: 200 }]);
    sheetInput().setSelectionRange(120, 120);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(caretScroll.calls[1]).toEqual({ el: textarea(), pos: 120 });
  });

  it("a brief seeded while it is open is read there: the focus stays in the sheet", async () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    fireEvent.change(textarea(), { target: { value: "my words" } });
    fireEvent.click(screen.getByRole("button", { name: "Expand the draft ⌘⌥E" }));
    await act(async () => {
      useChatStore.getState().seedComposer("w1", "The brief", { brief: true });
    });
    expect(sheet()).not.toBeNull();
    expect(sheetInput().value).toBe("my words\n\nThe brief");
    expect(document.activeElement).toBe(sheetInput());
    expect(sheetInput().selectionStart).toBe("my words\n\n".length);
    expect(caretScroll.calls.at(-1)).toEqual({ el: sheetInput(), pos: "my words\n\n".length });
    expect(send).not.toHaveBeenCalled();
  });
});

describe("Composer room — a seeded brief opens readable", () => {
  it("Test this ticket's brief: to the cap, scrolled to the top, the caret at the start, nothing sent", async () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    textarea().scrollTop = 300;
    await act(async () => {
      useChatStore.getState().seedComposer("w1", lines(40, "step"), { brief: true });
    });
    expect(textarea().value).toBe(lines(40, "step"));
    expect(height()).toBe(450);
    expect(textarea().selectionStart).toBe(0);
    expect(textarea().selectionEnd).toBe(0);
    expect(textarea().scrollTop).toBe(0);
    expect(document.activeElement).toBe(textarea());
    expect(useChatStore.getState().composerBriefByWs.w1).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });

  it("opens to the cap over a smaller chosen height, and goes back to that height once sent", async () => {
    useComposerPrefs.setState({ heightByWindow: { main: 102 } });
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    expect(height()).toBe(102);
    await act(async () => {
      useChatStore.getState().seedComposer("w1", lines(40), { brief: true });
    });
    expect(height()).toBe(450);
    await act(async () => {
      fireEvent.keyDown(textarea(), { key: "Enter" });
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(height()).toBe(102);
  });

  it("a hand-off's brief: the same, with its provenance line above the card", async () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    await handOver(lines(30, "brief"));
    expect(height()).toBe(450);
    expect(textarea().selectionStart).toBe(0);
    expect(textarea().scrollTop).toBe(0);
    const note = document.querySelector('[data-tour="talk-handoff-note"]') as HTMLElement;
    expect(note.closest("[aria-hidden]")?.getAttribute("aria-hidden")).toBe("false");
    expect(send).not.toHaveBeenCalled();
  });

  it("after a half-typed message, the caret goes to the brief's start", async () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    fireEvent.change(textarea(), { target: { value: "my words " } });
    await act(async () => {
      useChatStore.getState().seedComposer("w1", "The brief", { brief: true });
    });
    expect(textarea().value).toBe("my words\n\nThe brief");
    expect(textarea().selectionStart).toBe("my words\n\n".length);
    // Brought into view explicitly: WebKit doesn't scroll to it by itself.
    expect(caretScroll.calls).toEqual([{ el: textarea(), pos: "my words\n\n".length }]);
  });

  it("a seed that isn't a brief (a fork) keeps the caret at its end and the draft's own height", async () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    await act(async () => {
      useChatStore.getState().seedComposer("w1", "A forked turn");
    });
    expect(textarea().value).toBe("A forked turn");
    expect(textarea().selectionStart).toBe("A forked turn".length);
    expect(height()).toBe(52);
  });
});
