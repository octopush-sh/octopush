/**
 * The Command Palette "Talk" group (#1153): New conversation, Switch
 * conversation… and Copy conversation as Markdown, each run after the
 * palette closes.
 */
import { describe, it, expect, vi, afterAll } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";

vi.mock("../lib/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/ipc")>()),
  ipc: {
    listModels: vi.fn().mockResolvedValue([]),
    listTemplates: vi.fn().mockResolvedValue([]),
  },
}));

import { CommandPalette } from "./CommandPalette";

class ResizeObserverMock {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Object.defineProperty(globalThis, "ResizeObserver", { writable: true, configurable: true, value: ResizeObserverMock });
const originalScrollIntoView = Element.prototype.scrollIntoView;
Element.prototype.scrollIntoView = vi.fn();
afterAll(() => {
  Element.prototype.scrollIntoView = originalScrollIntoView;
});

function open(talk?: {
  onNew: () => void;
  onSwitch: () => void;
  onCopy?: () => void;
  onFocusApproval?: () => void;
  mode?: { current: "plan" | "ask" | "edit"; onSet: (mode: "plan" | "ask" | "edit") => void };
}) {
  const onClose = vi.fn();
  const view = render(
    <CommandPalette open onClose={onClose} onNewSession={vi.fn()} onToggleTokens={vi.fn()} talk={talk} />,
  );
  return { ...view, onClose };
}

describe("CommandPalette Open it (#1310)", () => {
  it("offers to open what the workspace builds only with an active workspace", () => {
    const onOpenIt = vi.fn();
    const onClose = vi.fn();
    const { unmount } = render(
      <CommandPalette open onClose={onClose} onNewSession={vi.fn()} onToggleTokens={vi.fn()} onOpenIt={onOpenIt} />,
    );
    const row = document.querySelector('[data-tour="palette-open-it"]');
    expect(row).toHaveTextContent("Open what this workspace builds");
    fireEvent.click(screen.getByText("Open what this workspace builds"));
    expect(onClose).toHaveBeenCalled();
    expect(onOpenIt).toHaveBeenCalledTimes(1);
    unmount();
    render(<CommandPalette open onClose={vi.fn()} onNewSession={vi.fn()} onToggleTokens={vi.fn()} />);
    expect(document.querySelector('[data-tour="palette-open-it"]')).toBeNull();
  });
});

describe("CommandPalette, what the workspace serves (#1599)", () => {
  it("has one entry per listener, each opening its port after the palette closes", () => {
    const onOpen = vi.fn();
    const onClose = vi.fn();
    const { unmount } = render(
      <CommandPalette
        open
        onClose={onClose}
        onNewSession={vi.fn()}
        onToggleTokens={vi.fn()}
        served={{ workspace: "checkout", ports: [3000, 40021], onOpen }}
      />,
    );
    expect(screen.getByText("Open what checkout serves (:3000)")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Open what checkout serves (:40021)"));
    expect(onClose).toHaveBeenCalled();
    expect(onOpen).toHaveBeenCalledWith(40021);
    expect(onOpen).toHaveBeenCalledTimes(1);
    unmount();
    render(<CommandPalette open onClose={vi.fn()} onNewSession={vi.fn()} onToggleTokens={vi.fn()} />);
    expect(screen.queryByText(/^Open what .* serves/)).toBeNull();
  });
});

describe("CommandPalette Talk group", () => {
  it("lists the three Talk commands with their shortcuts", () => {
    open({ onNew: vi.fn(), onSwitch: vi.fn(), onCopy: vi.fn() });
    // The palette is portalled to the body.
    const group = document.querySelector('[data-tour="palette-talk"]');
    expect(group).not.toBeNull();
    expect(group).toHaveTextContent("New conversation");
    expect(group).toHaveTextContent("⌘⌥N");
    expect(group).toHaveTextContent("Switch conversation…");
    expect(group).toHaveTextContent("⌘⌥K");
    expect(group).toHaveTextContent("Copy conversation as Markdown");
  });

  it("runs each command after closing", () => {
    const talk = { onNew: vi.fn(), onSwitch: vi.fn(), onCopy: vi.fn() };
    const { onClose } = open(talk);
    fireEvent.click(screen.getByText("New conversation"));
    expect(onClose).toHaveBeenCalled();
    expect(talk.onNew).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText("Switch conversation…"));
    expect(talk.onSwitch).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText("Copy conversation as Markdown"));
    expect(talk.onCopy).toHaveBeenCalledTimes(1);
  });

  it("offers to focus the waiting approval card only while one waits", () => {
    const onFocusApproval = vi.fn();
    const { onClose, unmount } = open({ onNew: vi.fn(), onSwitch: vi.fn(), onFocusApproval });
    const group = document.querySelector('[data-tour="palette-talk"]');
    expect(group).toHaveTextContent("Focus the waiting approval card");
    expect(group).toHaveTextContent("⌘⌥A");
    fireEvent.click(screen.getByText("Focus the waiting approval card"));
    expect(onClose).toHaveBeenCalled();
    expect(onFocusApproval).toHaveBeenCalledTimes(1);
    unmount();
    open({ onNew: vi.fn(), onSwitch: vi.fn() });
    expect(screen.queryByText("Focus the waiting approval card")).toBeNull();
  });

  it("offers the two other permission modes, the next one with ⌘⌥P (#1231)", () => {
    const onSet = vi.fn();
    const { onClose, unmount } = open({ onNew: vi.fn(), onSwitch: vi.fn(), mode: { current: "edit", onSet } });
    const items = Array.from(document.querySelectorAll('[data-tour="palette-talk"] [cmdk-item]'))
      .map((item) => item.textContent)
      .filter((text) => text?.includes("Permission mode"));
    expect(items).toEqual(["Permission mode: Plan only⌘⌥P", "Permission mode: Ask first"]);
    fireEvent.click(screen.getByText("Permission mode: Ask first"));
    expect(onClose).toHaveBeenCalled();
    expect(onSet).toHaveBeenCalledWith("ask");
    unmount();
    open({ onNew: vi.fn(), onSwitch: vi.fn() });
    expect(screen.queryByText(/Permission mode/)).toBeNull();
  });

  it("drops Copy with no conversation, and the group with no workspace", () => {
    const { unmount } = open({ onNew: vi.fn(), onSwitch: vi.fn() });
    expect(document.querySelector('[data-tour="palette-talk"]')).not.toBeNull();
    expect(screen.queryByText("Copy conversation as Markdown")).toBeNull();
    unmount();
    open();
    expect(document.querySelector('[data-tour="palette-talk"]')).toBeNull();
  });
});
