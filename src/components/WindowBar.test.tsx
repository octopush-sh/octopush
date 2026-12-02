import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { Plus } from "lucide-react";

const { openSheet, showUpgrade, hasFeature } = vi.hoisted(() => ({
  openSheet: vi.fn(),
  showUpgrade: vi.fn(),
  hasFeature: vi.fn(() => true),
}));
vi.mock("./RunsTray", () => ({ RunsTray: ({ onOpen }: { onOpen: () => void }) => <button type="button" onClick={onOpen}>1 needs you</button> }));
vi.mock("../hooks/useEntitlement", () => ({ useEntitlement: () => ({ hasFeature }) }));
vi.mock("../stores/historyStore", () => ({
  useHistoryStore: (sel: (s: { openSheet: () => void }) => unknown) => sel({ openSheet }),
}));
vi.mock("../stores/upgradeStore", () => ({
  useUpgradeStore: (sel: (s: { show: (x: unknown) => void }) => unknown) => sel({ show: showUpgrade }),
}));

import { WindowBar, type ModeAction } from "./WindowBar";
import { useScratchpadStore } from "../stores/scratchpadStore";
import barSrc from "./WindowBar.tsx?raw";
import overlayRoomSrc from "./primitives/OverlayRoom.tsx?raw";
import settingsSrc from "./Settings.tsx?raw";
import logbookSrc from "./LogbookRoom.tsx?raw";
import missionControlSrc from "./MissionControl.tsx?raw";
import newProjectSrc from "./NewProjectFlow.tsx?raw";
import quickViewSrc from "../quickview/QuickViewApp.tsx?raw";
import { WINDOW_CONTROLS_ROOM } from "../lib/windowControls";

/** The real stylesheet (Vitest blanks CSS imports, so read the file). */
async function readStylesCss(): Promise<string> {
  // @ts-expect-error node:fs is untyped in this project
  const fs = await import("node:fs");
  return fs.readFileSync("src/styles.css", "utf8");
}

function renderBar(over: Partial<React.ComponentProps<typeof WindowBar>> = {}) {
  const props: React.ComponentProps<typeof WindowBar> = {
    railCollapsed: false,
    onToggleRail: vi.fn(),
    identity: <span>sample-shop / main</span>,
    mode: "run",
    onModeChange: vi.fn(),
    tail: "2 terminals",
    action: null,
    onOpenMissionControl: vi.fn(),
    onToggleScratchpad: vi.fn(),
    companionOpen: true,
    onToggleCompanion: vi.fn(),
    ...over,
  };
  return { props, ...render(<WindowBar {...props} />) };
}

beforeEach(() => {
  vi.clearAllMocks();
  hasFeature.mockReturnValue(true);
  useScratchpadStore.setState({ isOpen: false });
});

