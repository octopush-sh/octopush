// The connect panel's rows (#1319): one row per provider, Claude first, then
// OpenAI, then the collapsed "Other providers". Shared by the genesis block and
// Settings › Models, so there is one implementation of the detection UI. The
// rows come from `connectionStore` (`detect_connections`); every connect
// action runs only from a click here.
import { useEffect, useId, useState, type ReactNode } from "react";
import { ChevronRight, Copy } from "lucide-react";
import type { CliConnect, KeyCheck, KeyProvider } from "../../lib/ipc";
import {
  candidate,
  checkingLine,
  CLI_LABEL,
  cliInstalledLine,
  CONNECT_EYEBROW,
  DETECTING_LINE,
  PROVENANCE_LINE,
  PROVIDER_LABEL,
  refusedLine,
  SAVED_UNCHECKED,
  signInNote,
  USE_THAT_KEY_TITLE,
} from "../../lib/connections";
import { copyToClipboard } from "../../lib/clipboard";
import { navigate } from "../../lib/tour/surfaces";
import { tourId } from "../../lib/tour/ids";
import { KEY_CONNECTION, useConnectionStore } from "../../stores/connectionStore";
import { useProvidersStore } from "../../stores/providersStore";
import { Listbox } from "../controls/Listbox";
import { FadeSwap } from "../primitives/FadeSwap";
import { Reveal } from "../primitives/Reveal";
import { GENESIS_LINK_CLASS } from "../genesisStyles";

export interface ConnectRowsProps {
  /** Keys typed in the rows, held by the host so its primary action can save them. */
  keys: Partial<Record<KeyProvider, string>>;
  onKeyChange: (provider: KeyProvider, value: string) => void;
  /** Enter in a key field: save that key now. */
  onSaveKey: (provider: KeyProvider) => void;
  /** The last check of each typed key, for its refusal line. */
  checks: Partial<Record<KeyProvider, KeyCheck>>;
  /** The host is saving: the key fields wait. */
  busy?: boolean;
}

/** One provider row: a single line on a hairline (36px), wrapping only for a
 *  sign-in note. Exported for the tests. */
export const ROW_CLASS = "flex min-h-9 items-center gap-3 border-b border-octo-hairline py-1";
const NAME_CLASS = "w-16 shrink-0 text-[13px] text-octo-ivory";
const MIDDLE_CLASS = "flex min-w-0 items-center gap-2 font-mono text-[11px] text-octo-sage";
const FIELD_CLASS =
  "h-7 w-full min-w-0 rounded-md border border-octo-border-strong bg-octo-onyx px-2.5 font-mono text-[12px] text-octo-ivory outline-none transition-colors duration-[180ms] placeholder:font-serif placeholder:text-octo-mute focus:border-octo-brass disabled:opacity-60";
const CODE_CLASS = "rounded bg-octo-onyx px-1 font-mono text-[11px] text-octo-ivory";
const QUIET_ICON_CLASS =
  "inline-flex items-center justify-center rounded p-0.5 text-octo-mute transition-colors hover:text-octo-ivory focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass";

const PLACEHOLDER: Record<KeyProvider, string> = {
  anthropic: "paste an Anthropic API key",
  openai: "paste an OpenAI API key",
  deepseek: "paste a DeepSeek API key",
};

type Note = { tone: "rouge" | "sage"; text: string };

/** The current time, ticking once a second while `on` (the sign-in slot's elapsed count). */
function useNow(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [on]);
  return now;
}

function errorText(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).split("\n")[0].replace(/^other: /, "");
}

function CopyCommand({ command }: { command: string }) {
  return (
    <button
      type="button"
      title="Copy the command"
      aria-label={`Copy the command ${command}`}
      onClick={() => void copyToClipboard(command, "Copied")}
      className={QUIET_ICON_CLASS}
    >
      <Copy size={11} aria-hidden />
    </button>
  );
}

function Code({ children }: { children: string }) {
  return <code className={CODE_CLASS}>{children}</code>;
}

function RowNote({ note }: { note: Note | null }) {
  return (
    <Reveal open={!!note}>
      <p
        role={note?.tone === "rouge" ? "alert" : undefined}
        className={`pb-1.5 pl-[76px] pt-1 text-[11px] leading-[1.45] ${note?.tone === "rouge" ? "text-octo-rouge" : "text-octo-sage"}`}
      >
        {note?.text ?? ""}
      </p>
    </Reveal>
  );
}

