/**
 * Companion → Conversation → "can use": the `skills · N` and `agents · N`
 * counts beside the MCP chips, their popovers (name, one-line description,
 * source; an agent's tier or model and tools), and a skill row adding
 * `/name` to the composer's draft.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, act, fireEvent, within } from "@testing-library/react";
import type { McpServerStatus, McpSkillInfo, SkillMeta } from "../lib/types";
import type { SubagentTypeMeta } from "../lib/ipc";

const listMcpServerStatus = vi.fn();
const listSkills = vi.fn();
const listSubagentTypes = vi.fn();
const getThreadMcpDisabled = vi.fn();
vi.mock("../lib/ipc", () => ({
  ipc: {
    listMcpServerStatus: (...a: unknown[]) => listMcpServerStatus(...a),
    getThreadMcpDisabled: (...a: unknown[]) => getThreadMcpDisabled(...a),
    setThreadMcpServer: () => Promise.resolve([]),
    onMcpChanged: () => Promise.resolve(() => {}),
    listSkills: (...a: unknown[]) => listSkills(...a),
    listSubagentTypes: (...a: unknown[]) => listSubagentTypes(...a),
  },
}));

import { useChatStore } from "../stores/chatStore";
import { useMcpScopeStore } from "../stores/mcpScopeStore";
import { CompanionMcpScope } from "./CompanionMcpScope";
import {
  agentModelLabel,
  agentToolsLabel,
  mcpSkillTitle,
  mcpSkillsOf,
  skillsCountTitle,
  sourceLabel,
} from "./CompanionCatalog";

/** A skill `server` lists, at `skill://<path>/SKILL.md`, named after the
 *  path's last segment and labelled `label` (its name by default). */
function mcpSkill(server: string, path: string, description = "", label?: string): McpSkillInfo {
  const name = path.split("/").pop() ?? path;
  return { server, name, label: label ?? name, uri: `skill://${path}/SKILL.md`, description };
}

const docs: McpServerStatus = { name: "docs-server", state: "connected", tools: 12, reason: null };
const skills: SkillMeta[] = [
  { name: "release-notes", description: "Write the release notes for a tag", source: "project" },
  { name: "tidy", description: "Tidy imports", source: "user" },
];
const agents: SubagentTypeMeta[] = [
  { name: "code-mapper", description: "Maps the code that matters", source: "builtin", tools: ["read_file", "grep", "glob"], model: "fast" },
  { name: "migrator", description: "Writes data migrations", source: "project", tools: null, model: "claude-sonnet-5-5" },
  { name: "scribe", description: "", source: "user", tools: [], model: null },
];

async function mount(path = "/wt") {
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(<CompanionMcpScope worktreePath={path} workspaceId="ws" />);
  });
  return view;
}
const count = (name: RegExp) => screen.getByRole("button", { name });

beforeEach(() => {
  listMcpServerStatus.mockReset().mockResolvedValue([docs]);
  listSkills.mockReset().mockResolvedValue(skills);
  listSubagentTypes.mockReset().mockResolvedValue(agents);
  getThreadMcpDisabled.mockReset().mockResolvedValue([]);
  useMcpScopeStore.setState({ statusByPath: {}, offByThread: {} });
  useChatStore.setState({ activeThreadByWs: { ws: "t-1" }, streamingByWs: {}, draftInsertByWs: {} });
});

describe("labels", () => {
  it("names the source, the tier or model, and the tools", () => {
    expect(sourceLabel("builtin")).toBe("built-in");
    expect(sourceLabel("project")).toBe("project");
    expect(sourceLabel("plugin")).toBe("plugin");
    expect(agentModelLabel("haiku")).toBe("fast tier");
    expect(agentModelLabel("Strong")).toBe("strong tier");
    expect(agentModelLabel("claude-sonnet-5-5")).toBe("claude-sonnet-5-5");
    expect(agentModelLabel(null)).toBe("Talk's model");
    expect(agentModelLabel("inherit")).toBe("Talk's model");
    expect(agentToolsLabel(null)).toBe("every tool");
    expect(agentToolsLabel([])).toBe("no tools");
    expect(agentToolsLabel(["read_file", "grep"])).toBe("read_file, grep");
  });

  it("gathers MCP skills from the servers on in the conversation and says where each comes from", () => {
    const a = mcpSkill("a", "x", "Does x");
    const b = mcpSkill("b", "y");
    const status: McpServerStatus[] = [
      { name: "a", state: "connected", tools: 1, reason: null, skills: [a] },
      { name: "b", state: "connected", tools: 1, reason: null, skills: [b] },
      { name: "c", state: "idle", tools: null, reason: null },
    ];
    expect(mcpSkillsOf(status, [])).toEqual([a, b]);
    expect(mcpSkillsOf(status, ["a"])).toEqual([b]);
    expect(mcpSkillTitle(a)).toBe("a:x · served by a over MCP · listed only, Talk can't load MCP skills yet\nDoes x");
    expect(mcpSkillTitle(b)).toBe("b:y · served by b over MCP · listed only, Talk can't load MCP skills yet");
    // Two skills of one server that share a name show by their path.
    expect(mcpSkillTitle(mcpSkill("a", "acme/billing/refunds", "", "acme/billing/refunds"))).toMatch(
      /^a:acme\/billing\/refunds · /,
    );
  });

  it("the skills count says how many only MCP servers list, and that Talk can't load them yet", () => {
    const own = "Skills this conversation can run: write /name in a message, or pick one here";
    expect(skillsCountTitle(2, 0)).toBe(own);
    expect(skillsCountTitle(2, 3)).toBe(`${own} · 3 listed by MCP servers, not loadable yet`);
    expect(skillsCountTitle(0, 1)).toBe("Skills: 1 listed by MCP servers, not loadable yet");
  });
});

