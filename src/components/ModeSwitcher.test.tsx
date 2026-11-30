import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { ModeSwitcher } from "./ModeSwitcher";
import { useAttentionStore } from "../stores/attentionStore";

// The switcher is the window bar's segmented tablist (#1352): every assertion
// of the old toggle-button group holds, on `tab` roles and `aria-selected`.
describe("ModeSwitcher", () => {
  beforeEach(() => {
    useAttentionStore.setState({ flagsByWs: {} });
  });

  it("renders all 4 modes as tabs of one tablist", () => {
    render(<ModeSwitcher mode="talk" onChange={vi.fn()} />);
    expect(screen.getByRole("tablist", { name: "Workspace mode" })).toHaveAttribute("data-tour", "mode-switcher");
    expect(screen.getByRole("tab", { name: /talk/i })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /run/i })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /review/i })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /direct/i })).toBeInTheDocument();
  });

  it("marks the active mode with aria-selected", () => {
    render(<ModeSwitcher mode="run" onChange={vi.fn()} />);
    expect(screen.getByRole("tab", { name: /talk/i })).toHaveAttribute("aria-selected", "false");
    expect(screen.getByRole("tab", { name: /run/i })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: /review/i })).toHaveAttribute("aria-selected", "false");
  });

  it("calls onChange with the clicked mode", () => {
    const onChange = vi.fn();
    render(<ModeSwitcher mode="talk" onChange={onChange} />);
    fireEvent.click(screen.getByRole("tab", { name: /review/i }));
    expect(onChange).toHaveBeenCalledWith("review");
  });

  it("is one tab stop, and its arrow keys move to a mode and open it", () => {
    const onChange = vi.fn();
    render(<ModeSwitcher mode="talk" onChange={onChange} />);
    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((t) => t.getAttribute("tabindex"))).toEqual(["-1", "0", "-1", "-1"]);
    const list = screen.getByRole("tablist");
    fireEvent.keyDown(list, { key: "ArrowRight" });
    expect(onChange).toHaveBeenLastCalledWith("review");
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Review" }));
    fireEvent.keyDown(list, { key: "ArrowLeft" });
    expect(onChange).toHaveBeenLastCalledWith("run");
    fireEvent.keyDown(list, { key: "End" });
    expect(onChange).toHaveBeenLastCalledWith("direct");
    fireEvent.keyDown(list, { key: "Home" });
    expect(onChange).toHaveBeenLastCalledWith("run");
  });

  it("lets a modified arrow through to the app's shortcuts", () => {
    const onChange = vi.fn();
    render(<ModeSwitcher mode="talk" onChange={onChange} />);
    const list = screen.getByRole("tablist");
    for (const mod of [{ metaKey: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true, altKey: true }]) {
      const ev = new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true, ...mod });
      list.dispatchEvent(ev);
      expect(ev.defaultPrevented, JSON.stringify(mod)).toBe(false);
    }
    expect(onChange).not.toHaveBeenCalled();
  });

  it("names every mode without its label, so an icon-only segment still has a name and a tooltip", () => {
    render(<ModeSwitcher mode="run" onChange={vi.fn()} />);
    for (const [name, title] of [
      ["Run", "Run (⌘⇧1)"],
      ["Talk", "Talk (⌘⇧2)"],
      ["Review", "Review (⌘⇧3)"],
      ["Direct", "Direct (⌘⇧D)"],
    ]) {
      const segment = screen.getByRole("tab", { name });
      expect(segment).toHaveAttribute("aria-label", name);
      expect(segment).toHaveAttribute("title", title);
      expect(segment.querySelector("svg")).not.toBeNull();
    }
  });

  it("numbers the shortcuts in the order the segments sit, left to right", () => {
    render(<ModeSwitcher mode="run" onChange={vi.fn()} />);
    expect(screen.getAllByRole("tab").map((s) => s.getAttribute("title"))).toEqual([
      "Run (⌘⇧1)",
      "Talk (⌘⇧2)",
      "Review (⌘⇧3)",
      "Direct (⌘⇧D)",
    ]);
  });

  it("puts each label on the bar's ladder; the selected one is the rung that never sheds", () => {
    render(<ModeSwitcher mode="review" onChange={vi.fn()} />);
    const segments = screen.getAllByRole("tab");
    expect(segments).toHaveLength(4);
    for (const segment of segments) {
      expect(segment.className).toContain("octo-mode-seg");
      const label = segment.querySelector(".octo-demote-mode-label")!;
      expect(label.className).toContain("octo-demote");
      expect(label).toHaveTextContent(segment.getAttribute("aria-label")!);
    }
    // The sheet sheds `.octo-mode-seg:not([aria-selected="true"])` labels only.
    expect(segments.filter((s) => s.getAttribute("aria-selected") === "true").map((s) => s.textContent)).toEqual(["Review"]);
  });

  it("wears the segmented control: sans, the chosen segment raised with its icon in brass", () => {
    render(<ModeSwitcher mode="talk" onChange={vi.fn()} />);
    const list = screen.getByRole("tablist");
    expect(list.className).toContain("border-octo-border-strong");
    expect(list.className).toContain("bg-octo-panel-2");
    const chosen = screen.getByRole("tab", { name: "Talk" });
    expect(chosen.className.split(/\s+/)).toEqual(expect.arrayContaining(["bg-octo-panel", "text-octo-ivory", "font-sans"]));
    expect(chosen.querySelector("svg")?.getAttribute("class")).toContain("text-octo-brass");
    const other = screen.getByRole("tab", { name: "Run" });
    expect(other.className).toContain("text-octo-mute");
    expect(other.querySelector("svg")?.getAttribute("class")).not.toContain("text-octo-brass");
    // No mono caps, no brass fill.
    for (const tab of screen.getAllByRole("tab")) {
      expect(tab.className).not.toMatch(/font-mono|uppercase|brass-ghost/);
    }
  });

  it("marks a mode that needs you with a brass dot, and says so, only off that mode", () => {
    useAttentionStore.setState({
      flagsByWs: { w1: { kind: "terminal", at: 1, since: 1 } as never },
    });
    const { rerender } = render(<ModeSwitcher mode="talk" onChange={vi.fn()} workspaceId="w1" />);
    const run = screen.getByRole("tab", { name: "Run needs your attention" });
    expect(run).toHaveAttribute("title", "Run needs your attention");
    expect(run.querySelector('[data-testid="mode-attention"]')).not.toBeNull();
    rerender(<ModeSwitcher mode="run" onChange={vi.fn()} workspaceId="w1" />);
    expect(screen.queryByTestId("mode-attention")).toBeNull();
  });
});
