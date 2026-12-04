/**
 * Companion → Conversation: the context meter, the ledger-backed cost lines
 * (spent / sub-agents / saved vs all-strong) read from `get_thread_cost`,
 * and the pure `costLines` projection behind them.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, act, fireEvent } from "@testing-library/react";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(() => Promise.resolve(() => {})),
}));
const getThreadCost = vi.fn();
const logbookSummary = vi.fn();
const listMcpServerStatus = vi.fn();
const listProjectInstructions = vi.fn();
vi.mock("../lib/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/ipc")>();
  return {
    ...actual,
    ipc: {
      ...actual.ipc,
      getThreadCost: (...a: unknown[]) => getThreadCost(...a),
      logbookSummary: (...a: unknown[]) => logbookSummary(...a),
      listMcpServerStatus: (...a: unknown[]) => listMcpServerStatus(...a),
      listProjectInstructions: (...a: unknown[]) => listProjectInstructions(...a),
      getThreadMcpDisabled: () => Promise.resolve([]),
      listSkills: () => Promise.resolve([]),
      listSubagentTypes: () => Promise.resolve([]),
    },
  };
});

import { useChatStore } from "../stores/chatStore";
import { CompanionContext, costLines, usd } from "./CompanionContext";
import type { Budget, SpendSnapshot, ThreadCost } from "../lib/types";

const cost = (over: Partial<ThreadCost> = {}): ThreadCost => ({
  spentUsd: 1.25,
  subagentsUsd: 0.4,
  baselineUsd: 3.0,
  strongPriced: true,
  calls: 12,
  cacheHitPct: 91.4,
  ...over,
});

beforeEach(() => {
  getThreadCost.mockReset().mockResolvedValue(cost());
  logbookSummary.mockReset().mockResolvedValue([]);
  listMcpServerStatus.mockReset().mockResolvedValue([]);
  listProjectInstructions.mockReset().mockResolvedValue({ files: [], moreSkipped: 0 });
  useChatStore.setState({ activeThreadByWs: { ws: "t-1" }, messagesByWs: {}, streamingByWs: {}, continuingCalls: {} });
});

describe("costLines", () => {
  it("is empty until something was billed", () => {
    expect(costLines(null)).toEqual([]);
    expect(costLines(cost({ calls: 0 }))).toEqual([]);
  });

  it("lists spent, the sub-agents' share and the saving vs all-strong", () => {
    const lines = costLines(cost());
    expect(lines.map((l) => [l.label, l.value])).toEqual([
      ["spent", "$1.25"],
      ["of which sub-agents", "$0.40"],
      ["saved vs all-strong", "$1.75 · 58%"],
    ]);
  });

  it("omits the saving when the strong tier is unpriced or the thread cost more than all-strong", () => {
    expect(costLines(cost({ strongPriced: false, baselineUsd: 0 })).map((l) => l.key)).toEqual(["spent", "agents"]);
    expect(costLines(cost({ baselineUsd: 1.0 })).map((l) => l.key)).toEqual(["spent", "agents"]);
    expect(costLines(cost({ subagentsUsd: 0 })).map((l) => l.key)).toEqual(["spent", "saved"]);
  });

  it("names unpriced models and never shows their cost as $0.00", () => {
    const mixed = costLines(cost({ unpricedCalls: 2, unpricedModels: ["claude-mythos-1"] }));
    expect(mixed.map((l) => [l.label, l.value])).toEqual([
      ["spent", "$1.25"],
      ["of which sub-agents", "$0.40"],
      ["saved vs all-strong", "$1.75 · 58%"],
      ["unpriced", "claude-mythos-1"],
    ]);
    const all = costLines(cost({ spentUsd: 0, subagentsUsd: 0, baselineUsd: 0, calls: 3, unpricedCalls: 3, unpricedModels: ["claude-mythos-1"] }));
    expect(all.map((l) => [l.label, l.value])).toEqual([
      ["spent", "unpriced"],
      ["unpriced", "claude-mythos-1"],
    ]);
  });

  it("never rounds a cheap turn down to free", () => {
    expect(usd(0.004)).toBe("$0.004");
    expect(usd(0.5)).toBe("$0.50");
    expect(usd(0)).toBe("$0.00");
  });

  it("groups thousands from a cent up, like the ledger", () => {
    expect(usd(12843.27)).toBe("$12,843.27");
    expect(usd(0.01)).toBe("$0.01");
  });
});

describe("CompanionContext", () => {
  it("shows the meter and the ledger cost of the active thread", async () => {
    await act(async () => {
      render(<CompanionContext tokensUsed={211_000} tokensLimit={1_000_000} unstaged={0} toolCalls={3} workspaceId="ws" />);
    });
    expect(screen.getByText("Conversation")).toBeInTheDocument();
    expect(screen.getByText("211k / 1M")).toBeInTheDocument();
    expect(getThreadCost).toHaveBeenCalledWith("t-1");
    const block = await screen.findByTestId("conversation-cost");
    expect(block).toHaveTextContent("spent$1.25");
    expect(block).toHaveTextContent("of which sub-agents$0.40");
    expect(block).toHaveTextContent("saved vs all-strong$1.75 · 58%");
    expect(screen.getByText("tool calls")).toBeInTheDocument();
    // Spent is data: ivory like every value (spec §3.5, as Run's Spent), never brass.
    const spent = screen.getByText("$1.25");
    expect(spent.style.color).toBe("var(--color-octo-ivory)");
    expect(costLines(cost()).find((l) => l.key === "spent")?.tone).toBe("ivory");
  });

  it("renders no cost block when nothing was billed yet", async () => {
    getThreadCost.mockResolvedValue(cost({ calls: 0, spentUsd: 0 }));
    await act(async () => {
      render(<CompanionContext tokensUsed={0} tokensLimit={200_000} unstaged={0} toolCalls={0} workspaceId="ws" />);
    });
    expect(screen.queryByTestId("conversation-cost")).toBeNull();
  });

  it("re-reads the cost when a sub-agent continuation ends", async () => {
    await act(async () => {
      render(<CompanionContext tokensUsed={0} tokensLimit={200_000} unstaged={0} toolCalls={0} workspaceId="ws" />);
    });
    expect(getThreadCost).toHaveBeenCalledTimes(1);
    await act(async () => {
      useChatStore.setState({ continuingCalls: { c1: true } });
    });
    await act(async () => {
      useChatStore.setState({ continuingCalls: {} });
    });
    expect(getThreadCost.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it("shows the capabilities and budget rows only when there is something to show", async () => {
    listMcpServerStatus.mockResolvedValue([{ name: "docs-server", state: "idle", tools: null, reason: null }]);
    await act(async () => {
      render(
        <CompanionContext
          tokensUsed={0}
          tokensLimit={200_000}
          unstaged={0}
          toolCalls={0}
          workspaceId="ws"
          worktreePath="/wt"
          budgets={[{ id: "b", scopeType: "global", scopeId: "", period: "daily", limitUsd: 10, createdAt: "" } as never]}
          spend={{ "global::daily": { costUsd: 2.5 } as never }}
        />,
      );
    });
    expect(screen.getByText("can use")).toBeInTheDocument();
    expect(screen.getByText("docs-server")).toBeInTheDocument();
    expect(screen.getByText("budget · today")).toBeInTheDocument();
    expect(screen.getByText("$2.50 / $10.00")).toBeInTheDocument();
  });
});

describe("CompanionContext — budgets, capabilities, rows", () => {
  const baseProps = { tokensUsed: 10000, tokensLimit: 200000, unstaged: 1, toolCalls: 2 };

  it("renders no budget rows when no budgets are configured", async () => {
    await act(async () => {
      render(<CompanionContext {...baseProps} budgets={[]} spend={{}} />);
    });
    expect(screen.queryByText(/budget ·/)).toBeNull();
    expect(screen.queryByText(/No budget configured/i)).toBeNull();
  });

  it("omits the percentage text from budget rows (the bar encodes it)", async () => {
    const budgets: Budget[] = [{ scopeType: "global", scopeId: "", period: "daily", limitUsd: 5.0, updatedAt: "" }];
    const spend: Record<string, SpendSnapshot> = { "global::daily": { costUsd: 1.5, tokens: 10000 } };
    await act(async () => {
      render(<CompanionContext {...baseProps} budgets={budgets} spend={spend} />);
    });
    expect(screen.queryByText(/30%/)).toBeNull();
    expect(screen.getByText("budget · today")).toBeInTheDocument();
    expect(screen.getByText(/\$1\.50 \/ \$5\.00/)).toBeInTheDocument();
  });

  it("renders two rows when both daily and monthly budgets exist", async () => {
    const budgets: Budget[] = [
      { scopeType: "global", scopeId: "", period: "daily", limitUsd: 5.0, updatedAt: "" },
      { scopeType: "global", scopeId: "", period: "monthly", limitUsd: 80.0, updatedAt: "" },
    ];
    const spend: Record<string, SpendSnapshot> = {
      "global::daily": { costUsd: 2.0, tokens: 5000 },
      "global::monthly": { costUsd: 12.0, tokens: 50000 },
    };
    await act(async () => {
      render(<CompanionContext {...baseProps} budgets={budgets} spend={spend} />);
    });
    expect(screen.getByText("budget · today")).toBeInTheDocument();
    expect(screen.getByText("budget · this month")).toBeInTheDocument();
  });

  it("renders a 1M context window as 1M, not 1000k", async () => {
    await act(async () => {
      render(<CompanionContext {...baseProps} tokensUsed={250_000} tokensLimit={1_000_000} />);
    });
    expect(screen.getByText("250k / 1M")).toBeInTheDocument();
  });

  it("measures a 1M conversation against the window only: Talk's engine never compacts it (#1445)", async () => {
    let container!: HTMLElement;
    await act(async () => {
      ({ container } = render(<CompanionContext {...baseProps} tokensUsed={380_000} tokensLimit={1_000_000} />));
    });
    // Near 400K, where Claude Code may compact a session on the same model,
    // a Talk conversation is still calm: no tick, no caption.
    expect(container.querySelector("[data-compact-tick]")).toBeNull();
    expect(container.querySelector("[data-compact-caption]")).toBeNull();
    expect(container.querySelector("[data-tone]")).toHaveAttribute("data-tone", "ok");
    expect(screen.queryByText(/compact near/)).toBeNull();
  });

  it("lists the instruction files the conversation follows, before the MCP servers", async () => {
    listProjectInstructions.mockResolvedValue({
      files: [{ label: "CLAUDE.md", path: "/wt/CLAUDE.md", tokens: 3100, trimmed: false }],
      moreSkipped: 0,
    });
    listMcpServerStatus.mockResolvedValue([{ name: "docs-server", state: "connected", tools: 2, reason: null }]);
    await act(async () => {
      render(<CompanionContext {...baseProps} workspaceId="ws" worktreePath="/wt" />);
    });
    expect(listProjectInstructions).toHaveBeenCalledWith("/wt");
    const follows = screen.getByTestId("companion-follows");
    expect(follows).toHaveTextContent("followsCLAUDE.md");
    expect(follows.compareDocumentPosition(screen.getByTestId("companion-can-use")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("omits the capabilities row when there is no MCP server", async () => {
    await act(async () => {
      render(<CompanionContext {...baseProps} />);
    });
    expect(screen.queryByText("can use")).toBeNull();
  });

  it("the unstaged row navigates to Review when there are changes", async () => {
    const onReviewClick = vi.fn();
    await act(async () => {
      render(<CompanionContext {...baseProps} unstaged={3} onReviewClick={onReviewClick} />);
    });
    fireEvent.click(screen.getByText("unstaged"));
    expect(onReviewClick).toHaveBeenCalled();
  });

  it("prefers the workspace budget over global when workspaceId is provided", async () => {
    const budgets: Budget[] = [
      { scopeType: "global", scopeId: "", period: "daily", limitUsd: 50.0, updatedAt: "" },
      { scopeType: "workspace", scopeId: "ws-1", period: "daily", limitUsd: 2.0, updatedAt: "" },
    ];
    const spend: Record<string, SpendSnapshot> = {
      "global::daily": { costUsd: 1.0, tokens: 1000 },
      "workspace:ws-1:daily": { costUsd: 0.5, tokens: 500 },
    };
    await act(async () => {
      render(<CompanionContext {...baseProps} workspaceId="ws-1" budgets={budgets} spend={spend} />);
    });
    expect(screen.getByText(/\$0\.50 \/ \$2\.00/)).toBeInTheDocument();
    expect(screen.queryByText(/\$50\.00/)).toBeNull();
  });

  // #1309: the meter names the cap Talk's budget line names.
  it("a reached global cap shows the global scope, not the workspace cap with room", async () => {
    const budgets: Budget[] = [
      { scopeType: "global", scopeId: "", period: "daily", limitUsd: 0.1, updatedAt: "" },
      { scopeType: "workspace", scopeId: "ws-1", period: "daily", limitUsd: 0.1, updatedAt: "" },
    ];
    const spend: Record<string, SpendSnapshot> = {
      "global::daily": { costUsd: 0.12, tokens: 1 },
      "workspace:ws-1:daily": { costUsd: 0, tokens: 0 },
    };
    await act(async () => {
      render(<CompanionContext {...baseProps} workspaceId="ws-1" budgets={budgets} spend={spend} />);
    });
    expect(screen.getByText("$0.12 / $0.10")).toBeInTheDocument();
    expect(screen.getByText("· global")).toBeInTheDocument();
    expect(screen.queryByText("$0.00 / $0.10")).toBeNull();
  });

  it("shows its own project's cap and never another project's", async () => {
    const budgets: Budget[] = [
      { scopeType: "project", scopeId: "p-a", period: "daily", limitUsd: 0.1, updatedAt: "" },
      { scopeType: "project", scopeId: "p-b", period: "monthly", limitUsd: 5, updatedAt: "" },
    ];
    const spend: Record<string, SpendSnapshot> = {
      "project:p-a:daily": { costUsd: 0.5, tokens: 1 },
      "project:p-b:monthly": { costUsd: 1, tokens: 1 },
    };
    await act(async () => {
      render(<CompanionContext {...baseProps} workspaceId="ws-1" projectId="p-b" budgets={budgets} spend={spend} />);
    });
    expect(screen.queryByText("budget · today")).toBeNull();
    expect(screen.getByText("budget · this month")).toBeInTheDocument();
    expect(screen.getByText("· project")).toBeInTheDocument();
    expect(screen.getByText("$1.00 / $5.00")).toBeInTheDocument();
  });

  it("a figure read before midnight reads as nothing spent today", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(2026, 10, 28, 9, 0));
      const budgets: Budget[] = [{ scopeType: "global", scopeId: "", period: "daily", limitUsd: 0.1, updatedAt: "" }];
      const spend = { "global::daily": { costUsd: 0.12, tokens: 1, asOf: new Date(2026, 10, 27, 23, 50).getTime() } };
      await act(async () => {
        render(<CompanionContext {...baseProps} budgets={budgets} spend={spend} />);
      });
      expect(screen.getByText("$0.00 / $0.10")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});
