import { useEffect, useRef, useState } from "react";
import { useTerminalsStore, type TerminalState } from "../../stores/terminalsStore";
import { useAttentionStore } from "../../stores/attentionStore";
import { claudeWaitingCopy, isClaudeFailure, type ClaudeWaitReason } from "../../lib/claudeWaiting";
import { ModalShell } from "../ModalShell";
import { Button } from "../controls/Button";
import { DIALOG_ACTIONS, DIALOG_SHEET, DIALOG_TEXT, DIALOG_TITLE } from "../../lib/sheetStyles";

/**
 * True when closing `session` asks first: something is running in it, or
 * Claude Code's hooks say it waits on the user. An agent parked on a
 * permission prompt prints nothing, so `busy` alone reads it as idle.
 */
export function closeAsksFirst(
  session: Pick<TerminalState, "busy">,
  wait: ClaudeWaitReason | null = null,
): boolean {
  return session.busy || wait !== null;
}

/** What `terminalId` waits on: off screen (`waitsByTerminal`) first, else on
 *  screen (`waitingByTerminal`). Null when it isn't waiting. */
export function useSessionWait(terminalId: string | null): ClaudeWaitReason | null {
  return useAttentionStore((s) =>
    terminalId === null ? null : (s.waitsByTerminal[terminalId]?.reason ?? s.waitingByTerminal[terminalId] ?? null),
  );
}

/**
 * Closing a Run session, guarded. A closed session can't be brought back —
 * its shell is killed and its scrollback deleted — so one that is busy (an
 * agent or a command running in it) or waiting on the user asks first; an
 * idle one, a prompt and nothing else, closes at once as it always has.
 *
 * Returns the guarded trigger and the confirm dialog to render beside it: a
 * `ModalShell` like the Abort confirm's (RunControlBar's `useAbortConfirm`),
 * with the safe answer focused and Escape keeping the session.
 *
 * `close` replaces the plain `deleteTerminal` for a caller with bookkeeping
 * of its own around the delete (the ⌘⌥K switcher's double-press guard).
 * `inView`, when given, is the session the caller shows: a question about
 * another one (the pane moved on to a new session) is dropped, not left to
 * answer for a session that is no longer there.
 */
export function useCloseSession(
  workspaceId: string,
  close?: (id: string) => void,
  inView?: string | null,
): [(session: TerminalState) => void, React.ReactNode] {
  const deleteTerminal = useTerminalsStore((s) => s.deleteTerminal);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  const left = inView !== undefined && pendingId !== null && pendingId !== inView;
  const askingId = left ? null : pendingId;
  // Read live, so the dialog names what runs now and goes if the session does.
  const pending = useTerminalsStore((s) =>
    askingId === null ? null : (s.getTerminals(workspaceId).find((t) => t.id === askingId) ?? null),
  );
  const pendingWait = useSessionWait(askingId);

  // Dropped for good, so it doesn't come back with the session.
  useEffect(() => {
    if (left) setPendingId(null);
  }, [left]);

  const run = (id: string) => {
    if (close) close(id);
    else void deleteTerminal(workspaceId, id);
  };

  const request = (session: TerminalState) => {
    const { waitsByTerminal, waitingByTerminal } = useAttentionStore.getState();
    const wait = waitsByTerminal[session.id]?.reason ?? waitingByTerminal[session.id] ?? null;
    if (closeAsksFirst(session, wait)) setPendingId(session.id);
    else run(session.id);
  };

  const keep = () => setPendingId(null);

  const dialog = pending ? (
    <ModalShell
      onClose={keep}
      closeOnBackdrop={false}
      ariaLabel="Confirm closing the session"
      // The safe answer takes the focus, and takes it again if the shell's
      // focus hand-off runs twice (React's development double-mount).
      initialFocus={keepRef}
      panelClassName={`${DIALOG_SHEET} w-[420px]`}
    >
      <h2 className={DIALOG_TITLE}>
        {pendingWait ? "Close this session while it waits on you?" : "Close this session while it works?"}
      </h2>
      <p className={DIALOG_TEXT}>
        {pending.command ? (
          <span className="break-all font-mono text-[12px] text-octo-ivory">{pending.command}</span>
        ) : pendingWait ? (
          "Claude Code"
        ) : (
          "A command"
        )}{" "}
        {pendingWait
          ? isClaudeFailure(pendingWait)
            ? claudeWaitingCopy(pendingWait)
            : `is ${claudeWaitingCopy(pendingWait)}`
          : "is still running"}{" "}
        in{" "}
        <span className="text-octo-ivory">{pending.label}</span>. Closing ends it now, and the session can&apos;t be
        reopened: its scrollback goes with it.
      </p>
      {/* Keeping it is the safe answer: the primary, focused. */}
      <div className={DIALOG_ACTIONS}>
        <Button
          variant="ghost"
          onClick={() => {
            const id = pending.id;
            setPendingId(null);
            run(id);
          }}
        >
          Close the session
        </Button>
        <Button ref={keepRef} variant="ink" autoFocus onClick={keep}>
          Keep the session
        </Button>
      </div>
    </ModalShell>
  ) : null;

  return [request, dialog];
}
