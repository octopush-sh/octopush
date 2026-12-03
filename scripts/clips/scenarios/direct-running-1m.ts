// `direct-running-1m` — `direct-running`, with its live stage on a current
// native-1M model that Claude Code may compact near 400k (#1422; Claude Code's
// own setting, so likely, never certain): a reading of 330k / 1M sits close to
// that point, so the stage's context meter warns against it and names it ("may
// compact near 400k") instead of measuring against the window's end. Opus 5.5
// has the 1M window natively, so its id needs no `[1m]` suffix.
import type { Scenario } from "./types";
import type { RunDetail, RunStage } from "../../../src/lib/ipc";
import { DEFAULT_FIXTURES } from "./default";
import { directRunning, LIVE_RUN, LIVE_STAGES } from "./direct-running";

const { RUN, RUN_STAGES } = DEFAULT_FIXTURES;

const STAGES_1M: RunStage[] = LIVE_STAGES.map((s) =>
  s.status === "running"
    ? {
        ...s,
        agentModel: "claude-opus-5-5",
        contextTokens: 330_000,
        contextWindow: 1_000_000,
        compactAt: 400_000,
        compactCertain: false,
      }
    : s,
);

const DETAIL_1M: RunDetail = { run: LIVE_RUN, stages: STAGES_1M };

export const directRunning1m: Scenario = {
  ...directRunning,
  name: "direct-running-1m",
  description:
    "`direct-running` with the live stage on a native 1M-context model at 330k / 1M, which Claude Code may compact near 400k, so the meter warns against and names that point.",
  commands: {
    ...directRunning.commands,
    get_run: (a) =>
      a.runId === LIVE_RUN.id ? DETAIL_1M : a.runId === RUN.id ? { run: RUN, stages: RUN_STAGES } : { run: null, stages: [] },
  },
};
