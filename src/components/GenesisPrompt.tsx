import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { Copy, X } from "lucide-react";
import { deriveProjectName, genesisPromise } from "../lib/genesis";
import { templateChip, templateNameSeed, templatePlaceholder, type TemplateChoice } from "../lib/projectTemplate";
import { useProjectTemplateStore } from "../stores/projectTemplateStore";
import { TemplateTickets } from "./TemplateTickets";
import { FadeSwap } from "./primitives/FadeSwap";
import { shortModel } from "../lib/modelLabel";
import { ipc, type KeyCheck, type KeyProvider } from "../lib/ipc";
import {
  apiCapable,
  CLI_LABEL,
  connectionName,
  CONNECTION_PROVIDER,
  GIT_INSTALL_COMMAND,
  isCli,
  KEY_PROVIDERS,
  SAVED_UNCHECKED,
  STEP_BY_STEP_TITLE,
} from "../lib/connections";
import { copyToClipboard } from "../lib/clipboard";
import { ensureDetected, useConnectionStore, wasConnected } from "../stores/connectionStore";
import { pushToast } from "./Toasts";
import { Listbox } from "./controls/Listbox";
import { Reveal } from "./primitives/Reveal";
import { ConnectRows } from "./connect/ConnectRows";
import { GENESIS_LINK_CLASS } from "./genesisStyles";

interface Props {
  /** While the project is being created — disables input + submit. */
  loading?: boolean;
  /** Fires with the prompt, the (editable, never-empty) derived name, the
   *  chosen model (null = the connection's lineup as it is) and, when a
   *  template was chosen (#1320), its id and the user's words (the prompt
   *  may then be empty: the template's sample subject is used). */
  onSubmit: (prompt: string, name: string, model: string | null, template: TemplateChoice | null) => void;
  /** "Think it through first": open the Sketchbook with this prompt instead of
   *  building. A secondary action; omit to hide it. */
  onSketch?: (prompt: string) => void;
  /** Extra secondary routes (links styled with `GENESIS_LINK_CLASS`), shown on
   *  the same quiet line as "or think it through first". */
  links?: ReactNode[];
}

/**
 * The prompt-first genesis block — describe what you want to build; a crew
 * scaffolds it. Shared by the Welcome screen (pre-project) and the New-project
 * wizard's "From a prompt" type. A BLANK name override never wins (an empty name
 * would make the backend git-init the container dir itself).
 *
 * Setup in one screen (#1319): with nothing connected, the connect panel sits
 * under the prompt (`ConnectRows`: what `detect_connections` found, one click
 * for a signed-in CLI, or a key). Connected, it folds into one line, `crew runs
 * on … · change`. Typed keys are saved by the block's one primary CTA, checked
 * against the provider first; the prompt is never lost on any path.
 */
