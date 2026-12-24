import { useEffect, useState } from "react";
import { Bot, ChevronDown, ChevronUp, ExternalLink, Square } from "lucide-react";
import type { BackgroundProcess } from "../../lib/ipc";
import {
  formatUptime,
  portUrl,
  procKey,
  processStatus,
  useBackgroundProcessStore,
} from "../../stores/backgroundProcessStore";
import { Reveal } from "../primitives/Reveal";
import { StatusLine } from "../StatusLine";
import { reportTime, statusReport } from "../../lib/statusReport";
import { XtermSurface } from "./XtermSurface";

/** The panel's Stop, for a `$` process and an agent's alike. */
export const STOP_BUTTON =
  "flex h-6 shrink-0 items-center gap-1 rounded-control border border-octo-border-strong px-2 text-[12px] font-medium text-octo-rouge transition-colors duration-[var(--dur-quick)] hover:bg-octo-panel-2 focus-visible:outline-[1.5px] focus-visible:outline-offset-2 focus-visible:outline-octo-brass disabled:opacity-50";

const ICON_BUTTON =
  "flex shrink-0 items-center gap-1 rounded px-1 py-0.5 font-mono text-[10px] text-octo-sage transition-colors hover:text-octo-ivory";

/** Who started a process, as a glyph with its name in the tooltip: the agent
 *  (`Bot`) or you (`User`, drawn by the live terminal's header). */
export function AgentMark({ detail }: { detail?: string }) {
  const title = detail ? `Started by the agent · ${detail}` : "Started by the agent";
  return (
    <span title={title} className="shrink-0" data-origin="agent">
      <Bot size={12} className="text-octo-sage" aria-label={title} />
    </span>
  );
}

interface RowProps {
  process: BackgroundProcess;
  workspaceName: string;
  threadTitle: string;
  nowSecs: number;
}

/** One background process the agent started (#1160): who started it, its
 *  id, command, port and status; its workspace, conversation and uptime;
 *  its Stop, its port's link and the view of what it printed. */
export function BackgroundProcessRow({ process: p, workspaceName, threadTitle, nowSecs }: RowProps) {
  const key = procKey(p.threadId, p.id);
  const stopping = useBackgroundProcessStore((s) => Boolean(s.stopping[key]));
  const error = useBackgroundProcessStore((s) => s.errorByProc[key]);
  const stop = useBackgroundProcessStore((s) => s.stop);
  const openPort = useBackgroundProcessStore((s) => s.openPort);
  const [open, setOpen] = useState(false);
  // Its view mounts once opened and stays, so closing and opening again
  // keeps what it drew.
  const [seen, setSeen] = useState(false);
  const status = processStatus(p);
  const uptime = formatUptime(p.startedAt, p.endedAt, nowSecs);
  const origin = p.kind === "promoted" ? "moved to the background at its timeout" : "kept running in the background";

  return (
    <li data-tour="talk-process-row" className={`octo-rise-in ${p.running ? "" : "opacity-70"}`}>
      <div className="flex items-center gap-2 px-3 pt-1">
        <AgentMark detail={origin} />
        <span className="shrink-0 font-mono text-[10px] text-octo-mute">{p.id}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-octo-ivory" title={`${p.command}\n${p.cwd}`}>
          {p.command}
        </span>
        {p.port !== null && p.running && (
          <button
            type="button"
            data-tour="talk-process-port"
            onClick={() => void openPort(p.threadId, p.id, p.port as number)}
            title={`Open ${portUrl(p.port)} in the default browser`}
            aria-label={`Open ${portUrl(p.port)}`}
            className={`octo-pop-in ${ICON_BUTTON}`}
          >
            <ExternalLink size={10} aria-hidden />
            <span className="octo-tabular">:{p.port}</span>
          </button>
        )}
        <span
          className={`flex shrink-0 items-center gap-1 text-[11.5px] ${p.running ? "text-octo-verdigris" : "text-octo-mute"}`}
          data-tour="talk-process-status"
        >
          {p.running && <span className="octo-pop-in inline-block h-1.5 w-1.5 rounded-full bg-octo-verdigris" aria-hidden />}
          {status}
        </span>
        <button
          type="button"
          data-tour="talk-process-output"
          onClick={() => {
            setSeen(true);
            setOpen((v) => !v);
          }}
          aria-expanded={open}
          title={open ? "Hide what it printed" : "Show what it printed"}
          aria-label={open ? `Hide the output of ${p.id}` : `Show the output of ${p.id}`}
          className={ICON_BUTTON}
        >
          {open ? <ChevronUp size={12} aria-hidden /> : <ChevronDown size={12} aria-hidden />}
        </button>
        {p.running && (
          <button
            type="button"
            data-tour="talk-process-stop"
            onClick={() => void stop(p.threadId, p.id)}
            disabled={stopping}
            title="Stop this process and everything it started"
            aria-label={`Stop ${p.id}`}
            className={STOP_BUTTON}
          >
            <Square size={10} fill="currentColor" /> Stop
          </button>
        )}
      </div>
      <div className="flex min-w-0 gap-1 truncate pb-1 pl-[30px] pr-3 font-mono text-[10px] text-octo-mute">
        <span className="truncate" title={`${workspaceName} · ${threadTitle}`}>
          {workspaceName} · {threadTitle}
        </span>
        <span className="shrink-0 octo-tabular" title={p.running ? "Running for" : "Ran for"}>
          · {p.running ? "up" : "ran"} {uptime}
        </span>
      </div>
      {error && (
        <StatusLine
          role="alert"
          text={error}
          lines={3}
          copy={() =>
            statusReport(error, [
              ["Process", `${p.id} · ${p.command}`],
              ["Workspace", workspaceName],
              ["Time", reportTime(Date.now())],
            ])
          }
          box="octo-fade-in pb-1 pl-[30px] pr-3"
          className="font-mono text-[10px] leading-[1.5] text-octo-rouge"
        />
      )}
      <Reveal open={open}>{seen && <ProcessOutputView threadId={p.threadId} id={p.id} />}</Reveal>
    </li>
  );
}

/** What a background process printed, in the same terminal view as a `$`
 *  process's, read-only: what it kept, then each new chunk. */
export function ProcessOutputView({ threadId, id }: { threadId: string; id: string }) {
  const key = procKey(threadId, id);
  const output = useBackgroundProcessStore((s) => s.outputs[key] ?? null);
  const watch = useBackgroundProcessStore((s) => s.watch);
  const unwatch = useBackgroundProcessStore((s) => s.unwatch);

  useEffect(() => {
    void watch(threadId, id);
    return () => unwatch(threadId, id);
  }, [threadId, id, watch, unwatch]);

  if (output?.error) {
    return (
      <p role="alert" className="octo-fade-in px-3 pb-2 pl-[30px] font-mono text-[10px] text-octo-rouge">
        {output.error}
      </p>
    );
  }
  if (!output || output.loading) {
    return <p className="octo-fade-in px-3 pb-2 pl-[30px] font-mono text-[10px] text-octo-mute">Reading what it printed…</p>;
  }
  if (output.total === 0) {
    return <p className="octo-fade-in px-3 pb-2 pl-[30px] text-[12px] text-octo-mute">Nothing printed yet.</p>;
  }
  return (
    <XtermSurface
      output={output}
      sessionKey={key}
      ariaLabel={`Output of ${id}`}
      className="octo-fade-in h-[200px] px-2 pb-2"
    />
  );
}
