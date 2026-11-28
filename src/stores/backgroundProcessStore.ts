import { create } from "zustand";
import { listen } from "@tauri-apps/api/event";
import { ipc, type BackgroundProcess } from "../lib/ipc";
import type { BufferedOutput } from "../components/chat/XtermSurface";

/** The event that carries a conversation's background processes, whole, on
 *  every change (`chat_engine::BACKGROUND_PROCESSES_EVENT`). */
export const BACKGROUND_PROCESSES_EVENT = "chat://background-processes";
/** Each chunk of a background process's output, raw, with its byte cursors. */
export const BACKGROUND_OUTPUT_EVENT = "chat://background-output";
/** A stricter mode's stops: what stopped, and the panel's one line. */
export const BACKGROUND_STOPPED_EVENT = "chat://background-stopped";

/** Most of one process's output the panel keeps, in characters (xterm keeps
 *  its own scrollback), as for a live `$` process. */
export const OUTPUT_CAP = 262_144;
/** How long a process that ended stays listed, so a crash or a stop is seen. */
export const ENDED_SHOWN_SECS = 600;

const NONE: BackgroundProcess[] = [];

/** One process's key in the store: its conversation and its id. */
export const procKey = (threadId: string, id: string) => `${threadId}/${id}`;

interface OutputChunk {
  workspaceId: string;
  threadId: string;
  id: string;
  chunk: string;
  start: number;
  total: number;
}

/** A process's output as the panel's view of it holds it: the text drawn
 *  (`BufferedOutput`), and the backend's byte cursor after it. */
export interface ProcOutput extends BufferedOutput {
  bytes: number;
  loading: boolean;
  error: string | null;
  /** Chunks that came while its kept output was being read. */
  pending: OutputChunk[];
}

/** The one line a stricter mode's stops leave in a workspace's panel. */
export interface StopNotice {
  threadId: string;
  text: string;
  /** Distinct per notice, so the same text twice still shows again. */
  n: number;
}

/** The agent's background processes (#1160), for the live process panel:
 *  every conversation's in a workspace, what each printed while its view is
 *  open, the notice a mode switch leaves, and what went wrong. Loaded when
 *  the panel shows a workspace, then kept current by the backend's events. */
interface BackgroundProcessState {
  byThread: Record<string, BackgroundProcess[]>;
  /** A workspace whose list couldn't be read, and why. */
  loadErrorByWs: Record<string, string>;
  /** Processes being stopped, so a Stop isn't sent twice. */
  stopping: Record<string, true>;
  /** What went wrong with a process's Stop or its port, per process. */
  errorByProc: Record<string, string>;
  /** The output of the processes whose view is open. */
  outputs: Record<string, ProcOutput>;
  noticeByWs: Record<string, StopNotice>;
  load: (threadId: string) => Promise<void>;
  loadWorkspace: (workspaceId: string) => Promise<void>;
  apply: (threadId: string, processes: BackgroundProcess[]) => void;
  stop: (threadId: string, id: string) => Promise<void>;
  watch: (threadId: string, id: string) => Promise<void>;
  unwatch: (threadId: string, id: string) => void;
  appendOutput: (chunk: OutputChunk) => void;
  openPort: (threadId: string, id: string, port: number) => Promise<void>;
  showNotice: (workspaceId: string, threadId: string, text: string) => void;
  dismissNotice: (workspaceId: string) => void;
}

let noticeSeq = 0;

function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const next = { ...record };
  delete next[key];
  return next;
}

/** `output` with `chunk` added, within the cap; a chunk it already holds
 *  (by the byte cursor) changes nothing. Pure. */
function appended(output: ProcOutput, chunk: OutputChunk): ProcOutput {
  if (chunk.total <= output.bytes) return output;
  const text = (output.text + chunk.chunk).slice(-OUTPUT_CAP);
  return { ...output, text, total: output.total + chunk.chunk.length, bytes: chunk.total };
}

/** `list` with `view` in place of the process of its id, or added. Pure. */
function withView(list: BackgroundProcess[], view: BackgroundProcess): BackgroundProcess[] {
  const at = list.findIndex((p) => p.id === view.id);
  if (at < 0) return [...list, view];
  return list.map((p, i) => (i === at ? view : p));
}