export function GenesisPrompt({ loading = false, onSubmit, onSketch, links = [] }: Props) {
  const [prompt, setPrompt] = useState("");
  const [nameOverride, setNameOverride] = useState<string | null>(null);
  // A template (#1320) primes the block; it never navigates.
  const templateStatus = useProjectTemplateStore((s) => s.status);
  const templateCards = useProjectTemplateStore((s) => s.cards);
  const [templateId, setTemplateId] = useState<string | null>(null);
  const template = templateCards.find((c) => c.id === templateId && c.ready) ?? null;
  const gallery = templateStatus !== "failed";
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const effectiveName = nameOverride?.trim()
    ? nameOverride.trim()
    : deriveProjectName(template ? templateNameSeed(template, prompt) : prompt);
  const canSketch = prompt.trim().length > 0;
  // With a template, an empty prompt is fine: its sample subject is used.
  const canGenesis = canSketch || !!template;

  const report = useConnectionStore((s) => s.report);
  const active = useConnectionStore((s) => s.active);
  const ready = useConnectionStore((s) => s.ready);
  const connectedAt = useConnectionStore((s) => s.connectedAt);
  // Before the first answer, a Mac that was connected last time shows neither
  // the panel nor the line, so a returning user never sees the panel flash.
  const [knownConnected] = useState(wasConnected);
  const [changing, setChanging] = useState(false);
  const [keys, setKeys] = useState<Partial<Record<KeyProvider, string>>>({});
  const [checks, setChecks] = useState<Partial<Record<KeyProvider, KeyCheck>>>({});
  const [savingKey, setSavingKey] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [sketchNote, setSketchNote] = useState(false);
  const [models, setModels] = useState<string[]>([]);
  const [model, setModel] = useState<string | null>(null); // null = the lineup as it is
  const panelRef = useRef<HTMLDivElement>(null);

  // Detection runs on mount, never cached: a CLI installed a minute ago shows.
  // So do the templates' toolchains.
  useEffect(() => {
    void useConnectionStore.getState().detect();
    void useProjectTemplateStore.getState().load();
  }, []);

  function chooseTemplate(id: string | null) {
    setTemplateId(id);
    if (id) promptRef.current?.focus();
  }

  // A click in the panel connected: it folds back into the line.
  useEffect(() => {
    if (connectedAt) setChanging(false);
  }, [connectedAt]);

  // The connection line's model list: the active key connection's provider.
  const provider = active ? CONNECTION_PROVIDER[active.id] : null;
  const keyConnection = !!active && !isCli(active.id) && active.id !== "ollama" && active.id !== "compatible";
  useEffect(() => {
    setModel(null);
    setSketchNote(false);
    if (!keyConnection || !provider) {
      setModels([]);
      return;
    }
    let alive = true;
    ipc
      .listModels()
      .then((all) => {
        if (alive) setModels(all.filter((m) => m.provider === provider).map((m) => m.model.id));
      })
      .catch(() => {
        if (alive) setModels([]);
      });
    return () => {
      alive = false;
    };
  }, [active?.id, keyConnection, provider]);

  const panelOpen = report ? !active || changing : !knownConnected;
  const lineOpen = !!active && !changing;
  const gitMissing = report?.git === "missing";
  const typed = KEY_PROVIDERS.filter((p) => (keys[p] ?? "").trim().length > 0);

  /** Save every typed key, in row order, through the store (checked first;
   *  a refused key stays in its field with the provider's reason). */
  async function saveKeys(): Promise<boolean> {
    if (typed.length === 0) return true;
    if (savingKey) return false;
    setSavingKey(true);
    setNotice(null);
    try {
      for (const p of typed) {
        const result = await useConnectionStore.getState().connectKey(p, keys[p] ?? "");
        setChecks((c) => ({ ...c, [p]: result }));
        if (result.verdict === "refused") return false;
        setKeys((k) => ({ ...k, [p]: "" }));
        if (result.verdict === "unchecked") setNotice(SAVED_UNCHECKED);
      }
      setChanging(false);
      return true;
    } catch (e) {
      pushToast({ level: "error", title: "Couldn't save the key", body: String(e).split("\n")[0].replace(/^other: /, "") });
      return false;
    } finally {
      setSavingKey(false);
    }
  }

  async function saveOneKey(p: KeyProvider) {
    if (!(keys[p] ?? "").trim() || savingKey) return;
    setSavingKey(true);
    setNotice(null);
    try {
      const result = await useConnectionStore.getState().connectKey(p, keys[p] ?? "");
      setChecks((c) => ({ ...c, [p]: result }));
      if (result.verdict !== "refused") {
        setKeys((k) => ({ ...k, [p]: "" }));
        setChanging(false);
        if (result.verdict === "unchecked") setNotice(SAVED_UNCHECKED);
      }
    } catch (e) {
      pushToast({ level: "error", title: "Couldn't save the key", body: String(e).split("\n")[0].replace(/^other: /, "") });
    } finally {
      setSavingKey(false);
    }
  }

  /** Nothing connected yet: point at the panel instead of starting anything. */
  function focusPanel() {
    const target = panelRef.current?.querySelector<HTMLElement>("input:not([disabled]), button:not([disabled])");
    target?.focus();
  }

  // One primary CTA for the whole block. With a key typed but no brief yet it
  // saves the key ("Wake the crew"); otherwise it sets the crew on the brief.
  const wakeOnly = typed.length > 0 && !canGenesis;
  // Full brass ink only when the CTA can act with confidence: a brief plus a
  // connection or a typed key, or a key alone to save. With nothing connected
  // it stays clickable but receded, and points at the panel.
  const primed = !gitMissing && (wakeOnly || (canGenesis && (ready || typed.length > 0)));

  async function submit() {
    if (!canGenesis || loading || savingKey || gitMissing) return;
    if (!(await saveKeys())) return;
    // Pressed before detection answered: wait for it rather than drop the
    // press, then read what it found (this render's `gitMissing` predates it).
    await ensureDetected();
    if (useConnectionStore.getState().report?.git === "missing") return;
    if (!useConnectionStore.getState().ready) {
      focusPanel();
      return;
    }
    onSubmit(prompt.trim(), effectiveName, model, template ? { id: template.id, subject: prompt.trim() } : null);
  }

  async function sketch() {
    if (!canSketch || !onSketch) return;
    await ensureDetected();
    // The Sketchbook is a git project too.
    if (useConnectionStore.getState().report?.git === "missing") return;
    const current = useConnectionStore.getState().active;
    if (!current) {
      focusPanel();
      return;
    }
    // Talk runs on an API provider or a local model, never on a CLI sign-in.
    if (!apiCapable(current)) {
      setSketchNote(true);
      return;
    }
    onSketch(prompt.trim());
  }

  const secondary: ReactNode[] = [];
  if (onSketch) {
    secondary.push(
      <button
        type="button"
        onClick={() => void sketch()}
        disabled={!canSketch}
        data-tour="genesis-sketch"
        title={canSketch ? undefined : "Describe it above first"}
        className={GENESIS_LINK_CLASS}
      >
        or think it through first
      </button>,
    );
  }
  secondary.push(...links);

  const cliName = active && isCli(active.id) ? CLI_LABEL[active.id] : null;

  return (
    <div className="w-full">
      {/* The prompt comes first in the tab order, then the template chip
          drawn above it. The chip's row keeps its height while the gallery
          is there, so choosing a template moves nothing. */}
      <div className="flex flex-col">
        <textarea
          ref={promptRef}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void (wakeOnly ? saveKeys() : submit());
            }
            if (e.key === "Escape" && template) {
              e.preventDefault();
              e.stopPropagation();
              setTemplateId(null);
            }
          }}
          rows={2}
          disabled={loading}
          aria-label="What do you want to build"
          placeholder={template ? templatePlaceholder(template) : "Describe what you want to build…"}
          className="w-full resize-none rounded-lg border border-octo-border-strong bg-octo-onyx px-4 py-3 text-[13px] leading-[1.5] text-octo-ivory outline-none transition-colors duration-[180ms] placeholder:font-serif placeholder:text-octo-mute focus:border-octo-brass disabled:opacity-60"
        />
        {gallery && (
          <div className="order-first flex h-6 items-center">
            {template && (
              <span
                key={template.id}
                data-tour="genesis-template-chip"
                className="octo-pop-in inline-flex items-center gap-2 rounded-md border border-octo-hairline px-2 py-0.5 font-mono text-[11px] text-octo-sage"
              >
                <span>{templateChip(template)}</span>
                <button
                  type="button"
                  onClick={() => {
                    // The chip goes with the template: focus goes back to the prompt.
                    setTemplateId(null);
                    promptRef.current?.focus();
                  }}
                  title="Clear the template"
                  aria-label="Clear the template"
                  className="inline-flex items-center rounded text-octo-mute transition-colors duration-[180ms] hover:text-octo-ivory focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass"
                >
                  <X size={11} aria-hidden />
                </button>
              </span>
            )}
          </div>
        )}
      </div>
      <FadeSwap swapKey={template?.id ?? "open"} className="mt-2">
        <p className="m-0 text-[12px] leading-[1.4] text-octo-sage">{genesisPromise(template?.endsWith)}</p>
      </FadeSwap>

      {/* Nothing connected: the connect panel. Connected: it folds into the
          connection line. Both grow and fold on the grid-rows idiom. */}
      <Reveal open={panelOpen}>
        <div ref={panelRef} className="pt-3">
          <ConnectRows
            keys={keys}
            onKeyChange={(p, v) => {
              setKeys((k) => ({ ...k, [p]: v }));
              setChecks((c) => ({ ...c, [p]: undefined }));
            }}
            onSaveKey={(p) => void saveOneKey(p)}
            checks={checks}
            busy={savingKey || loading}
          />
          {changing && active && (
            <button type="button" onClick={() => setChanging(false)} className={`${GENESIS_LINK_CLASS} mt-1`}>
              keep {cliName ?? connectionName(active, report)}
            </button>
          )}
        </div>
      </Reveal>
      <Reveal open={lineOpen}>
        {active && (
          <div className="mt-3 flex flex-wrap items-center gap-2 font-mono text-[11px] text-octo-mute" data-tour="genesis-connection">
            <span>crew runs on</span>
            {keyConnection && models.length > 0 ? (
              <div className="min-w-0 max-w-[220px]">
                <Listbox
                  ariaLabel="Crew model"
                  value={model ?? ""}
                  onChange={(v) => setModel(v || null)}
                  options={[
                    { value: "", label: "the crew default" },
                    ...models.map((m) => ({ value: m, label: shortModel(m) })),
                  ]}
                />
              </div>
            ) : (
              <span className="text-octo-ivory">{cliName ?? connectionName(active, report)}</span>
            )}
            {!active.unattendedCapable && <span title={active.unattendedNote ?? STEP_BY_STEP_TITLE}>· step by step</span>}
            <span aria-hidden>·</span>
            <button type="button" onClick={() => setChanging(true)} className={GENESIS_LINK_CLASS}>
              change
            </button>
          </div>
        )}
        {notice && <p className="mt-1.5 text-[11px] text-octo-sage">{notice}</p>}
      </Reveal>

      {gitMissing && (
        <p className="octo-fade-in mt-3 flex flex-wrap items-center gap-1.5 text-[12px] text-octo-sage" role="status">
          <span>git isn't installed. Run</span>
          <code className="rounded bg-octo-onyx px-1 font-mono text-[11px] text-octo-ivory">{GIT_INSTALL_COMMAND}</code>
          <button
            type="button"
            title="Copy the command"
            aria-label="Copy the command"
            onClick={() => void copyToClipboard(GIT_INSTALL_COMMAND, "Copied")}
            className="inline-flex items-center rounded p-0.5 text-octo-mute transition-colors hover:text-octo-ivory"
          >
            <Copy size={11} aria-hidden />
          </button>
          <span>, then check again.</span>
          <button type="button" onClick={() => void useConnectionStore.getState().detect()} className={GENESIS_LINK_CLASS}>
            Check again
          </button>
        </p>
      )}

      <div className="mt-3 flex items-center justify-end gap-3">
        {canGenesis && (
          <div className="octo-fade-in flex min-w-0 flex-1 items-center gap-1.5">
            <span className="font-mono text-[10px] uppercase tracking-[0.2em] text-octo-mute">
              project
            </span>
            <input
              value={effectiveName}
              onChange={(e) => setNameOverride(e.target.value)}
              aria-label="Project name"
              className="min-w-0 flex-1 bg-transparent font-mono text-[11px] text-octo-sage outline-none transition-colors focus:text-octo-ivory"
            />
          </div>
        )}
        {/* The block's one primary CTA, always in the ceremonial frame
            (brass-dim border, brass-ghost fill, serif) so it leads the footer
            in every state (#758). Only the ink changes: full brass once it
            can act with confidence, receded otherwise: sage for a brief with
            nothing connected (still clickable: it points at the panel),
            brass/50 when disabled. */}
        <button
          type="button"
          data-tour="genesis-begin"
          onClick={() => void (wakeOnly ? saveKeys() : submit())}
          disabled={!(canGenesis || wakeOnly) || loading || savingKey || gitMissing}
          title={gitMissing ? "A project needs git" : undefined}
          data-primed={primed ? "true" : undefined}
          className={`${GENESIS_CTA_CLASS} ${primed ? GENESIS_CTA_INK_PRIMED : GENESIS_CTA_INK_RECEDED}`}
        >
          {savingKey ? "Waking the crew…" : wakeOnly ? "Wake the crew" : "Set a crew on it"}
        </button>
      </div>

      {sketchNote && cliName && (
        <p className="octo-fade-in mt-2 text-right text-[12px] text-octo-sage" role="status">
          Talking it through needs an API key or a local model. Building works with {cliName}.
        </p>
      )}

      {/* Secondary routes, one quiet line under the primary: think it through
          first (the Sketchbook — no build yet), then whatever the host adds. */}
      {secondary.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center justify-end gap-x-2 text-[12px] text-octo-mute">
          {secondary.map((node, i) => (
            <Fragment key={i}>
              {i > 0 && <span aria-hidden>·</span>}
              {node}
            </Fragment>
          ))}
        </div>
      )}

      {/* Or start from a template (#1320): one row, under the quiet links. */}
      {gallery && (
        <TemplateTickets status={templateStatus} cards={templateCards} chosen={template?.id ?? null} onChoose={chooseTemplate} disabled={loading} />
      )}
    </div>
  );
}

