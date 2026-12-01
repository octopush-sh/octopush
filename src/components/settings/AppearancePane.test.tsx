/**
 * Tests for the Appearance theme picker: cards render from the theme list with
 * title-case names, legacy themes sit in their own group, the
 * active theme is marked, selecting a card applies it, and the card carries no
 * hex caption (the swatch is the preview — Minimalism doctrine).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, within, act } from "@testing-library/react";
import type { ThemeConfig } from "../../lib/types";
import { useThemeStore } from "../../stores/themeStore";
import { useTerminalPrefs } from "../../stores/terminalPrefsStore";
import { AppearancePane } from "./AppearancePane";

function theme(name: string, accent: string): ThemeConfig {
  return {
    name,
    bg: "#0c0a08", panel: "#14110d", panel2: "#1a160f", border: "#2a2419",
    accent, accentDim: "#e8c39a",
    text: "#f4ecdb", textDim: "#95897a", textMuted: "#8c7f6c",
    success: "#8fc9a8", warning: "#dfae4a", danger: "#d18b8b",
  } as ThemeConfig;
}

// Ids exactly as theme.rs ships them — lowercase, hyphenated.
const ATELIER = theme("atelier", "#d4a574");
const VELLUM = theme("vellum", "#b08968");
const PORCELAIN = theme("porcelain-indigo", "#d4a5b8");
const MIDNIGHT = theme("midnight", "#58a6ff");
const SOLARIZED = theme("solarized-dark", "#268bd2");

const applyMock = vi.fn().mockResolvedValue(undefined);

beforeEach(() => {
  vi.clearAllMocks();
  useThemeStore.setState({ themes: [ATELIER, VELLUM], theme: ATELIER, apply: applyMock });
  useTerminalPrefs.setState({ ground: "theme" });
});

describe("AppearancePane — theme cards", () => {
  it("renders a card per theme, named in title case", () => {
    render(<AppearancePane />);
    expect(screen.getByText("Atelier")).toBeInTheDocument();
    expect(screen.getByText("Vellum")).toBeInTheDocument();
    expect(screen.queryByText("atelier")).not.toBeInTheDocument();
  });

  it("lists legacy themes in their own group and says so in the lead", () => {
    useThemeStore.setState({ themes: [ATELIER, PORCELAIN, MIDNIGHT, SOLARIZED] });
    const { container } = render(<AppearancePane />);
    const legacy = container.querySelector('[data-tour="settings-appearance-legacy"]')!;
    expect(legacy).not.toBeNull();
    expect(within(legacy as HTMLElement).getByText("Midnight")).toBeInTheDocument();
    expect(within(legacy as HTMLElement).getByText("Solarized Dark")).toBeInTheDocument();
    expect(within(legacy as HTMLElement).queryByText("Atelier")).not.toBeInTheDocument();
    expect(screen.getByText("Porcelain & Indigo")).toBeInTheDocument();
    expect(screen.getByText(/legacy themes are listed below/i)).toBeInTheDocument();
  });

  it("does not mention legacy themes when none are listed", () => {
    const { container } = render(<AppearancePane />);
    expect(container.querySelector('[data-tour="settings-appearance-legacy"]')).toBeNull();
    expect(screen.queryByText(/legacy/i)).not.toBeInTheDocument();
  });

  it("selecting a legacy card applies it", () => {
    useThemeStore.setState({ themes: [ATELIER, MIDNIGHT] });
    render(<AppearancePane />);
    fireEvent.click(screen.getByRole("radio", { name: /Midnight/ }));
    expect(applyMock).toHaveBeenCalledWith(MIDNIGHT);
  });

  it("marks the active theme and not the others", () => {
    render(<AppearancePane />);
    expect(screen.getByRole("radio", { name: /Atelier/ })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("radio", { name: /Vellum/ })).toHaveAttribute("aria-checked", "false");
  });

  it("selecting a card applies that theme", () => {
    render(<AppearancePane />);
    fireEvent.click(screen.getByRole("radio", { name: /Vellum/ }));
    expect(applyMock).toHaveBeenCalledWith(VELLUM);
  });

  it("does not print a hex accent caption", () => {
    render(<AppearancePane />);
    expect(screen.queryByText(/accent #/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/#d4a574/i)).not.toBeInTheDocument();
  });

  it("is a radiogroup with one tab stop whose arrows move without applying", () => {
    useThemeStore.setState({ themes: [ATELIER, VELLUM, PORCELAIN] });
    render(<AppearancePane />);
    const group = screen.getByRole("radiogroup", { name: "Theme" });
    const [atelier, vellum, porcelain] = within(group).getAllByRole("radio");
    expect(atelier).toHaveAttribute("tabindex", "0");
    expect(vellum).toHaveAttribute("tabindex", "-1");
    atelier.focus();
    fireEvent.keyDown(atelier, { key: "ArrowRight" });
    expect(vellum).toHaveFocus();
    fireEvent.keyDown(vellum, { key: "ArrowDown" });
    expect(porcelain).toHaveFocus();
    fireEvent.keyDown(porcelain, { key: "Home" });
    expect(atelier).toHaveFocus();
    // Choosing repaints the window: it waits for Enter, Space or a click.
    expect(applyMock).not.toHaveBeenCalled();
  });

  it("moves with Left, Up and End, and wraps at both ends, still without applying", () => {
    useThemeStore.setState({ themes: [ATELIER, VELLUM, PORCELAIN, MIDNIGHT], theme: ATELIER });
    render(<AppearancePane />);
    // Midnight is legacy: the family grid holds Atelier, Vellum, Porcelain.
    const group = screen.getByRole("radiogroup", { name: "Theme" });
    const [atelier, vellum, porcelain] = within(group).getAllByRole("radio");
    atelier.focus();
    // Wraps backwards from the first card to the last.
    fireEvent.keyDown(atelier, { key: "ArrowLeft" });
    expect(porcelain).toHaveFocus();
    // Wraps forwards from the last card to the first.
    fireEvent.keyDown(porcelain, { key: "ArrowRight" });
    expect(atelier).toHaveFocus();
    fireEvent.keyDown(atelier, { key: "End" });
    expect(porcelain).toHaveFocus();
    // Up goes back a row (two columns) and stops at the top.
    fireEvent.keyDown(porcelain, { key: "ArrowUp" });
    expect(atelier).toHaveFocus();
    fireEvent.keyDown(atelier, { key: "ArrowUp" });
    expect(atelier).toHaveFocus();
    fireEvent.keyDown(atelier, { key: "ArrowRight" });
    fireEvent.keyDown(vellum, { key: "ArrowLeft" });
    expect(atelier).toHaveFocus();
    expect(applyMock).not.toHaveBeenCalled();
  });

  it("marks the chosen card with a brass-dim edge, never a brass fill", () => {
    render(<AppearancePane />);
    const chosen = screen.getByRole("radio", { name: /Atelier/ });
    expect(chosen.className).toContain("border-[var(--brass-dim)]");
    expect(chosen.className).not.toContain("brass-ghost");
    expect(screen.getByLabelText("Active theme")).toHaveAttribute("title", "The current theme");
  });
});

describe("AppearancePane — the terminal ground (#1352, spec §3.11)", () => {
  it("offers the theme's ground or the other one, under the themes, following the choice", () => {
    const { container } = render(<AppearancePane />);
    const section = container.querySelector('[data-tour="settings-appearance-terminal-ground"]') as HTMLElement;
    expect(section).not.toBeNull();
    expect(within(section).getByText("Terminal ground")).toBeInTheDocument();
    expect(within(section).getByText(/Follow the theme, or always use the other ground/)).toBeInTheDocument();
    const group = within(section).getByRole("radiogroup", { name: "Terminal ground" });
    const [themeGround, other] = within(group).getAllByRole("radio");
    expect(themeGround).toHaveTextContent("Theme");
    expect(themeGround).toHaveAttribute("aria-checked", "true");
    expect(other).toHaveTextContent("Other");

    fireEvent.click(other);
    expect(useTerminalPrefs.getState().ground).toBe("other");
    expect(other).toHaveAttribute("aria-checked", "true");
    expect(themeGround).toHaveAttribute("aria-checked", "false");
  });

  it("is the same choice as the Run card's toggle", () => {
    render(<AppearancePane />);
    act(() => useTerminalPrefs.getState().toggleGround());
    expect(screen.getByRole("radio", { name: "Other" })).toHaveAttribute("aria-checked", "true");
  });
});
