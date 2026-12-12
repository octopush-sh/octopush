import { useEffect, useMemo, useRef, useState } from "react";
import { Plus } from "lucide-react";
import { SWITCHER_EMPTY, SWITCHER_META, SWITCHER_NAME, SWITCHER_NEW, SwitcherFrame, switcherRowClass } from "./SwitcherFrame";
import { RUN_PANES, useTerminalsStore } from "../../stores/terminalsStore";
import {
  besideReplaces,
  inGrid,
  paneLayoutOf,
  tabOrder,
  useTerminalLayoutStore,
} from "../../stores/terminalLayoutStore";
import { PaneRows, paneNote } from "./PaneRows";
import { iconForSessionRole } from "../../lib/roleIcons";
import { ROLE_WORD } from "../../lib/sessionRole";
import { tourId } from "../../lib/tour/ids";
import { useAttentionStore, type TerminalWait } from "../../stores/attentionStore";
import { claudeWaitingCopy, isClaudeFailure, STOPPED_BY_YOU, type ClaudeWaitReason } from "../../lib/claudeWaiting";
import { useCloseSession } from "./useCloseSession";

/** What a session is waiting on, for ordering: `since` is null when the wait
 *  started on screen (the on-screen mark keeps no start time). */
export interface SessionWait {
  reason: ClaudeWaitReason;
  since: number | null;
}

/** A session's wait: off screen (`waitsByTerminal`) first, else on screen. */
export function sessionWait(
  terminalId: string,
  waits: Record<string, TerminalWait>,
  shownWaiting: Record<string, ClaudeWaitReason>,
): SessionWait | null {
  const off = waits[terminalId];
  if (off) return { reason: off.reason, since: off.since };
  const shown = shownWaiting[terminalId];
  return shown ? { reason: shown, since: null } : null;
}

/**
 * Waiting sessions first, oldest wait first — the prompt that has cost the most
 * idle time is the first row, so ⏎ answers it. Waits with no start time (on
 * screen) follow the timed ones; everything else keeps its session order. Rows
 * keep their own `index`, so ⌘⌥N numbers don't move with the sort.
 */
export function orderWaitingFirst<R extends { t: { id: string } }>(
  rows: R[],
  waitOf: (id: string) => SessionWait | null,
): Array<R & { wait: SessionWait | null }> {
  const rank = (w: SessionWait | null) => (w ? (w.since ?? Number.MAX_SAFE_INTEGER) : Infinity);
  // Array.prototype.sort is stable, so equal ranks keep the session order.
  return rows
    .map((r) => ({ ...r, wait: waitOf(r.t.id) }))
    .sort((a, b) => {
      const ra = rank(a.wait);
      const rb = rank(b.wait);
      return ra === rb ? 0 : ra < rb ? -1 : 1;
    });
}

interface Props {
  workspaceId: string;
  onClose: () => void;
  /** Pairing mode (Open beside): lists only the sessions not on screen and
   *  puts the pick beside the panes instead of switching the focused one. */
  pairing?: boolean;
  /** Pairing for Talk's seat: lists every session but the seat's own, and a
   *  pick goes in the seat. Run's layout and focus are never touched. */
  talk?: boolean;
}

/**
 * ⌘⌥K — the session switcher.
 *
 * The session tabs answer "which sessions are there" at a glance; this answers "which
 * one do I want" when four icons aren't enough. It is the CommandPalette
 * pattern scoped to terminals: search across label, role and running command,
 * arrow to move, ⏎ to switch, ⌫ to close a session, and a last row that opens
 * a new one — so the palette can also *create* rather than only navigate.
 * ⌥⏎ opens the selected session beside instead of switching to it.
 *
 * In pairing mode (⌘D, Open beside) it leaves out the sessions already on
 * screen, and a pick goes beside the panes. With no room left (four panes,
 * no empty seat), a beside pick (⏎ there, ⌥⏎ here) goes to a second step
 * that lists the panes as Show in pane… does (`PaneRows`), the focused one
 * preselected so ⏎⏎ stays quick; ⌫ goes back to the sessions.
 *
 * Design records: docs/superpowers/plans/2026-08-15-run-terminal-navigation-design.md,
 * docs/superpowers/specs/2026-11-03-run-session-pair-design.md
 */
