/**
 * Tests for the settings switch: it has no text of its own, so it must carry
 * the setting's name as both its accessible name and its tooltip — in a
 * ToggleRow and on its own.
 */
import { describe, it, expect, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { PaneHeader, SectionTitle, SettingRow, SettingsCard, Switch, ToggleRow, usd } from "./shared";

describe("usd — the Usage page's dollar figure", () => {
  it("keeps cents under $100 and whole dollars from there, grouped", () => {
    expect(usd(4.2)).toBe("$4.20");
    expect(usd(99.5)).toBe("$99.50");
    expect(usd(100)).toBe("$100");
    expect(usd(12843)).toBe("$12,843");
    expect(usd(12843.27)).toBe("$12,843");
  });
});

describe("Switch", () => {
  it("is named by ariaLabel and uses it as its tooltip", () => {
    render(<Switch checked={false} onChange={vi.fn()} ariaLabel="Limit rounds" />);
    const sw = screen.getByRole("switch", { name: "Limit rounds" });
    expect(sw).toHaveAttribute("aria-label", "Limit rounds");
    expect(sw).toHaveAttribute("title", "Limit rounds");
    // 30 × 18 (Atelier, refined, #1352, spec §2.3), with the one focus ring.
    expect(sw.className).toContain("h-[18px] w-[30px]");
    expect(sw.className).toContain("focus-visible:outline-octo-brass");
  });

  it("prefers a specific title over the label for the tooltip", () => {
    render(<Switch checked onChange={vi.fn()} ariaLabel="Sync" title="Pro only" />);
    const sw = screen.getByRole("switch", { name: "Sync" });
    expect(sw).toHaveAttribute("title", "Pro only");
  });
});

describe("ToggleRow", () => {
  it("names its switch with the row's label and gives it a tooltip", () => {
    render(
      <ToggleRow
        label="Play a sound"
        description="When a run needs you."
        checked
        onChange={vi.fn()}
      />,
    );
    const sw = screen.getByRole("switch", { name: "Play a sound" });
    expect(sw).toHaveAttribute("title", "Play a sound");
  });

  it("passes a disabled row's reason through as the switch tooltip", () => {
    render(
      <ToggleRow
        label="Sync run history"
        checked={false}
        onChange={vi.fn()}
        disabled
        title="Available on Pro"
      />,
    );
    const sw = screen.getByRole("switch", { name: "Sync run history" });
    expect(sw).toHaveAttribute("title", "Available on Pro");
    expect(sw).toBeDisabled();
  });

  it("dims only an unavailable row; a busy row blocks clicks at full ink", () => {
    const { rerender } = render(
      <ToggleRow label="Sync" checked={false} onChange={vi.fn()} testId="t" />,
    );
    const row = () => screen.getByTestId("t").closest("label")!;
    expect(row()).not.toHaveClass("opacity-55");
    rerender(<ToggleRow label="Sync" checked={false} onChange={vi.fn()} testId="t" busy />);
    expect(row()).not.toHaveClass("opacity-55");
    expect(row()).toHaveAttribute("aria-busy", "true");
    expect(row()).toHaveClass("cursor-progress");
    expect(row()).not.toHaveClass("cursor-pointer");
    expect(screen.getByTestId("t")).toBeDisabled();
    rerender(<ToggleRow label="Sync" checked={false} onChange={vi.fn()} testId="t" disabled />);
    expect(row()).toHaveClass("opacity-55");
    expect(row()).toHaveAttribute("aria-disabled", "true");
  });
});

describe("the pane grammar (Atelier, refined, #1352)", () => {
  it("heads a pane with one serif headline and a sans line, no eyebrow", () => {
    render(<PaneHeader title="Editor" lead="The editor in Review." />);
    const h = screen.getByRole("heading", { level: 2, name: "Editor" });
    expect(h).toHaveClass("font-serif", "text-[24px]");
    expect(screen.getByText("The editor in Review.")).not.toHaveClass("font-serif");
    expect(document.querySelector(".font-mono")).toBeNull();
  });

  it("titles a section in sans 12.5/600, not in mono caps or brass", () => {
    render(<SectionTitle help="One line.">Attention</SectionTitle>);
    const t = screen.getByRole("heading", { level: 3, name: "Attention" });
    expect(t).toHaveClass("text-[12.5px]", "font-semibold", "text-octo-ivory");
    expect(t.className).not.toMatch(/font-mono|uppercase|brass/);
    expect(screen.getByText("One line.")).toHaveClass("text-octo-sage");
  });

  it("frames rows in a panel card split by the soft hairline", () => {
    render(
      <SettingsCard testId="card">
        <SettingRow title="Font size" help="From 10 to 22." control={<button type="button">13</button>} />
        <ToggleRow label="Word wrap" checked={false} onChange={vi.fn()} />
      </SettingsCard>,
    );
    const card = screen.getByTestId("card");
    expect(card).toHaveClass("bg-octo-panel", "rounded-card", "border-octo-hairline-soft", "divide-octo-hairline-soft");
    expect(within(card).getByText("Font size")).toHaveClass("font-medium");
    expect(within(card).getByText("Font size").className).not.toContain("font-serif");
    expect(within(card).getByRole("button", { name: "13" })).toBeInTheDocument();
    expect(within(card).getByRole("switch", { name: "Word wrap" })).toBeInTheDocument();
  });

  it("labels a row's field with its title", () => {
    render(<SettingRow title="Editor command" htmlFor="cmd" control={<input id="cmd" />} />);
    expect(screen.getByLabelText("Editor command")).toHaveAttribute("id", "cmd");
  });
});
