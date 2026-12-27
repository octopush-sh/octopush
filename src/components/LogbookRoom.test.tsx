import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { LogbookRoom, optionLabelFits } from "./LogbookRoom";
import { MidTruncate } from "./primitives/MidTruncate";
import { expectRoomHeader } from "./primitives/roomHeaderExpect";
import type { ProductionFigures, ProductionMetrics, ProjectInfo } from "../lib/types";
import { useEntitlementStore } from "../stores/entitlementStore";
import { useUpgradeStore } from "../stores/upgradeStore";

vi.mock("../lib/ipc", () => ({
  ipc: { logbookSummary: vi.fn(), productionMetrics: vi.fn(), readMerges: vi.fn() },
}));

import { ipc } from "../lib/ipc";
const logbookSummaryMock = vi.mocked(ipc.logbookSummary);
const productionMock = vi.mocked(ipc.productionMetrics);

const readMergesMock = vi.mocked(ipc.readMerges);

const FIGURES: ProductionFigures = {
  missions: 0, opened: 0, shipped: 0, unmerged: 0, withoutMerge: 0, notKnown: 0,
  leadMedianSecs: null, leadP90Secs: null, shippedPriced: 0, shippedUsd: 0, shippedEstimatedCalls: 0,
  unmergedPriced: 0, unmergedUsd: 0, unmergedEstimatedCalls: 0,
};
/** Six missions shipped, one archived unmerged. */
const SHIPPED: Partial<ProductionFigures> = {
  missions: 7, opened: 7, shipped: 6, unmerged: 1, withoutMerge: 1, leadMedianSecs: 3600, leadP90Secs: 7200,
  shippedPriced: 6, shippedUsd: 6,
};
const production = (
  over: Partial<ProductionFigures> = {},
  { before = FIGURES, ...rest }: Partial<ProductionMetrics> & { before?: ProductionFigures | null } = {},
): ProductionMetrics => {
  const now = { ...FIGURES, ...over };
  return {
    crews: [{ id: "bug-fix", name: "Bug Fix" }],
    toRead: [],
    leftOut: [],
    current: now,
    compared: before && { now, before },
    ...rest,
  };
};
const PROJECTS = { p1: { id: "p1", name: "atlas" }, p2: { id: "p2", name: "beacon" } };

