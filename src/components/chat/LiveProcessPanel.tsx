import { buttonClass } from "../controls/Button";
import { useEffect, useMemo, useState } from "react";
import { Info, Square, SquareTerminal, User, X } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useChatStore } from "../../stores/chatStore";
import { useWorkspaceStore } from "../../stores/workspaceStore";
import { listedProcesses, useBackgroundProcessStore, workspaceProcesses } from "../../stores/backgroundProcessStore";
import { StatusLine } from "../StatusLine";
import { reportTime, statusReport } from "../../lib/statusReport";
import { AgentMark, BackgroundProcessRow, STOP_BUTTON } from "./BackgroundProcessRow";
import { TerminalView } from "./TerminalView";

interface Props {
  workspaceId: string;
}

const LIST_FAILED = "The agent's background processes couldn't be listed.";

/** Seconds since the epoch, ticking every `everyMs` while `active`. */
function useNowSecs(active: boolean, everyMs = 30_000): number {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    if (!active) return;
    setNow(Math.floor(Date.now() / 1000));
    const timer = window.setInterval(() => setNow(Math.floor(Date.now() / 1000)), everyMs);
    return () => window.clearInterval(timer);
  }, [active, everyMs]);
  return now;
}

/**
 * Talk's live process panel, pinned under the conversation. It shows:
 *
 * - the conversation's live process in a mini-terminal (a `$` command you
 *   ran, or the agent's command moved here at its timeout), with who
 *   started it and its Stop (Ctrl-C);
 * - every background process the agent started in this workspace's
 *   conversations (#1160), one row each: command, workspace and
 *   conversation, uptime, port and status, with its Stop, its port's link
 *   and the view of what it printed;
 * - the one line a mode switch leaves when it stopped some, and what went
 *   wrong reading the list.
 *
 * It mounts with something to show and is gone otherwise.
 */
export function LiveProcessPanel({ workspaceId }: Props) {
  const live = useChatStore((s) => s.getLiveProcess(workspaceId));
  const stopLive = useChatStore((s) => s.stopShellProcess);
  const threads = useChatStore(useShallow((s) => s.threadsByWs[workspaceId] ?? []));
  const workspaceName = useWorkspaceStore((s) => s.workspaces.find((w) => w.id === workspaceId)?.name ?? "this workspace");
  const byThread = useBackgroundProcessStore((s) => s.byThread);
  const loadError = useBackgroundProcessStore((s) => s.loadErrorByWs[workspaceId]);
  const notice = useBackgroundProcessStore((s) => s.noticeByWs[workspaceId]);
  const loadWorkspace = useBackgroundProcessStore((s) => s.loadWorkspace);
  const dismissNotice = useBackgroundProcessStore((s) => s.dismissNotice);

  useEffect(() => {
    void loadWorkspace(workspaceId);
  }, [workspaceId, loadWorkspace]);

  const processes = useMemo(() => workspaceProcesses(byThread, workspaceId), [byThread, workspaceId]);
  const nowSecs = useNowSecs(processes.length > 0);
  const listed = listedProcesses(processes, { liveProcId: live?.procId, liveThreadId: live?.threadId, nowSecs });
  const titles = useMemo(() => new Map(threads.map((t) => [t.id, t.title])), [threads]);

  if (!live && listed.length === 0 && !notice && !loadError) return null;

  return (
    // A card of the composer's column (Atelier, refined, spec §4.3: the
    // panels are cards of 3.1), above the composer card.
    <div className="mx-auto w-full max-w-[752px] shrink-0 px-4 pt-2">
    <div data-tour="talk-process-panel" className="octo-rise-in overflow-hidden rounded-card border border-octo-hairline-soft bg-octo-panel shadow-[var(--lift-soft)]">
      {notice && (
        <div key={notice.n} data-tour="talk-process-notice" className="octo-fade-in flex items-start gap-2 px-3 py-1">
          <Info size={12} className="mt-[3px] shrink-0 text-octo-sage" aria-hidden />
          <StatusLine role="status" text={notice.text} box="flex-1" className="text-[12px] leading-[1.5] text-octo-sage" />
          <button
            type="button"
            onClick={() => dismissNotice(workspaceId)}
            title="Dismiss this notice"
            aria-label="Dismiss this notice"
            className="shrink-0 rounded p-0.5 text-octo-mute transition-colors hover:text-octo-ivory"
          >
            <X size={12} aria-hidden />
          </button>
        </div>
      )}
      {loadError && (
        <div className="octo-fade-in flex items-start gap-2 px-3 py-1">
          {/* What went wrong is under the sentence, once it is opened. */}
          <StatusLine
            role="alert"
            text={`${LIST_FAILED}\n${loadError}`}
            copy={() =>
              statusReport(`${LIST_FAILED}\n${loadError}`, [
                ["Workspace", workspaceName],
                ["Time", reportTime(Date.now())],
              ])
            }
            box="flex-1 pt-[5px]"
            className="text-[12px] leading-[1.5] text-octo-rouge"
          />
          <button
            type="button"
            onClick={() => void loadWorkspace(workspaceId)}
            className={buttonClass("quiet")}
          >
            Look again
          </button>
        </div>
      )}
      {listed.length > 0 && (
        <ul aria-label="Background processes the agent started" className="divide-y divide-octo-hairline-soft">
          {listed.map((p) => (
            <BackgroundProcessRow
              key={`${p.threadId}/${p.id}`}
              process={p}
              workspaceName={workspaceName}
              threadTitle={titles.get(p.threadId) ?? "a conversation"}
              nowSecs={nowSecs}
            />
          ))}
        </ul>
      )}
      {live && (
        <div className={listed.length > 0 || notice || loadError ? "border-t border-octo-hairline-soft" : ""}>
          <div className="flex items-center gap-2 px-3 py-1.5">
            <SquareTerminal size={13} className="shrink-0 text-octo-brass" />
            <span data-tour="talk-live-origin" className="flex shrink-0 items-center">
              {live.origin === "agent" ? (
                <AgentMark detail={live.procId ? `${live.procId}, moved here at its timeout` : "moved here at its timeout"} />
              ) : (
                <span title="Started by you" className="shrink-0" data-origin="you">
                  <User size={12} className="text-octo-sage" aria-label="Started by you" />
                </span>
              )}
            </span>
            {live.origin === "agent" && live.procId && <span className="shrink-0 font-mono text-[10px] text-octo-mute">{live.procId}</span>}
            <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-octo-ivory">{live.command}</span>
            <span className="flex items-center gap-1 text-[11.5px] text-octo-sage">
              <span className="octo-stage-pulse inline-block h-1.5 w-1.5 rounded-full bg-octo-sage" />
              running
            </span>
            <button
              type="button"
              onClick={() => stopLive(workspaceId)}
              title="Stop process (Ctrl-C)"
              aria-label="Stop process"
              className={STOP_BUTTON}
            >
              <Square size={10} fill="currentColor" /> Stop
            </button>
          </div>
          <TerminalView callId={live.callId} threadId={live.threadId} className="h-[200px] px-2 pb-2" />
        </div>
      )}
    </div>
    </div>
  );
}
