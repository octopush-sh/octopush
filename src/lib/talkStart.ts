// Settles Talk's model on what is connected (#2042): the choice is
// `talkModel.ts`'s, the connections and the catalog are the stores'.
import { useChatStore } from "../stores/chatStore";
import { ensureDetected, useConnectionStore } from "../stores/connectionStore";
import { useProvidersStore } from "../stores/providersStore";
import { helperModelNow } from "./helperModelIds";
import { canRunInTalk, loadTalkPick, talkProviders, talkStartModel } from "./talkModel";
import type { ChatMessage } from "./types";

/** The model the conversation's last turn ran on, if it ran one. */
export function conversationModel(messages: readonly ChatMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "assistant" && m.model) return m.model;
  }
  return null;
}

/**
 * Settle the model Talk starts on in `workspaceId`'s shown conversation.
 * `keepCurrent` (the connections or the catalog changed, the conversation
 * didn't): the model on the chip stays when it can run, or when the person
 * picked it. Before detection has answered, or when it failed, nothing
 * changes and nothing is blocked; the same for an answer that reads nothing.
 */
export async function settleTalkModel(workspaceId: string, keepCurrent = false): Promise<void> {
  try {
    await ensureDetected();
    if (!useProvidersStore.getState().loaded) await useProvidersStore.getState().refresh();
  } catch {
    return;
  }
  const report = useConnectionStore.getState().report;
  const { providers, loaded } = useProvidersStore.getState();
  // A report with no rows or an empty catalog isn't a reading of this Mac (a
  // detection always lists every provider, the catalog its builtins): an
  // older build or a demo fixture. Nothing is known, so nothing changes.
  if (!report || report.providers.length === 0 || !loaded || providers.length === 0) return;
  const chat = useChatStore.getState();
  const picked = loadTalkPick();
  if (keepCurrent) {
    const runnable = talkProviders(report, providers, [chat.model, picked]);
    if (runnable.size > 0 && (chat.model === picked || canRunInTalk(chat.model, runnable))) {
      chat.startModel(chat.model);
      return;
    }
  }
  chat.startModel(
    talkStartModel({
      conversation: conversationModel(chat.getMessages(workspaceId)),
      picked,
      fallback: helperModelNow("review"),
      report,
      providers,
    }),
  );
}