export const useBackgroundProcessStore = create<BackgroundProcessState>((set, get) => ({
  byThread: {},
  loadErrorByWs: {},
  stopping: {},
  errorByProc: {},
  outputs: {},
  noticeByWs: {},

  load: async (threadId) => {
    try {
      get().apply(threadId, await ipc.listBackgroundProcesses(threadId));
    } catch {
      // No daemon, or an older backend: the panel shows none.
    }
  },

  loadWorkspace: async (workspaceId) => {
    try {
      const all = await ipc.listWorkspaceBackgroundProcesses(workspaceId);
      set((s) => {
        const byThread = { ...s.byThread };
        // A conversation of this workspace that has none now has none here.
        for (const [thread, list] of Object.entries(byThread)) {
          if (list.some((p) => p.workspaceId === workspaceId)) byThread[thread] = NONE;
        }
        for (const p of all) {
          // A process never runs again once it ended: a list read before a
          // stop finished doesn't bring its row back as running.
          const known = s.byThread[p.threadId]?.find((q) => q.id === p.id);
          const fresh = p.running && known && !known.running ? known : p;
          byThread[p.threadId] = [...(byThread[p.threadId] ?? NONE), fresh];
        }
        return { byThread, loadErrorByWs: without(s.loadErrorByWs, workspaceId) };
      });
    } catch (e) {
      const why = String(e).split("\n")[0] || "unknown error";
      set((s) => ({ loadErrorByWs: { ...s.loadErrorByWs, [workspaceId]: why } }));
    }
  },

  apply: (threadId, processes) =>
    set((s) => ({ byThread: { ...s.byThread, [threadId]: processes.length ? processes : NONE } })),

  stop: async (threadId, id) => {
    const key = procKey(threadId, id);
    if (get().stopping[key]) return;
    set((s) => ({ stopping: { ...s.stopping, [key]: true }, errorByProc: without(s.errorByProc, key) }));
    try {
      const view = await ipc.stopBackgroundProcess(threadId, id);
      // Its row shows how the stop left it now, not at the next list.
      set((s) => ({ byThread: { ...s.byThread, [threadId]: withView(s.byThread[threadId] ?? NONE, view) } }));
      if (view.running) {
        set((s) => ({ errorByProc: { ...s.errorByProc, [key]: "It is still running: it didn't end when told to stop." } }));
      }
    } catch (e) {
      const why = String(e).split("\n")[0];
      set((s) => ({ errorByProc: { ...s.errorByProc, [key]: `Couldn't stop it: ${why}` } }));
    } finally {
      set((s) => ({ stopping: without(s.stopping, key) }));
    }
  },

  watch: async (threadId, id) => {
    const key = procKey(threadId, id);
    if (get().outputs[key]) return;
    set((s) => ({
      outputs: { ...s.outputs, [key]: { text: "", total: 0, bytes: 0, loading: true, error: null, pending: [] } },
    }));
    try {
      const kept = await ipc.readBackgroundOutput(threadId, id);
      set((s) => {
        const cur = s.outputs[key];
        if (!cur) return {};
        const text = kept.text.slice(-OUTPUT_CAP);
        let next: ProcOutput = { text, total: text.length, bytes: kept.total, loading: false, error: null, pending: [] };
        for (const chunk of cur.pending) next = appended(next, chunk);
        return { outputs: { ...s.outputs, [key]: next } };
      });
    } catch {
      set((s) => {
        const cur = s.outputs[key];
        if (!cur) return {};
        return { outputs: { ...s.outputs, [key]: { ...cur, loading: false, error: "Couldn't read what it printed.", pending: [] } } };
      });
    }
  },

  unwatch: (threadId, id) => set((s) => ({ outputs: without(s.outputs, procKey(threadId, id)) })),

  appendOutput: (chunk) =>
    set((s) => {
      const key = procKey(chunk.threadId, chunk.id);
      const cur = s.outputs[key];
      if (!cur || cur.error) return {};
      const next = cur.loading ? { ...cur, pending: [...cur.pending, chunk] } : appended(cur, chunk);
      return next === cur ? {} : { outputs: { ...s.outputs, [key]: next } };
    }),

  openPort: async (threadId, id, port) => {
    const key = procKey(threadId, id);
    set((s) => ({ errorByProc: without(s.errorByProc, key) }));
    try {
      await ipc.openFileInSystem(portUrl(port));
    } catch {
      set((s) => ({ errorByProc: { ...s.errorByProc, [key]: `Couldn't open ${portUrl(port)}.` } }));
    }
  },

  showNotice: (workspaceId, threadId, text) =>
    set((s) => ({ noticeByWs: { ...s.noticeByWs, [workspaceId]: { threadId, text, n: ++noticeSeq } } })),

  dismissNotice: (workspaceId) => set((s) => ({ noticeByWs: without(s.noticeByWs, workspaceId) })),
}));

