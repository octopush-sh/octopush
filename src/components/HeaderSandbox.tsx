import { useEffect, useRef, useState } from "react";
import { Shield, ShieldOff } from "lucide-react";
import { ModalShell } from "./ModalShell";
import { pushToast } from "./Toasts";
import { useMissionsStore } from "../stores/missionsStore";
import { useFirstBuildOnItsOwn } from "../stores/firstBuildStore";
import { sandboxOnBody } from "../lib/shareWithMissions";
import { Button, FOCUS_RING, ICON_BUTTON_CLASS } from "./controls/Button";
import { DIALOG_ACTIONS, DIALOG_SHEET, DIALOG_TEXT, DIALOG_TITLE } from "../lib/sheetStyles";
import { errorText } from "../lib/statusReport";

/** The Shield's titles, one per state. Pure copy, so it is tested. */
export const SANDBOX_TITLES = {
  forced: "Read-only mission: its agents read the code and never change it. The sandbox is always on.",
  on: "Sandboxed: this mission's agents write only inside the workspace. Click to turn the sandbox off. A change applies from the next Talk turn or stage, never in the middle of a command.",
  off: "Not sandboxed: this mission's agents write wherever you can. Click to confine their writes to the workspace, from the next Talk turn or stage. Folders linked from the main checkout, and env files copied from it and left unchanged, are removed.",
} as const;

/** The forced (read-only) Shield: the icon button's frame, pressed, inert. */
const FORCED_CLASS = `inline-flex h-7 w-7 shrink-0 cursor-default items-center justify-center rounded-control bg-octo-panel-2 text-octo-ivory ${FOCUS_RING}`;

/**
 * The confirmation before a mission's sandbox goes off (#1230), shared by the
 * header's Shield and the launcher foot: it says what turning it off unlocks,
 * **Keep the sandbox** is the primary (ink) and takes the focus, Esc cancels,
 * nothing outside or Enter confirms, and turning it off is the ghost beside it.
 */
export function SandboxOffDialog({
  onConfirm,
  onCancel,
  endsFirstBuild = false,
}: {
  onConfirm: () => void;
  onCancel: () => void;
  /** A First build runs on its own in this workspace (#1318). */
  endsFirstBuild?: boolean;
}) {
  const keep = useRef<HTMLButtonElement | null>(null);
  return (
    <ModalShell onClose={onCancel} closeOnBackdrop={false} ariaLabel="Turn off the sandbox" initialFocus={keep} panelClassName="w-full max-w-[440px]">
      <div data-tour="header-sandbox-confirm" className={`${DIALOG_SHEET} w-full normal-case tracking-normal`}>
        <h2 className={DIALOG_TITLE}>Turn off the sandbox?</h2>
        <p className={DIALOG_TEXT}>
          This mission's agents will be able to write outside the workspace: anywhere your account can, such as your home folder and
          other projects. A command already running finishes as it is; the change applies from the next Talk turn or stage.
        </p>
        {endsFirstBuild && (
          <p data-tour="header-sandbox-first-build" className="mt-2 text-[13px] leading-[1.5] text-octo-sage">
            This also ends the unattended first build: every next stage will wait for you.
          </p>
        )}
        {/* Keeping it is the safe answer: the primary, and it takes the
            focus. Turning it off is the secondary beside it. */}
        <div className={DIALOG_ACTIONS}>
          <Button variant="ghost" onClick={onConfirm}>
            Let its agents write outside the workspace
          </Button>
          <Button ref={keep} variant="ink" onClick={onCancel}>
            Keep the sandbox
          </Button>
        </div>
      </div>
    </ModalShell>
  );
}

interface Props {
  missionId: string | null;
  /** The mission's Execution axis: `sandbox` or `none`. */
  execIsolation: string | null;
  /** `readonly` (review, probe, perf) forces the sandbox on. */
  gitIsolation: string | null;
}

/**
 * The header's sandbox toggle (#1230): the mission's Execution axis, `none`
 * ↔ `sandbox`, through `update_mission`'s `exec_isolation`. The Shield shows
 * whenever the sandbox is in effect, a read-only mission's forced one
 * included, which can't be turned off; ShieldOff when it isn't. Turning it
 * on is one click. Turning it off asks first, since it lets the mission's
 * agents write outside the workspace. A Talk turn resolves the sandbox once
 * as it starts and a stage as it starts, so a change applies from the next
 * turn or stage, never in the middle of a command.
 */
export function HeaderSandbox({ missionId, execIsolation, gitIsolation }: Props) {
  const setExecIsolation = useMissionsStore((s) => s.setExecIsolation);
  const workspaceId = useMissionsStore(
    (s) => Object.entries(s.missionByWorkspaceId).find(([, m]) => m.id === missionId)?.[0] ?? null,
  );
  const endsFirstBuild = useFirstBuildOnItsOwn(workspaceId);
  // The mission the dialog was opened on: it shows only while that mission
  // is still the one on screen, still sandboxed and not forced, and closes
  // on a switch, so a confirmation never reaches another mission.
  const [confirmFor, setConfirmFor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const forced = gitIsolation === "readonly";
  const on = forced || execIsolation === "sandbox";
  const confirming = confirmFor !== null && confirmFor === missionId && on && !forced;
  useEffect(() => {
    if (confirmFor !== null && !confirming) setConfirmFor(null);
  }, [confirmFor, confirming]);
  if (!missionId) return null;

  const change = async (id: string, next: "none" | "sandbox") => {
    setConfirmFor(null);
    setBusy(true);
    try {
      const done = await setExecIsolation(id, next);
      pushToast(
        next === "sandbox"
          ? { level: "success", title: "Sandbox on", body: `${sandboxOnBody(done)} It applies from the next Talk turn or stage.` }
          : { level: "info", title: "Sandbox off", body: "From the next Talk turn or stage, this mission's agents can write outside the workspace." },
      );
    } catch (e) {
      pushToast({ level: "error", title: "Couldn't change the sandbox", body: errorText(e) });
    } finally {
      setBusy(false);
    }
  };

  const Icon = on ? Shield : ShieldOff;
  return (
    <>
      <button
        type="button"
        aria-pressed={on}
        aria-disabled={forced || busy}
        aria-label={on ? "Sandbox on" : "Sandbox off"}
        title={forced ? SANDBOX_TITLES.forced : on ? SANDBOX_TITLES.on : SANDBOX_TITLES.off}
        data-tour="header-sandbox"
        onClick={() => {
          if (forced || busy) return;
          if (on) setConfirmFor(missionId);
          else void change(missionId, "sandbox");
        }}
        // The window bar's icon button (#1352): 28px, mute, `panel-2` while
        // the sandbox is on (pressed). A forced one doesn't react to hover.
        className={`octo-pop-in ${forced ? FORCED_CLASS : ICON_BUTTON_CLASS}`}
      >
        <Icon size={15} aria-hidden />
      </button>
      {confirming && (
        <SandboxOffDialog
          endsFirstBuild={endsFirstBuild}
          onCancel={() => setConfirmFor(null)}
          onConfirm={() => confirmFor && void change(confirmFor, "none")}
        />
      )}
    </>
  );
}
