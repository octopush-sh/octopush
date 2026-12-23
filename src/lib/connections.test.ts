import { describe, expect, it } from "vitest";
import {
  apiCapable,
  checkingLine,
  cliInstalledLine,
  connectionName,
  compatibleFormError,
  lineupPrefill,
  modelCount,
  ollamaNote,
  ollamaOffer,
  PROVENANCE_LINE,
  refusedLine,
  signInNote,
} from "./connections";
import type { CliConnect, ConnectionCandidate } from "./ipc";

const cli = (detail: string | null, updateTo: string | null = null): ConnectionCandidate => ({
  id: "claude-code", state: "detected", detail, source: "cli", foundBy: "claude --version",
  unattendedCapable: false, updateTo, timedOut: false, models: null,
});
const result = (over: Partial<CliConnect>): CliConnect => ({
  id: "claude-code", installed: true, signIn: "signedOut", version: null, updateTo: null, timedOut: false, signInCommand: null, ...over,
});

describe("connection copy", () => {
  it("the provenance line says exactly what detection does", () => {
    expect(PROVENANCE_LINE).toBe(
      "Found by asking each CLI for its version and Ollama for its models, and by checking your shell for key variables. None of their files were read.",
    );
  });

  it("the sign-in slot counts seconds only from 3 s", () => {
    expect(checkingLine(0)).toBe("checking the sign-in…");
    expect(checkingLine(2999)).toBe("checking the sign-in…");
    expect(checkingLine(4200)).toBe("checking the sign-in… 4s");
    expect(checkingLine(500, "the key")).toBe("checking the key…");
  });

  it("an installed CLI shows its version, or says it is older than tested and still offers it", () => {
    expect(cliInstalledLine("claude-code", cli("2.1.330"))).toBe("Claude Code is installed · 2.1.330");
    expect(cliInstalledLine("claude-code", cli(null))).toBe("Claude Code is installed");
    expect(cliInstalledLine("claude-code", cli("2.0.9", "2.1.314"))).toBe(
      "Claude Code 2.0.9 is older than Octopush has tested (2.1.314). It may still work.",
    );
    expect(cliInstalledLine("codex", { ...cli("0.169.0", "0.172.0"), id: "codex" })).toBe(
      "Codex 0.169.0 is older than Octopush suggests (0.172.0). It may still work.",
    );
  });

  it("a CLI that didn't connect says the exact next step", () => {
    // Claude Code's command is the one every sign-in hint names (#1570).
    for (const signInCommand of ["claude auth login", "claude", null]) {
      expect(signInNote(result({ signInCommand }))).toEqual({
        before: "Claude Code isn't signed in. Run ",
        command: "claude auth login",
        after: " in a terminal and sign in, then check again.",
      });
    }
    const codex = signInNote(result({ id: "codex", signInCommand: "codex login" }));
    expect(codex.before + codex.command + codex.after).toBe("Codex isn't signed in. Run codex login in a terminal, then check again.");
    expect(signInNote(result({ signIn: "unknown" })).before).toBe(
      "Couldn't reach the sign-in check. Check again when you are online.",
    );
    expect(signInNote(result({ installed: false, signIn: "unknown" })).command).toBeNull();
  });

  it("a refused key carries the provider's own reason, once punctuated", () => {
    expect(refusedLine("Anthropic", "invalid x-api-key")).toBe("Anthropic refused this key: invalid x-api-key.");
    expect(refusedLine("OpenAI", "Incorrect API key provided: … You can find it at the dashboard.")).toBe(
      "OpenAI refused this key: Incorrect API key provided: … You can find it at the dashboard.",
    );
    expect(refusedLine("DeepSeek", null)).toBe("DeepSeek refused this key.");
  });

  it("names the connection the crew runs on", () => {
    expect(connectionName({ id: "claude-code", model: null, unattendedCapable: false }, null)).toBe("Claude Code");
    expect(connectionName({ id: "ollama", model: "llama3.3:latest", unattendedCapable: true }, null)).toBe("llama3.3:latest, on this Mac");
    expect(apiCapable({ id: "codex", model: null, unattendedCapable: false })).toBe(false);
    expect(apiCapable({ id: "ollama", model: "x", unattendedCapable: true })).toBe(true);
    expect(apiCapable(null)).toBe(false);
  });

  it("a lineup becomes the launcher's overrides and substrates; a picked model takes the API stages", () => {
    const choices = [
      { position: 0, model: "claude-haiku-5-5", substrate: "cli" as const },
      { position: 1, model: "claude-sonnet-5-5", substrate: "api" as const },
    ];
    expect(lineupPrefill(choices, null)).toEqual({
      overrides: [[0, "claude-haiku-5-5"], [1, "claude-sonnet-5-5"]],
      substrates: [[0, "cli"], [1, "api"]],
    });
    expect(lineupPrefill(choices, "claude-opus-5-5").overrides).toEqual([[0, "claude-haiku-5-5"], [1, "claude-opus-5-5"]]);
  });
});

