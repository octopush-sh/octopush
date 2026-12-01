/**
 * UpdateAlert — the launch-time "Update available" dialog with the release
 * notes. Opened by `updaterStore.launchCheck()` (via `flushAlert`, which
 * waits until no other dialog is open). Actions: install and relaunch, later
 * (this launch only), skip this version (persisted).
 */
import { Download, Loader2 } from "lucide-react";
import { useUpdaterStore } from "../stores/updaterStore";
import { ModalShell } from "./ModalShell";
import { ReleaseNotes } from "./ReleaseNotes";
import { Button } from "./controls/Button";
import { SheetFoot, SheetHead, SheetTitle } from "./controls/Sheet";
import { SHEET_FRAME } from "../lib/sheetStyles";

/** `2026-10-30T06:00:00Z` → `October 30, 2026` (null when unparseable). */
export function formatReleaseDate(date: string | null | undefined): string | null {
  if (!date) return null;
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
}

export function UpdateAlert() {
  const open = useUpdaterStore((s) => s.alertOpen);
  const update = useUpdaterStore((s) => s.update);
  const phase = useUpdaterStore((s) => s.phase);
  const progress = useUpdaterStore((s) => s.progress);
  const error = useUpdaterStore((s) => s.error);
  const installAndRelaunch = useUpdaterStore((s) => s.installAndRelaunch);
  const dismissAlert = useUpdaterStore((s) => s.dismissAlert);
  const skipVersion = useUpdaterStore((s) => s.skipVersion);

  if (!open || !update) return null;

  const installing = phase === "downloading" || phase === "installing";
  const released = formatReleaseDate(update.date);
  const close = () => {
    if (!installing) dismissAlert();
  };

  return (
    <ModalShell onClose={close} closeOnBackdrop={false} ariaLabel="Update available" panelClassName="w-full max-w-[560px]">
      <div className={`${SHEET_FRAME} flex max-h-[80vh] flex-col`}>
        <SheetHead onClose={close} closeReason={installing ? "The update is installing" : null}>
          <span className="octo-label">Update available</span>
        </SheetHead>
        <div className="px-5 pt-[22px]">
          <SheetTitle title={`Octopush ${update.version} is ready.`} />
          <div className="octo-tabular mt-1 font-mono text-[11px] text-octo-mute">
            {[released, update.channel === "beta" ? "beta" : null, `you have v${update.currentVersion}`]
              .filter(Boolean)
              .join(" · ")}
          </div>
        </div>

        <div className="octo-selectable mt-4 min-h-0 flex-1 overflow-y-auto border-t border-octo-hairline-soft px-5 py-4">
          {update.body?.trim() ? (
            <ReleaseNotes markdown={update.body} />
          ) : (
            <p className="text-[13px] leading-[1.6] text-octo-sage">This release carries no notes.</p>
          )}
        </div>

        {phase === "downloading" && progress > 0 && progress < 100 && (
          <div className="px-5 pb-3 octo-fade-in">
            <div className="h-[3px] overflow-hidden rounded-sm bg-octo-hairline">
              <div className="h-full bg-octo-brass transition-[width]" style={{ width: `${progress}%` }} />
            </div>
            <div className="octo-tabular mt-1 font-mono text-[11px] text-octo-mute">Downloading · {progress}%</div>
          </div>
        )}
        {phase === "error" && error && (
          <div className="px-5 pb-3 text-[12px] leading-[1.5] text-octo-rouge octo-fade-in">Install failed: {error}</div>
        )}

        <SheetFoot>
          <Button variant="quiet" onClick={() => void skipVersion()} disabled={installing} className="-ml-2.5 mr-auto">
            Skip this version
          </Button>
          <Button variant="quiet" onClick={close} disabled={installing}>
            Later
          </Button>
          <Button
            variant="ink"
            onClick={() => void installAndRelaunch()}
            disabled={installing}
            autoFocus
            icon={installing ? undefined : Download}
          >
            {installing && <Loader2 size={14} className="animate-spin" aria-hidden />}
            {phase === "installing" ? "Installing…" : phase === "downloading" ? "Downloading…" : "Install and relaunch"}
          </Button>
        </SheetFoot>
      </div>
    </ModalShell>
  );
}
