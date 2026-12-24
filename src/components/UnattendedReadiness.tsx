import { useCallback, useEffect, useState } from "react";
import { Moon, Shield, ShieldOff } from "lucide-react";
import { Fact } from "./genesis/Fact";
import { OptionList } from "./controls/OptionList";
import { Button } from "./controls/Button";
import { tourId } from "../lib/tour/ids";
import { useEntitlement } from "../hooks/useEntitlement";
import { useMissionsStore } from "../stores/missionsStore";
import { useUpgradeStore } from "../stores/upgradeStore";
import { pushToast } from "./Toasts";
import { sandboxOnBody } from "../lib/shareWithMissions";
import { SandboxOffDialog } from "./HeaderSandbox";
import { useFirstBuildOnItsOwn } from "../stores/firstBuildStore";
import { errorText } from "../lib/statusReport";

/**
 * Where the crew runs and whether it runs while you're away: two facts in the
 * Direct launcher's brief bar (Atelier, refined, #1352 PR 7, spec §4.4),
 * readable at rest and changed one click away.
 *  - **Runs in** (FREE, everyone): `a sandbox` or `this Mac`, the mission's
 *    sandbox (security is never gated). Turning the sandbox off asks first
 *    (`SandboxOffDialog`, #1230); a read-only mission reads `read-only` and
 *    can't change. A genesis project sandboxed by default can turn it off here
 *    when a build needs to write outside the workspace.
 *  - **Unattended** (Pro): Pro reads "Runs unattended" (the crew survives app
 *    quit); Free reads `Pro`, whose popover offers the `runs.detached` upsell.
 */
export function UnattendedReadiness({ workspaceId, openFact, onOpenFact }: { workspaceId: string } & FactHost) {
  return (
    <>
      <RunsInFact workspaceId={workspaceId} openFact={openFact} onOpenFact={onOpenFact} />
      <UnattendedFact openFact={openFact} onOpenFact={onOpenFact} />
    </>
  );
}

/** The two facts here, by the name the launcher's host keeps open. */
export type LaunchFact = "runs-in" | "unattended";

/** The launcher holds which of its facts is open, so one is open at a time
 *  (its own At most included). Left out, each fact keeps its own state. */
interface FactHost {
  openFact?: string | null;
  onOpenFact?: (fact: LaunchFact | null) => void;
}

/** One fact's open state: the host's when it has one, else its own. */
function useFactOpen(name: LaunchFact, host: FactHost): [boolean, () => void, () => void] {
  const [own, setOwn] = useState(false);
  const hosted = host.onOpenFact !== undefined;
  const open = hosted ? host.openFact === name : own;
  const toggle = useCallback(() => {
    if (host.onOpenFact) host.onOpenFact(host.openFact === name ? null : name);
    else setOwn((v) => !v);
  }, [host, name]);
  const close = useCallback(() => {
    if (host.onOpenFact) {
      if (host.openFact === name) host.onOpenFact(null);
    } else setOwn(false);
  }, [host, name]);
  return [open, toggle, close];
}

const SANDBOX_TITLE =
  "Sandbox this mission: confine the agent's writes to the workspace. Folders linked and unchanged env files copied from the main checkout are removed. Free.";
const OFF_TITLE =
  "Turn the sandbox off, if a build needs to write outside the workspace. It asks first.";

