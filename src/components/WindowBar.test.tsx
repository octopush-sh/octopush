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
  it("is one 44px bar, the window's drag region, in three tracks that centre the switcher", () => {
    renderBar();
    const bar = document.querySelector('[data-tour="window-bar"]')!;
    expect(bar.tagName).toBe("HEADER");
    expect(bar).toHaveAttribute("data-tauri-drag-region");
    expect(bar.className).toContain("h-[var(--bar-h)]");
    expect(bar.className).toContain("grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]");
    expect(bar.className).toContain("octo-bar");
    // Each track is a drag region too: the attribute marks only its element.
    const tracks = Array.from(bar.children);
    expect(tracks).toHaveLength(3);
    expect(tracks[0]).toHaveAttribute("data-tauri-drag-region");
    expect(tracks[2]).toHaveAttribute("data-tauri-drag-region");
    // The switcher is the centre track.
    expect(tracks[1]).toHaveAttribute("role", "tablist");
  });

  it("holds, left to right: the rail toggle, the identity; the switcher; the tail, fleet, action, Scratchpad, History, Companion", () => {
    const action: ModeAction = { label: "New session", title: "Open a new session", icon: Plus, onClick: vi.fn(), tour: "bar-new-session" };
    renderBar({ action });
    const bar = document.querySelector('[data-tour="window-bar"]')!;
    const [left, , right] = Array.from(bar.children);
    expect(left.querySelector('[data-tour="bar-rail-toggle"]')).not.toBeNull();
    expect(left).toHaveTextContent("sample-shop / main");
    const order = Array.from(right.querySelectorAll("[data-tour], button")).map(
      (el) => el.getAttribute("data-tour") ?? el.textContent,
    );
    expect(order.filter((x, i) => order.indexOf(x) === i)).toEqual([
      "bar-tail",
      "1 needs you",
      "bar-new-session",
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
});