describe("skills and agents counts", () => {
  it("shows both counts after the MCP chips, read for the worktree", async () => {
    await mount();
    expect(listSkills).toHaveBeenCalledWith("/wt");
    expect(listSubagentTypes).toHaveBeenCalledWith("/wt");
    const s = count(/^skills · 2$/);
    const a = count(/^agents · 3$/);
    expect(s).toHaveAttribute("data-tour", "companion-can-use-skills");
    expect(s).toHaveAttribute("title", skillsCountTitle(2, 0));
    expect(a).toHaveAttribute("data-tour", "companion-can-use-agents");
    expect(s).toHaveClass("font-mono", "text-octo-mute");
    // The number changes on every rescan: tabular figures keep it from jittering.
    expect(within(s).getByText("2")).toHaveClass("octo-tabular");
    expect(within(a).getByText("3")).toHaveClass("octo-tabular");
    const row = screen.getByTestId("companion-can-use");
    expect(within(row).getByText("docs-server").compareDocumentPosition(s) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("shows the row with no MCP server, leaves out a zero count, and hides with nothing at all", async () => {
    listMcpServerStatus.mockResolvedValue([]);
    listSkills.mockResolvedValue([]);
    const view = await mount();
    expect(screen.getByText("can use")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^skills/ })).toBeNull();
    expect(count(/^agents · 3$/)).toBeInTheDocument();
    view.unmount();

    listSubagentTypes.mockResolvedValue([]);
    await mount();
    expect(screen.queryByText("can use")).toBeNull();
  });

  it("the skills popover lists names, descriptions and sources, and a click adds /name to the draft", async () => {
    await mount();
    await act(async () => {
      fireEvent.click(count(/^skills/));
    });
    const menu = screen.getByRole("menu", { name: "Skills" });
    expect(menu.className).toContain("octo-menu-enter");
    const rows = within(menu).getAllByRole("menuitem");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("/release-notes");
    expect(rows[0]).toHaveTextContent("project");
    expect(rows[0]).toHaveTextContent("Write the release notes for a tag");
    expect(rows[1]).toHaveTextContent("user");
    expect(count(/^skills/)).toHaveAttribute("aria-expanded", "true");

    await act(async () => {
      fireEvent.click(rows[0]);
    });
    expect(useChatStore.getState().draftInsertByWs["ws"]).toBe("/release-notes ");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("lists an MCP server's skills as server:skill after the workspace's own, and a click changes nothing", async () => {
    const vendor: McpServerStatus = {
      name: "vendor",
      state: "connected",
      tools: 3,
      reason: null,
      skills: [
        mcpSkill("vendor", "release-notes", "The vendor's release checklist"),
        mcpSkill("vendor", "triage"),
      ],
    };
    listMcpServerStatus.mockResolvedValue([docs, vendor]);
    await mount();
    // The count says which of its skills Talk can't load yet.
    expect(count(/^skills · 4$/)).toHaveAttribute(
      "title",
      "Skills this conversation can run: write /name in a message, or pick one here · 2 listed by MCP servers, not loadable yet",
    );
    await act(async () => {
      fireEvent.click(count(/^skills · 4$/));
    });
    const menu = screen.getByRole("menu", { name: "Skills" });
    const rows = within(menu).getAllByRole("menuitem");
    expect(rows).toHaveLength(4);
    // Same name as a project skill: both stay, the MCP one under its server.
    expect(rows[0]).toHaveTextContent("/release-notes");
    expect(rows[2]).toHaveTextContent("vendor:release-notes");
    expect(rows[2]).toHaveTextContent("mcp");
    expect(rows[2]).toHaveTextContent("The vendor's release checklist");
    expect(rows[2]).toHaveAttribute("aria-disabled", "true");
    expect(rows[2].getAttribute("title")).toContain("served by vendor over MCP");
    expect(rows[3]).toHaveTextContent("vendor:triage");
    expect(within(menu).getByTestId("mcp-skills-header")).toHaveTextContent("from mcp servers · listed only");
    await act(async () => {
      fireEvent.click(rows[2]);
    });
    expect(useChatStore.getState().draftInsertByWs["ws"]).toBeUndefined();
  });

  it("leaves out the skills of a server turned off in the conversation", async () => {
    const vendor: McpServerStatus = {
      name: "vendor",
      state: "connected",
      tools: 1,
      reason: null,
      skills: [mcpSkill("vendor", "triage")],
    };
    listMcpServerStatus.mockResolvedValue([docs, vendor]);
    getThreadMcpDisabled.mockResolvedValue(["vendor"]);
    await mount();
    expect(count(/^skills · 2$/)).toBeInTheDocument();
  });

  it("counts MCP skills alone, without the click-to-add header, and shows same-named ones by path", async () => {
    listSkills.mockResolvedValue([]);
    listMcpServerStatus.mockResolvedValue([
      {
        ...docs,
        skills: [
          mcpSkill("docs-server", "acme/billing/refunds", "", "acme/billing/refunds"),
          mcpSkill("docs-server", "acme/support/refunds", "", "acme/support/refunds"),
          mcpSkill("docs-server", "search-tips", "How to search the docs"),
        ],
      },
    ]);
    await mount();
    expect(count(/^skills · 3$/)).toHaveAttribute("title", "Skills: 3 listed by MCP servers, not loadable yet");
    await act(async () => {
      fireEvent.click(count(/^skills · 3$/));
    });
    const menu = screen.getByRole("menu", { name: "Skills" });
    expect(within(menu).queryByText("skills · click one to add it")).toBeNull();
    const rows = within(menu).getAllByRole("menuitem");
    expect(rows.map((r) => r.querySelector(".text-octo-ivory")?.textContent)).toEqual([
      "docs-server:acme/billing/refunds",
      "docs-server:acme/support/refunds",
      "docs-server:search-tips",
    ]);
  });

  it("the agents popover shows each agent's source, tier or model and tools, and changes nothing", async () => {
    await mount();
    await act(async () => {
      fireEvent.click(count(/^agents/));
    });
    const menu = screen.getByRole("menu", { name: "Sub-agent types" });
    const rows = within(menu).getAllByRole("menuitem");
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent("code-mapper");
    expect(rows[0]).toHaveTextContent("built-in");
    expect(rows[0]).toHaveTextContent("Maps the code that matters");
    expect(rows[0]).toHaveTextContent("fast tier · read_file, grep, glob");
    expect(rows[1]).toHaveTextContent("claude-sonnet-5-5 · every tool");
    expect(rows[2]).toHaveTextContent("Talk's model · no tools");
    await act(async () => {
      fireEvent.click(rows[0]);
    });
    expect(useChatStore.getState().draftInsertByWs["ws"]).toBeUndefined();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("keeps the earlier counts on screen while a reload is pending", async () => {
    await mount();
    let skillsDone!: (v: SkillMeta[]) => void;
    let agentsDone!: (v: SubagentTypeMeta[]) => void;
    listSkills.mockImplementationOnce(() => new Promise((r) => (skillsDone = r)));
    listSubagentTypes.mockImplementationOnce(() => new Promise((r) => (agentsDone = r)));
    await act(async () => {
      useChatStore.setState({ streamingByWs: { ws: true } });
    });
    expect(count(/^skills · 2$/)).toBeInTheDocument();
    expect(count(/^agents · 3$/)).toBeInTheDocument();

    await act(async () => {
      skillsDone([skills[0]]);
      agentsDone([agents[0], agents[1]]);
    });
    expect(count(/^skills · 1$/)).toBeInTheDocument();
    expect(count(/^agents · 2$/)).toBeInTheDocument();
  });

  it("keeps the last reading when a re-read fails, and leaves a count out when the first read for a worktree fails", async () => {
    const view = await mount();
    listSkills.mockRejectedValueOnce(new Error("scan failed"));
    listSubagentTypes.mockResolvedValueOnce([agents[0]]);
    await act(async () => {
      useChatStore.setState({ streamingByWs: { ws: true } });
    });
    expect(count(/^skills · 2$/)).toBeInTheDocument();
    expect(count(/^agents · 1$/)).toBeInTheDocument();

    listSkills.mockResolvedValueOnce([skills[1]]);
    listSubagentTypes.mockRejectedValueOnce(new Error("scan failed"));
    await act(async () => {
      view.rerender(<CompanionMcpScope worktreePath="/other" workspaceId="ws" />);
    });
    expect(count(/^skills · 1$/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^agents/ })).toBeNull();
  });

  it("re-reads the lists when a turn settles and drops a late answer for another worktree", async () => {
    const view = await mount();
    const calls = listSkills.mock.calls.length;
    await act(async () => {
      useChatStore.setState({ streamingByWs: { ws: true } });
    });
    expect(listSkills.mock.calls.length).toBe(calls + 1);

    let late!: (v: SkillMeta[]) => void;
    listSkills.mockImplementationOnce(() => new Promise((r) => (late = r)));
    listSkills.mockResolvedValueOnce([skills[1]]);
    await act(async () => {
      view.rerender(<CompanionMcpScope worktreePath="/other" workspaceId="ws" />);
    });
    await act(async () => {
      view.rerender(<CompanionMcpScope worktreePath="/third" workspaceId="ws" />);
    });
    await act(async () => {
      late(skills);
    });
    expect(count(/^skills · 1$/)).toBeInTheDocument();
  });
});
