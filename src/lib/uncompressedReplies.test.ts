import { describe, expect, it } from "vitest";
import type { ClaudeCliVersion } from "./ipc";
import type { ProviderConfig } from "./types";
import {
  UNCOMPRESSED_REPLIES_ENV, UNCOMPRESSED_REPLIES_FLOOR, offersUncompressedReplies, uncompressedRepliesNote, withUncompressedReplies,
} from "./uncompressedReplies";

const provider = (over: Partial<ProviderConfig>): ProviderConfig => ({
  name: "corp-gateway", apiBase: "https://llm.corp.example", apiKeyEnv: "", models: [], enabled: true, protocol: "anthropic", local: false,
  ...over,
});

const cli = (version: string | null): ClaudeCliVersion =>
  ({ version, floor: "2.1.316", belowFloor: false, recommended: "2.1.316" }) as unknown as ClaudeCliVersion;

describe("uncompressed replies (#1363)", () => {
  it("names Claude Code's own variable and the release that added it", () => {
    expect(UNCOMPRESSED_REPLIES_ENV).toBe("CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION");
    expect(UNCOMPRESSED_REPLIES_FLOOR).toBe("2.1.331");
  });

  it("offers the switch on a gateway, and on Anthropic only behind its own base URL", () => {
    expect(offersUncompressedReplies(provider({}), "")).toBe(true);
    expect(offersUncompressedReplies(provider({ name: "anthropic" }), "")).toBe(false);
    expect(offersUncompressedReplies(provider({ name: "anthropic" }), "   ")).toBe(false);
    expect(offersUncompressedReplies(provider({ name: "anthropic" }), "https://proxy.corp.example")).toBe(true);
    expect(offersUncompressedReplies(provider({ protocol: "openai-compatible" }), "")).toBe(false);
    expect(offersUncompressedReplies(provider({ local: true }), "")).toBe(false);
  });

  it("says when this Mac's Claude Code is too old, and nothing otherwise", () => {
    expect(uncompressedRepliesNote(cli("2.1.330"))).toBe("Needs Claude Code 2.1.331 or newer; this Mac has 2.1.330.");
    expect(uncompressedRepliesNote(cli("2.0.999"))).not.toBeNull();
    for (const v of ["2.1.331", "2.1.340", "2.2.0", "2.1.331-beta.1", "garbage"]) {
      expect(uncompressedRepliesNote(cli(v))).toBeNull();
    }
    expect(uncompressedRepliesNote(cli(null))).toBeNull();
    expect(uncompressedRepliesNote(null)).toBeNull();
  });

  it("writes the switch only when on", () => {
    const on = withUncompressedReplies(provider({}), true);
    expect(on.uncompressedReplies).toBe(true);
    const off = withUncompressedReplies(on, false);
    expect("uncompressedReplies" in off).toBe(false);
  });
});
