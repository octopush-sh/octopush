/**
 * Every Command Palette row does what its label says (#1575): the Sessions
 * rows switch to the workspace's Run sessions, "Set a budget…" opens
 * Settings › Usage at Budgets, and the rows nothing could act on (Kill,
 * Templates, the token-budget prompt, the session exports) are gone.
 */
import { describe, it, expect, vi, afterAll } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";

vi.mock("../lib/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/ipc")>()),
  ipc: {
    listModels: vi.fn().mockResolvedValue([]),
    listTemplates: vi.fn().mockResolvedValue([{ name: "api", projectRoot: "/code/api" }]),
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

async function open(props: Partial<React.ComponentProps<typeof CommandPalette>> = {}) {
  const onClose = vi.fn();
  const onNewSession = vi.fn();
  await act(async () => {
    render(<CommandPalette open onClose={onClose} onNewSession={onNewSession} onToggleTokens={vi.fn()} {...props} />);
  });
  return { onClose, onNewSession };
}

describe("CommandPalette · Sessions (#1575)", () => {
  it("switches to the chosen Run session, after closing", async () => {
    const onSwitch = vi.fn();
    const { onClose } = await open({
      runSessions: { sessions: [{ id: "t1", label: "zsh" }, { id: "t2", label: "dev server" }], onSwitch },
    });
    fireEvent.click(screen.getByText("Switch to dev server"));
    expect(onClose).toHaveBeenCalled();
    expect(onSwitch).toHaveBeenCalledWith("t2");
  });

  it("keeps two sessions with the same label apart", async () => {
    const onSwitch = vi.fn();
    await open({ runSessions: { sessions: [{ id: "t1", label: "zsh" }, { id: "t2", label: "zsh" }], onSwitch } });
    const rows = screen.getAllByText("Switch to zsh");
    expect(rows).toHaveLength(2);
    fireEvent.click(rows[1]);
    expect(onSwitch).toHaveBeenCalledWith("t2");
  });

  it("finds a session by its label, never by its id", async () => {
    await open({
      runSessions: { sessions: [{ id: "a7f3", label: "zsh" }, { id: "b9c1", label: "tests" }], onSwitch: vi.fn() },
    });
    const input = screen.getByPlaceholderText("Type a command, or search…");
    await act(async () => {
      fireEvent.change(input, { target: { value: "tests" } });
    });
    expect(screen.getByText("Switch to tests")).toBeInTheDocument();
    expect(screen.queryByText("Switch to zsh")).toBeNull();
    await act(async () => {
      fireEvent.change(input, { target: { value: "a7f3" } });
    });
    expect(screen.queryByText("Switch to zsh")).toBeNull();
  });

  it("offers no switch rows without a workspace, and never a Kill row", async () => {
    await open();
    expect(screen.queryByText(/^Switch to /)).toBeNull();
    expect(screen.queryByText(/^Kill /)).toBeNull();
  });
});

describe("CommandPalette · Set a budget (#1575)", () => {
  it("opens Settings › Usage at Budgets, after closing", async () => {
    const onOpenBudgets = vi.fn();
    const promptSpy = vi.spyOn(window, "prompt");
    const { onClose } = await open({ onOpenBudgets });
    fireEvent.click(screen.getByText("Set a budget…"));
    expect(onClose).toHaveBeenCalled();
    expect(onOpenBudgets).toHaveBeenCalledTimes(1);
    expect(promptSpy).not.toHaveBeenCalled();
    promptSpy.mockRestore();
  });

  it("is found by 'token budget'", async () => {
    await open({ onOpenBudgets: vi.fn() });
    await act(async () => {
      fireEvent.change(screen.getByPlaceholderText("Type a command, or search…"), { target: { value: "token budget" } });
    });
    expect(screen.getByText("Set a budget…")).toBeInTheDocument();
  });
});

describe("CommandPalette · rows nothing acts on are gone (#1575)", () => {
  it("lists no Templates and no session exports", async () => {
    await open({ onOpenBudgets: vi.fn() });
    expect(screen.queryByText(/^Template:/)).toBeNull();
    expect(screen.queryByText("Templates")).toBeNull();
    expect(screen.queryByText(/Export session/)).toBeNull();
    expect(screen.queryByText("Set token budget")).toBeNull();
  });
});
