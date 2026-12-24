// @vitest-environment jsdom
/**
 * The sweep of Atelier, refined (#1352, PR 13): every surface that floats in
 * a `ModalShell` shares one frame (a sheet, a dialog or a palette), toasts
 * are lifted cards, rooms close with the quiet `Esc` Close, menus and the
 * Listbox read in sans, and nothing uses a text glyph where an icon belongs.
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";

vi.mock("@tauri-apps/api/event", () => ({
  listen: () => Promise.resolve(() => {}),
}));

vi.mock("../lib/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/ipc")>()),
  ipc: {
    listModels: vi.fn().mockResolvedValue([]),
    listTemplates: vi.fn().mockResolvedValue([]),
  },
}));

import {
  DIALOG_SHEET,
  PALETTE_FRAME,
  PALETTE_ICON,
  PALETTE_ROW,
  SHEET_FRAME,
  SHEET_HEADLINE,
  paletteRowClass,
} from "../lib/sheetStyles";
import { ACTIVE_ROW, MENU_HEADER, MENU_ITEM, MENU_ITEM_MULTILINE } from "../lib/menuStyles";
import { SheetFoot, SheetHead, SheetTitle } from "./controls/Sheet";
import { Switch } from "./controls/Switch";
import { Switch as SettingsSwitch } from "./settings/shared";
import { RoomClose } from "./primitives/OverlayRoom";
import { ConfirmDialog } from "./ConfirmDialog";
import { Listbox } from "./controls/Listbox";
import { ToastContainer, pushToast, resetToastsForTest } from "./Toasts";
import { CommandPalette } from "./CommandPalette";
import { switcherRowClass } from "./run/SwitcherFrame";

// cmdk observes item sizes and scrolls the selected one into view.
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

describe("the one frame (lib/sheetStyles.ts)", () => {
  it("is the sheet's frame: panel, the theme's border, 14px, --lift-float", () => {
    for (const cls of ["bg-octo-panel", "border-octo-hairline", "rounded-sheet", "shadow-[var(--lift-float)]"]) {
      expect(SHEET_FRAME.split(" ")).toContain(cls);
    }
    expect(SHEET_FRAME).not.toMatch(/shadow-(xl|2xl)|rounded-(lg|xl)/);
    // A dialog and a palette are that frame.
    expect(DIALOG_SHEET).toContain(SHEET_FRAME);
    expect(PALETTE_FRAME).toContain(SHEET_FRAME);
    expect(PALETTE_FRAME.split(" ")).toContain("octo-palette");
    // The headline is the sheet's one serif.
    expect(SHEET_HEADLINE).toContain("font-serif");
    expect(SHEET_HEADLINE).toContain("text-[24px]");
  });

  it("marks a palette's keyboard row as the composer popovers do: the inset brass edge, never a wash", () => {
    expect(paletteRowClass(true)).toContain(ACTIVE_ROW);
    expect(paletteRowClass(true)).toContain("text-octo-ivory");
    expect(paletteRowClass(false)).not.toContain(ACTIVE_ROW);
    for (const cls of [paletteRowClass(true), switcherRowClass(true), switcherRowClass(false)]) {
      expect(cls).not.toContain("brass-ghost");
      expect(cls).not.toContain("font-serif");
    }
    expect(switcherRowClass(true)).toContain(ACTIVE_ROW);
  });

  // Ink utilities without a variant: two on one row and Tailwind's order, not
  // the class list's, picks the winner.
  const bareInks = (cls: string) => cls.split(/\s+/).filter((c) => /^text-octo-/.test(c));

  it("gives a hand-rolled row one ink each way, so the keyboard's ivory can't lose to the rest's sage", () => {
    expect(bareInks(paletteRowClass(true))).toEqual(["text-octo-ivory"]);
    expect(bareInks(paletteRowClass(false))).toEqual(["text-octo-sage"]);
    expect(bareInks(switcherRowClass(true))).toEqual(["text-octo-ivory"]);
  });

  it("marks an aria-selected row with variants on the row, which outrank its rest ink, and turns its icon brass", () => {
    const row = PALETTE_ROW.split(/\s+/);
    expect(row).toContain("text-octo-sage");
    expect(row).toContain("aria-selected:text-octo-ivory");
    expect(row).toContain(`aria-selected:${ACTIVE_ROW}`);
    expect(row).toContain("group/palette-row");
    expect(bareInks(PALETTE_ROW)).toEqual(["text-octo-sage"]);
    expect(PALETTE_ICON.split(/\s+/)).toContain("group-aria-selected/palette-row:text-octo-brass");
  });

  it("SheetHead names the sheet and closes it; SheetTitle is the serif headline; SheetFoot holds the keys", () => {
    const onClose = vi.fn();
    render(
      <div>
        <SheetHead onClose={onClose}>
          <span className="octo-label">Import a crew</span>
        </SheetHead>
        <SheetTitle title="Bring in a crew" lead="Nothing runs on import." />
        <SheetFoot keys="Esc close">
          <button type="button">Add</button>
        </SheetFoot>
      </div>,
    );
    const close = screen.getByRole("button", { name: /^Close\s+Esc$/ });
    expect(close).toHaveAttribute("title", "Close  Esc");
    fireEvent.click(close);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("heading", { name: "Bring in a crew" }).className).toContain("font-serif");
    expect(screen.getByText("Nothing runs on import.").className).not.toContain("font-serif");
    expect(screen.getByText("Esc close").className).toContain("font-mono");
  });
});

describe("menus, the Listbox and the switch", () => {
  it("menu rows read in sans; their header is in the label voice", () => {
    for (const cls of [MENU_ITEM, MENU_ITEM_MULTILINE]) {
      expect(cls).toContain("font-sans");
      expect(cls).not.toContain("font-mono");
    }
    expect(MENU_HEADER.split(" ")).toContain("octo-label");
    expect(MENU_HEADER).not.toMatch(/font-mono|tracking-\[/);
  });

  it("the Listbox reads in sans with icons, never serif or text glyphs", () => {
    render(
      <Listbox
        value="b"
        ariaLabel="Archetype"
        onChange={() => {}}
        options={[
          { value: "a", label: "Alpha" },
          { value: "b", label: "Beta", description: "The second one" },
        ]}
      />,
    );
    const trigger = screen.getByRole("combobox", { name: "Archetype" });
    expect(trigger.innerHTML).not.toContain("font-serif");
    expect(trigger.textContent).not.toContain("▾");
    expect(trigger.querySelector("svg")).not.toBeNull();
    fireEvent.click(trigger);
    const chosen = screen.getByRole("option", { name: /Beta/ });
    expect(chosen.textContent).not.toContain("✓");
    expect(chosen.querySelector("svg")).not.toBeNull();
    const list = screen.getByRole("listbox", { name: "Archetype" });
    expect(list.innerHTML).not.toContain("font-serif");
    expect(list.className).toContain("rounded-pop");
    expect(list.className).toContain("shadow-[var(--lift-float)]");
  });

  it("the switch lives with the primitives, and Settings keeps exporting the same one", () => {
    expect(SettingsSwitch).toBe(Switch);
  });
});

describe("rooms close with the quiet Esc Close", () => {
  it("RoomClose is a quiet button reading Esc and Close, named by its label", () => {
    const onClose = vi.fn();
    render(<RoomClose onClose={onClose} label="Close Mission Control" />);
    const close = screen.getByRole("button", { name: "Close Mission Control" });
    expect(close).toHaveAttribute("data-variant", "quiet");
    expect(close).toHaveAttribute("title", "Close Mission Control (Esc)");
    expect(close.textContent).toBe("EscClose");
    expect(close.className).not.toMatch(/uppercase|tracking-\[/);
    fireEvent.click(close);
    expect(onClose).toHaveBeenCalled();
  });
});

describe("a confirm on the dialog frame", () => {
  it("casts its confirm ink, gates it on the typed word, and never uses a rouge button", () => {
    const onConfirm = vi.fn();
    render(
      <ConfirmDialog
        title="Delete project?"
        body="This removes the project from Octopush."
        destructiveLabel="Delete project"
        requireInput="acme"
        onConfirm={onConfirm}
        onCancel={() => {}}
      />,
    );
    const title = screen.getByRole("heading", { name: "Delete project?" });
    expect(title.className).not.toContain("font-serif");
    const confirm = screen.getByRole("button", { name: "Delete project" });
    expect(confirm).toHaveAttribute("data-variant", "ink");
    expect(confirm.className).not.toContain("rouge");
    expect(confirm).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(confirm);
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "acme" } });
    expect(confirm).not.toHaveAttribute("aria-disabled");
    fireEvent.click(confirm);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveAttribute("data-variant", "quiet");
  });
});

describe("toasts are lifted cards", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetToastsForTest();
  });
  afterEach(() => {
    resetToastsForTest();
    vi.useRealTimers();
  });

  it("draws a panel card with a 12px corner on --lift-float, rising in; an error is an alert", () => {
    render(<ToastContainer />);
    act(() => {
      pushToast({ level: "success", title: "Pushed", action: { label: "View on GitHub", onClick: () => {} } });
      pushToast({ level: "error", title: "Push failed", body: "rejected" });
    });
    // The words are announced; the card around them holds the buttons too.
    const status = screen.getByRole("status").closest("[data-level='success']")!;
    for (const cls of ["bg-octo-panel", "rounded-card", "shadow-[var(--lift-float)]", "octo-rise-in", "border-octo-hairline-soft"]) {
      expect(status.className.split(" ")).toContain(cls);
    }
    expect(status.className).not.toMatch(/animate-in|slide-in|shadow-xl/);
    expect(screen.getByRole("button", { name: "View on GitHub" })).toHaveAttribute("data-variant", "ghost");
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Push failed");
    expect(alert.closest("[data-level='error']")!.className).toContain("border-octo-rouge/40");
    // Every icon in a toast is named by its card, and Dismiss is an icon button.
    expect(screen.getAllByRole("button", { name: "Dismiss notification" })).toHaveLength(2);
  });
});

describe("the command palette", () => {
  it("is the palette frame: label-voice headings, an icon per row, no glyph boxes, no serif", async () => {
    await act(async () => {
      render(<CommandPalette open onClose={vi.fn()} onNewSession={vi.fn()} onToggleTokens={vi.fn()} />);
    });
    const frame = document.querySelector(".octo-palette");
    expect(frame).not.toBeNull();
    expect(frame!.innerHTML).not.toContain("font-serif");
    expect(document.getElementById("cmdk-brass-styles")).toBeNull();
    const rows = Array.from(document.querySelectorAll("[cmdk-item]"));
    expect(rows.length).toBeGreaterThan(5);
    for (const row of rows) {
      // An icon (or a mission's mono monogram) leads each row.
      expect(row.querySelector("[data-palette-icon]")).not.toBeNull();
      expect(row.textContent).not.toMatch(/[❦◇▸↗↺◷¶⌶◐⇄]/);
    }
    // The query line closes it with a named icon button.
    expect(screen.getByRole("button", { name: /^Close\s+Esc$/ })).toBeInTheDocument();
  });

  it("the keyboard's row carries the selected ink and edge on itself, and its icon the brass (#1352 review)", async () => {
    await act(async () => {
      render(<CommandPalette open onClose={vi.fn()} onNewSession={vi.fn()} onToggleTokens={vi.fn()} />);
    });
    const selected = document.querySelector<HTMLElement>('[cmdk-item][aria-selected="true"]');
    expect(selected).not.toBeNull();
    const cls = selected!.className.split(/\s+/);
    expect(cls).toContain("aria-selected:text-octo-ivory");
    expect(cls).toContain(`aria-selected:${ACTIVE_ROW}`);
    expect(cls).toContain("group/palette-row");
    const icon = selected!.querySelector<Element>("[data-palette-icon]")!;
    expect(icon.getAttribute("class")).toContain("group-aria-selected/palette-row:text-octo-brass");
    // No rule in styles.css's components layer marks the row any more: it
    // lost to the row's own utilities.
    // @ts-expect-error node:fs is untyped in this project
    const fs = await import("node:fs");
    const css = fs.readFileSync("src/styles.css", "utf8") as string;
    expect(css).not.toMatch(/\[cmdk-item\]\[aria-selected/);
  });
});
