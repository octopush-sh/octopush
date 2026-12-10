import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import type { CarriedItem, RequestContext } from "../../lib/types";

const ipcMock = vi.hoisted(() => ({ getRequestContext: vi.fn() }));
vi.mock("../../lib/ipc", () => ({ ipc: ipcMock }));

const { ThrashCarry, carrySentence, isNamed, itemUsd } = await import("./ThrashCarry");
const { useWorkspaceStore } = await import("../../stores/workspaceStore");

const item = (over: Partial<CarriedItem>): CarriedItem => ({
  kind: "memory", label: "CLAUDE.md", path: "/repo/CLAUDE.md", count: 1, bytes: 0, tokens: 0, ...over,
});

const ctx = (over: Partial<RequestContext> = {}): RequestContext => ({
  measuredTokens: 48_000,
  sessionsMeasured: 20,
  model: "claude-sonnet-5-5",
  cacheHitPct: 90,
  uncachedUsd: 0.144,
  usualUsd: 0.04,
  items: [
    item({ kind: "by_difference", label: "MCP and built-in tools, by difference", path: null, count: 0, tokens: 36_000 }),
    item({ label: "CLAUDE.md", path: "/repo/CLAUDE.md", tokens: 12_000 }),
    item({ label: "packages/api/CLAUDE.md", path: "/repo/packages/api/CLAUDE.md", tokens: 3_000 }),
  ],
  skipped: [],
  moreSkipped: 0,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  useWorkspaceStore.setState({ workspaces: [{ id: "ws-1", projectId: "p-1" } as never], workspacesByProjectId: {} });
});

describe("ThrashCarry", () => {
  it("names the files, then what every request of the project carries in tokens and dollars", async () => {
    ipcMock.getRequestContext.mockResolvedValue(ctx());
    render(<ThrashCarry workspaceId="ws-1" files={["CLAUDE.md", "packages/api/CLAUDE.md"]} />);
    const box = screen.getByTestId("direct-halt-carry");
    expect(box).toHaveTextContent("Claude Code named CLAUDE.md · packages/api/CLAUDE.md");
    await waitFor(() => expect(ipcMock.getRequestContext).toHaveBeenCalledWith("p-1"));
    expect(await within(box).findByText("Every request of this project carries about 48k tokens, $0.04 at its usual cache rate.")).toBeInTheDocument();
    const rows = within(box).getAllByRole("listitem");
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent("MCP and built-in tools, by difference36k$0.03");
    expect(rows[1]).toHaveTextContent("CLAUDE.mdnamed12k$0.01");
    expect(rows[2]).toHaveTextContent("packages/api/CLAUDE.mdnamed3k<$0.01");
  });

  it("still names the files when the ledger can't be read", async () => {
    ipcMock.getRequestContext.mockRejectedValue(new Error("no project"));
    render(<ThrashCarry workspaceId="ws-1" files={["CLAUDE.md"]} />);
    await waitFor(() => expect(ipcMock.getRequestContext).toHaveBeenCalled());
    expect(screen.getByTestId("direct-halt-carry")).toHaveTextContent("Claude Code named CLAUDE.md");
    expect(screen.queryByRole("listitem")).not.toBeInTheDocument();
  });

  it("reads an unmeasured or unpriced ledger honestly", () => {
    expect(carrySentence(ctx({ measuredTokens: null }))).toBe("Estimated from the files: no session of this project has been measured yet.");
    expect(carrySentence(ctx({ usualUsd: null }))).toBe("Every request of this project carries about 48k tokens, unpriced.");
    expect(itemUsd(item({ tokens: 12_000 }), ctx({ usualUsd: null }))).toBeNull();
    expect(itemUsd(item({ tokens: 12_000 }), ctx({ measuredTokens: null }))).toBeNull();
  });

  it("matches a named file by its label, or its path under the project root", () => {
    const nested = item({ label: "packages/api/CLAUDE.md", path: "/repo/packages/api/CLAUDE.md" });
    const user = item({ label: "~/.claude/CLAUDE.md", path: "/Users/me/.claude/CLAUDE.md" });
    expect(isNamed(nested, ["packages/api/CLAUDE.md"])).toBe(true);
    expect(isNamed(nested, ["./packages/api/CLAUDE.md"])).toBe(true);
    expect(isNamed(user, ["~/.claude/CLAUDE.md"])).toBe(true);
    expect(isNamed(user, ["/Users/me/.claude/CLAUDE.md"])).toBe(true);
    expect(isNamed(item({ path: "/repo/MYCLAUDE.md", label: "MYCLAUDE.md" }), ["CLAUDE.md"])).toBe(false);
    // A path with a directory part, when the label differs (a symlinked root), anchored to the root.
    const linked = item({ label: "/private/repo/docs/AGENTS.md", path: "/repo/docs/AGENTS.md" });
    expect(isNamed(linked, ["docs/AGENTS.md"], "/repo/")).toBe(true);
    expect(isNamed(linked, ["docs/AGENTS.md"], "/elsewhere")).toBe(false);
    expect(isNamed(item({ label: "x/docs/AGENTS.md", path: "/repo/x/docs/AGENTS.md" }), ["docs/AGENTS.md"], "/repo")).toBe(false);
  });

  it("marks only the project's own CLAUDE.md when Claude Code names the bare file", async () => {
    const root = item({ label: "CLAUDE.md", path: "/repo/CLAUDE.md", tokens: 12_000 });
    const nested = item({ label: "packages/api/CLAUDE.md", path: "/repo/packages/api/CLAUDE.md", tokens: 3_000 });
    const user = item({ label: "~/.claude/CLAUDE.md", path: "/Users/me/.claude/CLAUDE.md", tokens: 2_000 });
    expect(isNamed(root, ["CLAUDE.md"], "/repo")).toBe(true);
    expect(isNamed(nested, ["CLAUDE.md"], "/repo")).toBe(false);
    expect(isNamed(user, ["CLAUDE.md"], "/repo")).toBe(false);
    ipcMock.getRequestContext.mockResolvedValue(ctx({ items: [root, nested, user], measuredTokens: 17_000 }));
    render(<ThrashCarry workspaceId="ws-1" files={["CLAUDE.md"]} />);
    const rows = await screen.findAllByRole("listitem");
    expect(rows.map((r) => r.textContent?.includes("named"))).toEqual([true, false, false]);
  });

  it("leaves an empty item's price blank rather than $0.00", async () => {
    ipcMock.getRequestContext.mockResolvedValue(
      ctx({ items: [item({ label: "CLAUDE.md", tokens: 48_000 }), item({ kind: "by_difference", label: "MCP and built-in tools, by difference", path: null, count: 0, tokens: 0 })] }),
    );
    render(<ThrashCarry workspaceId="ws-1" files={[]} />);
    const rows = await screen.findAllByRole("listitem");
    expect(rows[1]).toHaveTextContent(/^MCP and built-in tools, by difference0$/);
  });
});
