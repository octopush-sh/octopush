import { describe, expect, it } from "vitest";
import { claudeNameFromId } from "./modelName";

describe("claudeNameFromId", () => {
  it("names a Claude id by its family and version", () => {
    expect(claudeNameFromId("claude-sonnet-5-5")).toBe("Claude Sonnet 5.5");
    expect(claudeNameFromId("claude-haiku-5-5")).toBe("Claude Haiku 5.5");
    expect(claudeNameFromId("claude-fable-5-2")).toBe("Claude Fable 5.2");
    expect(claudeNameFromId("claude-opus-4")).toBe("Claude Opus 4");
  });

  it("drops a dated snapshot's date", () => {
    expect(claudeNameFromId("claude-opus-4-1-20250805")).toBe("Claude Opus 4.1");
    expect(claudeNameFromId("claude-sonnet-4-20250514")).toBe("Claude Sonnet 4");
  });

  it("leaves every other id to the caller", () => {
    expect(claudeNameFromId("claude-3-5-sonnet-20241022")).toBeNull();
    expect(claudeNameFromId("gpt-4o")).toBeNull();
    expect(claudeNameFromId("llama3.3")).toBeNull();
    expect(claudeNameFromId("claude-sonnet-5-5[1m]")).toBeNull();
    expect(claudeNameFromId("")).toBeNull();
  });
});
