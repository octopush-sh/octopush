/**
 * Tests for the Settings shell: the grouped navigation renders its category
 * headers, and clicking an item switches the active pane.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";
import { SETTINGS_GROUPS } from "../lib/settingsTabs";

vi.mock("../lib/ipc", () => ({
  ipc: {
    getSettings: vi.fn().mockResolvedValue({ providerKeys: {}, providerBaseUrls: {}, gitCredentials: {} }),
    saveSettings: vi.fn().mockResolvedValue(undefined),
    planAutoResumeDefault: vi.fn().mockResolvedValue(true),
    detectEditors: vi.fn().mockResolvedValue([]),
    listProviders: vi.fn().mockResolvedValue([]),
    saveProviders: vi.fn().mockResolvedValue(undefined),
    getDefaultProviders: vi.fn().mockResolvedValue([]),
    listModels: vi.fn().mockResolvedValue([]),
    refreshPricing: vi.fn().mockResolvedValue({ modelsUpdated: 0, modelsTotal: 0, fetchedAt: "" }),
  },
}));

import { Settings } from "./Settings";
import { expectRoomHeader } from "./primitives/roomHeaderExpect";

async function renderSettings() {
  await act(async () => {
    render(<Settings open initialTab="general" onClose={vi.fn()} />);
  });
}

beforeEach(() => vi.clearAllMocks());

describe("Settings — grouped navigation", () => {
  it("renders every group header", async () => {
    await renderSettings();
    for (const group of SETTINGS_GROUPS) {
      expect(screen.getByText(group.label)).toBeInTheDocument();
    }
  });

  it("defaults to the General pane", async () => {
    await renderSettings();
    expect(screen.getByRole("heading", { level: 2, name: "General" })).toBeInTheDocument();
    expect(screen.getByText("How Octopush behaves on this Mac.")).toBeInTheDocument();
  });

  it("clicking a nav item switches the active pane", async () => {
    await renderSettings();
    // Switch to Editor — the General → Editor split lives under Setup.
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Editor" })); });
    expect(screen.getByRole("heading", { level: 2, name: "Editor" })).toBeInTheDocument();
    expect(screen.getByText("The editor in Review.")).toBeInTheDocument();
    expect(screen.queryByText("How Octopush behaves on this Mac.")).not.toBeInTheDocument();
  });

  it("the active row keeps the same font, size and height as the rest", async () => {
    await renderSettings();
    const rowShape = (name: string) => {
      const button = screen.getByRole("button", { name });
      const label = button.querySelector("span")!;
      // Ground, lift and ink mark the current row; nothing else may differ.
      const shape = (cls: string) =>
        cls.split(" ").filter((c) => !/^(hover:)?(text|bg)-octo-|^shadow-/.test(c)).join(" ");
      return { button: shape(button.className), font: label.className.split(" ") };
    };
    const atRest = rowShape("Editor");
    const active = rowShape("General");
    expect(screen.getByRole("button", { name: "General" })).toHaveAttribute("aria-current", "page");
    expect(active).toEqual(atRest);
    expect(active.font).toContain("font-sans");
    expect(active.font).not.toContain("font-serif");
    expect(active.button).toContain("h-8");

    // Switching tabs changes only colour: the old row and the new one keep their shape.
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Editor" })); });
    expect(rowShape("Editor")).toEqual(atRest);
    expect(rowShape("General")).toEqual(atRest);
  });

  it("marks the current row with panel, the soft lift and ivory, never brass", async () => {
    await renderSettings();
    const rest = screen.getByRole("button", { name: "Editor" });
    const active = screen.getByRole("button", { name: "General" });
    expect(active).toHaveClass("bg-octo-panel", "shadow-[var(--lift-soft)]", "text-octo-ivory");
    expect(active.className).not.toMatch(/brass-(ghost|dim)|text-octo-brass/);
    expect(rest).toHaveClass("text-octo-sage");
    expect(rest).not.toHaveClass("bg-octo-panel");
  });

  it("keeps the room's wash out from behind the nav, so the current row reads on every tab", async () => {
    await renderSettings();
    // The room paints a brass wash at its top left; the nav column covers it
    // with the plain onyx ground the `panel` row steps off (#1406).
    expect(screen.getByRole("navigation", { name: "Settings sections" })).toHaveClass("bg-octo-onyx");
  });

  it("heads the room with the Octo, the Settings label and an Esc Close button", async () => {
    const onClose = vi.fn();
    await act(async () => {
      render(<Settings open initialTab="general" onClose={onClose} />);
    });
    expect(screen.getByRole("heading", { level: 1, name: "Settings" })).toHaveClass("octo-label");
    const close = screen.getByRole("button", { name: "Close settings" });
    expect(close).toHaveTextContent("EscClose");
    expect(close.className).not.toMatch(/uppercase|tracking-/);
    fireEvent.click(close);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("heads the room with a RoomHeader: the traffic lights' room, the window's drag region (#1402)", async () => {
    await renderSettings();
    const header = expectRoomHeader(screen.getByRole("region", { name: "Settings" }));
    expect(header).toContainElement(screen.getByRole("heading", { level: 1, name: "Settings" }));
    expect(header).toContainElement(screen.getByRole("button", { name: "Close settings" }));
  });

  it("labels the nav as the settings sections", async () => {
    await renderSettings();
    expect(screen.getByRole("navigation", { name: "Settings sections" })).toBeInTheDocument();
  });
});