describe("Ollama's offer (#1319 C3)", () => {
  const ollama = (models: string[] | null, takesTools?: Record<string, boolean> | null): ConnectionCandidate => ({
    id: "ollama", state: "detected", detail: null, source: "loopback", foundBy: null,
    unattendedCapable: true, updateTo: null, timedOut: false, models, takesTools,
  });

  it("offers the models that take tools and the ones Ollama didn't say about, never one that takes none", () => {
    const o = ollamaOffer(ollama(["a", "b", "c"], { a: true, b: false }));
    expect(o).toEqual({ listed: true, total: 3, offered: ["a", "c"], unknown: ["c"], withoutTools: 1 });
    expect(ollamaNote(o)).toBe("Only models that take tools are offered: 1 of 3 doesn't. Tool support isn't known for 1 of them: Ollama didn't say.");
    // Every answer read, every model takes tools: nothing to add.
    expect(ollamaNote(ollamaOffer(ollama(["a", "b"], { a: true, b: true })))).toBeNull();
    expect(ollamaNote(ollamaOffer(ollama(["a", "b", "c"], { a: false, b: false, c: true })))).toBe(
      "Only models that take tools are offered: 2 of 3 don't.",
    );
  });

  it("says plainly when tool support isn't known, from an older build too", () => {
    for (const tools of [undefined, null, {}]) {
      const o = ollamaOffer(ollama(["a", "b"], tools));
      expect(o.offered).toEqual(["a", "b"]);
      expect(ollamaNote(o)).toBe("Tool support isn't known: Ollama didn't say which models take tools.");
    }
    // A model named like an Object prototype key is still just a model.
    expect(ollamaOffer(ollama(["constructor"], {})).unknown).toEqual(["constructor"]);
  });

  it("names what to do when nothing can be offered", () => {
    expect(ollamaNote(ollamaOffer(ollama([], {})))).toBe("Ollama has no models yet. Pull one that takes tools, then check again.");
    expect(ollamaNote(ollamaOffer(ollama(["e"], { e: false })))).toBe(
      "Its one model doesn't take tools, and a crew needs them. Pull one that does, then check again.",
    );
    expect(ollamaNote(ollamaOffer(ollama(["e", "f"], { e: false, f: false })))).toMatch(/^None of its 2 models take tools/);
    expect(ollamaNote(ollamaOffer(ollama(null)))).toBe("Ollama answered, but not with its models. Check again in a moment.");
    expect([modelCount(1), modelCount(2)]).toEqual(["1 model", "2 models"]);
  });

  it("the OpenAI-compatible form needs a base URL and a model before it is sent", () => {
    expect(compatibleFormError("  ", "m")).toBe("Enter the server's base URL.");
    expect(compatibleFormError("https://api.example.com/v1", " ")).toBe("Name the model it runs.");
    expect(compatibleFormError("https://api.example.com/v1", "m")).toBeNull();
  });
});