/** The local address a process's port is opened at. */
export function portUrl(port: number): string {
  return `http://localhost:${port}`;
}

/** A conversation's processes; a stable empty list when it has none. */
export function selectBackgroundProcesses(threadId: string | undefined) {
  return (s: BackgroundProcessState) => (threadId ? s.byThread[threadId] ?? NONE : NONE);
}

/** Every process of `workspaceId`'s conversations, oldest first. Pure. */
export function workspaceProcesses(byThread: Record<string, BackgroundProcess[]>, workspaceId: string): BackgroundProcess[] {
  return Object.values(byThread)
    .flat()
    .filter((p) => p.workspaceId === workspaceId)
    .sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
}

/** The processes the panel lists: the running ones, and the ones that ended
 *  in the last {@link ENDED_SHOWN_SECS}. The one the panel's terminal streams
 *  (`liveProcId` in `liveThreadId`) shows there instead, as a long `$`
 *  command does. Pure. */
export function listedProcesses(
  processes: BackgroundProcess[],
  options: { liveProcId?: string; liveThreadId?: string; nowSecs: number },
): BackgroundProcess[] {
  const { liveProcId, liveThreadId, nowSecs } = options;
  return processes.filter((p) => {
    if (liveProcId && p.id === liveProcId && p.threadId === liveThreadId) return false;
    if (p.running) return true;
    return p.endedAt !== null && nowSecs - p.endedAt <= ENDED_SHOWN_SECS;
  });
}

/** How a process stands, in a few words for its row. */
export function processStatus(p: BackgroundProcess): string {
  if (p.running) return "running";
  if (p.stopped) return "stopped";
  if (p.lost) return "lost";
  return p.exitCode === null ? "ended" : `exit ${p.exitCode}`;
}

/** How long it ran, or has been running: `<1m`, `12m`, `3h 05m`, `2d 4h`. Pure. */
export function formatUptime(startedAt: number, endedAt: number | null, nowSecs: number): string {
  const secs = Math.max(0, (endedAt ?? nowSecs) - startedAt);
  const mins = Math.floor(secs / 60);
  if (mins < 1) return "<1m";
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ${String(mins % 60).padStart(2, "0")}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

void listen<{ workspaceId: string; threadId: string; processes: BackgroundProcess[] }>(
  BACKGROUND_PROCESSES_EVENT,
  (ev) => {
    const p = ev.payload;
    if (!p?.threadId || !Array.isArray(p.processes)) return;
    useBackgroundProcessStore.getState().apply(p.threadId, p.processes);
  },
);

void listen<OutputChunk>(BACKGROUND_OUTPUT_EVENT, (ev) => {
  const p = ev.payload;
  if (!p?.threadId || !p.id || typeof p.chunk !== "string") return;
  useBackgroundProcessStore.getState().appendOutput(p);
});

void listen<{ workspaceId: string; threadId: string; ids: string[]; notice: string }>(BACKGROUND_STOPPED_EVENT, (ev) => {
  const p = ev.payload;
  if (!p?.workspaceId || !p.notice) return;
  useBackgroundProcessStore.getState().showNotice(p.workspaceId, p.threadId, p.notice);
});
