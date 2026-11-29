import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { Copy, X } from "lucide-react";
import {
  deriveProjectName,
  genesisPromise,
  GENESIS_PROMISE_FIRST_BUILD,
  GENESIS_PROMISE_STEP_BY_STEP,
  type GenesisStart,
} from "../lib/genesis";
import {
  ADD_A_KEY,
  approvalsLine,
  BUDGET_FLOOR,
  budgetText,
  consentLines,
  defaultBudget,
  DIRECT_EVERY_GATE,
  estimateLine,
  cliLines,
  modelCallsGoTo,
  NEEDS_BUDGET,
  parseBudget,
  quotaLine,
  RUNS_IN_SANDBOX,
  RUNS_IN_WRITES,
  RUNS_STEP_BY_STEP,
  underEstimate,
  UNPRICED_LINE,
} from "../lib/promise";
import { FIRST_BUILD_ENDS_WITH, FIRST_BUILD_ENDS_WITH_TITLE } from "../lib/firstBuild";
import { estimateBreakdownTitle, estimateRangeText } from "../lib/cost";
import { useGenesisPromise } from "../hooks/useGenesisPromise";
import { useEntitlement } from "../hooks/useEntitlement";
import { useUpgradeStore } from "../stores/upgradeStore";
import { PromiseStrip, type PromisedStripProps } from "./PromiseStrip";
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
   *  chosen model (null = the connection's lineup as it is), when a template
   *  was chosen (#1320) its id and the user's words (the prompt may then be
   *  empty: the template's sample subject is used), and how the build starts
   *  (#1318): a First build under the promised budget, or the gated crew
   *  staged at the launcher. */
  onSubmit: (
    prompt: string,
    name: string,
    model: string | null,
    template: TemplateChoice | null,
    start: GenesisStart,
  ) => void;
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
  // The promise (#1318, B3): which one, the crew's estimate, the budget.
  const promise = useGenesisPromise(active, model);
  const { usage } = useEntitlement();
  const [budget, setBudget] = useState(() => budgetText(BUDGET_FLOOR));
  const budgetTouched = useRef(false);
  useEffect(() => {
    // The default follows the estimate until the user types an amount.
    if (!budgetTouched.current) setBudget(budgetText(defaultBudget(promise.estimate)));
  }, [promise.estimate]);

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

  // The promise strip's facts (#1318): a First build needs a budget, and
  // Free's Direct runs must not be used up. A crew that stops at each gate is
  // only staged at the launcher, so a used-up quota doesn't stop the block:
  // the launcher's Begin says so.
  const kind = promise.kind;
  const parsedBudget = parseBudget(budget);
  const quota = quotaLine(usage);
  const budgetMissing = kind === "first_build" && parsedBudget == null;
  const promiseHolds = !active || kind !== "first_build" || (!budgetMissing && !quota?.usedUp);

  // One primary CTA for the whole block. With a key typed but no brief yet it
  // saves the key ("Wake the crew"); otherwise it sets the crew on the brief.
  const wakeOnly = typed.length > 0 && !canGenesis;
  // Full brass ink only when the CTA can act with confidence: a brief plus a
  // connection or a typed key, or a key alone to save. With nothing connected
  // it stays clickable but receded, and points at the panel.
  const primed = !gitMissing && (wakeOnly || (canGenesis && promiseHolds && (ready || typed.length > 0)));

  /** How the build starts. The CTA starts a First build only when the
   *  promise on screen at the click was one, its strip and budget shown,
   *  on the connection it was made for (the backend still has the last
   *  word, and falls back to the gated crew); anything else stages the
   *  gated crew, as **or direct every gate** always does. */
  function startFor(route: "promise" | "gated", shown: { kind: typeof kind; connection: string | null }): GenesisStart {
    const now = useConnectionStore.getState().active;
    const same = !!now && now.id === shown.connection;
    if (route === "promise" && same && shown.kind === "first_build" && parsedBudget != null) {
      return { kind: "first_build", budgetUsd: parsedBudget };
    }
    return { kind: "gated", budgetUsd: shown.kind === "unpriced" ? null : parsedBudget };
  }

  async function submit(route: "promise" | "gated" = "promise") {
    if (!canGenesis || loading || savingKey || gitMissing) return;
    if (route === "promise" && !promiseHolds) return;
    // The promise this click answers: the one on screen now, before any key
    // is saved or detection answers.
    const shown = { kind: active ? kind : null, connection: active?.id ?? null };
    const savedKeys = typed.length > 0;
    if (!(await saveKeys())) return;
    // A key saved by this click changes the promise: it appears, and the
    // next click, made on it, starts the build.
    if (savedKeys) return;
    // Pressed before detection answered: wait for it rather than drop the
    // press, then read what it found (this render's `gitMissing` predates it).
    await ensureDetected();
    if (useConnectionStore.getState().report?.git === "missing") return;
    if (!useConnectionStore.getState().ready) {
      focusPanel();
      return;
    }
    onSubmit(
      prompt.trim(),
      effectiveName,
      model,
      template ? { id: template.id, subject: prompt.trim() } : null,
      startFor(route, shown),
    );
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

  /** The strip's clauses for the promise `k` (#1318, spec moment 4). The
   *  six-line consent is shown only for a build the first-build boundary
   *  covers. */
  function stripProps(k: NonNullable<typeof kind>): PromisedStripProps {
    const local = active?.id === "ollama";
    const est = promise.estimate;
    const range = est ? estimateRangeText(est) : "";
    const field = (required: boolean) => ({
      text: budget,
      onChange: (t: string) => {
        budgetTouched.current = true;
        setBudget(t);
      },
      required,
      invalid: required && parsedBudget == null,
      under: underEstimate(parsedBudget, est),
    });
    const base = {
      mode: "promised" as const,
      endsWith: template?.endsWith ?? FIRST_BUILD_ENDS_WITH,
      endsWithTitle: template ? undefined : FIRST_BUILD_ENDS_WITH_TITLE,
      estimate: estimateLine(est, promise.estimateFailed, local),
      rough: !local && est?.confidence === "rough" && range !== "unpriced",
      estimateTitle: est ? estimateBreakdownTitle(est) : undefined,
    };
    switch (k) {
      case "first_build":
        return {
          ...base,
          headline: GENESIS_PROMISE_FIRST_BUILD,
          budget: field(true),
          runsIn: RUNS_IN_SANDBOX,
          disclosure: active ? consentLines(modelCallsGoTo(active, report), !!template) : null,
        };
      case "cli":
        return {
          ...base,
          headline: GENESIS_PROMISE_STEP_BY_STEP,
          budget: field(false),
          runsIn: RUNS_IN_WRITES,
          runsInNote: promise.gates != null ? approvalsLine(promise.gates) : null,
          disclosure: active ? cliLines(active.id, !!template) : null,
        };
      case "unpriced":
        return {
          ...base,
          headline: GENESIS_PROMISE_STEP_BY_STEP,
          budget: null,
          atMost: "no budget",
          runsIn: RUNS_STEP_BY_STEP,
          disclosure: null,
          note: UNPRICED_LINE,
        };
      case "gated":
        return {
          ...base,
          headline: GENESIS_PROMISE_STEP_BY_STEP,
          budget: field(false),
          runsIn: RUNS_IN_WRITES,
          runsInNote: promise.gates != null ? approvalsLine(promise.gates) : null,
          disclosure: null,
        };
    }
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
      {/* With nothing connected, the gated promise; connected, the promise
          strip under the connection line says which crew and on what terms. */}
      <Reveal open={!active}>
        <FadeSwap swapKey={template?.id ?? "open"} className="mt-2">
          <p className="m-0 text-[12px] leading-[1.4] text-octo-sage">{genesisPromise(template?.endsWith)}</p>
        </FadeSwap>
      </Reveal>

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
            {!active.unattendedCapable && <span title={STEP_BY_STEP_TITLE}>· step by step</span>}
            <span aria-hidden>·</span>
            <button type="button" onClick={() => setChanging(true)} className={GENESIS_LINK_CLASS}>
              change
            </button>
          </div>
        )}
        {notice && <p className="mt-1.5 text-[11px] text-octo-sage">{notice}</p>}
      </Reveal>

      {active && kind && (
        <PromiseStrip
          {...stripProps(kind)}
        >
          {(quota || kind === "first_build" || kind === "cli") && (
            <p className="m-0 mt-2 flex flex-wrap items-center gap-x-2 font-mono text-[11px] text-octo-mute">
              {quota &&
                (quota.usedUp ? (
                  <button
                    type="button"
                    onClick={() =>
                      usage?.limit != null &&
                      useUpgradeStore.getState().show({ feature: "direct.unlimited", used: usage.used, limit: usage.limit })
                    }
                    className={GENESIS_LINK_CLASS}
                  >
                    {quota.text}
                  </button>
                ) : (
                  <span className="octo-tabular" data-tour="first-build-quota">{quota.text}</span>
                ))}
              {kind === "first_build" && (
                <>
                  {quota && <span aria-hidden>·</span>}
                  <button
                    type="button"
                    data-tour="first-build-every-gate"
                    onClick={() => void submit("gated")}
                    disabled={!canGenesis || loading || savingKey || gitMissing}
                    title={canGenesis ? "The same project, with a crew that stops at each gate for you" : "Describe it above first"}
                    className={GENESIS_LINK_CLASS}
                  >
                    {DIRECT_EVERY_GATE}
                  </button>
                </>
              )}
              {kind === "cli" && (
                <>
                  {quota && <span aria-hidden>·</span>}
                  <button type="button" onClick={() => setChanging(true)} className={GENESIS_LINK_CLASS}>
                    {ADD_A_KEY}
                  </button>
                </>
              )}
            </p>
          )}
        </PromiseStrip>
      )}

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
          disabled={!(canGenesis || wakeOnly) || loading || savingKey || gitMissing || (!wakeOnly && !promiseHolds)}
          title={
            gitMissing
              ? "A project needs git"
              : !wakeOnly && budgetMissing
                ? NEEDS_BUDGET
                : !wakeOnly && quota?.usedUp
                  ? quota.text
                  : undefined
          }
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
