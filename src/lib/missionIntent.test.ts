import { describe, it, expect } from "vitest";
import shipBarrierRs from "../../src-tauri/src/ship_barrier.rs?raw";
import { PUBLISH_REFUSAL, shipsNothing } from "./missionIntent";

describe("missionIntent", () => {
  it("refuses a push or a pull request with the backend's words (#1592)", () => {
    const line = shipBarrierRs.match(/pub const PUBLISH_REFUSAL: &str = "([^"]*)";/);
    expect(line?.[1]).toBe(PUBLISH_REFUSAL);
  });

  it("ships nothing only for a mission that doesn't deliver, off a read-only checkout", () => {
    expect(shipsNothing("test", "ephemeral")).toBe(true);
    expect(shipsNothing("review", "worktree")).toBe(true);
    expect(shipsNothing("build", "worktree")).toBe(false);
    expect(shipsNothing("test", "readonly")).toBe(false);
    expect(shipsNothing(null, null)).toBe(false);
  });
});
