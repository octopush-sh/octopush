import { create } from "zustand";
import {
  ipc,
  type ActiveConnection,
  type CliConnect,
  type CompatibleAdded,
  type ConnectionId,
  type Connections,
  type KeyCheck,
  type KeyProvider,
  type StageSubstrate,
} from "../lib/ipc";
import { saveProviderKey } from "../lib/providerKey";
import { resetClaudeCliVersionCache } from "../lib/claudeCli";
import { lineupPrefill } from "../lib/connections";
import { pushToast } from "../components/Toasts";
import { useProvidersStore } from "./providersStore";
import { errorText } from "../lib/statusReport";

/** The key connection that stores each builtin provider's key. */
export const KEY_CONNECTION: Record<KeyProvider, ConnectionId> = {
  anthropic: "anthropic-key",
  openai: "openai-key",
  deepseek: "deepseek-key",
};

/**
 * First-run connections (#1319): which ways to run a crew this Mac already
 * has, and the one crews run on. `detect()` runs `detect_connections`, which
 * only asks each CLI for its version, asks Ollama for its models on its
 * loopback address and checks the environment for key variables (presence
 * only). Every connect action runs only from the user's click: a CLI's
 * sign-in check, copying an environment key, or a typed key, which is
 * checked against the provider before it is saved, so a refused key is never
 * saved. The connect panel (#1319 C2) renders this store.
 */
interface ConnectionState {
  /** `idle` before the first detection, `detecting` while one runs (the
   *  panel's "looking at what is on this Mac…" slot), `done` after. */
  phase: "idle" | "detecting" | "done";
  /** The last detection's rows; null until one answered. */
  report: Connections | null;
  /** The connection crews run on; null: nothing is connected. */
  active: ActiveConnection | null;
  /** Something is connected (`active !== null`). */
  ready: boolean;
  /** A crew on the active connection can build with no click between stages:
   *  an API key or a local model; never a CLI sign-in, whose credentials
   *  Octopush doesn't carry into the boundary (#1318). False with nothing
   *  connected. */
  unattendedCapable: boolean;
  /** The connect click in flight and when it started (epoch ms), for the
   *  "checking the sign-in…" slot and its elapsed count. */
  pending: { id: ConnectionId; startedAt: number } | null;
  /** The detection command itself failed (not a probe). */
  error: string | null;
  /** When a connect click last made a connection ready (epoch ms): the
   *  Welcome Octo's one happy beat. Detection alone never sets it. */
  connectedAt: number | null;
  /** Detect again (on mount, or Check again). Never cached. */
  detect: () => Promise<void>;
  /** "Use Claude Code" / "Use Codex": the CLI's sign-in check. */
  connectCli: (id: "claude-code" | "codex") => Promise<CliConnect>;
  /** "Use that key": the backend reads, checks and copies the variable. */
  connectEnvKey: (provider: KeyProvider) => Promise<KeyCheck>;
  /** A typed key: checked first, saved unless refused, then chosen. */
  connectKey: (provider: KeyProvider, key: string) => Promise<KeyCheck>;
  /** Choose a key, local or added connection (with its one model), or forget the choice. */
  choose: (id: ConnectionId | null, model?: string | null) => Promise<void>;
  /** The OpenAI-compatible form: the backend checks the key (if any), adds
   *  the server as a provider running `model` unless the key was refused,
   *  and chooses it. A form the backend refuses rejects with its reason. */
  addCompatible: (baseUrl: string, key: string | null, model: string) => Promise<CompatibleAdded>;
}

// Detections can overlap (mount, then Check again); only the latest may write.
let latestDetect = 0;
let inflight: Promise<void> | null = null;

/** localStorage: whether the last detection found a connection, so the
 *  Welcome screen sizes The Octo and skips the panel before detection
 *  answers (the size changes only between launches). */
export const CONNECTED_FLAG_KEY = "octo-connected";

export function wasConnected(): boolean {
  try {
    return localStorage.getItem(CONNECTED_FLAG_KEY) === "1";
  } catch {
    return false;
  }
}

/** A backend answer that isn't the report (an older build, a demo fixture)
 *  reads as nothing found, never a crash. */
function normalize(raw: unknown): Connections {
  const r = raw as Partial<Connections> | null;
  return {
    providers: Array.isArray(r?.providers) ? r.providers : [],
    active: r?.active ?? null,
    git: r?.git === "missing" || r?.git === "found" ? r.git : "unknown",
  };
}

function fromReport(report: Connections) {
  const active = report.active ?? null;
  return { report, active, ready: active !== null, unattendedCapable: active?.unattendedCapable ?? false };
}

