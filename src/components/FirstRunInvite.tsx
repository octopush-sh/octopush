import { useEffect } from "react";
import { buttonClass, ICON_BUTTON_CLASS } from "./controls/Button";
import { Users, X, XCircle } from "lucide-react";
import { useFirstRunStore } from "../stores/firstRunStore";
import { hasReadinessFailure, useReadinessStore } from "../stores/readinessStore";

/** The one-shot first-run invite — the differentiator's minute-one moment.
 *  Floats over the Talk canvas (where every new user lands) and hands off to
 *  the Direct launcher with the flagship crew preselected and the workspace's
 *  task as the brief: one click here, one "Begin the run" there, and a crew
 *  of five agents is shipping while they watch.
 *
 *  Beacon-legal: Talk has no brass live element, so the CTA may pulse
 *  (exactly one per attention scope). Rendered only while eligible — never
 *  ran a crew (all-time), not dismissed, not already used this session.
 *
 *  While shown it runs the readiness checks once; a failure links to the card. */
export function FirstRunInvite({ onSendCrew, onOpenReadiness }: {
  onSendCrew: () => void;
  onOpenReadiness: () => void;
}) {
  const dismissed = useFirstRunStore((s) => s.dismissed);
  const usedThisSession = useFirstRunStore((s) => s.usedThisSession);
  const everRan = useFirstRunStore((s) => s.everRan);
  const dismiss = useFirstRunStore((s) => s.dismiss);
  const checks = useReadinessStore((s) => s.checks);
  const checkReadiness = useReadinessStore((s) => s.check);

  const eligible = !dismissed && !usedThisSession && everRan === false;
  useEffect(() => {
    if (eligible && useReadinessStore.getState().checks === null) void checkReadiness();
  }, [eligible, checkReadiness]);

  if (!eligible) return null;
  const notReady = hasReadinessFailure(checks);

  return (
    <div className="octo-rise-in pointer-events-none absolute inset-x-0 bottom-36 z-30 flex justify-center px-6">
      <div className="pointer-events-auto w-full max-w-[520px] rounded-card border border-octo-hairline-soft bg-octo-panel p-5 shadow-[var(--lift-float)]">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <span className="octo-label">
              Direct · your first crew
            </span>
            <h2 className="mt-1.5 font-serif text-[22px] font-medium leading-tight text-octo-ivory">
              Put a crew on it.
            </h2>
          </div>
          <button
            type="button"
            onClick={dismiss}
            aria-label="Dismiss the crew invite"
            title="Not now"
            className={ICON_BUTTON_CLASS}
          >
            <X size={15} aria-hidden />
          </button>
        </div>
        <p className="mt-2 text-[13px] leading-relaxed text-octo-sage">
          Five agents — plan, review, build, re-review, test — take on your task
          while you watch every move. You approve the gates; they do the work.
        </p>
        {notReady && (
          <div className="octo-pop-in mt-3 flex items-center gap-2 text-[12px] text-octo-sage">
            <span className="text-octo-rouge" title="A readiness check failed">
              <XCircle size={12} strokeWidth={1.75} aria-hidden />
            </span>
            <span className="min-w-0 flex-1">This Mac isn't ready for a crew yet.</span>
            <button
              type="button"
              onClick={onOpenReadiness}
              className={buttonClass("quiet")}
            >
              See what's missing
            </button>
          </div>
        )}
        <div className="mt-4 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={dismiss}
            className={buttonClass("quiet")}
          >
            Not now
          </button>
          <button
            type="button"
            onClick={onSendCrew}
            className={`octo-stage-pulse ${buttonClass("ceremonial")}`}
          >
            <Users size={15} strokeWidth={1.75} aria-hidden />
            Send out the crew
          </button>
        </div>
      </div>
    </div>
  );
}
