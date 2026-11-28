// `talk-mcp` — `default`, with three MCP servers configured for the active
// workspace: `docs-server` connected with 12 tools and two skills it lists
// over MCP's skills extension (#1263), `example-remote` failed to start,
// `issue-tracker` not started yet and switched off in the open conversation;
// `docs-server`'s `search_docs` is always allowed (#1243). Shows the
// Companion's "can use" chips and their states, and the skills menu's
// "from mcp servers · listed only" rows.
import type { Scenario } from "./types";
import type { McpServerStatus } from "../../../src/lib/types";
import { defaultScenario, DEFAULT_FIXTURES } from "./default";

const { THREAD } = DEFAULT_FIXTURES;

const STATUS = [
  {
    name: "docs-server",
    state: "connected",
    tools: 12,
    reason: null,
    skills: [
      {
        server: "docs-server",
        name: "doc-style",
        label: "doc-style",
        uri: "skill://doc-style/SKILL.md",
        description: "Write a page in the docs' house style",
      },
      {
        server: "docs-server",
        name: "release-notes",
        label: "release-notes",
        uri: "skill://release-notes/SKILL.md",
        description: "Draft the release notes for a tag from its merged changes",
      },
    ],
  },
  { name: "example-remote", state: "failed", tools: null, reason: "Octopush couldn't find `example-mcp` on the PATH Octopush searched." },
  { name: "issue-tracker", state: "idle", tools: null, reason: null },
] satisfies McpServerStatus[];

// Toggles last until the page reloads.
const off: Record<string, string[]> = { [THREAD.id]: ["issue-tracker"] };

export const talkMcp: Scenario = {
  ...defaultScenario,
  name: "talk-mcp",
  description:
    "`default` with three MCP servers in the Companion's \"can use\" row: one connected (listing two skills over MCP), one failed, one off in the open conversation.",
  commands: {
    ...defaultScenario.commands,
    list_mcp_server_status: STATUS,
    list_mcp_trust: [{ server: "docs-server", config: "demo", all: false, tools: ["search_docs"] }],
    get_thread_mcp_disabled: (a) => off[String(a.threadId)] ?? [],
    set_thread_mcp_server: (a) => {
      const t = String(a.threadId);
      const rest = (off[t] ?? []).filter((n) => n !== a.server);
      off[t] = (a.off ? [...rest, String(a.server)] : rest).sort();
      return off[t];
    },
  },
};
