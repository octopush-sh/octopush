import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const { ipcMock } = vi.hoisted(() => ({
  ipcMock: {
    getUpdateChannel: vi.fn(async () => "stable"),
    setUpdateChannel: vi.fn(async (c: string) => c),
    getSkippedUpdateVersion: vi.fn(async () => null),
    setSkippedUpdateVersion: vi.fn(async () => {}),
    updaterCheck: vi.fn(async () => null),
    updaterInstall: vi.fn(async () => {}),
    openFileInSystem: vi.fn(async () => {}),
  },
}));
vi.mock("../../lib/ipc", () => ({ ipc: ipcMock }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: vi.fn() }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: vi.fn(async () => "1.3.0") }));

import { AboutPane, REFERENCE_LINK_CLASS } from "./AboutPane";
import { useUpdaterStore } from "../../stores/updaterStore";

const INITIAL = useUpdaterStore.getState();

beforeEach(() => {
  vi.clearAllMocks();
  useUpdaterStore.setState({ ...INITIAL }, true);
});

describe("AboutPane — update channel", () => {
  it("carries the tour ids", () => {
    const { container } = render(<AboutPane />);
    expect(container.querySelector('[data-tour="about-update-channel"]')).not.toBeNull();
    expect(container.querySelector('[data-tour="about-check-updates"]')?.textContent).toMatch(/Look(ing)? for a newer version/);
  });

  it("words the update check as a sans phrase in the ghost recipe", () => {
    const { container } = render(<AboutPane />);
    const btn = container.querySelector('[data-tour="about-check-updates"]')!;
    // Atelier, refined (#1352, spec §4.8): pane actions that were serif are sans.
    expect(btn).toHaveClass("font-sans", "border-octo-border-strong");
    expect(btn).not.toHaveClass("font-serif");
    // An operable control is bounded by the strong border tier, never the hairline (WCAG 1.4.11).
    expect(btn).not.toHaveClass("border-octo-hairline");
    expect(btn).not.toHaveClass("font-mono");
    expect(btn).not.toHaveClass("uppercase");
  });

  it("shows the persisted channel and switches to beta (which checks)", async () => {
    ipcMock.getUpdateChannel.mockResolvedValueOnce("stable");
    render(<AboutPane />);
    const beta = screen.getByRole("radio", { name: "Beta" });
    expect(screen.getByRole("radio", { name: "Stable" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByText(/Beta gets the nightly builds first/)).toBeInTheDocument();
    await waitFor(() => expect(useUpdaterStore.getState().phase).not.toBe("checking"));
    ipcMock.updaterCheck.mockClear();
    fireEvent.click(beta);
    await waitFor(() => expect(ipcMock.setUpdateChannel).toHaveBeenCalledWith("beta"));
    await waitFor(() => expect(ipcMock.updaterCheck).toHaveBeenCalled());
    expect(screen.getByRole("radio", { name: "Beta" })).toHaveAttribute("aria-checked", "true");
  });

  it("arrowing across the update channel neither saves it nor starts a check; Enter or a click does", async () => {
    render(<AboutPane />);
    await waitFor(() => expect(useUpdaterStore.getState().phase).not.toBe("checking"));
    ipcMock.updaterCheck.mockClear();
    ipcMock.setUpdateChannel.mockClear();
    const stable = screen.getByRole("radio", { name: "Stable" });
    const beta = screen.getByRole("radio", { name: "Beta" });
    const group = screen.getByRole("radiogroup", { name: "Update channel" });
    stable.focus();
    fireEvent.keyDown(group, { key: "ArrowRight" });
    expect(beta).toHaveFocus();
    fireEvent.keyDown(group, { key: "ArrowLeft" });
    fireEvent.keyDown(group, { key: "End" });
    expect(ipcMock.setUpdateChannel).not.toHaveBeenCalled();
    expect(ipcMock.updaterCheck).not.toHaveBeenCalled();
    expect(stable).toHaveAttribute("aria-checked", "true");
    // Choosing is a click (Enter and Space click a focused button).
    fireEvent.click(beta);
    await waitFor(() => expect(ipcMock.setUpdateChannel).toHaveBeenCalledWith("beta"));
  });

  it("renders an available update's notes as Markdown", () => {
    useUpdaterStore.setState({
      phase: "available",
      currentVersion: "1.3.0",
      update: { version: "1.4.0", currentVersion: "1.3.0", date: null, body: "## Fixes\n- **Faster**", channel: "beta" },
    });
    render(<AboutPane />);
    expect(screen.getByRole("heading", { name: "Fixes" })).toBeInTheDocument();
    expect(screen.getByText("Faster").tagName).toBe("STRONG");
  });
});

describe("AboutPane — reference links (#560)", () => {
  it("renders both links in sage with an underline that turns ivory on hover, motion-safe", () => {
    const { container } = render(<AboutPane />);
    const repo = screen.getByText("github.com/octopush-sh/octopush");
    const notes = container.querySelector('[data-tour="about-whats-new"]')!;
    for (const el of [repo, notes]) {
      expect(el).toHaveClass(...REFERENCE_LINK_CLASS.split(" "));
      expect(el).toHaveClass("text-octo-sage", "hover:decoration-octo-ivory", "motion-reduce:transition-none");
      expect(el).not.toHaveClass("text-octo-brass");
    }
  });

  it("sets both links in the same sans voice (#876)", () => {
    const { container } = render(<AboutPane />);
    const repo = screen.getByText("github.com/octopush-sh/octopush");
    const notes = container.querySelector('[data-tour="about-whats-new"]')!;
    for (const el of [repo, notes]) {
      expect(el).not.toHaveClass("font-serif");
      expect(el).not.toHaveClass("font-mono");
    }
    expect(notes.className).not.toMatch(/text-\[\d+px\]/);
  });
});

describe("AboutPane — acknowledgements (#1403)", () => {
  it("lists each bundled font with its copyright notice", () => {
    const { container } = render(<AboutPane />);
    const section = container.querySelector('[data-tour="about-acknowledgements"]')!;
    expect(section).not.toBeNull();
    expect(screen.getByRole("heading", { name: "Acknowledgements" })).toBeInTheDocument();
    for (const name of ["Spectral", "JetBrains Mono", "Fraunces"]) expect(section.textContent).toContain(name);
    expect(section.textContent).toContain("Copyright 2020 The JetBrains Mono Project Authors");
    expect(section.textContent).toContain("Copyright 2017 The Spectral Project Authors");
  });

  it("folds the full license text until asked, then shows it", () => {
    render(<AboutPane />);
    const buttons = screen.getAllByRole("button", { name: "Read the license" });
    expect(buttons).toHaveLength(3);
    const mono = screen.getByLabelText("JetBrains Mono license");
    expect(mono.textContent).toContain("SIL OPEN FONT LICENSE Version 1.1");
    // The fold is the Reveal primitive: the button controls it, it hides and inerts the text.
    const fold = mono.closest("[aria-hidden]")!;
    expect(fold.id).not.toBe("");
    const toggle = buttons.find((b) => b.getAttribute("aria-controls") === fold.id)!;
    expect(toggle).toBeDefined();
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(fold).toHaveAttribute("aria-hidden", "true");
    expect(mono.parentElement).toHaveAttribute("inert");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveTextContent("Hide the license");
    expect(fold).toHaveAttribute("aria-hidden", "false");
    expect(mono.parentElement).not.toHaveAttribute("inert");
  });
});

describe("AboutPane — last checked (#876)", () => {
  it("says when it last checked once, beside the status line", () => {
    useUpdaterStore.setState({ phase: "no-update", currentVersion: "1.3.0", lastCheckedAt: Date.now() });
    render(<AboutPane />);
    expect(screen.getByText(/^Checked /)).toBeInTheDocument();
    expect(screen.queryByText(/Last checked for updates/)).toBeNull();
  });
});