/** The genesis block's one primary CTA: the ceremonial frame (design-system
 *  §4) in every state. The ink is one of the two below. No opacity on the
 *  whole button, which read as the screen being off (#585). */
export const GENESIS_CTA_CLASS =
  "shrink-0 rounded-md border border-[var(--brass-dim)] bg-[var(--brass-ghost)] px-4 py-2 font-serif text-[14px] transition-colors duration-[180ms] disabled:cursor-default";
/** A brief plus a connection or a typed key, or "Wake the crew": full brass. */
export const GENESIS_CTA_INK_PRIMED = "text-octo-brass hover:text-octo-brass-hi";
/** Nothing to do yet (disabled), or a brief with nothing connected (clickable:
 *  it points at the panel): the frame stays, the ink recedes. Enabled, it
 *  recedes to sage, which clears AA on the brass-ghost frame in every theme; no
 *  brass alpha does (brass/70 is 2.7:1 on Vellum, #818). Disabled, it drops
 *  further to brass/50, which reads as unavailable and is exempt as an inactive
 *  control. */
export const GENESIS_CTA_INK_RECEDED =
  "text-octo-sage hover:text-octo-brass disabled:text-octo-brass/50 disabled:hover:text-octo-brass/50";

export { GENESIS_LINK_CLASS } from "./genesisStyles";
