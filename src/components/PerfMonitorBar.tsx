import { useEffect, useState } from "react";
import { usePerfStore } from "../stores/perfStore";
import { useMascotState } from "../hooks/useMascotState";
import { OctoMark } from "./icons/OctoMark";
import { MidTruncate } from "./primitives/MidTruncate";
import { formatBytes } from "../lib/formatBytes";
import { ipc } from "../lib/ipc";
import type { ProcGroup, WorkspaceCacheSizes } from "../lib/types";

function PerfRow({ label, g }: { label: string; g: ProcGroup }) {
  return (
    <div className="flex items-center gap-3 whitespace-nowrap px-1 py-0.5">
      <span className="w-16 text-octo-sage">{label}</span>
      <span className="w-16 text-right text-octo-ivory">{formatBytes(g.rssBytes)}</span>
      <span className="w-10 text-right text-octo-ivory">{Math.round(g.cpuPct)}%</span>
      <span className="w-16 text-right text-octo-mute">{g.processCount} proc</span>
    </div>
  );
}

interface PerfMonitorBarProps {
  workspacePath?: string;
  /** The project the active workspace belongs to, after the wordmark:
   *  `Octopush · project`. Null before a project resolves — the divider and
   *  name are then omitted. */
  projectName?: string | null;
}

/** The project name's box in the status bar. */
const PROJECT_NAME_PX = 240;
/** 10.5px JetBrains Mono advances 0.6em (6.3px). */
const PROJECT_NAME_PX_PER_CHAR = 6.3;
/** Characters the project name keeps pinned at its end. */
const PROJECT_NAME_TAIL = 12;

/** Whether the project name renders whole in the status bar's 240px. */
export function projectNameFits(name: string): boolean {
  return name.length * PROJECT_NAME_PX_PER_CHAR <= PROJECT_NAME_PX;
}

/** The status bar's left end (Atelier, refined, #1352, spec §4.1): the live
 *  Octo at 14px — its body language mirrors the app's state (needs-you →
 *  blocked, agents busy → working, else idle) — and `Octopush · project`.
 *  The Fraunces wordmark stays on the brand surfaces (Welcome, Settings,
 *  About); here the name is plain meta. */
function StatusIdentity({ projectName }: { projectName: string | null }) {
  const mascot = useMascotState();
  const nameFits = projectName != null && projectNameFits(projectName);
  return (
    <div data-tour="status-identity" className="mr-auto flex min-w-0 items-center gap-1.5">
      <span
        role="img"
        aria-label={mascot.label}
        title={mascot.label}
        className="flex shrink-0 items-center [--octo-eye:var(--color-octo-chrome)]"
      >
        <OctoMark size={14} state={mascot.state} />
      </span>
      <span className="flex-none text-octo-sage">Octopush</span>
      {projectName && (
        <>
          <span aria-hidden className="flex-none">
            ·
          </span>
          {/* A name that can't fit is MIDDLE-truncated (E1): projects in one
              org share their head. MidTruncate needs a definite width, and the
              face is mono, so fitting is a character count. */}
          <span
            title={`Project · ${projectName}`}
            className={`text-octo-sage ${nameFits ? "max-w-[240px] truncate" : "flex w-[240px] min-w-0"}`}
          >
            {nameFits ? projectName : <MidTruncate text={projectName} tail={PROJECT_NAME_TAIL} />}
          </span>
        </>
      )}
    </div>
  );
}

/** The status bar (24px, `--status-h`): the live Octo and the project at the
 *  left, the performance monitor at the right. */
export function PerfMonitorBar({
  workspacePath,
  projectName = null,
}: PerfMonitorBarProps) {
  const stats = usePerfStore((s) => s.stats);
  const open = usePerfStore((s) => s.detailsOpen);
  const setOpen = usePerfStore((s) => s.setDetailsOpen);
  const [caches, setCaches] = useState<WorkspaceCacheSizes | null>(null);
  const [scanning, setScanning] = useState(false);
  const [fetchError, setFetchError] = useState(false);

  useEffect(() => {
    if (!open || !workspacePath) return;
    let cancelled = false;
    setScanning(true);
    setCaches(null);
    setFetchError(false);
    ipc.getWorkspaceCacheSizes(workspacePath)
      .then((c) => { if (!cancelled) setCaches(c); })
      .catch(() => { if (!cancelled) { setCaches(null); setFetchError(true); } })
      .finally(() => { if (!cancelled) setScanning(false); });
    return () => { cancelled = true; };
  }, [open, workspacePath]);

  return (
    <footer className="relative flex h-[var(--status-h)] w-full flex-shrink-0 items-center justify-end gap-3 border-t border-octo-hairline-soft bg-octo-chrome px-3 font-mono text-[10.5px] text-octo-mute">
      <StatusIdentity projectName={projectName} />
      {!stats ? (
        <span className="flex items-center gap-2">
          <span aria-hidden>⌗</span>
          <span>measuring…</span>
        </span>
      ) : (
        <>
          <button
            type="button"
            onClick={() => setOpen(!open)}
            aria-label="Performance details"
            aria-expanded={open}
            className="flex items-center gap-2 hover:text-octo-sage"
          >
            <span aria-hidden>⌗</span>
            <span className="text-octo-sage">{formatBytes(stats.total.rssBytes)}</span>
            <span>·</span>
            <span>
              CPU{" "}
              <span className="text-octo-sage">{Math.round(stats.total.cpuPct)}%</span>
            </span>
            <span>·</span>
            <span className="text-octo-sage">{formatBytes(stats.disk.freeBytes)}</span>
            <span>free</span>
            <span className="text-octo-mute">{open ? "▾" : "▸"}</span>
          </button>
          {open && (
            <div className="octo-menu-enter absolute bottom-[30px] right-2 z-50 min-w-[220px] rounded-pop border border-octo-hairline bg-octo-panel p-2 shadow-[var(--lift-float)]">
              <PerfRow label="App" g={stats.app} />
              <PerfRow label="Daemon" g={stats.daemon} />
              {/* ── Workspace caches section ── */}
              <div className="mt-2 px-1">
                <div className="font-mono text-[9px] uppercase tracking-[0.25em] text-octo-mute mb-1">
                  Workspace Caches
                </div>
                {scanning && (
                  <div className="py-0.5 text-octo-mute">scanning…</div>
                )}
                {!scanning && !workspacePath && (
                  <div className="py-0.5 text-octo-mute">—</div>
                )}
                {!scanning && workspacePath && fetchError && (
                  <div className="py-0.5 text-octo-mute">couldn't read caches</div>
                )}
                {!scanning && workspacePath && !fetchError && caches && caches.entries.length === 0 && (
                  <div className="py-0.5 text-octo-mute">no build caches</div>
                )}
                {!scanning && caches && caches.entries.length > 0 && (
                  <>
                    {caches.entries.map((entry) => (
                      <div key={entry.name} className="flex items-center justify-between gap-3 whitespace-nowrap py-0.5">
                        <span className="text-octo-sage">{entry.name}</span>
                        <span className="font-mono text-octo-ivory">{formatBytes(entry.bytes)}</span>
                      </div>
                    ))}
                    <div className="mt-0.5 flex items-center justify-between gap-3 border-t border-octo-hairline pt-0.5">
                      <span className="text-octo-mute">total</span>
                      <span className="font-mono text-octo-ivory">{formatBytes(caches.totalBytes)}</span>
                    </div>
                  </>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </footer>
  );
}
