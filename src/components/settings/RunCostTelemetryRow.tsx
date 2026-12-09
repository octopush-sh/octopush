// Settings › Usage: "Read Run cost from Claude Code's telemetry" (#1304).
// Off by default. The backend owns the setting (`set_run_cost_telemetry`),
// so a whole-file save from another pane never flips it. When the user
// has telemetry of their own, the switch is unavailable and says why.
import { useEffect, useState } from "react";
import { ipc } from "../../lib/ipc";
import type { RunCostTelemetryStatus } from "../../lib/types";
import { tourId } from "../../lib/tour/ids";
import {
  RUN_COST_TELEMETRY_LABEL,
  RUN_COST_TELEMETRY_PRIVACY,
  RUN_COST_TELEMETRY_SCOPE,
  runCostTelemetryBlocked,
} from "../../lib/runCostTelemetry";
import { SettingsCard, ToggleRow } from "./shared";

export function RunCostTelemetryRow() {
  const [status, setStatus] = useState<RunCostTelemetryStatus | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    ipc
      .getRunCostTelemetry()
      .then((s) => {
        if (live) setStatus(s);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  async function persist(on: boolean) {
    const before = status;
    setStatus((s) => (s ? { ...s, enabled: on } : s));
    setBusy(true);
    try {
      setStatus(await ipc.setRunCostTelemetry(on));
    } catch {
      setStatus(before);
    } finally {
      setBusy(false);
    }
  }

  const own = status?.ownConfig ?? null;
  return (
    <SettingsCard tour={tourId("settings-usage-telemetry")} testId="usage-telemetry">
      <ToggleRow
        label={RUN_COST_TELEMETRY_LABEL}
        description={
          <>
            {RUN_COST_TELEMETRY_PRIVACY}{" "}
            <span data-testid="usage-telemetry-note">
              {own ? runCostTelemetryBlocked(own) : RUN_COST_TELEMETRY_SCOPE}
            </span>
          </>
        }
        checked={!!status?.enabled && !own}
        onChange={(on) => void persist(on)}
        disabled={!status || !!own}
        busy={busy}
        title={own ? runCostTelemetryBlocked(own) : undefined}
        testId="usage-telemetry-switch"
      />
    </SettingsCard>
  );
}
