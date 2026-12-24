// The `review-images` clip scenario: its changeset points at the first card's
// summary line and at its Side by side / Swipe control, so the diff's first
// file must be an image with both versions to show, and every id its diff
// names must be one the scenario can describe.
import { describe, expect, it } from "vitest";
import { createDispatcher } from "./dispatcher";
import { SCENARIOS } from "../../scripts/clips/scenarios";
import { binaryChange } from "../lib/binaryChange";
import { parseFullDiff } from "../lib/diffParser";
import type { FileVersion, FileVersionRef } from "../lib/ipc";
import type { GitStatus } from "../lib/types";

const { handle } = createDispatcher(SCENARIOS["review-images"]);
const files = parseFullDiff(handle("get_git_diff", {}) as string);
const describeVersion = (version: FileVersionRef | null) =>
  version && (handle("describe_file_version", { workspacePath: "/ws", version }) as FileVersion | null);

describe("review-images scenario", () => {
  it("has a card for each file git status lists: a changed image, a new one, and an archive", () => {
    expect(SCENARIOS["review-images"].name).toBe("review-images");
    expect(files.map((f) => f.filePath)).toEqual((handle("get_git_status", {}) as GitStatus).changedFiles.map((f) => f.path));
    const previews = files.map((f) => {
      const change = binaryChange(f, true)!;
      return [change.old, change.new].map((v) => describeVersion(v)?.preview ?? null);
    });
    expect(previews).toEqual([["image", "image"], [null, "image"], ["none", "none"]]);
  });
});