/** The sandbox as a fact: where the crew's agents run. */
export function RunsInFact({ workspaceId, openFact, onOpenFact }: { workspaceId: string } & FactHost) {
  const missionId = useMissionsStore((s) => s.missionByWorkspaceId[workspaceId]?.id ?? null);
  const execIso = useMissionsStore((s) => s.missionByWorkspaceId[workspaceId]?.execIsolation ?? null);
  const gitIso = useMissionsStore((s) => s.missionByWorkspaceId[workspaceId]?.gitIsolation ?? null);
  const setExecIsolation = useMissionsStore((s) => s.setExecIsolation);
  const endsFirstBuild = useFirstBuildOnItsOwn(workspaceId);
  const [enabling, setEnabling] = useState(false);
  const [open, toggle, close] = useFactOpen("runs-in", { openFact, onOpenFact });

  const sandboxed = execIso === "sandbox";
  // Turning it off asks first (#1230), on the mission it was opened for.
  const [confirmFor, setConfirmFor] = useState<string | null>(null);
  const confirming = confirmFor !== null && confirmFor === missionId && sandboxed && gitIso !== "readonly";
  useEffect(() => {
    if (confirmFor !== null && !confirming) setConfirmFor(null);
  }, [confirmFor, confirming]);
  const change = async (id: string, next: "none" | "sandbox") => {
    setConfirmFor(null);
    setEnabling(true);
    try {
      const { unlinked, uncopied, keptCopies } = await setExecIsolation(id, next);
      pushToast(
        next === "sandbox"
          ? { level: "success", title: "Sandbox enabled", body: sandboxOnBody({ unlinked, uncopied, keptCopies }) }
          : { level: "info", title: "Sandbox off", body: "This mission's agents run with your normal permissions." },
      );
    } catch (e) {
      pushToast({ level: "error", title: "Couldn't change the sandbox", body: errorText(e) });
    } finally {
      setEnabling(false);
    }
  };

  // Read-only missions are confined by construction: a fact with nothing
  // behind it.
  if (gitIso === "readonly") {
    return (
      <Fact
        icon={Shield}
        label="Runs in"
        value="read-only"
        title="Read-only: this mission's agents read the checkout but can't modify it"
        tour={tourId("direct-launcher-runs-in")}
        open={false}
        onToggle={() => {}}
        onClose={() => {}}
        popLabel="Runs in"
      />
    );
  }
  if (!missionId) return null;

  const choose = (next: "sandbox" | "none") => {
    close();
    if (enabling || next === (sandboxed ? "sandbox" : "none")) return;
    if (next === "none") setConfirmFor(missionId);
    else void change(missionId, "sandbox");
  };
  return (
    <>
      <Fact
        icon={sandboxed ? Shield : ShieldOff}
        label="Runs in"
        value={enabling ? "changing…" : sandboxed ? "a sandbox" : "this Mac"}
        title={sandboxed ? "Sandboxed: the agent's writes are confined to the workspace. Change it here." : SANDBOX_TITLE}
        popLabel="Runs in"
        tour={tourId("direct-launcher-runs-in")}
        open={open}
        onToggle={toggle}
        onClose={close}
      >
        <OptionList
          ariaLabel="Runs in"
          value={sandboxed ? "sandbox" : "none"}
          onChoose={choose}
          options={[
            { value: "sandbox", label: "a sandbox", help: "The agent's writes stay in this workspace.", icon: Shield, title: SANDBOX_TITLE },
            { value: "none", label: "this Mac", help: "Your normal permissions. Asks before it turns the sandbox off.", icon: ShieldOff, title: OFF_TITLE },
          ]}
        />
      </Fact>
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

/** Unattended runs as a fact: Pro reads it; Free reads `Pro` and its popover
 *  offers the upgrade. */
export function UnattendedFact({ openFact, onOpenFact }: FactHost = {}) {
  const { hasFeature } = useEntitlement();
  const detached = hasFeature("runs.detached");
  const showUpgrade = useUpgradeStore((s) => s.show);
  const [open, toggle, close] = useFactOpen("unattended", { openFact, onOpenFact });
  if (detached) {
    return (
      <Fact
        icon={Moon}
        label="Runs unattended"
        keyless
        value="Runs unattended"
        ariaLabel="Runs unattended"
        title="This crew keeps going even if you quit Octopush"
        tour={tourId("direct-launcher-unattended")}
        open={false}
        onToggle={() => {}}
        onClose={() => {}}
        popLabel="Runs unattended"
      />
    );
  }
  return (
    <Fact
      icon={Moon}
      label="Runs unattended"
      keyless
      value="Pro"
      title="Run crews unattended: they keep going even if you quit Octopush (Pro)"
      popLabel="Runs while you're away"
      tour={tourId("direct-launcher-unattended")}
      open={open}
      onToggle={toggle}
      onClose={close}
    >
      <p className="m-0 mb-2.5 text-[12.5px] leading-[1.5] text-octo-sage">
        With Pro, a crew keeps going even if you quit Octopush.
      </p>
      <Button
        variant="ghost"
        onClick={() => {
          close();
          showUpgrade({ feature: "runs.detached", used: 0, limit: 0 });
        }}
      >
        See Pro
      </Button>
    </Fact>
  );
}
