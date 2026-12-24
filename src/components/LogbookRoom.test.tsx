import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { LogbookRoom, optionLabelFits } from "./LogbookRoom";
import { MidTruncate } from "./primitives/MidTruncate";
import { expectRoomHeader } from "./primitives/roomHeaderExpect";
import type { ProductionFigures, ProductionMetrics, ProjectInfo } from "../lib/types";
import { useEntitlementStore } from "../stores/entitlementStore";
import { useWorkspaceStore } from "../stores/workspaceStore";

vi.mock("../lib/ipc", () => ({
  ipc: { logbookSummary: vi.fn(), productionMetrics: vi.fn() },
}));

import { ipc } from "../lib/ipc";
const logbookSummaryMock = vi.mocked(ipc.logbookSummary);
const productionMock = vi.mocked(ipc.productionMetrics);

const FIGURES: ProductionFigures = {
  missions: 0, opened: 0, shipped: 0, unmerged: 0, unchecked: 0, leadMedianSecs: null, leadP90Secs: null,
  crewed: 0, firstPass: 0, sendBacks: 0, shippedPriced: 0, shippedUsd: 0, unmergedPriced: 0, unmergedUsd: 0,
};
const production = (over: Partial<ProductionFigures> = {}): ProductionMetrics => ({
  crews: [{ id: "bug-fix", name: "Bug Fix" }],
  current: { ...FIGURES, ...over },
  previous: FIGURES,
});

