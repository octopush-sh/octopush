/**
 * UpdateNotifier — silent auto-check + the brass "Update available" toast.
 *
 * State is read from `useUpdaterStore` so the manual "Check for updates"
 * button in Settings (and any future surface) shares the same state.
 *
 * Background behavior:
 *   - On launch, once the window is visible and after a short delay, runs
 *     the silent launch check (`launchCheck`), which opens the release-notes
 *     alert (`UpdateAlert`) unless the version was skipped. The alert waits
 *     while any other dialog is open (polled via `flushAlert`).
 *   - Re-checks every 6 hours (toast only — the alert is a launch moment).
 *   - Silent on failure for background checks.
 *
 * Toast shows only when `phase === "available"`, the alert isn't up or
 * queued, and the user hasn't dismissed (or skipped) the current version. "no-update" / "error" states from
 * background checks stay invisible — Settings is where the user
 * inspects those.
 */

import { useEffect } from "react";
import { UpdateAlert } from "./UpdateAlert";
import { Download, Loader2, ArrowUpRight } from "lucide-react";
import { Button } from "./controls/Button";
import { useUpdaterStore } from "../stores/updaterStore";
import { ipc } from "../lib/ipc";

const RELEASES_URL = "https://github.com/octopush-sh/octopush/releases/tag";

const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** Let the window settle before the launch check. */
export const LAUNCH_CHECK_DELAY_MS = 1500;
/** How often a queued alert retries while another dialog is open. */
export const ALERT_RETRY_MS = 1000;

export function UpdateNotifier() {
  const phase = useUpdaterStore((s) => s.phase);
  const update = useUpdaterStore((s) => s.update);
  const progress = useUpdaterStore((s) => s.progress);
  const error = useUpdaterStore((s) => s.error);
  const dismissed = useUpdaterStore((s) => s.dismissed);
  const checkForUpdates = useUpdaterStore((s) => s.checkForUpdates);
  const installAndRelaunch = useUpdaterStore((s) => s.installAndRelaunch);
  const dismiss = useUpdaterStore((s) => s.dismiss);

  const alertOpen = useUpdaterStore((s) => s.alertOpen);
  const alertPending = useUpdaterStore((s) => s.alertPending);
  const launchCheck = useUpdaterStore((s) => s.launchCheck);
  const flushAlert = useUpdaterStore((s) => s.flushAlert);

  // Launch check: after the (initially hidden) window is shown + a delay.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const arm = () => {
      if (timer || document.visibilityState !== "visible") return;
      document.removeEventListener("visibilitychange", arm);
      timer = setTimeout(() => void launchCheck(), LAUNCH_CHECK_DELAY_MS);
    };
    document.addEventListener("visibilitychange", arm);
    arm();
    const id = setInterval(() => checkForUpdates(false), CHECK_INTERVAL_MS);
    return () => {
      document.removeEventListener("visibilitychange", arm);
      if (timer) clearTimeout(timer);
      clearInterval(id);
    };
  }, [checkForUpdates, launchCheck]);

  // A queued alert opens as soon as no other dialog is on screen.
  useEffect(() => {
    if (!alertPending) return;
    if (flushAlert()) return;
    const id = setInterval(() => {
      if (flushAlert()) clearInterval(id);
    }, ALERT_RETRY_MS);
    return () => clearInterval(id);
  }, [alertPending, flushAlert]);

  const installing = phase === "downloading" || phase === "installing";
  const visible =
    !alertOpen &&
    !alertPending &&
    ((phase === "available" && !dismissed) || installing || phase === "error");

  if (!visible || !update) return <UpdateAlert />;

  return (
    <div
      role="status"
      aria-live="polite"
      className="octo-rise-in fixed bottom-[calc(var(--status-h)+12px)] right-4 z-50 w-[340px] rounded-card border border-octo-hairline-soft bg-octo-panel shadow-[var(--lift-float)]"
    >
      <div className="flex items-start gap-2.5 px-3.5 pt-3 pb-2">
        <Download size={15} className="mt-0.5 shrink-0 text-octo-brass" aria-hidden />
        <div className="min-w-0 flex-1">
          <div className="octo-label">Update available</div>
          <div className="mt-1 text-[13px] font-medium leading-[1.35] text-octo-ivory">
            Octopush {update.version} is ready.
          </div>
          {update.body && (
            <div className="mt-1 line-clamp-2 text-[12px] leading-[1.5] text-octo-sage">
              {update.body}
            </div>
          )}
          <button
            type="button"
            onClick={() =>
              ipc.openFileInSystem(`${RELEASES_URL}/v${update.version}`)
            }
            className="group mt-1.5 inline-flex items-center gap-1 rounded-control text-[12.5px] font-medium text-octo-ivory focus-visible:outline-[1.5px] focus-visible:outline-offset-2 focus-visible:outline-octo-brass"
          >
            What's new
            <ArrowUpRight
              size={13}
              aria-hidden
              className="text-octo-mute transition-colors duration-[var(--dur-quick)] group-hover:text-octo-brass"
            />
          </button>
          {error && (
            <div className="mt-1.5 text-[12px] leading-[1.45] text-octo-rouge">
              Install failed: {error}
            </div>
          )}
        </div>
      </div>

      {phase === "downloading" && progress > 0 && progress < 100 && (
        <div className="px-3.5 pb-2">
          <div className="h-[3px] overflow-hidden rounded-sm bg-octo-hairline">
            <div className="h-full bg-octo-brass transition-[width]" style={{ width: `${progress}%` }} />
          </div>
          <div className="octo-tabular mt-1 font-mono text-[11px] text-octo-mute">Downloading · {progress}%</div>
        </div>
      )}

      <div className="flex items-center gap-2 border-t border-octo-hairline-soft px-2.5 py-2">
        <Button variant="quiet" onClick={dismiss} disabled={installing}>
          Later
        </Button>
        <Button
          variant="ink"
          onClick={installAndRelaunch}
          disabled={installing}
          className="ml-auto"
          icon={installing ? undefined : Download}
        >
          {installing && <Loader2 size={14} className="animate-spin" aria-hidden />}
          {phase === "installing"
            ? "Installing…"
            : phase === "downloading"
              ? "Downloading…"
              : "Install and relaunch"}
        </Button>
      </div>
    </div>
  );
}
