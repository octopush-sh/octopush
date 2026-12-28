// A sketch's first message (#1950). "Think it through" makes a project for the
// idea (`App.handleGenesis`), and its Talk opens with the words that made it.
import { talkDeletedIn, useChatStore } from "../stores/chatStore";
import { ipc } from "./ipc";
import { settleTalkModel } from "./talkStart";
import type { Workspace } from "./types";

/** The workspaces whose first message this session sent, or gave back. */
const answered = new Set<string>();

/** Whether any conversation of the workspace holds a message. */
async function hasMessages(workspaceId: string): Promise<boolean> {
  for (const thread of await ipc.listChatThreads(workspaceId)) {
    if ((await ipc.listChatMessages(thread.id)).length > 0) return true;
  }
  return false;
}

/** Send a new sketch's first message. When it fails before the words are
 *  stored (a budget cap, nothing Talk can run on, a model with no key, no
 *  conversation to send them to), they wait in the composer beside what went
 *  wrong. */
export async function beginSketchTalk(workspaceId: string, folder: string, words: string): Promise<void> {
  answered.add(workspaceId);
  // On a model the person can run (#2042); with none, the words wait.
  await settleTalkModel(workspaceId);
  const chat = useChatStore.getState();
  if (await chat.send(workspaceId, folder, words)) return;
  if (!(await hasMessages(workspaceId).catch(() => false))) chat.seedComposer(workspaceId, words);
}

/** Give a sketch's words back when they never became a message: the app
 *  closed right after the press, with the project made and nothing sent. They
 *  are its main workspace's task, and wait in the composer, unsent. Never in
 *  one whose conversations the person deleted. Whether they do. */
export async function offerUnsentWords(main: Pick<Workspace, "id" | "task">): Promise<boolean> {
  const words = main.task.trim();
  if (!words || answered.has(main.id) || talkDeletedIn(main.id)) return false;
  answered.add(main.id);
  if (await hasMessages(main.id)) return false;
  useChatStore.getState().seedComposer(main.id, words);
  return true;
}