describe("WindowBar (#1352)", () => {
  it("is one 44px bar in three tracks, the grid inside the query container", () => {
    renderBar();
    const bar = document.querySelector('[data-tour="window-bar"]')!;
    expect(bar.tagName).toBe("HEADER");
    expect(bar.className).toContain("h-[var(--bar-h)]");
    expect(bar.className).toContain("octo-bar");
    // The grid is the container's child, so the ladder can change its columns.
    const grid = bar.firstElementChild!;
    expect(grid).toHaveClass("octo-bar-grid");
    const tracks = Array.from(grid.children);
    expect(tracks).toHaveLength(3);
    // The switcher is the centre track.
    expect(tracks[1]).toHaveAttribute("role", "tablist");
  });

  it("drags the window from anywhere in the bar but its controls (#1354 review)", () => {
    const action: ModeAction = { label: "New chat", title: "Start a new conversation ⌘⌥N", icon: Plus, onClick: vi.fn(), tour: "bar-new-chat" };
    renderBar({ mode: "talk", action });
    const bar = document.querySelector('[data-tour="window-bar"]')!;
    // `deep`: every descendant drags, unless it is interactive (Tauri skips
    // buttons, links, tabs and focusable elements) or marked "false".
    expect(bar).toHaveAttribute("data-tauri-drag-region", "deep");
    // A bare (or "true") attribute below would stop the deep region for its
    // whole subtree, so nothing inside carries one.
    for (const el of bar.querySelectorAll("[data-tauri-drag-region]")) {
      expect(el.getAttribute("data-tauri-drag-region"), el.outerHTML.slice(0, 80)).toBe("false");
    }
    // No control asks to drag: each is left to Tauri's own skip, or says "false".
    const controls = bar.querySelectorAll("button, [role='tab'], a, input");
    expect(controls.length).toBeGreaterThan(5);
    for (const el of controls) {
      const value = el.getAttribute("data-tauri-drag-region");
      expect(value === null || value === "false", el.outerHTML.slice(0, 80)).toBe(true);
    }
  });

  it("leaves the traffic lights the room every room header leaves them: one class, one token (#1402)", () => {
    renderBar();
    const bar = document.querySelector('[data-tour="window-bar"]')!;
    const left = bar.firstElementChild!.firstElementChild as HTMLElement;
    // The room is the left track's padding, so the first thing in it is the
    // rail toggle; no spacer or literal width of its own.
    expect(left.className.split(/\s+/)).toContain(WINDOW_CONTROLS_ROOM);
    expect(left.firstElementChild).toHaveAttribute("data-tour", "bar-rail-toggle");
    expect(barSrc).not.toMatch(/w-\[\d+px\]\s+flex-none/);
    // The rooms and Quick View take the same class, not a copy of the value.
    for (const [name, src] of Object.entries({ OverlayRoom: overlayRoomSrc, QuickViewApp: quickViewSrc })) {
      expect(src, name).toContain("WINDOW_CONTROLS_ROOM");
      expect(src, name).not.toContain("--window-controls-w");
    }
    for (const [name, src] of Object.entries({ Settings: settingsSrc, LogbookRoom: logbookSrc, MissionControl: missionControlSrc, NewProjectFlow: newProjectSrc })) {
      expect(src, name).toContain("<RoomHeader");
      expect(src, name).not.toMatch(/h-\[52px\]/);
    }
    expect(WINDOW_CONTROLS_ROOM).toBe("pl-[var(--window-controls-w)]");
  });

  it("holds, left to right: the rail toggle, the identity; the switcher; the tail, fleet, action, Scratchpad, History, Companion", () => {
    const action: ModeAction = { label: "New chat", title: "Start a new conversation ⌘⌥N", icon: Plus, onClick: vi.fn(), tour: "bar-new-chat" };
    renderBar({ mode: "talk", action });
    const bar = document.querySelector('[data-tour="window-bar"]')!;
    const [left, , right] = Array.from(bar.firstElementChild!.children);
    expect(left.querySelector('[data-tour="bar-rail-toggle"]')).not.toBeNull();
    expect(left).toHaveTextContent("sample-shop / main");
    const order = Array.from(right.querySelectorAll("[data-tour], button")).map(
      (el) => el.getAttribute("data-tour") ?? el.textContent,
    );
    expect(order.filter((x, i) => order.indexOf(x) === i)).toEqual([
      "bar-tail",
      "1 needs you",
      "bar-new-chat",
      "bar-scratchpad",
      "bar-history",
      "bar-companion-toggle",
    ]);
  });

  it("folds and unfolds the rail from its toggle, named for what it will do", () => {
    const onToggleRail = vi.fn();
    const { rerender, props } = renderBar({ onToggleRail });
    fireEvent.click(screen.getByRole("button", { name: "Fold the rail" }));
    expect(onToggleRail).toHaveBeenCalled();
    rerender(<WindowBar {...props} railCollapsed />);
    expect(screen.getByRole("button", { name: "Unfold the rail" })).toHaveAttribute("title", "Unfold the rail");
  });

  it("toggles the Companion and says its key", () => {
    const onToggleCompanion = vi.fn();
    const { rerender, props } = renderBar({ onToggleCompanion });
    const toggle = screen.getByRole("button", { name: "Hide the Companion ⌘\\" });
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(toggle);
    expect(onToggleCompanion).toHaveBeenCalled();
    rerender(<WindowBar {...props} companionOpen={false} />);
    expect(screen.getByRole("button", { name: "Show the Companion ⌘\\" })).toHaveAttribute("aria-pressed", "false");
  });

  it("says why the Companion is folded when the panes folded it (it leaves no strip to say so, #1352)", () => {
    const { rerender, props } = renderBar({ companionOpen: false, companionFoldedForPanes: true });
    const toggle = screen.getByRole("button", { name: "Show the Companion ⌘\\ · folded to make room for the panes" });
    expect(toggle).toHaveAttribute("title", "Show the Companion ⌘\\ · folded to make room for the panes");
    // Open again (floated over the panes), it reads as any open Companion.
    rerender(<WindowBar {...props} companionOpen companionFoldedForPanes={false} />);
    expect(screen.getByRole("button", { name: "Hide the Companion ⌘\\" })).toBeInTheDocument();
  });

  it("opens the scratchpad and shows while it is open", () => {
    const onToggleScratchpad = vi.fn();
    renderBar({ onToggleScratchpad });
    fireEvent.click(screen.getByRole("button", { name: "Open the scratchpad" }));
    expect(onToggleScratchpad).toHaveBeenCalled();
  });

  it("opens History for Pro, and the upgrade sheet for Free", () => {
    renderBar();
    fireEvent.click(screen.getByRole("button", { name: "Run history across your Macs (Pro)" }));
    expect(openSheet).toHaveBeenCalled();
    hasFeature.mockReturnValue(false);
    fireEvent.click(screen.getByRole("button", { name: "Run history across your Macs (Pro)" }));
    expect(showUpgrade).toHaveBeenCalledWith({ feature: "history.sync", used: 0, limit: 0 });
  });

  it("opens Mission Control from the fleet chip", () => {
    const onOpenMissionControl = vi.fn();
    renderBar({ onOpenMissionControl });
    fireEvent.click(screen.getByRole("button", { name: "1 needs you" }));
    expect(onOpenMissionControl).toHaveBeenCalled();
  });

  it("casts the mode's one action as a raised sans button, and none in Review", () => {
    const onClick = vi.fn();
    const action: ModeAction = { label: "New chat", title: "Start a new conversation ⌘⌥N", icon: Plus, onClick, tour: "bar-new-chat" };
    const { rerender, props } = renderBar({ mode: "talk", action });
    const btn = screen.getByRole("button", { name: "New chat" });
    expect(btn).toHaveAttribute("data-variant", "raised");
    expect(btn).toHaveAttribute("title", "Start a new conversation ⌘⌥N");
    const skin = btn.className.split(/\s+/).filter((c) => !c.startsWith("focus-visible:")).join(" ");
    expect(skin).not.toMatch(/font-serif|brass/);
    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalled();
    rerender(<WindowBar {...props} mode="review" action={null} />);
    expect(screen.queryByRole("button", { name: "New chat" })).toBeNull();
  });

  it("shows the tail as a mono reading with its whole text in its title", () => {
    renderBar({ tail: "12k / 1M context", mode: "talk" });
    const tail = document.querySelector('[data-tour="bar-tail"]')!;
    expect(tail).toHaveAttribute("title", "12k / 1M context");
    expect(tail.querySelector(".font-mono")).toHaveTextContent("12k / 1M context");
    expect(tail).toHaveClass("octo-bar-tail");
  });

  it("truncates the tail in its own slot, so it can never push the controls (restored from the mode band)", async () => {
    renderBar({ tail: "a very long reading that would not fit", mode: "talk" });
    const reading = document.querySelector('[data-tour="bar-tail"] .font-mono')!;
    expect(reading).toHaveClass("min-w-0", "truncate");
    // The slot itself is elastic and shrinks to nothing (styles.css).
    const css = (await readStylesCss()).replace(/\/\*[\s\S]*?\*\//g, "");
    expect(css).toMatch(/\.octo-bar-tail\s*\{[^}]*min-width:\s*0;[^}]*flex:\s*1 1 auto/);
  });

  it("names the mode's action outright, so it keeps its name as an icon (≤ 1180px)", async () => {
    const action: ModeAction = { label: "Import crew", title: "Import a crew", icon: Plus, onClick: vi.fn(), tour: "bar-import-crew" };
    renderBar({ mode: "direct", action });
    const btn = screen.getByRole("button", { name: "Import crew" });
    expect(btn).toHaveAttribute("aria-label", "Import crew");
    expect(btn.querySelector(".octo-bar-action-label")).toHaveTextContent("Import crew");
    const css = (await readStylesCss()).replace(/\/\*[\s\S]*?\*\//g, "");
    const rung = css.match(/@container octo-bar \(max-width: 1180px\)\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
    expect(rung).toMatch(/\.octo-bar-action-label\s*\{[^}]*max-width:\s*0/);
  });

  it("with no workspace: no switcher, no identity, no tail, the rest still there", () => {
    renderBar({ mode: null, identity: null, tail: null });
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(document.querySelector('[data-tour="bar-tail"]')).toBeNull();
    expect(screen.getByRole("button", { name: "Fold the rail" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Run history across your Macs (Pro)" })).toBeInTheDocument();
  });

  it("names every icon-only control with a title and an aria-label", () => {
    renderBar();
    for (const btn of screen.getAllByRole("button")) {
      if (btn.textContent?.trim()) continue;
      expect(btn).toHaveAttribute("title");
      expect(btn).toHaveAttribute("aria-label");
    }
  });

  it("carries no literal colour, font or italic", () => {
    // Comments aside: they cite issues (#1352).
    const code = barSrc.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(code).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|font-family|italic/);
  });

  it("caps each mode label near its own width, so its collapse doesn't lag (restored from the mode band)", async () => {
    const css = (await readStylesCss()).replace(/\/\*[\s\S]*?\*\//g, "");
    expect(css).toMatch(/\.octo-demote\.octo-demote-mode-label\s*\{[^}]*max-width:\s*7ch;/);
  });

  it("centres the switcher while the left track keeps its floor, then moves it off centre (#1354 review)", async () => {
    const css = (await readStylesCss()).replace(/\/\*[\s\S]*?\*\//g, "");
    expect(css).toMatch(/\.octo-bar-grid\s*\{[^}]*grid-template-columns:\s*minmax\(var\(--bar-left-floor\),\s*1fr\)\s+auto\s+minmax\(0,\s*1fr\)/);
    // A fallback floor until the bar measures the real one (lib/barFloor.ts).
    expect(css).toMatch(/--bar-left-floor:\s*\d+px;/);
    // The project and the ticket key go first (the status bar names the
    // project; the chip keeps its icon, the key its name and title), at 1599px.
    const rung = css.match(/@container octo-bar \(max-width: 1599px\)\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
    expect(rung).toMatch(/\.octo-bar-project\s*\{[^}]*max-width:\s*0/);
    expect(rung).toMatch(/\.octo-bar-ticket-key\s*\{[^}]*max-width:\s*0/);
    // The popover's bridge is the real 14px gap, never the row above it.
    expect(css).toMatch(/\.octo-prov-pop::before\s*\{[^}]*top:\s*-14px;\s*height:\s*14px/);
    // The branch fact never goes under its icon's box, and a kept value adds
    // its readable minimum, so it is never a stub.
    expect(css).toMatch(/--bar-fact-min:\s*32px;/);
    expect(css).toMatch(/\.octo-prov\s*\{[^}]*min-width:\s*calc\(var\(--bar-fact-min\)\s*\+\s*var\(--bar-branch-need,\s*0px\)\)/);
  });

  it("measures its left track once ResizeObserver exists, and sets the floor and the shed flags on the grid", () => {
    const observed: Element[] = [];
    class FakeObserver {
      constructor(_cb: ResizeObserverCallback) {}
      observe(el: Element) { observed.push(el); }
      unobserve() {}
      disconnect() { observed.length = 0; }
    }
    vi.stubGlobal("ResizeObserver", FakeObserver);
    try {
      renderBar({ identity: <div className="octo-header"><span data-bar-optional="project">p</span></div> });
      const grid = screen.getByRole("banner").firstElementChild as HTMLElement;
      expect(grid).toHaveClass("octo-bar-grid");
      // jsdom lays nothing out: a 0px floor, and nothing kept that needs room.
      expect(grid.style.getPropertyValue("--bar-left-floor")).toBe("0px");
      for (const atom of ["branch", "meta", "ticket", "project"]) expect(grid.hasAttribute(`data-shed-${atom}`)).toBe(false);
      // It watches the track and each atom of the cluster.
      expect(observed.length).toBeGreaterThan(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("sheds each optional atom when the measured room says so, its gap with it", async () => {
    const css = (await readStylesCss()).replace(/\/\*[\s\S]*?\*\//g, "");
    for (const [flag, sel] of [
      ["project", "\\.octo-bar-rung\\.octo-bar-project"],
      ["ticket", "\\.octo-bar-rung\\.octo-bar-ticket-key"],
      ["meta", "\\.octo-bar-rung\\.octo-bar-rung-1439"],
      ["branch", "\\.octo-bar-branch"],
    ]) {
      expect(css).toMatch(new RegExp(`\\.octo-bar-grid\\[data-shed-${flag}\\] ${sel}[^{]*\\{[^}]*max-width:\\s*0[^}]*visibility:\\s*hidden`));
    }
    // A rung inside a chip eats the gap before it, so the measured floor is
    // exact and the chip closes up.
    expect(css).toMatch(/\.octo-bar-ticket-key, \.octo-bar-pr-number\s*\{\s*--rung-gap:\s*4px;/);
    expect(css).toMatch(/\.octo-bar-unstaged\s*\{\s*--rung-gap:\s*6px;/);
  });

  it("sheds on the spec's ladder: the tail and the PR number, the branch value, then the mode labels", async () => {
    const css = (await readStylesCss()).replace(/\/\*[\s\S]*?\*\//g, "");
    expect(css).toMatch(/\.octo-bar\s*\{[^}]*container-type:\s*inline-size;[^}]*container-name:\s*octo-bar/);
    const rung = (px: number) => css.match(new RegExp(`@container octo-bar \\(max-width: ${px}px\\)\\s*\\{([\\s\\S]*?)\\n\\}`))?.[1] ?? "";
    expect(rung(1439)).toMatch(/\.octo-bar-tail\s*\{[^}]*max-width:\s*0/);
    expect(rung(1439)).toMatch(/\.octo-bar-rung-1439\s*\{[^}]*max-width:\s*0/);
    expect(rung(1340)).toMatch(/\.octo-bar-branch\s*\{[^}]*max-width:\s*0/);
    expect(rung(1180)).toMatch(/\.octo-mode-seg:not\(\[aria-selected="true"\]\) > \.octo-demote-mode-label\s*\{[^}]*max-width:\s*0/);
    // A shed rung leaves the tab order: visibility flips after the tween.
    for (const px of [1439, 1340, 1180]) expect(rung(px)).toMatch(/visibility:\s*hidden/);
  });

  it("leaves no room behind a shed tail: its margin eats its own 6px and the track's gap (#1352 sweep)", async () => {
    renderBar({ tail: "3k / 200k context", mode: "talk" });
    const slot = document.querySelector('[data-tour="bar-tail"]')!;
    expect(slot).toHaveClass("mr-1.5");
    const track = slot.parentElement!;
    expect(track).toHaveClass("gap-1");
    const css = (await readStylesCss()).replace(/\/\*[\s\S]*?\*\//g, "");
    const rung = css.match(/@container octo-bar \(max-width: 1439px\)\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
    // 6px (mr-1.5) + 4px (gap-1) - 10px = 0: the fleet chip never starts
    // inside the grid's gap at 960px.
    expect(rung).toMatch(/\.octo-bar-tail\s*\{[^}]*margin-right:\s*-4px/);
    expect(css).toMatch(/\.octo-bar-tail\s*\{[^}]*transition:[^}]*margin-right/);
  });
});