export function ConnectRows({ keys, onKeyChange, onSaveKey, checks, busy = false }: ConnectRowsProps) {
  const report = useConnectionStore((s) => s.report);
  const phase = useConnectionStore((s) => s.phase);
  const pending = useConnectionStore((s) => s.pending);
  const providers = useProvidersStore((s) => s.providers);
  const providersLoaded = useProvidersStore((s) => s.loaded);
  const [keyMode, setKeyMode] = useState<Partial<Record<KeyProvider, boolean>>>({});
  const [cliResults, setCliResults] = useState<Partial<Record<"claude-code" | "codex", CliConnect>>>({});
  const [envNotes, setEnvNotes] = useState<Partial<Record<KeyProvider, Note>>>({});
  const [otherOpen, setOtherOpen] = useState(false);
  const [ollamaModel, setOllamaModel] = useState<string | null>(null);
  const [compatModel, setCompatModel] = useState<string | null>(null);
  const now = useNow(!!pending);
  const otherId = useId();

  useEffect(() => {
    if (!providersLoaded) void useProvidersStore.getState().refresh();
  }, [providersLoaded]);

  const detecting = !report && phase !== "done";
  const elapsed = pending ? Math.max(0, now - pending.startedAt) : 0;

  async function checkCli(id: "claude-code" | "codex") {
    try {
      const result = await useConnectionStore.getState().connectCli(id);
      setCliResults((r) => ({ ...r, [id]: result }));
    } catch {
      const unknown: CliConnect = { id, installed: true, signIn: "unknown", version: null, updateTo: null, timedOut: false, signInCommand: null };
      setCliResults((r) => ({ ...r, [id]: unknown }));
    }
  }

  async function copyEnvironmentKey(provider: KeyProvider) {
    setEnvNotes((n) => ({ ...n, [provider]: undefined }));
    try {
      const result = await useConnectionStore.getState().connectEnvKey(provider);
      const note: Note | undefined =
        result.verdict === "refused"
          ? { tone: "rouge", text: refusedLine(PROVIDER_LABEL[provider], result.reason) }
          : result.verdict === "unchecked"
            ? { tone: "sage", text: SAVED_UNCHECKED }
            : undefined;
      setEnvNotes((n) => ({ ...n, [provider]: note }));
    } catch (e) {
      setEnvNotes((n) => ({ ...n, [provider]: { tone: "rouge", text: errorText(e) } }));
      // The variable may be gone since detection: show what is there now.
      void useConnectionStore.getState().detect();
    }
  }

  function pasteInstead(provider: KeyProvider) {
    setKeyMode((m) => ({ ...m, [provider]: true }));
  }

  function keyField(provider: KeyProvider): ReactNode {
    return (
      <input
        type="password"
        value={keys[provider] ?? ""}
        onChange={(e) => onKeyChange(provider, e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            onSaveKey(provider);
          }
        }}
        disabled={busy}
        autoComplete="off"
        spellCheck={false}
        aria-label={`${PROVIDER_LABEL[provider]} API key`}
        placeholder={PLACEHOLDER[provider]}
        data-tour={provider === "anthropic" ? tourId("genesis-key-save") : undefined}
        className={FIELD_CLASS}
      />
    );
  }

  function keyNote(provider: KeyProvider): Note | null {
    const check = checks[provider];
    if (check?.verdict === "refused") return { tone: "rouge", text: refusedLine(PROVIDER_LABEL[provider], check.reason) };
    return envNotes[provider] ?? null;
  }

  /** The middle and action of a key-only path: a key Octopush holds, an
   *  environment key, or the field. */
  function keyPath(provider: KeyProvider): { view: string; middle: ReactNode; action: ReactNode } {
    const id = KEY_CONNECTION[provider];
    const key = candidate(report, id);
    if (pending?.id === id) {
      return { view: "checking-key", middle: <span className="text-octo-mute">{checkingLine(elapsed, "the key")}</span>, action: null };
    }
    if (key?.state === "ready" && !keyMode[provider]) {
      return {
        view: "saved",
        middle: (
          <>
            <span className="truncate">{PROVIDER_LABEL[provider]} key saved in Octopush</span>
            <button type="button" onClick={() => pasteInstead(provider)} className={GENESIS_LINK_CLASS}>
              or paste another
            </button>
          </>
        ),
        action: (
          <button type="button" onClick={() => void useConnectionStore.getState().choose(id)} className={GENESIS_LINK_CLASS}>
            Use it
          </button>
        ),
      };
    }
    if (key?.state === "detected" && key.detail && !keyMode[provider]) {
      return {
        view: "env",
        middle: (
          <>
            <span className="truncate">
              <Code>{key.detail}</Code> is set in your shell
            </span>
            <button type="button" onClick={() => pasteInstead(provider)} className={GENESIS_LINK_CLASS}>
              or paste a key
            </button>
          </>
        ),
        action: (
          <button
            type="button"
            title={USE_THAT_KEY_TITLE}
            onClick={() => void copyEnvironmentKey(provider)}
            className={GENESIS_LINK_CLASS}
          >
            Use that key
          </button>
        ),
      };
    }
    return { view: "field", middle: keyField(provider), action: null };
  }

  /** Claude's or OpenAI's row: the CLI when it is installed, else the key path. */
  function cliProviderRow(provider: "anthropic" | "openai", cliId: "claude-code" | "codex", name: string, tour: string) {
    const cli = candidate(report, cliId);
    const result = cliResults[cliId];
    let view: string;
    let middle: ReactNode;
    let action: ReactNode = null;
    if (pending?.id === cliId) {
      view = "checking";
      middle = <span className="text-octo-mute">{checkingLine(elapsed)}</span>;
    } else if (result && result.signIn !== "signedIn" && !keyMode[provider]) {
      view = `note-${result.signIn}`;
      const note = signInNote(result);
      middle = (
        <span className="min-w-0 whitespace-normal leading-[1.45]">
          {note.before}
          {note.command && <Code>{note.command}</Code>}
          {note.after}
          {note.command && (
            <>
              {" "}
              <CopyCommand command={note.command} />
            </>
          )}
        </span>
      );
      action = (
        <button type="button" onClick={() => void checkCli(cliId)} className={GENESIS_LINK_CLASS}>
          Check again
        </button>
      );
    } else if (cli?.state === "detected" && !keyMode[provider]) {
      view = "cli";
      const line = cliInstalledLine(cliId, cli);
      middle = (
        <>
          <span className="truncate" title={line}>
            {line}
          </span>
          <button type="button" onClick={() => pasteInstead(provider)} className={GENESIS_LINK_CLASS}>
            or paste a key
          </button>
        </>
      );
      action = (
        <button type="button" data-tour={tour} onClick={() => void checkCli(cliId)} className={GENESIS_LINK_CLASS}>
          Use {CLI_LABEL[cliId]}
        </button>
      );
    } else {
      const path = keyPath(provider);
      view = path.view;
      middle = path.middle;
      action = path.action;
    }
    return (
      <div className="octo-rise-in" style={{ animationDelay: provider === "openai" ? "var(--stagger-step)" : undefined }}>
        <div className={ROW_CLASS} data-provider={provider}>
          <span className={NAME_CLASS}>{name}</span>
          <FadeSwap swapKey={view} className="min-w-0 flex-1">
            <div className={MIDDLE_CLASS}>{middle}</div>
          </FadeSwap>
          {action && <span className="shrink-0">{action}</span>}
        </div>
        <RowNote note={keyNote(provider)} />
      </div>
    );
  }

  const ollama = candidate(report, "ollama");
  const deepseek = candidate(report, "deepseek-key");
  const compat = candidate(report, "compatible");
  const ollamaModels = ollama?.models ?? [];
  const ollamaPick = ollamaModel ?? ollamaModels[0] ?? null;
  const compatModels = compat?.detail
    ? providers.find((p) => p.name === compat.detail)?.models.map((m) => m.id) ?? []
    : [];
  const compatPick = compatModel ?? compatModels[0] ?? null;
  const otherFound =
    ollama?.state === "detected"
      ? "Ollama is running"
      : deepseek?.state === "detected" && deepseek.detail
        ? `${deepseek.detail} is set`
        : compat?.state === "ready" && compat.detail
          ? `${compat.detail} is set up`
          : null;

  const deepseekPath = keyPath("deepseek");

  return (
    <div data-tour="connect-panel" className="octo-fade-in">
      <div className="font-mono text-[9px] uppercase tracking-[0.3em] text-octo-mute">{CONNECT_EYEBROW}</div>
      {detecting ? (
        <div role="status" className="flex h-9 items-center font-mono text-[11px] text-octo-mute">
          {DETECTING_LINE}
        </div>
      ) : (
        <div>
          {cliProviderRow("anthropic", "claude-code", "Claude", tourId("connect-claude-code"))}
          {cliProviderRow("openai", "codex", "OpenAI", tourId("connect-codex"))}

          <button
            type="button"
            data-tour="connect-other"
            aria-expanded={otherOpen}
            aria-controls={otherId}
            onClick={() => setOtherOpen((o) => !o)}
            className="octo-rise-in flex min-h-9 w-full items-center gap-2 border-b border-octo-hairline text-left text-[13px] text-octo-sage transition-colors duration-[180ms] hover:text-octo-ivory"
            style={{ animationDelay: "calc(var(--stagger-step) * 2)" }}
          >
            <ChevronRight
              size={12}
              aria-hidden
              className={`shrink-0 transition-transform duration-[220ms] ${otherOpen ? "rotate-90" : ""}`}
            />
            <span>Other providers</span>
            {otherFound && <span className="font-mono text-[11px]">· {otherFound}</span>}
          </button>
          <Reveal open={otherOpen}>
            <div id={otherId}>
              <div className={ROW_CLASS}>
                <span className={NAME_CLASS}>Ollama</span>
                <div className={`${MIDDLE_CLASS} flex-1`}>
                  {ollama?.state === "detected" ? (
                    <>
                      <span className="shrink-0">Ollama is running{ollama.detail ? ` · ${ollama.detail}` : ""}</span>
                      {ollamaModels.length > 0 && (
                        <div className="min-w-0 max-w-[180px]">
                          <Listbox
                            ariaLabel="Ollama model"
                            value={ollamaPick}
                            onChange={(v) => setOllamaModel(v)}
                            options={ollamaModels.map((m) => ({ value: m, label: m }))}
                          />
                        </div>
                      )}
                    </>
                  ) : (
                    <span>Ollama isn't running</span>
                  )}
                </div>
                <span className="shrink-0">
                  {ollama?.state === "detected" ? (
                    <button
                      type="button"
                      disabled={!ollamaPick}
                      title={ollamaPick ? undefined : "Ollama listed no models"}
                      onClick={() => ollamaPick && void useConnectionStore.getState().choose("ollama", ollamaPick)}
                      className={GENESIS_LINK_CLASS}
                    >
                      Use Ollama
                    </button>
                  ) : (
                    <span className="inline-flex items-center gap-1">
                      <Code>ollama serve</Code>
                      <CopyCommand command="ollama serve" />
                    </span>
                  )}
                </span>
              </div>

              <div className={ROW_CLASS} data-provider="deepseek">
                <span className={NAME_CLASS}>DeepSeek</span>
                <FadeSwap swapKey={deepseekPath.view} className="min-w-0 flex-1">
                  <div className={MIDDLE_CLASS}>{deepseekPath.middle}</div>
                </FadeSwap>
                {deepseekPath.action && <span className="shrink-0">{deepseekPath.action}</span>}
              </div>
              <RowNote note={keyNote("deepseek")} />

              <div className={ROW_CLASS}>
                <span className={NAME_CLASS}>Other</span>
                <div className={`${MIDDLE_CLASS} flex-1`}>
                  {compat?.state === "ready" && compat.detail ? (
                    <>
                      <span className="shrink-0">{compat.detail} is set up</span>
                      {compatModels.length > 0 && (
                        <div className="min-w-0 max-w-[180px]">
                          <Listbox
                            ariaLabel={`${compat.detail} model`}
                            value={compatPick}
                            onChange={(v) => setCompatModel(v)}
                            options={compatModels.map((m) => ({ value: m, label: m }))}
                          />
                        </div>
                      )}
                    </>
                  ) : (
                    <span className="truncate">an OpenAI-compatible server</span>
                  )}
                </div>
                <span className="shrink-0">
                  {compat?.state === "ready" && compat.detail ? (
                    <button
                      type="button"
                      disabled={!compatPick}
                      title={compatPick ? undefined : "Add a model to it in Settings › Models"}
                      onClick={() => compatPick && void useConnectionStore.getState().choose("compatible", compatPick)}
                      className={GENESIS_LINK_CLASS}
                    >
                      Use {compat.detail}
                    </button>
                  ) : (
                    <button
                      type="button"
                      title="Opens Settings › Models"
                      onClick={() => navigate({ kind: "settings", tab: "models" })}
                      className={GENESIS_LINK_CLASS}
                    >
                      Add one in Settings
                    </button>
                  )}
                </span>
              </div>
            </div>
          </Reveal>

          <p data-tour="connect-provenance" className="mt-2 text-[11px] leading-[1.45] text-octo-mute">
            {PROVENANCE_LINE}
          </p>
          <p className="mt-0.5 text-[11px] leading-[1.45] text-octo-mute">
            Keys stay on this Mac, in <span className="font-mono">~/.octopush</span>. No account needed.
          </p>
        </div>
      )}
    </div>
  );
}