/** A promise and what settles it. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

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
  productionMock.mockResolvedValue(production({}, { crews: [], before: null }));
  readMergesMock.mockResolvedValue(undefined);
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

  describe("archived missions (#2017)", () => {
    const mission = (over: Record<string, unknown>) =>
      ({
        missionId: "m1", title: "Refund webhooks", intent: "build", status: "active",
        hoursSecs: 3600, costUsd: 2, savingsUsd: 0, runsCount: 1, messagesCount: 2, perSurface: [], ...over,
      }) as never;

    it("lists them with a quiet mark and counts them in the header's totals", async () => {
      setPlan(["logbook.reports"]);
      logbookSummaryMock.mockResolvedValue([
        mission({}),
        mission({ missionId: "m2", title: "Ledger export", status: "archived", hoursSecs: 1800, costUsd: 5 }),
      ]);
      render(<LogbookRoom open onClose={vi.fn()} project={null} />);
      expect(await screen.findByTitle("Total spend")).toHaveTextContent("spent $7.00");
      expect(screen.getByTitle("Total worked time")).toHaveTextContent("1h 30m");
      // Sorted by spend: the archived mission ($5) heads the list.
      const [, shipped, open] = screen.getAllByRole("row");
      expect(within(shipped).getByText("Ledger export")).toBeInTheDocument();
      const mark = within(shipped).getByRole("img", { name: "Archived" });
      expect(mark).toHaveClass("text-octo-mute");
      expect(mark).toHaveAttribute("data-tour", "logbook-archived");
      expect(mark.className).not.toMatch(/brass|rouge|verdigris/);
      expect(within(open).queryByRole("img", { name: "Archived" })).not.toBeInTheDocument();
    });

    it("keeps the totals of a Logbook with no archived mission as they were", async () => {
      setPlan(["logbook.reports"]);
      logbookSummaryMock.mockResolvedValue([mission({}), mission({ missionId: "m2", title: "Docs", costUsd: 1, hoursSecs: 600 })]);
      render(<LogbookRoom open onClose={vi.fn()} project={null} />);
      expect(await screen.findByTitle("Total spend")).toHaveTextContent("spent $3.00");
      expect(screen.getByTitle("Total worked time")).toHaveTextContent("1h 10m");
      expect(screen.queryByRole("img", { name: "Archived" })).not.toBeInTheDocument();
    });

    it("asks again for the period chosen, which decides the archived missions listed", async () => {
      setPlan(["logbook.reports"]);
      render(<LogbookRoom open onClose={vi.fn()} project={{ id: "p1", name: "atlas" } as ProjectInfo} />);
      await waitFor(() => expect(logbookSummaryMock).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByRole("button", { name: "7 days" }));
      await waitFor(() => expect(logbookSummaryMock).toHaveBeenCalledTimes(2));
      const [scope, scopeId, from, to] = logbookSummaryMock.mock.lastCall!;
      expect([scope, scopeId]).toEqual(["project", "p1"]);
      expect(Date.parse(to) - Date.parse(from)).toBe(7 * 86_400_000);
    });
  });

  it("fits an option label by its mono character count", () => {
    expect(optionLabelFits("x".repeat(19))).toBe(true);
    expect(optionLabelFits("x".repeat(20))).toBe(false);
  });

  describe("production metrics (#1869)", () => {
    const project = { id: "p1", name: "atlas", path: "/tmp/atlas" } as ProjectInfo;
    const open = (p: ProjectInfo | null = project) => render(<LogbookRoom open onClose={vi.fn()} project={p} />);
    const shippedCard = () => screen.getByTestId("production-shipped");
    beforeEach(() => setPlan(["logbook.reports"]));

    it("asks for the period and the one before it, for the scope chosen", async () => {
      productionMock.mockResolvedValue(production(SHIPPED));
      open();
      await screen.findByTestId("production-shipped");
      const { projectId, crewId, from, to, previousFrom } = productionMock.mock.calls[0][0];
      const day = 86_400_000;
      expect([projectId, crewId]).toEqual(["p1", null]);
      expect([Date.parse(to) - Date.parse(from), Date.parse(from) - Date.parse(previousFrom!)]).toEqual([30 * day, 30 * day]);
      fireEvent.click(screen.getByRole("button", { name: "All missions" }));
      fireEvent.click(screen.getByRole("button", { name: "All time" }));
      await waitFor(() => expect(productionMock.mock.lastCall?.[0]).toMatchObject({ projectId: null, previousFrom: null }));
    });

    it("stands over the list with no headline of its own", async () => {
      productionMock.mockResolvedValue(production(SHIPPED));
      open();
      const section = await screen.findByRole("region", { name: "Production" });
      expect(shippedCard()).toHaveTextContent("Shipped6of 7 missions7 opened · 1 unmerged");
      expect(within(section).getByTestId("production-cost")).toHaveTextContent("$1.006 of 6 missions");
      // Only archived missions: the metrics, never "Nothing logged yet." under them.
      expect(screen.queryByText("Nothing logged yet.")).not.toBeInTheDocument();
      expect(screen.getByText("No mission logged work in this period.")).toBeInTheDocument();
      // The list and the metrics agree now: no note setting them apart (#2017).
      expect(section).not.toHaveTextContent(/list below/);
      expect(section.querySelector(".font-serif")).toBeNull();
      expect(section.innerHTML).not.toMatch(/(text|bg)-octo-(brass|rouge|verdigris)/);
    });

    it("leaves an empty Logbook as it was", async () => {
      open();
      expect(await screen.findByText("Nothing logged yet.")).toBeInTheDocument();
      expect(screen.queryByRole("region", { name: "Production" })).not.toBeInTheDocument();
      expect(readMergesMock).not.toHaveBeenCalled();
    });

    it("explains the figures to the keyboard, not only on hover", async () => {
      productionMock.mockResolvedValue(production(SHIPPED));
      open();
      const help = await screen.findByRole("button", { name: "What these figures mean" });
      const panel = document.getElementById(help.getAttribute("aria-controls")!)!;
      expect(help).toHaveAttribute("aria-expanded", "false");
      expect(panel).toHaveAttribute("aria-hidden", "true");
      fireEvent.click(help);
      expect(help).toHaveAttribute("aria-expanded", "true");
      expect(panel).toHaveAttribute("aria-hidden", "false");
      expect(within(panel).getByText(/no merged pull request from its own branch\.$/)).toBeInTheDocument();
      expect(within(panel).getAllByRole("term")).toHaveLength(3);
    });

    describe("one crew", () => {
      const pick = (name: string) => {
        fireEvent.click(screen.getByRole("combobox", { name: "Crew" }));
        fireEvent.click(screen.getByRole("option", { name }));
      };

      it("asks for it, keeps the last figures until its own land, and says whose cost it is", async () => {
        productionMock.mockResolvedValue(production(SHIPPED));
        open();
        await screen.findByTestId("production-shipped");
        const next = deferred<ProductionMetrics>();
        productionMock.mockReturnValue(next.promise);
        pick("Bug Fix");
        await waitFor(() => expect(productionMock.mock.lastCall?.[0].crewId).toBe("bug-fix"));
        expect(shippedCard()).toHaveTextContent("Shipped6");
        await act(async () => next.resolve(production({ ...SHIPPED, shipped: 5, shippedPriced: 5, shippedUsd: 5 })));
        expect(shippedCard()).toHaveTextContent("Shipped5");
        expect(screen.getByTestId("production-cost")).toHaveTextContent("this crew's part");
      });

      it("is dropped when the scope changes", async () => {
        productionMock.mockResolvedValue(production(SHIPPED));
        open();
        await screen.findByTestId("production-shipped");
        pick("Bug Fix");
        await waitFor(() => expect(productionMock.mock.lastCall?.[0].crewId).toBe("bug-fix"));
        fireEvent.click(screen.getByRole("button", { name: "All missions" }));
        await waitFor(() => expect(productionMock.mock.lastCall?.[0]).toMatchObject({ projectId: null, crewId: null }));
        expect(await screen.findByRole("combobox", { name: "Crew" })).toHaveTextContent("Every crew");
      });

      it("leaves the way back to every crew when its read fails", async () => {
        productionMock.mockResolvedValue(production(SHIPPED));
        open();
        await screen.findByTestId("production-shipped");
        productionMock.mockRejectedValue("the database is busy");
        pick("Bug Fix");
        expect(await screen.findByText("the database is busy")).toBeInTheDocument();
        productionMock.mockResolvedValue(production(SHIPPED));
        pick("Every crew");
        await waitFor(() => expect(shippedCard()).toHaveTextContent("Shipped6"));
      });
    });

    describe("late and foreign answers", () => {
      it("never shows another period's figures", async () => {
        productionMock.mockResolvedValue(production(SHIPPED));
        open();
        await screen.findByTestId("production-shipped");
        const week = deferred<ProductionMetrics>();
        productionMock.mockReturnValue(week.promise);
        fireEvent.click(screen.getByRole("button", { name: "7 days" }));
        await act(async () => {});
        expect(screen.queryByTestId("production-shipped")).not.toBeInTheDocument();
        await act(async () => week.resolve(production({ ...SHIPPED, shipped: 5 })));
        expect(shippedCard()).toHaveTextContent("Shipped5");
      });

      it("drops an answer that lands after a newer one", async () => {
        // 30 days, then 90, then 30 again: the first answer is the last to land.
        const [late, newer] = [deferred<ProductionMetrics>(), deferred<ProductionMetrics>()];
        productionMock
          .mockReturnValueOnce(late.promise)
          .mockReturnValueOnce(deferred<ProductionMetrics>().promise)
          .mockReturnValueOnce(newer.promise);
        open();
        fireEvent.click(screen.getByRole("button", { name: "90 days" }));
        fireEvent.click(screen.getByRole("button", { name: "30 days" }));
        await act(async () => newer.resolve(production(SHIPPED)));
        expect(shippedCard()).toHaveTextContent("Shipped6");
        await act(async () => late.resolve(production({ ...SHIPPED, shipped: 5 })));
        expect(shippedCard()).toHaveTextContent("Shipped6");
      });
    });

    describe("reading GitHub", () => {
      const due = (over: Partial<ProductionFigures>, rest: Parameters<typeof production>[1] = {}) =>
        production(over, { toRead: [PROJECTS.p1], ...rest });
      const then = { ...FIGURES, ...SHIPPED, shipped: 9, missions: 12, leadMedianSecs: 7200 };

      it("reads before it says 0 shipped or compares (case A)", async () => {
        const read = deferred<void>();
        readMergesMock.mockReturnValue(read.promise);
        const open6 = { missions: 6, opened: 6, withoutMerge: 6 };
        productionMock.mockResolvedValue(due(open6, { before: then }));
        open();
        expect(await screen.findByText("Reading merges…")).toHaveAttribute("role", "status");
        // The read starts in an effect after the text is drawn: wait for the call itself.
        await waitFor(() => expect(readMergesMock).toHaveBeenCalledWith("p1", expect.any(String)));
        expect(shippedCard()).toHaveTextContent("—reading merges");
        expect(screen.queryByText(/^Against the/)).not.toBeInTheDocument();
        productionMock.mockResolvedValue(production({ ...SHIPPED, missions: 6, opened: 6, unmerged: 0, withoutMerge: 0 }, { before: then }));
        await act(async () => read.resolve());
        expect(shippedCard()).toHaveTextContent("Shipped6of 6 missions");
        expect(screen.getByText(/^Against the 30 days before: faster .* fewer shipped \(6, was 9\)/)).toBeInTheDocument();
        expect(screen.queryByText("Reading merges…")).not.toBeInTheDocument();
      });

      it("holds the comparison until the figures behind the read are in", async () => {
        productionMock.mockResolvedValueOnce(due(SHIPPED, { before: then }));
        const after = deferred<ProductionMetrics>();
        productionMock.mockReturnValueOnce(after.promise);
        open();
        await waitFor(() => expect(productionMock).toHaveBeenCalledTimes(2));
        await act(async () => {});
        expect(screen.getByText("Reading merges…")).toBeInTheDocument();
        await act(async () => after.resolve(due(SHIPPED, { before: then })));
        expect(screen.getByText(/^Against the 30 days before/)).toBeInTheDocument();
      });

      it("reads a project once a visit, once more for a longer period, and again on the next", async () => {
        productionMock.mockResolvedValue(due(SHIPPED));
        const first = open();
        const press = async (name: string) => {
          fireEvent.click(screen.getByRole("button", { name }));
          await act(async () => {});
        };
        await waitFor(() => expect(productionMock).toHaveBeenCalledTimes(2));
        for (const name of ["7 days", "All missions", "atlas", "30 days"]) await press(name);
        expect(readMergesMock).toHaveBeenCalledTimes(1);
        for (const name of ["90 days", "7 days", "90 days"]) await press(name);
        const spans = readMergesMock.mock.calls.map(([, since]) => Math.round((Date.now() - Date.parse(since)) / 86_400_000));
        expect(spans).toEqual([60, 180]);
        first.unmount();
        open();
        await waitFor(() => expect(readMergesMock).toHaveBeenCalledTimes(3));
      });

      const asked = () => readMergesMock.mock.calls.map(([id]) => id);

      it("reads every project of All missions, one after another, and says how far it is", async () => {
        const reads = { p1: deferred<void>(), p2: deferred<void>() };
        readMergesMock.mockImplementation((id) => reads[id as "p1" | "p2"].promise);
        productionMock.mockResolvedValue(production(SHIPPED, { toRead: [PROJECTS.p1, PROJECTS.p2], before: then }));
        open(null);
        expect(await screen.findByText("Reading merges… 0 of 2 projects")).toBeInTheDocument();
        await waitFor(() => expect(asked()).toEqual(["p1"]));
        await act(async () => reads.p1.resolve());
        expect(await screen.findByText("Reading merges… 1 of 2 projects")).toBeInTheDocument();
        await waitFor(() => expect(asked()).toEqual(["p1", "p2"]));
      });

      it("reads on after a read that fails, and names what is left out", async () => {
        readMergesMock.mockImplementation(async (id) => {
          if (id === "p1") throw new Error("no");
        });
        productionMock.mockResolvedValue(
          production({ ...SHIPPED, notKnown: 1 }, {
            toRead: [PROJECTS.p1, PROJECTS.p2], leftOut: [{ name: "atlas", why: "failed" }], before: then,
          }),
        );
        open(null);
        expect(await screen.findByText(/^Against the 30 days before, without atlas:/)).toBeInTheDocument();
        await waitFor(() => expect(asked()).toEqual(["p1", "p2"]));
        expect(screen.getByText("1 mission may have shipped or not, in atlas (gh couldn't read it).")).toBeInTheDocument();
        expect(shippedCard()).toHaveTextContent("7 opened · 1 unmerged · 1 not known");
      });

      it("reads one project at a time, even when the scope widens meanwhile", async () => {
        const read = deferred<void>();
        readMergesMock.mockReturnValueOnce(read.promise);
        productionMock.mockImplementation(async ({ projectId }) =>
          production(SHIPPED, { toRead: projectId ? [PROJECTS.p1] : [PROJECTS.p1, PROJECTS.p2] }),
        );
        open();
        await waitFor(() => expect(readMergesMock).toHaveBeenCalledTimes(1));
        fireEvent.click(screen.getByRole("button", { name: "All missions" }));
        expect(await screen.findByText("Reading merges… 0 of 2 projects")).toBeInTheDocument();
        expect(readMergesMock).toHaveBeenCalledTimes(1);
        await act(async () => read.resolve());
        await waitFor(() => expect(asked()).toEqual(["p1", "p2"]));
      });

      it("starts no further read once the room is closed", async () => {
        const read = deferred<void>();
        readMergesMock.mockReturnValue(read.promise);
        productionMock.mockResolvedValue(production(SHIPPED, { toRead: [PROJECTS.p1, PROJECTS.p2] }));
        const room = open(null);
        await waitFor(() => expect(readMergesMock).toHaveBeenCalledTimes(1));
        room.unmount();
        await act(async () => read.resolve());
        expect(readMergesMock).toHaveBeenCalledTimes(1);
      });
    });

    it("shows why when the metrics can't be read, and the list all the same", async () => {
      logbookSummaryMock.mockResolvedValue([
        { missionId: "m1", title: "Refund webhooks", intent: "build", hoursSecs: 0, costUsd: 0, savingsUsd: 0, runsCount: 0, messagesCount: 0 } as never,
      ]);
      productionMock.mockRejectedValue("the database is busy");
      open();
      expect(await screen.findByText("the database is busy")).toBeInTheDocument();
      expect(screen.getByText("Refund webhooks")).toBeInTheDocument();
    });

    it("opens the upgrade sheet when the plan lapsed, and prints no object", async () => {
      const show = vi.fn();
      const original = useUpgradeStore.getState().show;
      useUpgradeStore.setState({ show });
      const lapsed = { kind: "UpgradeRequired", feature: "logbook.reports", used: 0, limit: 0 };
      productionMock.mockRejectedValue(lapsed);
      try {
        const { container } = open();
        await waitFor(() => expect(show).toHaveBeenCalledWith({ feature: "logbook.reports", used: 0, limit: 0 }));
        await act(async () => {});
        expect(container).not.toHaveTextContent(/object Object|UpgradeRequired/);
      } finally {
        useUpgradeStore.setState({ show: original });
      }
    });

    it("never asks for a free user", () => {
      setPlan([]);
      open();
      expect(productionMock).not.toHaveBeenCalled();
      expect(readMergesMock).not.toHaveBeenCalled();
    });
  });
});