export const useConnectionStore = create<ConnectionState>()((set, get) => {
  /** Run `action` as the click on `id`, clearing the pending slot after.
   *  A click that connected (`connected`) and left a connection ready gives
   *  The Octo its beat. */
  async function asClick<T>(id: ConnectionId, action: () => Promise<T>, connected: (result: T) => boolean): Promise<T> {
    set({ pending: { id, startedAt: Date.now() } });
    try {
      const result = await action();
      if (connected(result) && get().ready) set({ connectedAt: Date.now() });
      return result;
    } finally {
      if (get().pending?.id === id) set({ pending: null });
    }
  }

  async function runDetect(): Promise<void> {
    const request = ++latestDetect;
    set({ phase: "detecting", error: null });
    try {
      const report = normalize(await ipc.detectConnections());
      if (request !== latestDetect) return;
      const next = fromReport(report);
      set({ ...next, phase: "done" });
      try {
        localStorage.setItem(CONNECTED_FLAG_KEY, next.ready ? "1" : "0");
      } catch {
        // No storage: The Octo keeps its cold-install size.
      }
    } catch (e) {
      if (request !== latestDetect) return;
      // Keep the last good rows; the panel still offers its key fields.
      set({ phase: "done", error: String(e) });
    } finally {
      // Detection re-asked `claude --version` and cleared the backend's
      // cached version: the launcher reads it again on its next open.
      resetClaudeCliVersionCache();
    }
  }

  return {
    phase: "idle",
    report: null,
    active: null,
    ready: false,
    unattendedCapable: false,
    pending: null,
    error: null,
    connectedAt: null,

    detect: () => {
      const run = runDetect();
      inflight = run;
      void run.finally(() => {
        if (inflight === run) inflight = null;
      });
      return run;
    },

    connectCli: (id) =>
      asClick(id, async () => {
        const result = id === "claude-code" ? await ipc.connectClaudeCli() : await ipc.connectCodexCli();
        // Signed in, the backend remembered the choice: read it back.
        if (result.signIn === "signedIn") await get().detect();
        return result;
      }, (r) => r.signIn === "signedIn"),

    connectEnvKey: (provider) =>
      asClick(KEY_CONNECTION[provider], async () => {
        const result = await ipc.connectEnvKey(provider);
        if (result.saved) await get().detect();
        return result;
      }, (r) => r.saved),

    connectKey: (provider, key) =>
      asClick(KEY_CONNECTION[provider], async () => {
        const check = await ipc.checkProviderKey(provider, key);
        // A refused key is never saved; it stays in the field with the reason.
        if (check.verdict === "refused") return check;
        // Accepted, or couldn't be checked (offline): saved, and the result says which.
        await saveProviderKey(provider, key);
        await ipc.chooseConnection(KEY_CONNECTION[provider]);
        await get().detect();
        return { ...check, saved: true };
      }, (r) => r.saved),

    choose: async (id, model = null) => {
      await ipc.chooseConnection(id, model);
      // An Ollama model the catalog lacked was just added to it.
      if (id === "ollama") void useProvidersStore.getState().refresh();
      await get().detect();
      if (id && get().ready) set({ connectedAt: Date.now() });
    },

    addCompatible: (baseUrl, key, model) =>
      asClick("compatible", async () => {
        const result = await ipc.addCompatibleConnection(baseUrl, key, model);
        if (result.saved) {
          // The provider list changed under Settings › Models and the Other row.
          await useProvidersStore.getState().refresh();
          await get().detect();
        }
        return result;
      }, (r) => r.saved),
  };
});

/** The connections as last detected, detecting once first if nothing has
 *  been asked yet this session (or waiting for the detection in flight). */
export async function ensureDetected(): Promise<void> {
  const s = useConnectionStore.getState();
  if (s.phase === "done") return;
  await (inflight ?? s.detect());
}

/**
 * The launcher prefill for a crew on the active connection: each stage's model
 * and substrate from its lineup (`connection_lineup`), `model` (picked on the
 * connection line) on its API stages. With nothing connected, or a lineup the
 * backend can't make (it says why), the crew as authored with `model` on its
 * API stages, the genesis model line's long-standing rule.
 */
export async function connectionPrefill(
  pipelineId: string,
  stages: { position: number; substrate: string }[],
  model: string | null,
): Promise<{ overrides: [number, string][]; substrates?: [number, StageSubstrate][] }> {
  const authored = {
    overrides: model
      ? stages.filter((s) => s.substrate === "api").map((s) => [s.position, model] as [number, string])
      : [],
  };
  const active = useConnectionStore.getState().active;
  if (!active) return authored;
  try {
    return lineupPrefill(await ipc.connectionLineup(active.id, pipelineId, active.model), model);
  } catch (e) {
    pushToast({
      level: "info",
      title: "The crew keeps its own models",
      body: errorText(e),
    });
    return authored;
  }
}
