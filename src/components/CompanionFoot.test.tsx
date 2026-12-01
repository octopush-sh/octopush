import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";

const logbook = vi.hoisted(() => ({
  value: {
    missionId: "m1" as string | null,
    loaded: true,
    row: { missionId: "m1", hoursSecs: 7800, costUsd: 3.93, savingsUsd: 1.1, runsCount: 1, messagesCount: 2 } as
      | { missionId: string; hoursSecs: number; costUsd: number; savingsUsd: number; runsCount: number; messagesCount: number }
      | null,
  },
}));
vi.mock("../hooks/useMissionLogbook", () => ({ useMissionLogbook: () => logbook.value }));

const { CompanionFoot } = await import("./CompanionFoot");

beforeEach(() => {
  logbook.value = {
    missionId: "m1",
    loaded: true,
    row: { missionId: "m1", hoursSecs: 7800, costUsd: 3.93, savingsUsd: 1.1, runsCount: 1, messagesCount: 2 },
  };
});

describe("CompanionFoot — the mission line", () => {
  it("reads Worked · saved · spend, the spend in ivory (not brass) beside verdigris savings", () => {
    render(<CompanionFoot workspaceId="w1" />);
    const foot = screen.getByTestId("companion-foot");
    expect(foot).toHaveAttribute("data-tour", "companion-mission-foot");
    expect(foot).toHaveTextContent("Worked 2h 10m");
    const spend = screen.getByTitle("Spend on this mission");
    expect(spend.textContent).toBe("$3.93");
    expect(spend).toHaveClass("octo-tabular", "text-octo-ivory");
    expect(spend.className).not.toContain("brass");
    const saved = screen.getByTitle("Saved vs an all-premium baseline");
    expect(saved).toHaveTextContent("saved $1.10");
    expect(saved).toHaveClass("text-octo-verdigris");
    // Pinned at the foot: a hairline above, no frame.
    expect(foot).toHaveClass("border-t", "border-octo-hairline-soft", "h-9");
  });

  it("opens the Logbook when the owner wires it", () => {
    const onOpenLogbook = vi.fn();
    render(<CompanionFoot workspaceId="w1" onOpenLogbook={onOpenLogbook} />);
    const foot = screen.getByRole("button", { name: /Worked 2h 10m/ });
    expect(foot).toHaveAttribute("title", "This mission's logbook. Opens the Logbook ⌘⇧L");
    fireEvent.click(foot);
    expect(onOpenLogbook).toHaveBeenCalledTimes(1);
  });

  it("leaves the saving out when there is none, and says so when nothing is recorded", () => {
    logbook.value = { ...logbook.value, row: { ...logbook.value.row!, savingsUsd: 0 } };
    const { rerender } = render(<CompanionFoot workspaceId="w1" />);
    expect(screen.queryByTitle("Saved vs an all-premium baseline")).toBeNull();
    logbook.value = { missionId: "m1", loaded: true, row: null };
    rerender(<CompanionFoot workspaceId="w1" />);
    expect(screen.getByTestId("companion-foot")).toHaveTextContent("No work recorded yet.");
  });

  it("is not drawn for a workspace with no mission", () => {
    logbook.value = { missionId: null, loaded: true, row: null };
    const { container } = render(<CompanionFoot workspaceId="w1" onOpenLogbook={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });
});
