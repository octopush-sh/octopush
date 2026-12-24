/**
 * Settings → Usage: the report is fetched for the chosen period and mode
 * (local-calendar range, viewer's UTC offset), the honest cache figures
 * render (a "—" when no cache data exists, never a fake 0%), sources show
 * their full names, and stale pricing gets the refresh nudge.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, act, waitFor, within } from "@testing-library/react";
import type { UsageReport } from "../../lib/types";

const getUsageReport = vi.fn();
const getUsageBreakdown = vi.fn();
const refreshPricing = vi.fn();
const getGatewayReconciliation = vi.fn();
const managedModelPricing = vi.fn();
const repriceSpend = vi.fn();
vi.mock("../../lib/ipc", () => ({
  ipc: {
    managedModelPricing: (...a: unknown[]) => managedModelPricing(...a),
    getUsageReport: (...a: unknown[]) => getUsageReport(...a),
    getUsageBreakdown: (...a: unknown[]) => getUsageBreakdown(...a),
    getGatewayReconciliation: (...a: unknown[]) => getGatewayReconciliation(...a),
    refreshPricing: (...a: unknown[]) => refreshPricing(...a),
    repriceSpend: (...a: unknown[]) => repriceSpend(...a),
    exportTokenEventsCsv: vi.fn().mockResolvedValue(""),
    writeFile: vi.fn().mockResolvedValue(undefined),
    listBudgets: vi.fn().mockResolvedValue([]),
    currentSpend: vi.fn().mockResolvedValue({ costUsd: 0, tokens: 0 }),
    setBudget: vi.fn().mockResolvedValue(undefined),
    clearBudget: vi.fn().mockResolvedValue(undefined),
    getRunCostTelemetry: vi.fn().mockResolvedValue({ enabled: false, ownConfig: null, unreadable: null, listening: false }),
    setRunCostTelemetry: vi.fn(),
  },
}));
vi.mock("../Toasts", () => ({ pushToast: vi.fn() }));

import { pushToast } from "../Toasts";
import { UsagePane, periodRange, pricingAgeDays } from "./UsagePane";
import { managedPricingRows, managedPricingSummary } from "./ManagedPricingNote";

const slice = (over: Partial<UsageReport["totals"]> = {}): UsageReport["totals"] => ({
  inputTokens: 10_000,
  outputTokens: 2_000,
  cacheReadTokens: 80_000,
  cacheCreationTokens: 10_000,
  costUsd: 12.5,
  calls: 40,
  cacheHitPct: 80,
  cacheTracked: true,
  ...over,
});

const REPORT: UsageReport = {
  start: "2026-08-20T05:00:00.000Z",
  end: "2026-09-19T14:00:00.000Z",
  surface: null,
  totals: slice(),
  bySurface: [
    { surface: "run", ...slice({ costUsd: 4, cacheReadTokens: 0, cacheCreationTokens: 0, cacheHitPct: null, cacheTracked: false }) },
    { surface: "talk", ...slice({ costUsd: 8.5 }) },
  ],
  byModel: [{ model: "claude-opus-5", ...slice() }],
  bySource: [
    {
      id: "w1",
      label: "billing-reconciliation-fix",
      kind: "workspace",
      project: "Atlas",
      lastTs: "2026-09-19T13:00:00Z",
      ...slice({ costUsd: 9 }),
      surfaces: [{ surface: "talk", costUsd: 6 }, { surface: "direct", costUsd: 3 }],
    },
    { id: "sess-9", label: "sess-9", kind: "other", project: null, lastTs: "2026-09-18T13:00:00Z", ...slice({ costUsd: 3.5 }), surfaces: [{ surface: "run", costUsd: 3.5 }] },
  ],
  trend: [{ bucket: "2026-09-18", costUsd: 5, tokens: 1000 }],
  trendBucket: "day",
  activeDays: 5,
  perActiveDayUsd: 2.5,
  last24hUsd: 1.25,
  unpricedCalls: 0,
  pricingRefreshedAt: new Date().toISOString(),
};

beforeEach(() => {
  getUsageReport.mockReset().mockResolvedValue(REPORT);
  getUsageBreakdown.mockReset().mockResolvedValue({ cloudCostUsd: 12.5, cloudTokens: 12_000, localTokens: 0, estimatedLocalSavingsUsd: 0 });
  refreshPricing.mockReset().mockResolvedValue({ modelsUpdated: 3, modelsTotal: 5, fetchedAt: new Date().toISOString() });
  getGatewayReconciliation.mockReset().mockResolvedValue(null);
  managedModelPricing.mockReset().mockResolvedValue(null);
});

describe("managed Claude Code pricing note", () => {
  const DOCS_EXAMPLE = {
    multiplier: 0.85,
    overrides: {
      "claude-sonnet-4-6": {
        input: 2.4,
        output: 12,
        cacheRead: 0.24,
        cacheWrite: 3,
        cacheWrite5m: 3,
        cacheWrite1h: 3,
        longPrompt: null,
      },
    },
  };

  it("says finished Claude Code stages use the organization's rates while the rest uses list prices", async () => {
    managedModelPricing.mockResolvedValue(DOCS_EXAMPLE);
    render(<UsagePane />);
    const note = await screen.findByTestId("usage-managed-pricing");
    expect(note.textContent).toContain("0.85× every cost · own rates for claude-sonnet-4-6");
    expect(note.textContent).toContain("Finished Claude Code stages are booked at Claude Code's own figure");
    expect(note.textContent).toContain("stopped or crashed stages and the savings baseline use list prices");
    expect(note.textContent).toContain("can mix the two");
    expect(note.textContent).not.toContain("keep list prices");
    expect(note.textContent).toContain("--max-budget-usd");
    expect(note.textContent).toContain("admin console");
    expect(note.getAttribute("data-tour")).toBe("usage-managed-pricing");
    expect(note.getAttribute("title")).toBe(
      "claude-sonnet-4-6: $2.4 in · $12 out · $0.24 cache read · $3 cache write per MTok",
    );
    expect(managedModelPricing).toHaveBeenCalledTimes(1);
  });

  it("counts several override rows and reads a multiplier alone", () => {
    expect(
      managedPricingSummary({
        multiplier: null,
        overrides: { a: DOCS_EXAMPLE.overrides["claude-sonnet-4-6"], b: DOCS_EXAMPLE.overrides["claude-sonnet-4-6"] },
      }),
    ).toBe("own rates for 2 models");
    expect(managedPricingSummary({ multiplier: 0.7, overrides: {} })).toBe("0.7× every cost");
  });

  it("splits cache writes, says when one isn't set, and notes long-prompt rates", () => {
    const pricing = {
      multiplier: null,
      overrides: {
        "claude-haiku-5-5": {
          input: 0.8,
          output: 4,
          cacheRead: 0.08,
          cacheWrite: null,
          cacheWrite5m: 1,
          cacheWrite1h: 1.6,
          longPrompt: { input: 1.6, output: 6, cacheRead: null, cacheWrite: null, cacheWrite5m: 2, cacheWrite1h: 2 },
        },
        "claude-opus-5-5": {
          input: 4,
          output: 20,
          cacheRead: 0.4,
          cacheWrite: null,
          cacheWrite5m: null,
          cacheWrite1h: 8,
          longPrompt: null,
        },
      },
    };
    expect(managedPricingRows(pricing)).toBe(
      [
        "claude-haiku-5-5: $0.8 in · $4 out · $0.08 cache read · $1 5-minute cache write · $1.6 1-hour cache write per MTok",
        "claude-haiku-5-5, long prompts: $1.6 in · $6 out · $2 cache write per MTok",
        "claude-opus-5-5: $4 in · $20 out · $0.4 cache read · 5-minute cache write not set · $8 1-hour cache write per MTok",
      ].join("\n"),
    );
    expect(managedPricingSummary(pricing)).toBe("own rates for 2 models (long prompts priced separately)");
    const haiku = { multiplier: null, overrides: { "claude-haiku-5-5": pricing.overrides["claude-haiku-5-5"] } };
    expect(managedPricingSummary(haiku)).toBe("own rates for claude-haiku-5-5 (long prompts priced separately)");
  });

  it("stays hidden with no table", async () => {
    render(<UsagePane />);
    await screen.findByTestId("usage-stat-cost");
    expect(screen.queryByTestId("usage-managed-pricing")).toBeNull();
  });

  it("stays hidden when the read fails", async () => {
    managedModelPricing.mockRejectedValue(new Error("no"));
    render(<UsagePane />);
    await screen.findByTestId("usage-stat-cost");
    expect(screen.queryByTestId("usage-managed-pricing")).toBeNull();
  });
});

describe("US-only inference note", () => {
  it("says US-only inference is billed at 1.1x and which paths don't include it yet", async () => {
    render(<UsagePane />);
    const note = await screen.findByTestId("usage-geo-note");
    expect(note.textContent).toBe(
      "US-only inference is billed at 1.1× on Claude 4.6 and later. Talk, API stages and one-shot AI calls include it; Claude Code stages and sessions don't yet.",
    );
  });
});

describe("periodRange", () => {
  it("spans whole local days for presets and custom ranges", () => {
    const now = new Date(2026, 8, 19, 15, 30); // local Sep 19 15:30
    const week = periodRange("7d", { from: "", to: "" }, now);
    expect(new Date(week.start).getTime()).toBe(new Date(2026, 8, 13, 0, 0, 0, 0).getTime());
    expect(week.end).toBe(now.toISOString());
    const month = periodRange("month", { from: "", to: "" }, now);
    expect(new Date(month.start).getTime()).toBe(new Date(2026, 8, 1).getTime());
    const custom = periodRange("custom", { from: "2026-09-01", to: "2026-09-03" }, now);
    expect(new Date(custom.start).getTime()).toBe(new Date(2026, 8, 1).getTime());
    expect(new Date(custom.end).getTime()).toBe(new Date(2026, 8, 3, 23, 59, 59, 999).getTime());
    // An inverted custom range falls back to 30 days instead of an empty query.
    const bad = periodRange("custom", { from: "2026-09-05", to: "2026-09-01" }, now);
    expect(bad).toEqual(periodRange("30d", { from: "", to: "" }, now));
  });
});

describe("pricingAgeDays", () => {
  it("is null when never refreshed and whole days otherwise", () => {
    expect(pricingAgeDays(null)).toBeNull();
    expect(pricingAgeDays("garbage")).toBeNull();
    const now = new Date("2026-09-19T12:00:00Z");
    expect(pricingAgeDays("2026-07-19T00:00:00Z", now)).toBe(62);
  });
});

describe("UsagePane", () => {
  it("opens on today for every mode with the viewer's offset and renders the honest figures", async () => {
    await act(async () => {
      render(<UsagePane />);
    });
    await waitFor(() => expect(getUsageReport).toHaveBeenCalled());
    const [start, end, surface, offset] = getUsageReport.mock.calls[0];
    expect(surface).toBeNull();
    expect(offset).toBe(-new Date().getTimezoneOffset());
    const from = new Date(start);
    expect([from.getHours(), from.getMinutes()]).toEqual([0, 0]);
    expect(Date.parse(end) - Date.parse(start)).toBeLessThanOrEqual(86_400_000);

    expect(within(screen.getByTestId("usage-stat-cost")).getByText("$12.50")).toBeInTheDocument();
    expect(within(screen.getByTestId("usage-stat-per-day")).getByText("5 days with spend")).toBeInTheDocument();
    expect(within(screen.getByTestId("usage-stat-cache")).getByText("80%")).toBeInTheDocument();

    // RUN has no cache data → "—", not 0%; TALK shows its own ratio.
    const modes = screen.getByTestId("usage-by-mode");
    const runCard = within(modes).getByRole("button", { name: /run/i });
    expect(runCard.textContent).toContain("hit —");
    expect(within(modes).getByRole("button", { name: /talk/i }).textContent).toContain("hit 80%");

    // Sources carry their full names and what they are.
    const sources = screen.getAllByTestId("usage-source");
    expect(sources[0].textContent).toContain("billing-reconciliation-fix");
    expect(sources[0].textContent).toContain("workspace · Atlas");
    expect(sources[1].textContent).toContain("unattributed");
    expect(screen.queryByTestId("usage-pricing-stale")).toBeNull();
    // No reply ended early: the costs are plain figures.
    expect(screen.queryByTestId("usage-source-estimated")).toBeNull();
  });

  it("marks a source whose cost includes replies that ended early as approximate, and says why", async () => {
    const run = { id: "sess-r", label: "Run 1", kind: "session" as const, project: null, lastTs: "2026-09-19T12:00:00Z", ...slice({ costUsd: 2.5 }), estimatedCalls: 2, surfaces: [{ surface: "run", costUsd: 2.5 }] };
    getUsageReport.mockResolvedValue({ ...REPORT, bySource: [...REPORT.bySource, run] });
    await act(async () => {
      render(<UsagePane />);
    });
    const cost = await screen.findByTestId("usage-source-estimated");
    expect(cost.textContent).toBe("≈ $2.50");
    expect(cost.getAttribute("data-tour")).toBe("usage-source-estimated");
    expect(cost.getAttribute("title")).toBe(
      "Approximate: 2 model calls ended early (stopped, or the reply broke off), and Claude Code may have estimated their output tokens.",
    );
    expect(screen.getAllByTestId("usage-source-estimated")).toHaveLength(1);
  });

  it("refetches with the surface when a mode is chosen and clears it from the card", async () => {
    await act(async () => {
      render(<UsagePane />);
    });
    await waitFor(() => expect(getUsageReport).toHaveBeenCalledTimes(1));
    await act(async () => {
      fireEvent.click(within(screen.getByTestId("usage-mode")).getByRole("radio", { name: "Run" }));
    });
    await waitFor(() => expect(getUsageReport).toHaveBeenCalledTimes(2));
    expect(getUsageReport.mock.calls[1][2]).toBe("run");
    // The pressed mode card toggles back to every mode.
    const runCard = within(screen.getByTestId("usage-by-mode")).getByRole("button", { name: /run/i });
    expect(runCard).toHaveAttribute("aria-pressed", "true");
    await act(async () => {
      fireEvent.click(runCard);
    });
    await waitFor(() => expect(getUsageReport).toHaveBeenCalledTimes(3));
    expect(getUsageReport.mock.calls[2][2]).toBeNull();
  });

  it("'30 days' spans a month from local midnight and 'Custom' reveals the date inputs", async () => {
    await act(async () => {
      render(<UsagePane />);
    });
    await waitFor(() => expect(getUsageReport).toHaveBeenCalledTimes(1));
    await act(async () => {
      fireEvent.click(within(screen.getByTestId("usage-period")).getByRole("radio", { name: "30 days" }));
    });
    await waitFor(() => expect(getUsageReport).toHaveBeenCalledTimes(2));
    const [start, end] = getUsageReport.mock.calls[1] as string[];
    expect(new Date(start).getHours()).toBe(0);
    expect(new Date(start).getMinutes()).toBe(0);
    expect(Date.parse(end) - Date.parse(start)).toBeGreaterThan(29 * 86_400_000);
    await act(async () => {
      fireEvent.click(within(screen.getByTestId("usage-period")).getByRole("radio", { name: "Custom" }));
    });
    expect(screen.getByLabelText("From")).toBeInTheDocument();
    // A date no preset can start on, so the change is a real one whatever
    // today is.
    await act(async () => {
      fireEvent.change(screen.getByLabelText("From"), { target: { value: "2024-01-15" } });
    });
    await waitFor(() => expect(getUsageReport.mock.calls.length).toBeGreaterThanOrEqual(4));
    const last = getUsageReport.mock.calls.at(-1) as string[];
    expect(new Date(last[0]).getTime()).toBe(new Date(2024, 0, 15).getTime());
  });

  it("nudges to refresh stale pricing and reloads after the refresh", async () => {
    getUsageReport.mockResolvedValue({ ...REPORT, pricingRefreshedAt: "2026-01-01T00:00:00Z" });
    await act(async () => {
      render(<UsagePane />);
    });
    const notice = await screen.findByTestId("usage-pricing-stale");
    expect(notice.textContent).toMatch(/refreshed \d+ days ago/);
    await act(async () => {
      fireEvent.click(within(notice).getByRole("button", { name: /refresh pricing/i }));
    });
    await waitFor(() => expect(refreshPricing).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(getUsageReport.mock.calls.length).toBeGreaterThanOrEqual(2));
  });

  it("says when nothing was billed and shows unpriced calls", async () => {
    getUsageReport.mockResolvedValue({
      ...REPORT,
      totals: slice({ costUsd: 0, calls: 3, cacheHitPct: null, cacheTracked: false }),
      bySurface: [],
      bySource: [],
      byModel: [],
      trend: [],
      unpricedCalls: 3,
      pricingRefreshedAt: null,
    });
    await act(async () => {
      render(<UsagePane />);
    });
    expect(await screen.findByText("Nothing billed in this period.")).toBeInTheDocument();
    expect(screen.getByText(/3 calls carried tokens but no price/)).toBeInTheDocument();
    expect(within(screen.getByTestId("usage-stat-cache")).getByText("—")).toBeInTheDocument();
    expect(screen.getByTestId("usage-pricing-stale").textContent).toMatch(/never been refreshed/);
  });

  it("counts every call a re-price changed, without saying each one had no price", async () => {
    // A call priced on Claude Code's canonical name can change price too, or
    // go back to unpriced (#1567): the count covers those.
    getUsageReport.mockResolvedValue({ ...REPORT, unpricedCalls: 3, pricingRefreshedAt: null });
    const toast = vi.mocked(pushToast);
    toast.mockClear();
    await act(async () => {
      render(<UsagePane />);
    });
    const press = async (name: RegExp) => {
      await act(async () => {
        fireEvent.click(await screen.findByRole("button", { name }));
      });
      return toast.mock.lastCall?.[0];
    };
    repriceSpend.mockResolvedValueOnce(4);
    expect(await press(/Price them now/)).toMatchObject({ title: "Ledger re-priced", body: "4 calls updated to the catalog's current prices" });
    repriceSpend.mockResolvedValueOnce(1);
    expect(await press(/Price them now/)).toMatchObject({ title: "Ledger re-priced", body: "1 call updated to the catalog's current prices" });
    repriceSpend.mockResolvedValueOnce(0);
    expect(await press(/Price them now/)).toMatchObject({ title: "Nothing to re-price" });
    refreshPricing.mockResolvedValueOnce({ modelsUpdated: 2, modelsTotal: 30, fetchedAt: "2026-12-24T00:00:00Z", eventsRepriced: 2 });
    expect(await press(/Refresh pricing/)).toMatchObject({ title: "Pricing refreshed", body: "2 of 30 models updated · 2 calls re-priced" });
  });

  it("shows an unpriced model as unpriced, never $0.00", async () => {
    getUsageReport.mockResolvedValue({
      ...REPORT,
      byModel: [
        { model: "claude-opus-5", ...slice() },
        { model: "claude-mythos-1", ...slice({ costUsd: 0, calls: 4 }), unpricedCalls: 4 },
      ],
      unpricedCalls: 4,
    });
    await act(async () => {
      render(<UsagePane />);
    });
    const models = await screen.findByTestId("usage-models");
    const cell = within(models).getByTestId("usage-model-unpriced");
    expect(cell.textContent).toBe("unpriced");
    expect(cell.getAttribute("title")).toContain("claude-mythos-1");
    const row = cell.closest("li")!;
    expect(row.textContent).not.toContain("$0.00");
  });
});

describe("UsagePane — while the ledger is read", () => {
  it("holds the page's frame before the first answer and fills it in place", async () => {
    let resolve: (r: UsageReport) => void = () => {};
    getUsageReport.mockReset().mockImplementation(() => new Promise((r) => { resolve = r; }));
    await act(async () => {
      render(<UsagePane />);
    });
    // The frame is there: headline labels, the sections, budgets and export.
    const skeleton = screen.getByTestId("usage-skeleton");
    for (const label of ["Cost", "Per active day", "Last 24 hours", "Cache hit", "By mode", "Where it went", "By model", "Tokens"]) {
      expect(within(skeleton).getByText(label)).toBeInTheDocument();
    }
    // The trend panel holds its place between By mode and Where it went.
    const order = [...skeleton.querySelectorAll("[data-shape]")].map((el) => el.getAttribute("data-shape"));
    expect(order.indexOf("usage-trend")).toBeGreaterThan(order.lastIndexOf("usage-mode-card"));
    expect(order.indexOf("usage-trend")).toBeLessThan(order.indexOf("usage-sources"));
    expect(order.indexOf("usage-tokens")).toBeGreaterThan(order.lastIndexOf("usage-model"));
    expect(screen.getByText("Budgets")).toBeInTheDocument();
    expect(screen.getByText("Export ledger")).toBeInTheDocument();
    // The quiet status says why the figures are not there yet.
    const status = screen.getByTestId("usage-reading");
    expect(status).toHaveTextContent("reading the ledger…");
    expect(status).toHaveAttribute("aria-hidden", "false");
    expect(screen.queryByText("Reading the ledger…")).toBeNull();

    await act(async () => {
      resolve(REPORT);
    });
    expect(screen.queryByTestId("usage-skeleton")).toBeNull();
    expect(within(screen.getByTestId("usage-stat-cost")).getByText("$12.50")).toBeInTheDocument();
    // The status slot stays mounted and fades out.
    expect(screen.getByTestId("usage-reading")).toHaveAttribute("aria-hidden", "true");
  });

  it("keeps the previous figures while a new period is read", async () => {
    await act(async () => {
      render(<UsagePane />);
    });
    await waitFor(() => expect(getUsageReport).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId("usage-reading")).toHaveAttribute("aria-hidden", "true");
    let resolve: (r: UsageReport) => void = () => {};
    getUsageReport.mockImplementation(() => new Promise((r) => { resolve = r; }));
    await act(async () => {
      fireEvent.click(within(screen.getByTestId("usage-period")).getByRole("radio", { name: "30 days" }));
    });
    expect(screen.queryByTestId("usage-skeleton")).toBeNull();
    expect(within(screen.getByTestId("usage-stat-cost")).getByText("$12.50")).toBeInTheDocument();
    expect(screen.getByTestId("usage-reading")).toHaveAttribute("aria-hidden", "false");
    await act(async () => {
      resolve({ ...REPORT, totals: slice({ costUsd: 40 }) });
    });
    expect(within(screen.getByTestId("usage-stat-cost")).getByText("$40.00")).toBeInTheDocument();
    expect(screen.getByTestId("usage-reading")).toHaveAttribute("aria-hidden", "true");
  });

  it("builds every placeholder from the shells of the section that replaces it", async () => {
    // jsdom has no layout, so the heights are held by construction: each
    // slot carries the real section's classes and the same line boxes.
    const shape = (el: Element) => ({
      classes: el.className.split(/\s+/).filter(Boolean),
      lines: [...el.children].map((c) => c.className),
    });
    const shapes = (root: ParentNode) => {
      const out: Record<string, ReturnType<typeof shape>> = {};
      out.headline = shape(root.querySelector("[data-tour='usage-headline']")!);
      for (const el of root.querySelectorAll("[data-shape]")) {
        const k = el.getAttribute("data-shape")!;
        out[k] ??= shape(el);
      }
      return out;
    };
    let resolve: (r: UsageReport) => void = () => {};
    getUsageReport.mockReset().mockImplementation(() => new Promise((r) => { resolve = r; }));
    await act(async () => {
      render(<UsagePane />);
    });
    const ghost = shapes(screen.getByTestId("usage-skeleton"));
    await act(async () => {
      resolve(REPORT);
    });
    const real = shapes(document.body);
    expect(Object.keys(ghost).sort()).toEqual(
      ["headline", "usage-mode-card", "usage-model", "usage-source", "usage-sources", "usage-tokens", "usage-trend"],
    );
    for (const [k, g] of Object.entries(ghost)) {
      const r = real[k];
      expect(r, k).toBeDefined();
      // The real slot may add motion classes; it never drops a box class.
      for (const c of g.classes) expect(r.classes, `${k}: ${c}`).toContain(c);
      expect(g.lines, k).toEqual(r.lines);
    }
  });

  it("shows a failed first read as its error row alone, with no loading frame or status", async () => {
    getUsageReport.mockReset().mockRejectedValue("ledger locked");
    await act(async () => {
      render(<UsagePane />);
    });
    expect(screen.getByTestId("usage-error")).toHaveTextContent("ledger locked");
    expect(screen.queryByTestId("usage-skeleton")).toBeNull();
    expect(screen.getByTestId("usage-reading")).toHaveAttribute("aria-hidden", "true");
    // Budgets and export do not depend on the report.
    expect(screen.getByText("Budgets")).toBeInTheDocument();
    expect(screen.getByText("Export ledger")).toBeInTheDocument();
  });

  it("reads a new period after an error with the status, and the old error gone", async () => {
    getUsageReport.mockReset().mockRejectedValue("ledger locked");
    await act(async () => {
      render(<UsagePane />);
    });
    expect(screen.getByTestId("usage-error")).toBeInTheDocument();
    let resolve: (r: UsageReport) => void = () => {};
    getUsageReport.mockImplementation(() => new Promise((r) => { resolve = r; }));
    await act(async () => {
      fireEvent.click(within(screen.getByTestId("usage-period")).getByRole("radio", { name: "30 days" }));
    });
    expect(screen.queryByTestId("usage-error")).toBeNull();
    expect(screen.getByTestId("usage-skeleton")).toBeInTheDocument();
    expect(screen.getByTestId("usage-reading")).toHaveAttribute("aria-hidden", "false");
    await act(async () => {
      resolve(REPORT);
    });
    expect(within(screen.getByTestId("usage-stat-cost")).getByText("$12.50")).toBeInTheDocument();
    expect(screen.getByTestId("usage-reading")).toHaveAttribute("aria-hidden", "true");
  });
});

describe("UsagePane — gateway reconciliation", () => {
  const RECON = {
    gateway: { kind: "litellm", label: "LiteLLM", host: "llm.corp", provider: "anthropic", keyAlias: "me@corp", keyHash: "330d5a", keySpendUsd: 7061.18, keyMaxBudgetUsd: 5400, budgetResetAt: null },
    start: "s", end: "e",
    gatewayCostUsd: 9.85, gatewayRequests: 114, gatewayTokens: 21_280_627,
    ledgerCostUsd: 7.28, ledgerCalls: 75, ledgerTokens: 15_400_000,
    unaccountedCostUsd: 2.57, unaccountedRequests: 39,
    byModel: [
      { model: "claude-sonnet-5", gatewayCostUsd: 9.43, gatewayRequests: 100, ledgerCostUsd: 7.28, ledgerCalls: 75 },
      { model: "moonshotai.kimi-k2.5", gatewayCostUsd: 0.42, gatewayRequests: 14, ledgerCostUsd: 0, ledgerCalls: 0 },
    ],
    ledgerOnlyModels: [],
    unmatchedRequests: 39, unmatchedCostUsd: 2.57,
    unmatchedByModel: [{ model: "claude-sonnet-5", costUsd: 2.15, requests: 25, promptTokens: 1, completionTokens: 1 }],
    basis: "logs" as const, note: null, fetchedAt: "now",
  };

  it("drops a gateway answer that belongs to a period no longer selected", async () => {
    // Today's answer is pending when the user switches to 30 days; 30 days
    // answers at once, today's slow answer lands after it. The section
    // must show 30 days and never flash today's figures over it.
    const pending: Array<(r: unknown) => void> = [];
    getGatewayReconciliation.mockReset().mockImplementation(
      () => new Promise((resolve) => { pending.push(resolve); }),
    );
    await act(async () => {
      render(<UsagePane />);
    });
    await waitFor(() => expect(pending.length).toBe(1));
    await act(async () => {
      fireEvent.click(within(screen.getByTestId("usage-period")).getByRole("radio", { name: "30 days" }));
    });
    await waitFor(() => expect(pending.length).toBe(2));
    await act(async () => {
      pending[1]({ ...RECON, gateway: { ...RECON.gateway, host: "month.corp" } });
    });
    expect((await screen.findByTestId("usage-gateway")).textContent).toContain("month.corp");
    await act(async () => {
      pending[0]({ ...RECON, gateway: { ...RECON.gateway, host: "stale.corp" } });
    });
    expect(screen.getByTestId("usage-gateway").textContent).toContain("month.corp");
    expect(screen.getByTestId("usage-gateway").textContent).not.toContain("stale.corp");
  });

  it("has no gateway section when no provider is a gateway", async () => {
    await act(async () => {
      render(<UsagePane />);
    });
    await waitFor(() => expect(getGatewayReconciliation).toHaveBeenCalled());
    const [start, end, offset] = getGatewayReconciliation.mock.calls[0];
    expect(typeof start).toBe("string");
    expect(typeof end).toBe("string");
    expect(offset).toBe(-new Date().getTimezoneOffset());
    expect(screen.queryByTestId("usage-gateway")).toBeNull();
  });

  it("shows what the gateway billed against the ledger, per model, with the key budget", async () => {
    getGatewayReconciliation.mockResolvedValue(RECON);
    await act(async () => {
      render(<UsagePane />);
    });
    const section = await screen.findByTestId("usage-gateway");
    expect(section.textContent).toContain("LiteLLM");
    expect(section.textContent).toContain("llm.corp");
    expect(within(screen.getByTestId("usage-gateway-billed")).getByText("$9.85")).toBeInTheDocument();
    expect(within(screen.getByTestId("usage-gateway-ledger")).getByText("$7.28")).toBeInTheDocument();
    expect(within(screen.getByTestId("usage-gateway-unaccounted")).getByText("$2.57")).toBeInTheDocument();
    expect(screen.getByTestId("usage-gateway-gap").textContent).toContain("26% not in the ledger");
    expect(screen.getByTestId("usage-gateway-budget").textContent).toContain("Key budget exhausted · $7,061 of $5,400");
    const models = within(screen.getByTestId("usage-gateway-models")).getAllByRole("listitem");
    expect(models[0].textContent).toContain("claude-sonnet-5");
    expect(models[0].textContent).toContain("gateway 100 · ledger 75");
    expect(models[0].textContent).toContain("+$2.15");
    expect(models[1].textContent).toContain("gateway 14 · ledger 0");
    expect(screen.getByTestId("usage-gateway-unmatched").textContent).toContain("39 gateway requests match no ledger row ($2.57): 25 × claude-sonnet-5 $2.15");
  });
});
