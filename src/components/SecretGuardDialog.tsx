/**
 * SecretGuardDialog — the secret guard's confirm (#730). Shown when a commit,
 * push or pull request is refused with `SecretsFound`. Lists what was found
 * (kind · file:line · masked preview like `sk-ant-…9fQ2` — never the value,
 * #820), and says so when the scan stopped
 * at its 16 MB budget, when part of the change couldn't be read here
 * (`unread`, #1917), or (a Talk message) which `@` blocks it couldn't
 * scan at all. "Leave it out" is the default focus and Escape's
 * action (for a Talk message, Escape cancels the send instead); the override is an explicit second choice that applies to this one
 * action and these exact findings only (the core rescans and checks the
 * fingerprint).
 */
import { ShieldAlert } from "lucide-react";
import { ModalShell } from "./ModalShell";
import { Button } from "./controls/Button";
import { DIALOG_ACTIONS, DIALOG_SHEET, DIALOG_TITLE } from "../lib/sheetStyles";
import {
  PARTIAL_NOTE,
  PREVIEW_TIP,
  UNREAD_NOTE,
  findingLocation,
  guardHeadline,
  overrideLabel,
  uncheckedNote,
  type GuardedAction,
  type SecretRefusal,
} from "../lib/secretGuard";

const SHOWN = 5;

interface Props {
  action: GuardedAction;
  /** What the guard refused; the override confirms exactly this. */
  refusal: SecretRefusal;
  /** Close without acting; the caller may focus the first finding's file. */
  onLeaveOut: () => void;
  /** The explicit "regardless" for this one action. */
  onOverride: () => void;
  /** Escape: `onLeaveOut` unless the caller cancels differently (a held
   *  Talk message is not sent and its draft comes back). */
  onClose?: () => void;
}

export function SecretGuardDialog({ action, refusal, onLeaveOut, onOverride, onClose }: Props) {
  const { findings, total, partial } = refusal;
  const unchecked = refusal.unchecked ?? [];
  const shown = findings.slice(0, SHOWN);
  const more = Math.max(total, findings.length) - shown.length;
  const yours = findings.some((f) => f.yours);
  return (
    <ModalShell onClose={onClose ?? onLeaveOut} closeOnBackdrop={false} ariaLabel="Possible secret" panelClassName="w-full max-w-[460px]">
      <div data-tour="secret-guard-dialog" className={`${DIALOG_SHEET} w-full`}>
        <div className="flex items-center gap-1.5 text-octo-rouge">
          <ShieldAlert size={14} strokeWidth={1.75} aria-hidden />
          <span className="octo-label text-octo-rouge">Possible secret</span>
        </div>
        <h2 className={`mt-2 ${DIALOG_TITLE}`}>
          {guardHeadline(action, findings, total, unchecked, refusal.unread)}
        </h2>
        {findings.length > 1 || total > findings.length ? (
          <ul className="mt-3 space-y-1" aria-label="What was found">
            {shown.map((f, i) => (
              <li key={`${f.file}:${f.line ?? 0}:${f.rule}:${i}`} className="flex min-w-0 items-baseline gap-2 font-mono text-[11px]">
                <span className="shrink-0 text-octo-sage">{f.kind}</span>
                <span className="min-w-0 truncate text-octo-mute" title={findingLocation(f)}>
                  {findingLocation(f)}
                </span>
                {f.preview && (
                  <span className="ml-auto shrink-0 text-octo-mute" title={PREVIEW_TIP}>
                    {f.preview}
                  </span>
                )}
              </li>
            ))}
            {more > 0 && <li className="font-mono text-[11px] text-octo-mute">and {more} more</li>}
          </ul>
        ) : (
          findings[0]?.preview && (
            <p data-tour="secret-guard-preview" className="mt-2 font-mono text-[11px] text-octo-mute" title={PREVIEW_TIP}>
              {findings[0].preview}
            </p>
          )
        )}
        {/* Blocks the guard couldn't scan: the lead names them when nothing
            was found, else this line does. */}
        {partial && (unchecked.length === 0 || total > 0) && (
          <p data-tour="secret-guard-partial" className="mt-3 font-mono text-[11px] text-octo-mute">
            {unchecked.length > 0 ? uncheckedNote(unchecked) : refusal.unread ? UNREAD_NOTE : PARTIAL_NOTE}
          </p>
        )}
        <p className="mt-3 text-[13px] leading-[1.5] text-octo-sage">
          {yours ? "It matches a key you saved in Octopush. " : ""}
          {action === "message"
            ? "Leave it out and the rest of the message is sent without it, or confirm for this one message."
            : `${total > 0 ? "Take it out of the change, or confirm" : "Confirm"} for this one ${action === "pr" ? "pull request" : action}.`}{" "}
          Octopush shows only a provider's prefix and the last four characters, and never stores the value.
        </p>
        {/* Leaving it out is the safe answer and the primary (ink, focused);
            sending it anyway is the secondary beside it. */}
        <div className={DIALOG_ACTIONS}>
          <Button variant="ghost" onClick={onOverride}>
            {overrideLabel(action)}
          </Button>
          <Button variant="ink" autoFocus onClick={onLeaveOut}>
            Leave it out
          </Button>
        </div>
      </div>
    </ModalShell>
  );
}