export function SessionSwitcher({ workspaceId, onClose, pairing: pairingProp = false, talk = false }: Props) {
  const pairing = pairingProp || talk;
  const allTerminals = useTerminalsStore((s) => s.getTerminals(workspaceId));
  const runActiveId = useTerminalsStore((s) => s.getActiveId(workspaceId));
  const seatId = useTerminalLayoutStore((s) => s.talkByWs[workspaceId]?.terminalId ?? null);
  const seatTalkSession = useTerminalLayoutStore((s) => s.seatTalkSession);
  // "here" is the session in the place the pick goes.
  const activeId = talk ? seatId : runActiveId;
  const setActive = useTerminalsStore((s) => s.setActive);
  const createTerminal = useTerminalsStore((s) => s.createTerminal);
  const createBeside = useTerminalsStore((s) => s.createBeside);
  const createInTalkSeat = useTerminalsStore((s) => s.createInTalkSeat);
  const openBeside = useTerminalsStore((s) => s.openBeside);
  const deleteTerminal = useTerminalsStore((s) => s.deleteTerminal);
  const showInPane = useTerminalsStore((s) => s.showInPane);
  const layout = useTerminalLayoutStore((s) => s.runByWs[workspaceId]);
  const split = useTerminalLayoutStore((s) => s.splitByWs[workspaceId]);
  const orientation = split ?? (layout?.orientation === "stacked" ? "stacked" : "side");
  // With no room left, a beside pick (⏎ when pairing, ⌥⏎ when switching)
  // replaces a pane's session: it goes to a second step that lists the panes,
  // so the pane is always named by the user, never implied (it may be hidden
  // behind a session shown on its own).
  const replaces = !talk && !!layout && besideReplaces(layout, RUN_PANES);
  const full = replaces;
  // The second step: the session picked, and the pane the keyboard is on.
  const [placing, setPlacing] = useState<{ id: string; label: string } | null>(null);
  const [paneSel, setPaneSel] = useState(0);
  const labelOf = (id: string) => allTerminals.find((t) => t.id === id)?.label ?? "";
  // A new session never lands in the focused pane from here (spec): when Run
  // is full, pairing mode drops the "Open a new session beside" row.
  const showNew = !(pairing && full);
  // Talk's seat may hold a session Run also shows (only one mode is visible).
  const terminals = useMemo(
    () =>
      talk
        ? allTerminals.filter((t) => t.id !== seatId)
        : pairing
          ? allTerminals.filter((t) => !(layout?.slots ?? [runActiveId]).includes(t.id))
          : allTerminals,
    [allTerminals, pairing, talk, seatId, layout, runActiveId],
  );

  const [query, setQuery] = useState("");
  const [sel, setSel] = useState(0);
  // Ids whose delete is in flight. `deleteTerminal` awaits IPC before the list
  // updates, so two fast ⌫ presses would fire the same delete twice and the
  // loser would raise a "couldn't close terminal" toast for a session that
  // closed perfectly well.
  const deleting = useRef(new Set<string>());
  const inputRef = useRef<HTMLInputElement>(null);
  // ⌫ closes the selected session; one with something running, or waiting on
  // the user, asks first.
  const [requestClose, closeConfirm] = useCloseSession(workspaceId, (id) => {
    deleting.current.add(id);
    void deleteTerminal(workspaceId, id).finally(() => {
      deleting.current.delete(id);
    });
    setSel(0);
  });

  const waits = useAttentionStore((s) => s.waitsByTerminal);
  const shownWaiting = useAttentionStore((s) => s.waitingByTerminal);
  const stopped = useAttentionStore((s) => s.stoppedByTerminal);

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    // The number is the session's address in the session tabs (⌘⌥N), also when pairing
    // leaves some sessions out.
    const order = talk ? allTerminals.map((t) => t.id) : tabOrder(allTerminals.map((t) => t.id), layout);
    const rows = terminals.map((t) => ({ t, index: order.indexOf(t.id) }));
    const found = q
      ? rows.filter(({ t }) =>
          `${t.label} ${ROLE_WORD[t.role]} ${t.command ?? ""}`.toLowerCase().includes(q),
        )
      : rows;
    const sorted = orderWaitingFirst(found, (id) => sessionWait(id, waits, shownWaiting));
    // Pairing for Run lists the loose sessions first: a pick from another grid
    // moves it out of that grid (#1576). The sort is stable.
    if (!pairing || talk || !layout) return sorted;
    return sorted.sort((a, b) => Number(inGrid(layout, a.t.id)) - Number(inGrid(layout, b.t.id)));
  }, [terminals, allTerminals, query, waits, shownWaiting, pairing, talk, layout]);

  // The "open a new session" row sits one past the matches, so the selection
  // range is [0, matches.length].
  const maxSel = showNew ? matches.length : matches.length - 1;
  const selected = Math.max(0, Math.min(sel, maxSel));

  /** Open row `index`: beside the panes, or (switching) in the focused one. */
  const choose = (index: number, beside = pairing) => {
    if (talk) {
      const row = matches[index];
      if (row) seatTalkSession(workspaceId, row.t.id);
      else if (index === matches.length) createInTalkSeat(workspaceId).catch(console.error);
      else return;
      onClose();
      return;
    }
    if (showNew && index === matches.length) {
      (beside && !full ? createBeside(workspaceId) : createTerminal(workspaceId)).catch(console.error);
      onClose();
      return;
    }
    const row = matches[index];
    if (!row) return;
    if (beside && replaces && layout && !layout.slots.includes(row.t.id)) {
      // No room left: ask which pane, the focused one preselected (⏎⏎). A
      // session already in a pane is only focused there (`openBeside`).
      setPlacing({ id: row.t.id, label: row.t.label });
      setPaneSel(layout.focused);
      return;
    }
    if (beside) openBeside(workspaceId, row.t.id);
    else setActive(workspaceId, row.t.id);
    onClose();
  };

  /** The second step's pick: the session takes that pane; the one there
   *  keeps running, off the grid. */
  const place = (slot: number) => {
    if (!placing) return;
    showInPane(workspaceId, placing.id, slot);
    onClose();
  };

  const paneCount = layout?.slots.length ?? 0;

  // A click on a row moves the keyboard off the input, and that row goes
  // with the step: give the keyboard back to the input, where the keys are.
  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
  }, [placing]);

  const onPaneKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setPaneSel((s) => Math.min(paneCount - 1, s + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setPaneSel((s) => Math.max(0, s - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      place(paneSel);
    } else if (e.key === "Backspace") {
      // Back to the sessions, the query and selection as they were.
      e.preventDefault();
      setPlacing(null);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (placing) {
      onPaneKeyDown(e);
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSel((s) => Math.min(maxSel, s + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSel((s) => Math.max(0, s - 1));
    } else if (e.key === "Enter" && e.altKey) {
      // ⌥⏎ before plain ⏎: open beside, not switch.
      e.preventDefault();
      choose(selected, true);
    } else if (e.key === "Enter") {
      e.preventDefault();
      choose(selected);
    } else if (e.key === "Backspace" && query === "") {
      // Only with an empty query — otherwise Backspace is still editing text.
      const row = matches[selected];
      if (!row || deleting.current.has(row.t.id)) return;
      e.preventDefault();
      // A busy or waiting session asks first (`useCloseSession`); an idle one goes now.
      requestClose(row.t);
    }
  };

  const palette = (
    <SwitcherFrame
      onClose={onClose}
      ariaLabel={pairing ? "Open a session beside" : "Switch session"}
      glyph={pairing ? "⌘D" : "⌘⌥K"}
      inputRef={inputRef}
      // The second step keeps the query for the way back, and can't edit it.
      query={placing ? "" : query}
      readOnly={!!placing}
      onQuery={(value) => {
        setQuery(value);
        setSel(0);
      }}
      onKeyDown={onKeyDown}
      placeholder={
        placing ? `Which pane does ${placing.label} take?` : pairing ? "Which session sits beside this one?" : "Find a session…"
      }
      inputLabel={
        placing ? `Which pane does ${placing.label} take?` : pairing ? "Which session sits beside this one?" : "Find a session"
      }
      inputTestId="session-switcher-input"
      inputTour={pairing && !talk ? tourId("run-pair-input") : undefined}
      banner={
        (placing || (pairing && replaces)) && (
          <div
            key={placing ? "pane" : "session"}
            data-testid="session-switcher-replaces"
            className="octo-fade-in border-b border-octo-hairline-soft px-4 py-2 text-[12px] text-octo-sage"
          >
            {placing ? paneNote(placing.label) : "Four panes are full: you pick the pane next."}
          </div>
        )
      }
      listLabel={placing ? "Panes" : "Open sessions"}
      hints={
        placing ? (
          <>
            <span>↑↓ · Move</span>
            <span>⏎ · Show here</span>
            <span>⌫ · Back</span>
          </>
        ) : (
          <>
            <span>↑↓ · Move</span>
            {pairing ? (
              <span>⏎ · {replaces ? "Pick a pane" : "Beside"}</span>
            ) : (
              <>
                <span>⏎ · Switch</span>
                <span data-testid="session-switcher-alt-hint">⌥⏎ · {replaces ? "Pick a pane" : "Beside"}</span>
              </>
            )}
            <span>⌫ · Close</span>
          </>
        )
      }
    >
      {placing && layout ? (
        <PaneRows
          sessionLabel={placing.label}
          slots={layout.slots}
          layout={paneLayoutOf(layout.slots.length, orientation)}
          orientation={orientation}
          labelOf={labelOf}
          onPick={place}
          selected={Math.max(0, Math.min(paneSel, paneCount - 1))}
          onSelect={setPaneSel}
        />
      ) : (
        <>
          {matches.length === 0 && query.trim() !== "" && (
            <div className={SWITCHER_EMPTY}>
              No session matches that.
            </div>
          )}

          {matches.map((row, i) => {
            const { t, index, wait } = row;
            const Icon = iconForSessionRole(t.role);
            const state = t.busy ? (t.command ?? "running") : ROLE_WORD[t.role];
            return (
              <button
                key={t.id}
                type="button"
                role="option"
                data-testid={`session-switcher-row-${t.id}`}
                data-tour={pairing && !talk && i === 0 ? tourId("run-pair-pick") : undefined}
                aria-selected={i === selected}
                onMouseEnter={() => setSel(i)}
                onClick={() => choose(i)}
                className={switcherRowClass(i === selected)}
              >
                <span className="octo-tabular w-4 shrink-0 font-mono text-[10px] text-octo-mute">
                  {index + 1}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <Icon
                      size={13}
                      strokeWidth={1.75}
                      aria-hidden
                      className={t.busy ? "text-octo-brass" : "text-octo-verdigris"}
                    />
                    <span className={SWITCHER_NAME}>
                      {t.label}
                    </span>
                    {t.id === activeId && (
                      <span className="octo-label shrink-0 text-octo-sage">here</span>
                    )}
                  </span>
                  <span className={SWITCHER_META}>
                    <span className="min-w-0 truncate">{state}</span>
                    {wait && (
                      // The pane label's suffix: mute mono, one static brass dot.
                      <span
                        data-testid={`session-switcher-waiting-${t.id}`}
                        // Waiting rows sort first, so row 0 is the oldest wait.
                        data-tour={i === 0 ? tourId("run-switcher-waiting") : undefined}
                        title={
                          isClaudeFailure(wait.reason)
                            ? "Claude Code's turn stopped on an error in this session"
                            : "Claude Code is waiting on you in this session"
                        }
                        className="octo-fade-in flex shrink-0 items-center gap-1.5 whitespace-nowrap pl-1.5"
                      >
                        <span aria-hidden>·</span>
                        <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-octo-brass" />
                        {claudeWaitingCopy(wait.reason)}
                      </span>
                    )}
                    {!wait && t.id in stopped && (
                      // A turn the user stopped: the same suffix, without the dot.
                      <span
                        data-testid={`session-switcher-stopped-${t.id}`}
                        title="You stopped Claude Code's turn in this session"
                        className="octo-fade-in flex shrink-0 items-center gap-1.5 whitespace-nowrap pl-1.5"
                      >
                        <span aria-hidden>·</span>
                        {STOPPED_BY_YOU}
                      </span>
                    )}
                  </span>
                </span>
              </button>
            );
          })}

          {showNew && (
          <button
            type="button"
            role="option"
            data-testid="session-switcher-new"
            aria-selected={selected === maxSel}
            onMouseEnter={() => setSel(maxSel)}
            onClick={() => choose(maxSel)}
            className={switcherRowClass(selected === maxSel, "border-t border-t-octo-hairline-soft")}
          >
            <span className="flex w-4 shrink-0 justify-center text-octo-mute">
              <Plus size={12} strokeWidth={1.75} aria-hidden />
            </span>
            <span className={SWITCHER_NEW}>
              {pairing ? "Open a new session beside" : "Open a new session"}
            </span>
          </button>
          )}
        </>
      )}
    </SwitcherFrame>
  );

  // The confirm is the palette's sibling, not its child: a key pressed in it
  // must not bubble into the palette's own handlers.
  return (
    <>
      {palette}
      {closeConfirm}
    </>
  );
}
