import { create } from "zustand";
import {
  ipc,
  type ActiveConnection,
  type CliConnect,
  type ConnectionId,
  type Connections,
  type KeyCheck,
  type KeyProvider,
} from "../lib/ipc";
import { saveProviderKey } from "../lib/providerKey";
import { resetClaudeCliVersionCache } from "../lib/claudeCli";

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
   *  an API key or a local model today, a CLI sign-in once the egress gate
   *  ships. False with nothing connected. */
  unattendedCapable: boolean;
  /** The connect click in flight and when it started (epoch ms), for the
   *  "checking the sign-in…" slot and its elapsed count. */
  pending: { id: ConnectionId; startedAt: number } | null;
  /** The detection command itself failed (not a probe). */
  error: string | null;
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
}

// Detections can overlap (mount, then Check again); only the latest may write.
let latestDetect = 0;

function fromReport(report: Connections) {
  const active = report.active ?? null;
  return { report, active, ready: active !== null, unattendedCapable: active?.unattendedCapable ?? false };
}

export const useConnectionStore = create<ConnectionState>()((set, get) => {
  /** Run `action` as the click on `id`, clearing the pending slot after. */
  async function asClick<T>(id: ConnectionId, action: () => Promise<T>): Promise<T> {
    set({ pending: { id, startedAt: Date.now() } });
    try {
      return await action();
    } finally {
      if (get().pending?.id === id) set({ pending: null });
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

    detect: async () => {
      const request = ++latestDetect;
      set({ phase: "detecting", error: null });
      try {
        const report = await ipc.detectConnections();
        if (request !== latestDetect) return;
        set({ ...fromReport(report), phase: "done" });
      } catch (e) {
        if (request !== latestDetect) return;
        // Keep the last good rows; the panel still offers its key fields.
        set({ phase: "done", error: String(e) });
      } finally {
        // Detection re-asked `claude --version` and cleared the backend's
        // cached version: the launcher reads it again on its next open.
        resetClaudeCliVersionCache();
      }
    },

    connectCli: (id) =>
      asClick(id, async () => {
        const result = id === "claude-code" ? await ipc.connectClaudeCli() : await ipc.connectCodexCli();
        // Signed in, the backend remembered the choice: read it back.
        if (result.signIn === "signedIn") await get().detect();
        return result;
      }),

    connectEnvKey: (provider) =>
      asClick(KEY_CONNECTION[provider], async () => {
        const result = await ipc.connectEnvKey(provider);
        if (result.saved) await get().detect();
        return result;
      }),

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
      }),

    choose: async (id, model = null) => {
      await ipc.chooseConnection(id, model);
      await get().detect();
    },
  };
});
