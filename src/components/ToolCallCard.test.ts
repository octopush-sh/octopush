import { describe, it, expect } from "vitest";
import { summarizeTool, toolLabel } from "./ToolCallCard";

describe("ToolCallCard — a submit_findings call (#1597)", () => {
  it("is labelled FINDINGS, not with its raw name", () => {
    expect(toolLabel("submit_findings")).toBe("FINDINGS");
  });

  it("reads its verdict in English, never the summary", () => {
    expect(summarizeTool("submit_findings", { verdict: "broken", summary: "Tests fail." })).toBe(
      "verdict: broken",
    );
    expect(summarizeTool("submit_findings", { verdict: "couldnt_test" })).toBe(
      "verdict: couldn't test",
    );
  });
});
