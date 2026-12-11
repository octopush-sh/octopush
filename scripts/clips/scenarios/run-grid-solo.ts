// `run-grid-solo` — `default`, with five terminal sessions in the active
// workspace and four of them already in Run's grid (a 2×2), so a click on the
// fifth shows it on its own over the grid, and Back to the grid returns.
import type { Scenario } from "./types";
import type { TerminalRecord } from "../../../src/lib/types";
import { defaultScenario, DEFAULT_FIXTURES } from "./default";

const ACTIVE = DEFAULT_FIXTURES.WORKSPACES[1];
const AT = Date.parse("2026-12-10T09:00:00Z");

const SESSIONS: TerminalRecord[] = [
  { id: "term-shell", workspaceId: ACTIVE.id, label: "zsh", position: 0, createdAt: AT },
  { id: "term-claude", workspaceId: ACTIVE.id, label: "claude", position: 1, createdAt: AT + 1 },
  { id: "term-tests", workspaceId: ACTIVE.id, label: "tests", position: 2, createdAt: AT + 2 },
  { id: "term-dev", workspaceId: ACTIVE.id, label: "dev", position: 3, createdAt: AT + 3 },
  { id: "term-logs", workspaceId: ACTIVE.id, label: "logs", position: 4, createdAt: AT + 4 },
];

/** Run's stored grid (`octopush.terminalLayouts`): the first four, focused top-left. */
const LAYOUTS = {
  run: {
    [ACTIVE.id]: {
      slots: SESSIONS.slice(0, 4).map((s) => s.id),
      orientation: "auto",
      ratios: [0.5, 0.5],
      focused: 0,
    },
  },
  talk: {},
};

export const runGridSolo: Scenario = {
  ...defaultScenario,
  name: "run-grid-solo",
  description: "`default` with five sessions in the active workspace, four of them in Run's 2×2 grid.",
  localStorage: {
    ...defaultScenario.localStorage,
    "octopush.terminalLayouts": JSON.stringify(LAYOUTS),
  },
  commands: {
    ...defaultScenario.commands,
    list_terminals: (a) => (a.workspaceId === ACTIVE.id ? SESSIONS : []),
  },
};
