import { describe, it, expect, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { SessionHeaderLine } from "./SessionHeader";
import { useProvidersStore } from "../../stores/providersStore";
import type { SessionHeaderFacts } from "../../lib/sessionHeader";
import type { ProviderConfig } from "../../lib/types";

const FACTS: SessionHeaderFacts = {
  cli: "claude",
  name: "Claude Code",
  version: "2.1.330",
  model: "claude-opus-5-5",
  path: "~/code/sample-app",
  fullPath: "/Users/sample-person/code/sample-app",
};

beforeEach(() => {
  // A loaded catalog: the line never asks the backend for it.
  useProvidersStore.setState({ providers: [], loaded: true });
});

describe("SessionHeaderLine", () => {
  it("names the agent, its version, its model and the worktree", () => {
    render(<SessionHeaderLine facts={FACTS} ground="theme" />);
    expect(screen.getByTestId("session-header-name")).toHaveTextContent("Claude Code");
    expect(screen.getByTestId("session-header-version")).toHaveTextContent("2.1.330");
    expect(screen.getByTestId("session-header-model")).toHaveTextContent("claude-opus-5-5");
    expect(screen.getByTestId("session-header-path")).toHaveAttribute("title", FACTS.fullPath);
    expect(screen.getByTestId("session-header-path")).toHaveTextContent("~/code/sample-app");
  });

  it("omits a version and a model it doesn't know, with their separators", () => {
    const { container } = render(<SessionHeaderLine facts={{ ...FACTS, version: null, model: null }} ground="theme" />);
    expect(screen.queryByTestId("session-header-version")).toBeNull();
    expect(screen.queryByTestId("session-header-model")).toBeNull();
    // One separator left: the one before the path.
    expect(container.textContent?.match(/·/g)).toHaveLength(1);
  });

  it("says hooks are off, with the full line as its tooltip, only when told", () => {
    const line =
      "Your Claude Code settings turn hooks off (disableAllHooks in ~/.claude/settings.json), so Run panes fall back to the terminal bell to notice when Claude waits on you.";
    const { rerender } = render(<SessionHeaderLine facts={FACTS} ground="theme" />);
    expect(screen.queryByTestId("session-header-hooks-off")).toBeNull();
    rerender(<SessionHeaderLine facts={FACTS} ground="theme" hooksOff={line} />);
    const fact = screen.getByTestId("session-header-hooks-off");
    expect(fact).toHaveTextContent("hooks off");
    expect(fact).toHaveAttribute("title", line);
  });

  it("shows the catalog's name for the model when it has one", () => {
    useProvidersStore.setState({
      loaded: true,
      providers: [{ name: "anthropic", models: [{ id: "claude-opus-5-5", displayName: "Opus 5.5" }] } as unknown as ProviderConfig],
    });
    render(<SessionHeaderLine facts={FACTS} ground="theme" />);
    expect(screen.getByTestId("session-header-model")).toHaveTextContent("Opus 5.5");
    expect(screen.getByTestId("session-header-model").getAttribute("title")).toContain("claude-opus-5-5");
  });

  it("gives its icon a tooltip and a name", () => {
    render(<SessionHeaderLine facts={FACTS} ground="theme" />);
    const icon = screen.getByRole("img", { name: "Agent CLI" });
    expect(icon).toHaveAttribute("title", "Agent CLI");
  });

  it("takes the other ground's ink on the other ground, where the theme's mute fails", () => {
    render(<SessionHeaderLine facts={FACTS} ground="other" />);
    const line = screen.getByTestId("session-header");
    expect(line.className).toContain("bg-octo-terminal-alt-bg");
    expect(screen.getByTestId("session-header-name").className).toContain("text-octo-terminal-alt-fg");
    expect(line.innerHTML).not.toContain("text-octo-mute");
  });
});
