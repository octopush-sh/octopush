import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, render, screen, fireEvent } from "@testing-library/react";
import { PerfMonitorBar, projectNameFits } from "./PerfMonitorBar";
import { usePerfStore } from "../stores/perfStore";
import { readable } from "../test-utils/readable";

vi.mock("../hooks/useMascotState", () => ({
  useMascotState: () => ({ state: "idle", label: "Octopush is idle" }),
}));

// Mock the ipc module so getWorkspaceCacheSizes doesn't call Tauri.
vi.mock("../lib/ipc", () => ({
  ipc: {
    getWorkspaceCacheSizes: vi.fn(),
  },
}));

import { ipc } from "../lib/ipc";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockIpc = ipc as unknown as { getWorkspaceCacheSizes: ReturnType<typeof vi.fn> };

const DISK_FIXTURE = {
  disk: { freeBytes: 18 * 1024 * 1024 * 1024, totalBytes: 460 * 1024 * 1024 * 1024 },
};

const STATS_FIXTURE = {
  app: { rssBytes: 318 * 1024 * 1024, cpuPct: 4, processCount: 5 },
  daemon: { rssBytes: 94 * 1024 * 1024, cpuPct: 2, processCount: 1 },
  total: { rssBytes: 412 * 1024 * 1024, cpuPct: 6, processCount: 6 },
  ...DISK_FIXTURE,
  ts: 1,
};

beforeEach(() => {
  usePerfStore.setState({ stats: null, detailsOpen: false });
  vi.clearAllMocks();
});

describe("PerfMonitorBar", () => {
  it("shows a measuring state before any sample", () => {
    render(<PerfMonitorBar />);
    expect(screen.getByText(/measuring/i)).toBeInTheDocument();
  });

  it("shows the total RAM + CPU once stats arrive", () => {
    usePerfStore.setState({ stats: STATS_FIXTURE });
    render(<PerfMonitorBar />);
    expect(screen.getByText("412 MB")).toBeInTheDocument();
    expect(screen.getByText("6%")).toBeInTheDocument();
  });

  it("shows disk free in the bar", () => {
    usePerfStore.setState({ stats: STATS_FIXTURE });
    render(<PerfMonitorBar />);
    expect(screen.getByText("18 GB")).toBeInTheDocument();
  });

  it("toggles the per-group popover on click", () => {
    usePerfStore.setState({ stats: STATS_FIXTURE });
    render(<PerfMonitorBar />);
    expect(screen.queryByText("App")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /performance/i }));
    expect(screen.getByText("App")).toBeInTheDocument();
    expect(screen.getByText("Daemon")).toBeInTheDocument();
    expect(screen.getByText("318 MB")).toBeInTheDocument();
  });

  it("opens from the store, as the Readiness card's disk row does", () => {
    usePerfStore.setState({ stats: STATS_FIXTURE });
    render(<PerfMonitorBar />);
    expect(screen.queryByText("Workspace Caches")).not.toBeInTheDocument();
    act(() => usePerfStore.getState().setDetailsOpen(true));
    expect(screen.getByText("Workspace Caches")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /performance/i })).toHaveAttribute("aria-expanded", "true");
  });

  it("shows a quiet dash in caches when there is no workspace path", () => {
    usePerfStore.setState({ stats: STATS_FIXTURE });
    render(<PerfMonitorBar />);
    fireEvent.click(screen.getByRole("button", { name: /performance/i }));
    expect(screen.getByText("—")).toBeInTheDocument();
  });

  it("fetches and lists workspace caches when the popover opens", async () => {
    mockIpc.getWorkspaceCacheSizes.mockResolvedValue({
      entries: [{ name: "target", bytes: 34 * 1024 * 1024 * 1024 }],
      totalBytes: 34 * 1024 * 1024 * 1024,
    });
    usePerfStore.setState({ stats: STATS_FIXTURE });
    render(<PerfMonitorBar workspacePath="/repo/ws" />);
    fireEvent.click(screen.getByRole("button", { name: /performance/i }));
    expect(await screen.findByText("target")).toBeInTheDocument();
    // "34 GB" appears twice: once for the entry, once for the total row.
    expect(screen.getAllByText("34 GB").length).toBeGreaterThanOrEqual(1);
    expect(mockIpc.getWorkspaceCacheSizes).toHaveBeenCalledWith("/repo/ws");
  });
});

// The live Octo and the project moved here from the old top bar (#1352).
describe("the status bar's identity", () => {
  it("shows the live Octo, named by its state, and `Octopush · project`", () => {
    render(<PerfMonitorBar projectName="octopush" />);
    expect(screen.getByRole("img", { name: "Octopush is idle" })).toHaveAttribute("title", "Octopush is idle");
    const identity = document.querySelector('[data-tour="status-identity"]')!;
    // The divider is decoration (aria-hidden): a reader hears the two names.
    expect(identity.textContent).toContain("Octopush·octopush");
    expect(screen.getByText("Octopush")).toHaveClass("text-octo-sage");
    // The bar is the 24px status bar, on the chrome (the surface ladder),
    // not a panel slab.
    const bar = identity.closest("footer")!;
    expect(bar.className).toContain("h-[var(--status-h)]");
    expect(bar.className).toContain("bg-octo-chrome");
  });

  it("omits the divider and the name before a project resolves", () => {
    render(<PerfMonitorBar projectName={null} />);
    expect(screen.queryByTitle(/^Project · /)).toBeNull();
    expect(screen.queryByText("·")).toBeNull();
  });

  it("fits a name by its mono character count", () => {
    expect(projectNameFits("x".repeat(38))).toBe(true);
    expect(projectNameFits("x".repeat(39))).toBe(false);
  });

  it("renders a name that fits whole", () => {
    render(<PerfMonitorBar projectName="octopush" />);
    const name = screen.getByTitle("Project · octopush");
    expect(name).toHaveTextContent("octopush");
    expect(name).toHaveClass("truncate");
    expect(name.querySelector(".octo-midtrunc")).toBeNull();
  });

  it("middle-truncates a long name so its distinguishing tail survives (E1)", () => {
    const long = "octopush-enterprise-monorepo-with-a-long-name";
    render(<PerfMonitorBar projectName={long} />);
    const name = screen.getByTitle(`Project · ${long}`);
    // A definite width for the MidTruncate box, never end-truncation.
    expect(name).toHaveClass("flex", "w-[240px]", "min-w-0");
    expect(name).not.toHaveClass("truncate");
    expect(name.querySelector(".octo-midtrunc-tail")).toHaveTextContent(long.slice(-12));
    expect(readable(name)).toBe(long);
  });

  it("no longer carries the rail toggle: it is in the window bar", () => {
    render(<PerfMonitorBar projectName="octopush" />);
    expect(screen.queryByRole("button", { name: /rail/i })).toBeNull();
  });
});
