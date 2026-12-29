import { describe, expect, it } from "vitest";
import { splitLogSegments } from "./stageLog";

const notice = (text: string) => ({ kind: "notice", text });

describe("splitLogSegments", () => {
  it("splits on reset markers and skips what isn't an entry", () => {
    const raw = [{ kind: "text", text: "a" }, null, { nope: 1 }, { kind: "reset" }, notice("b")];
    expect(splitLogSegments(raw)).toEqual([[{ kind: "text", text: "a" }], [notice("b")]]);
  });

  it("shows a notice an old run stored twice once (#1956)", () => {
    const raw = [
      notice("↑ Escalating to claude-opus-5-5 after a failed attempt"),
      notice("↑ Escalating to claude-opus-5-5 after a failed attempt"),
      { kind: "text", text: "working" },
    ];
    expect(splitLogSegments(raw)).toEqual([[notice("↑ Escalating to claude-opus-5-5 after a failed attempt"), { kind: "text", text: "working" }]]);
  });

  it("keeps a notice that comes back after something else, or in another attempt", () => {
    const raw = [notice("held"), { kind: "text", text: "x" }, notice("held"), { kind: "reset" }, notice("held")];
    expect(splitLogSegments(raw)).toEqual([[notice("held"), { kind: "text", text: "x" }, notice("held")], [notice("held")]]);
    // Two notices that differ in anything are both kept, and other kinds are never merged.
    expect(splitLogSegments([notice("a"), notice("b")])[0]).toHaveLength(2);
    expect(splitLogSegments([{ ...notice("a"), reverted: true }, notice("a")])[0]).toHaveLength(2);
    expect(splitLogSegments([{ kind: "text", text: "same" }, { kind: "text", text: "same" }])[0]).toHaveLength(2);
  });
});
