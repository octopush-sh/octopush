// A sketch's first message (#1950). "Think it through" makes a project for the
// idea (`App.handleGenesis`), and its Talk opens with the words that made it.
import { pushToast } from "../components/Toasts";
import { useChatStore } from "../stores/chatStore";
import { ipc } from "./ipc";
import { errorText } from "./statusReport";
import type { Workspace } from "./types";

/** The title of a conversation nobody wrote in: its first message renames it. */
const UNTOUCHED_TITLE = "New conversation";

/** The workspaces whose first message this session sent, or gave back. */
const answered = new Set<string>();

/** Send a new sketch's first message. Refused before it ran (a budget cap
 *  that is really reached), or with no conversation to send it to, the words
 *  wait in the composer. */
export function beginSketchTalk(workspaceId: string, folder: string, words: string): void {
  answered.add(workspaceId);
  const giveBack = () => useChatStore.getState().seedComposer(workspaceId, words);
  useChatStore
    .getState()
    .send(workspaceId, folder, words, undefined, { onRefused: giveBack })
    .catch((e: unknown) => {
      giveBack();
      pushToast({ level: "error", title: "Couldn't start the conversation", body: errorText(e) });
    });
}

/** Give a sketch's words back when they never became a message: the app
 *  closed right after the press, with the project made and nothing sent. They
 *  are its main workspace's task, and wait in the composer, unsent. Whether
 *  they do. */
export async function offerUnsentWords(main: Pick<Workspace, "id" | "task">): Promise<boolean> {
  const words = main.task.trim();
  if (!words || answered.has(main.id)) return false;
  answered.add(main.id);
  for (const thread of await ipc.listChatThreads(main.id)) {
    if (thread.title !== UNTOUCHED_TITLE || (await ipc.listChatMessages(thread.id)).length > 0) return false;
  }
  useChatStore.getState().seedComposer(main.id, words);
  return true;
}
