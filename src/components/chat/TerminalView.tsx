import { useCallback, useRef } from "react";
import { useChatStore } from "../../stores/chatStore";
import { ipc } from "../../lib/ipc";
import { XtermSurface } from "./XtermSurface";

interface Props {
  /** Correlates this view to its live process's buffered output. */
  callId: string;
  /** Thread whose shell the keystrokes/resize target (interactive stdin). */
  threadId: string;
  className?: string;
}

/**
 * The terminal of a TALK live process (a `$` command, or the agent's command
 * moved to the panel at its timeout). Renders the buffered output for its
 * `callId` from the store (raw, with ANSI — xterm draws the colors).
 *
 * The buffer is filled by an always-on store listener, so output is never lost
 * to this panel's mount timing. Keystrokes are forwarded to the live process's
 * stdin and the PTY is resized to the panel, so REPLs / TUIs / prompts work.
 */
export function TerminalView({ callId, threadId, className }: Props) {
  // Latest threadId, read by the handlers without re-mounting.
  const threadIdRef = useRef(threadId);
  threadIdRef.current = threadId;
  const output = useChatStore((s) => s.getLiveOutput(callId));

  // Guard against the brief window after the process exits but before the
  // panel unmounts: don't inject stray keys into the now-idle shell prompt.
  const onInput = useCallback((data: string) => {
    if (!useChatStore.getState().liveProcessByThread[threadIdRef.current]) return;
    void ipc.sendShellInput(threadIdRef.current, data).catch(() => {});
  }, []);
  const onResize = useCallback((rows: number, cols: number) => {
    void ipc.resizeShell(threadIdRef.current, rows, cols).catch(() => {});
  }, []);

  return <XtermSurface output={output} sessionKey={callId} onInput={onInput} onResize={onResize} className={className} />;
}
