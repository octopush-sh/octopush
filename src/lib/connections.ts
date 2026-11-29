// First-run connections (#1319): the pure helpers and copy behind the connect
// panel (`components/connect/ConnectRows.tsx`), the genesis connection line
// and the crew handoff. The rows themselves come from `detect_connections`
// (`stores/connectionStore.ts`).
import type {
  ActiveConnection,
  CliConnect,
  ConnectionCandidate,
  ConnectionId,
  Connections,
  KeyProvider,
  StageChoice,
  StageSubstrate,
} from "./ipc";

/** The panel's eyebrow. */
export const CONNECT_EYEBROW = "Connect a model";

/** The fixed-slot line while detection runs. */
export const DETECTING_LINE = "looking at what is on this Mac…";

/** How detection found what it shows. It must stay exactly true of
 *  `connection::detect`: if detection ever reads anything else, this line
 *  changes in the same change. */
export const PROVENANCE_LINE =
  "Found by asking each CLI for its version and Ollama for its models, and by checking your shell for key variables. None of their files were read.";

/** The "· step by step" marker's title on a CLI connection that can't build
 *  on its own, when detection gave no reason of its own
 *  (`ActiveConnection.unattendedNote`, #1318 B5). A CLI the egress gate can
 *  hold shows no marker. */
export const STEP_BY_STEP_TITLE =
  "With a CLI sign-in the crew stops at each stage for you. An API key or a local model can build unattended.";

/** "Use that key"'s title, so the row says what the click does before it. */
export const USE_THAT_KEY_TITLE = "Copies the key into Octopush's settings on this Mac";

/** A key the provider couldn't be asked about was still saved. */
export const SAVED_UNCHECKED = "Saved. Couldn't check it right now.";

/** The git line's command. */
export const GIT_INSTALL_COMMAND = "xcode-select --install";

/** The key providers, in row order. */
export const KEY_PROVIDERS: readonly KeyProvider[] = ["anthropic", "openai", "deepseek"];

/** How each key provider is named in copy. */
export const PROVIDER_LABEL: Record<KeyProvider, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  deepseek: "DeepSeek",
};

/** The CLI each sign-in connection runs, as named in copy. */
export const CLI_LABEL: Record<"claude-code" | "codex", string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
};

/** The provider whose models a connection runs; `null` for a provider the
 *  user added (its name is the candidate's detail). */
export const CONNECTION_PROVIDER: Record<ConnectionId, string | null> = {
  "claude-code": "anthropic",
  "anthropic-key": "anthropic",
  codex: "openai",
  "openai-key": "openai",
  ollama: "ollama",
  "deepseek-key": "deepseek",
  compatible: null,
};

export function isCli(id: ConnectionId): id is "claude-code" | "codex" {
  return id === "claude-code" || id === "codex";
}

/** A Talk turn (the Sketchbook) runs on an API provider or a local model,
 *  never on a CLI sign-in. */
export function apiCapable(active: ActiveConnection | null): boolean {
  return !!active && !isCli(active.id);
}

/** One candidate of the last detection. */
export function candidate(report: Connections | null, id: ConnectionId): ConnectionCandidate | null {
  for (const row of report?.providers ?? []) {
    const found = row.candidates.find((c) => c.id === id);
    if (found) return found;
  }
  return null;
}

/** "checking the sign-in…", with the elapsed seconds once it passes 3 s. */
export function checkingLine(elapsedMs: number, what = "the sign-in"): string {
  const base = `checking ${what}…`;
  return elapsedMs >= 3000 ? `${base} ${Math.floor(elapsedMs / 1000)}s` : base;
}

/** A detected CLI's middle text: installed (with its version), or older than
 *  Octopush has tested (it still connects). */
export function cliInstalledLine(id: "claude-code" | "codex", c: ConnectionCandidate): string {
  const label = CLI_LABEL[id];
  if (c.detail && c.updateTo) {
    const than = id === "claude-code" ? "Octopush has tested" : "Octopush suggests";
    return `${label} ${c.detail} is older than ${than} (${c.updateTo}). It may still work.`;
  }
  return c.detail ? `${label} is installed · ${c.detail}` : `${label} is installed`;
}

/** What a sign-in check that didn't connect says: the exact next step. The
 *  command (`claude`, `codex login`) is returned apart so it renders as code
 *  with a copy icon. */
export function signInNote(result: CliConnect): { before: string; command: string | null; after: string } {
  const label = CLI_LABEL[result.id];
  if (!result.installed) return { before: `${label} wasn't found. Install it, then check again.`, command: null, after: "" };
  if (result.signIn === "signedOut") {
    const command = result.signInCommand ?? (result.id === "codex" ? "codex login" : "claude");
    const tail = result.id === "claude-code" ? " in a terminal and sign in, then check again." : " in a terminal, then check again.";
    return { before: `${label} isn't signed in. Run `, command, after: tail };
  }
  return { before: "Couldn't reach the sign-in check. Check again when you are online.", command: null, after: "" };
}

/** A refused key's line: the provider's own one-line reason. */
export function refusedLine(provider: string, reason: string | null): string {
  const why = (reason ?? "").trim().replace(/\.$/, "");
  return why ? `${provider} refused this key: ${why}.` : `${provider} refused this key.`;
}

/** What the connection line names: the CLI, or a single-model connection's model. */
export function connectionName(active: ActiveConnection, report: Connections | null): string {
  if (isCli(active.id)) return CLI_LABEL[active.id];
  if (active.id === "ollama") return active.model ? `${active.model}, on this Mac` : "a model on this Mac";
  if (active.id === "compatible") return active.model ?? candidate(report, "compatible")?.detail ?? "your provider";
  return active.model ?? "the crew default";
}

/** A lineup as the launcher's prefill: every stage's model and substrate. A
 *  model picked on the connection line replaces the model of every API stage
 *  (the genesis model line's long-standing rule). */
export function lineupPrefill(
  choices: StageChoice[],
  model: string | null,
): { overrides: [number, string][]; substrates: [number, StageSubstrate][] } {
  return {
    overrides: choices.map((c) => [c.position, model && c.substrate === "api" ? model : c.model]),
    substrates: choices.map((c) => [c.position, c.substrate]),
  };
}