function setPlan(features: string[]) {
  useEntitlementStore.setState({
    entitlement: {
      plan: features.length ? "pro" : "free",
      features,
      directRunsPerMonth: null,
    },
    loaded: true,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  logbookSummaryMock.mockResolvedValue([]);
  productionMock.mockResolvedValue({ crews: [], current: FIGURES, previous: null });
});

describe("LogbookRoom", () => {
  it("shows the upsell and never fetches for a free user (the Pro boundary)", () => {
    setPlan([]);
    render(<LogbookRoom open onClose={vi.fn()} project={null} />);
    expect(screen.getByText("Open the full logbook with Pro")).toBeInTheDocument();
    expect(logbookSummaryMock).not.toHaveBeenCalled();
  });

  it("draws the upsell CTA as the ink button: everyday, not ceremonial, never solid brass (#1352)", () => {
    setPlan([]);
    render(<LogbookRoom open onClose={vi.fn()} project={null} />);
    const cta = screen.getByRole("button", { name: "Open the full logbook with Pro" });
    expect(cta).toHaveAttribute("data-variant", "ink");
    expect(cta.className).toContain("bg-octo-ink-fill");
    expect(cta.className).not.toContain("font-serif");
    expect(cta.className).not.toMatch(/(^|\s)bg-octo-brass(\s|$)/);
    expect(screen.queryByText("Upgrade to Pro")).not.toBeInTheDocument();
  });

  it("heads the room with a RoomHeader whose every wrapped line is a bar-height line (#1402)", async () => {
    setPlan(["logbook.reports"]);
    render(<LogbookRoom open onClose={vi.fn()} project={{ id: "p1", name: "sample-project" } as ProjectInfo} />);
    await waitFor(() => expect(logbookSummaryMock).toHaveBeenCalled());
    const header = expectRoomHeader(screen.getByRole("region", { name: "Logbook" }));
    expect(header).toHaveClass("flex-wrap");
    // Each item is a `--bar-h` line, so a wrapped header's lines are too and
    // the lights stay on the first; no row gap or vertical padding
    // moves them off it.
    expect(header.children.length).toBe(4);
    for (const item of Array.from(header.children)) expect(item).toHaveClass("h-[var(--bar-h)]");
    expect(header.className).not.toMatch(/(^|\s)(py|pt|pb|gap-y)-|(^|\s)gap-\d/);
    expect(header).toContainElement(screen.getByRole("button", { name: "Close Logbook" }));
  });

  it("fetches the global scope for a Pro user", async () => {
    setPlan(["logbook.reports"]);
    render(<LogbookRoom open onClose={vi.fn()} project={null} />);
    await waitFor(() => expect(logbookSummaryMock).toHaveBeenCalled());
    const [scope, scopeId] = logbookSummaryMock.mock.calls[0];
    expect(scope).toBe("global");
    expect(scopeId).toBeNull();
    // No upsell for an entitled user.
    expect(screen.queryByText("Open the full logbook with Pro")).not.toBeInTheDocument();
  });

  it("middle-truncates a long project name in the scope switch (E1)", () => {
    setPlan(["logbook.reports"]);
    const name = "octopush-enterprise-monorepo";
    render(
      <LogbookRoom open onClose={vi.fn()} project={{ id: "p1", name } as ProjectInfo} />,
    );
    const option = screen.getByTitle(name);
    expect(option).toHaveClass("flex", "w-[160px]", "min-w-0");
    expect(option).not.toHaveClass("truncate");
    expect(option.querySelector(".octo-midtrunc-tail")).toHaveTextContent("e-monorepo");
    // Short labels keep the plain line.
    expect(screen.getByRole("button", { name: "All missions" })).toHaveClass("truncate");
  });

  it("leaves the long project option on its head's own ellipsis after a shared layout pass (#867)", () => {
    // The audit's stress project name, in the same MidTruncate pass as a rail
    // name the engine can't measure: the throw must not strand the option's
    // head at `text-overflow: clip` (cut with no ellipsis, in WebKit).
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const width = this.classList.contains("octo-midtrunc-head") ? 60 : 0;
      return { left: 0, right: width, top: 0, bottom: 0, width, height: 0 } as DOMRect;
    });
    const realRangeRect = Range.prototype.getBoundingClientRect;
    Range.prototype.getBoundingClientRect = function (this: Range) {
      if (this.startContainer.textContent?.startsWith("Ü/ñ")) throw new Error("no layout");
      const w = (this.endOffset - this.startOffset) * 7.5;
      return { left: 0, right: w, top: 0, bottom: 0, width: w, height: 0 } as DOMRect;
    };
    try {
      setPlan(["logbook.reports"]);
      const name = "octopush-enterprise-monorepo-with-a-very-long-name";
      const { container } = render(
        <>
          <MidTruncate text="Ü/ñ émojis 🐙 and CJK 長い名前のパイプライン-5" tail={14} />
          <LogbookRoom open onClose={vi.fn()} project={{ id: "p1", name } as ProjectInfo} />
        </>,
      );
      expect(frames).toHaveLength(1); // one shared pass for both
      act(() => frames.splice(0).forEach((cb) => cb(0)));
      for (const box of container.querySelectorAll(".octo-midtrunc")) {
        expect(box).not.toHaveAttribute("data-measuring");
      }
      // The option is a definite-width box, so the head has room to elide into…
      const option = screen.getByTitle(name);
      expect(option).toHaveClass("flex", "w-[160px]", "min-w-0");
      const box = option.querySelector(".octo-midtrunc")!;
      // …and its head is the one clipping span, cut to its glyphs plus its own `…`.
      expect(box).toHaveAttribute("data-elided");
      const head = box.querySelector<HTMLElement>(":scope > .octo-midtrunc-head")!;
      expect(head).toHaveTextContent("octopush-enterprise-monorepo-with-a-very");
      expect(head.style.maxWidth).not.toBe("");
      expect(box.querySelector(":scope > .octo-midtrunc-tail")).toHaveTextContent("-long-name");
    } finally {
      Range.prototype.getBoundingClientRect = realRangeRect;
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it("leaves the project option's head on its own ellipsis after every pass, not held at clip (#871)", () => {
    // Safari's audit found the head (`octopush-enterprise-monorepo-with-a-very`)
    // cut with no ellipsis: the pass's measuring hold outlived it. The head must
    // be the ellipsis class alone, and the hold its inline style, released after
    // the first pass and after a re-cut alike.
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const width = this.classList.contains("octo-midtrunc-head") ? 60 : 0;
      return { left: 0, right: width, top: 0, bottom: 0, width, height: 0 } as DOMRect;
    });
    const realRangeRect = Range.prototype.getBoundingClientRect;
    const heldAtRead: boolean[] = [];
    Range.prototype.getBoundingClientRect = function (this: Range) {
      const parent = this.startContainer.parentElement;
      if (parent?.classList.contains("octo-midtrunc-head")) heldAtRead.push(parent.style.textOverflow === "clip");
      const w = (this.endOffset - this.startOffset) * 7.5;
      return { left: 0, right: w, top: 0, bottom: 0, width: w, height: 0 } as DOMRect;
    };
    try {
      setPlan(["logbook.reports"]);
      const names = [
        "octopush-enterprise-monorepo-with-a-very-long-name",
        "octopush-enterprise-monorepo-with-a-very-long-name-2",
      ];
      const { container, rerender } = render(
        <LogbookRoom open onClose={vi.fn()} project={{ id: "p1", name: names[0] } as ProjectInfo} />,
      );
      for (const name of names) {
        rerender(<LogbookRoom open onClose={vi.fn()} project={{ id: "p1", name } as ProjectInfo} />);
        act(() => frames.splice(0).forEach((cb) => cb(0)));
        const header = container.querySelector("header")!;
        const heads = header.querySelectorAll<HTMLElement>(".octo-midtrunc-head");
        expect(heads).toHaveLength(1);
        const head = heads[0];
        expect(head.className).toBe("octo-midtrunc-head");
        expect(head.style.textOverflow).toBe("");
        expect(head.style.maxWidth).not.toBe("");
        expect(head.closest(".octo-midtrunc")).toHaveAttribute("data-elided");
        expect(head.closest(".octo-midtrunc")).not.toHaveAttribute("data-measuring");
        // Its option is the definite-width box it elides into.
        expect(screen.getByTitle(name)).toHaveClass("flex", "w-[160px]", "min-w-0");
      }
      // Measured under the hold (WebKit clips Range rects at its own ellipsis).
      expect(heldAtRead.length).toBeGreaterThan(0);
      expect(heldAtRead.every(Boolean)).toBe(true);
    } finally {
      Range.prototype.getBoundingClientRect = realRangeRect;
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it("marks the active scope and period as the raised segment in ivory, never brass (#1352)", () => {
    setPlan(["logbook.reports"]);
    render(
      <LogbookRoom open onClose={vi.fn()} project={{ id: "p1", name: "atlas" } as ProjectInfo} />,
    );
    const active = screen.getAllByRole("button", { pressed: true });
    expect(active.map((b) => b.textContent)).toEqual(["atlas", "30 days"]);
    for (const b of active) {
      expect(b).toHaveClass("bg-octo-panel", "shadow-[var(--lift-soft)]", "text-octo-ivory");
      expect(b).not.toHaveClass("text-octo-brass");
      expect(b.className).not.toContain("brass-ghost");
    }
    const idle = screen.getByRole("button", { name: "All missions" });
    expect(idle).toHaveClass("text-octo-mute");
    expect(idle).not.toHaveClass("bg-octo-panel");
  });

  it("keeps brass off spend: the header total is ivory, the table's spent cells sage", async () => {
    setPlan(["logbook.reports"]);
    logbookSummaryMock.mockResolvedValue([
      {
        missionId: "m1",
        title: "Refund webhooks",
        intent: "build",
        hoursSecs: 3600,
        costUsd: 12.5,
        savingsUsd: 0,
        runsCount: 1,
        messagesCount: 2,
      } as never,
    ]);
    render(<LogbookRoom open onClose={vi.fn()} project={null} />);
    const total = await screen.findByTitle("Total spend");
    expect(total).toHaveClass("text-octo-ivory");
    expect(total).not.toHaveClass("text-octo-brass");
    const cell = screen.getByRole("cell", { name: "$12.50" });
    expect(cell).toHaveClass("octo-tabular", "text-octo-sage");
    expect(cell.className).not.toContain("brass");
  });

  it("fits an option label by its mono character count", () => {
    expect(optionLabelFits("x".repeat(19))).toBe(true);
    expect(optionLabelFits("x".repeat(20))).toBe(false);
  });

  describe("production metrics (#1869)", () => {
    const project = { id: "p1", name: "atlas", path: "/tmp/atlas" } as ProjectInfo;
    const shipped = { missions: 9, opened: 8, shipped: 6, unmerged: 1, leadMedianSecs: 3600, leadP90Secs: 7200, shippedPriced: 6, shippedUsd: 6 };

    it("asks for the period and the one before it, for the scope chosen", async () => {
      setPlan(["logbook.reports"]);
      productionMock.mockResolvedValue(production(shipped));
      render(<LogbookRoom open onClose={vi.fn()} project={project} />);
      await screen.findByTestId("production-shipped");
      const [projectId, crew, from, to, before] = productionMock.mock.calls[0];
      const day = 86_400_000;
      expect([projectId, crew]).toEqual(["p1", null]);
      expect([Date.parse(to) - Date.parse(from), Date.parse(from) - Date.parse(before!)]).toEqual([30 * day, 30 * day]);
      fireEvent.click(screen.getByRole("button", { name: "All missions" }));
      fireEvent.click(screen.getByRole("button", { name: "All time" }));
      await waitFor(() => expect(productionMock.mock.lastCall?.[0]).toBeNull());
      expect(productionMock.mock.lastCall?.[4]).toBeNull();
    });

    it("stands over the list with no headline of its own, and keeps to one crew when asked", async () => {
      setPlan(["logbook.reports"]);
      productionMock.mockResolvedValue(production(shipped));
      render(<LogbookRoom open onClose={vi.fn()} project={project} />);
      const section = await screen.findByRole("region", { name: "Production" });
      expect(within(section).getByTestId("production-shipped")).toHaveTextContent("Shipped6of 9 missions8 opened · 1 unmerged");
      expect(within(section).getByTestId("production-cost")).toHaveTextContent("$1.006 of 6 missions");
      // Only archived missions: the metrics, never "Nothing logged yet." under them.
      expect(screen.queryByText("Nothing logged yet.")).not.toBeInTheDocument();
      expect(screen.getByText("No open missions to list.")).toBeInTheDocument();
      expect(section.querySelector(".font-serif")).toBeNull();
      expect(section.innerHTML).not.toMatch(/(text|bg)-octo-(brass|rouge|verdigris)/);

      productionMock.mockResolvedValue(production({ ...shipped, missions: 0 }));
      fireEvent.click(within(section).getByRole("combobox", { name: "Crew" }));
      fireEvent.click(screen.getByRole("option", { name: "Bug Fix" }));
      await waitFor(() => expect(productionMock.mock.lastCall?.[1]).toBe("bug-fix"));
      await waitFor(() => expect(screen.getByTestId("production-shipped")).toHaveTextContent("no missions yet"));
      expect(screen.getByRole("combobox", { name: "Crew" })).toHaveTextContent("Bug Fix");
    });

    it("leaves an empty Logbook as it was", async () => {
      setPlan(["logbook.reports"]);
      render(<LogbookRoom open onClose={vi.fn()} project={project} />);
      expect(await screen.findByText("Nothing logged yet.")).toBeInTheDocument();
      expect(screen.queryByRole("region", { name: "Production" })).not.toBeInTheDocument();
    });

    it("reads the merged pull requests again, once, while missions are unchecked", async () => {
      setPlan(["logbook.reports"]);
      const loadMergedPrs = vi.fn().mockResolvedValue(true);
      const original = useWorkspaceStore.getState().loadMergedPrs;
      useWorkspaceStore.setState({ loadMergedPrs });
      productionMock.mockResolvedValue(production({ ...shipped, unchecked: 2 }));
      try {
        render(<LogbookRoom open onClose={vi.fn()} project={project} />);
        expect(await screen.findByText(/^2 missions may have shipped or not/)).toBeInTheDocument();
        await waitFor(() => expect(productionMock).toHaveBeenCalledTimes(2));
        await act(async () => {});
        expect(loadMergedPrs.mock.calls).toEqual([["p1", "/tmp/atlas"]]);
        expect(productionMock).toHaveBeenCalledTimes(2);
      } finally {
        useWorkspaceStore.setState({ loadMergedPrs: original });
      }
    });

    it("shows why when the metrics can't be read, and the list all the same", async () => {
      setPlan(["logbook.reports"]);
      logbookSummaryMock.mockResolvedValue([
        { missionId: "m1", title: "Refund webhooks", intent: "build", hoursSecs: 0, costUsd: 0, savingsUsd: 0, runsCount: 0, messagesCount: 0 } as never,
      ]);
      productionMock.mockRejectedValue("unreadable time 'x'");
      render(<LogbookRoom open onClose={vi.fn()} project={project} />);
      expect(await screen.findByText("unreadable time 'x'")).toBeInTheDocument();
      expect(screen.getByText("Refund webhooks")).toBeInTheDocument();
    });

    it("never asks for a free user", () => {
      setPlan([]);
      render(<LogbookRoom open onClose={vi.fn()} project={project} />);
      expect(productionMock).not.toHaveBeenCalled();
    });
  });
});
