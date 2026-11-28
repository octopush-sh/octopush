// `talk-background` — `default`, with the agent's background processes in the
// active workspace's live process panel (#1160): a dev server serving port
// 40020, a type-checker watching for changes in another conversation, and a
// test run that ended a minute ago with exit 1. Each one's output view reads
// a few synthetic lines.
import type { Scenario } from "./types";
import type { BackgroundOutput, BackgroundProcess } from "../../../src/lib/ipc";
import type { ChatThread } from "../../../src/lib/types";
import { defaultScenario, DEFAULT_FIXTURES } from "./default";

const { THREAD, EARLIER } = DEFAULT_FIXTURES;
const WS = THREAD.workspaceId;
const now = () => Math.floor(Date.now() / 1000);

const DOCS: ChatThread = { id: "th-docs", workspaceId: WS, title: "Docs pass", createdAt: EARLIER, updatedAt: EARLIER };

const proc = (over: Partial<BackgroundProcess>): BackgroundProcess => ({
  id: "proc-1",
  kind: "background",
  command: "npm run dev",
  cwd: "/Users/demo/octopush/web",
  startedAt: now() - 14 * 60,
  running: true,
  exitCode: null,
  stopped: false,
  lost: false,
  threadId: THREAD.id,
  workspaceId: WS,
  endedAt: null,
  port: null,
  ...over,
});

export function backgroundProcesses(): BackgroundProcess[] {
  return [
    proc({ port: 40020 }),
    proc({ id: "proc-1", threadId: DOCS.id, command: "npx tsc --watch --noEmit", cwd: "/Users/demo/octopush", startedAt: now() - 52 * 60 }),
    proc({ id: "proc-2", command: "npm test -- sync", startedAt: now() - 4 * 60, running: false, exitCode: 1, endedAt: now() - 60 }),
  ];
}

const OUTPUT: Record<string, string> = {
  [`${THREAD.id}/proc-1`]:
    "\r\n> web@0.4.0 dev\r\n> vite --port $OCTOPUSH_PORT\r\n\r\n  \u001b[32mVITE v6.2.0\u001b[39m  ready in \u001b[1m412\u001b[22m ms\r\n\r\n  \u001b[32m➜\u001b[39m  Local:   \u001b[36mhttp://localhost:\u001b[1m40020\u001b[22m/\u001b[39m\r\n",
  [`${DOCS.id}/proc-1`]: "\u001b[2m[09:41:07]\u001b[22m Found 0 errors. Watching for file changes.\r\n",
  [`${THREAD.id}/proc-2`]: " \u001b[31mFAIL\u001b[39m  src/sync.test.ts > keeps sync off by default\r\n Tests  1 failed | 23 passed\r\n",
};

export const talkBackground: Scenario = {
  ...defaultScenario,
  name: "talk-background",
  description: "`default` with the agent's background processes in the active workspace's live process panel: a dev server on port 40020, a type-checker in another conversation and a test run that ended with exit 1.",
  commands: {
    ...defaultScenario.commands,
    list_chat_threads: (a) => (a.workspaceId === WS ? [THREAD, DOCS] : []),
    list_workspace_background_processes: (a) => (a.workspaceId === WS ? backgroundProcesses() : []),
    list_background_processes: (a) => backgroundProcesses().filter((p) => p.threadId === a.threadId),
    read_background_output: (a): BackgroundOutput => {
      const text = OUTPUT[`${String(a.threadId)}/${String(a.id)}`] ?? "";
      return { text, total: new TextEncoder().encode(text).length };
    },
    stop_background_process: (a) => ({
      ...(backgroundProcesses().find((p) => p.threadId === a.threadId && p.id === a.id) ?? proc({})),
      running: false,
      stopped: true,
      endedAt: now(),
    }),
  },
};
