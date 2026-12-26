import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  Check,
  CircleDollarSign,
  Copy,
  Footprints,
  FolderGit2,
  MessageCircle,
  Plug,
  Shield,
  Ticket,
  Users,
  X,
  type LucideIcon,
} from "lucide-react";
import { deriveProjectName, type GenesisStart } from "../lib/genesis";
import {
  approvalsLine,
  BUDGET_CHECKED,
  BUDGET_FLOOR,
  BUDGET_STOPS,
  budgetText,
  CLAUSE_AT_MOST,
  CLAUSE_RUNS_IN,
  consentLines,
  defaultBudget,
  estimateLine,
  cliLines,
  modelCallsGoTo,
  NEEDS_BUDGET,
  parseBudget,
  quotaLine,
  ROUGH_TITLE,
  RUNS_IN_SANDBOX,
  RUNS_IN_WRITES,
  RUNS_STEP_BY_STEP,
  UNDER_ESTIMATE,
  underEstimate,
  UNPRICED_LINE,
  type PromiseKind,
} from "../lib/promise";
import { FIRST_BUILD_ENDS_WITH_TITLE } from "../lib/firstBuild";
import { estimateBreakdownTitle, estimateRangeText } from "../lib/cost";
import { useGenesisPromise } from "../hooks/useGenesisPromise";
import { useEntitlement } from "../hooks/useEntitlement";
import { useUpgradeStore } from "../stores/upgradeStore";
import {
  templateChip,
  templateNameSeed,
  templatePlaceholder,
  templatePrefill,
  templateSubject,
  templateUntouched,
  type TemplateChoice,
} from "../lib/projectTemplate";
import {
  ADD_AN_API_KEY,
  BUDGET_SLIDER,
  connectionAbility,
  connectionOption,
  effectiveMode,
  GENESIS_MODES,
  HINT_CLI,
  HINT_CONNECT,
  HINT_GATES,
  HINT_OWN,
  HINT_OWN_TEMPLATE,
  HINT_TALK,
  MODE_CTA,
  MODE_LABEL,
  MODE_PLACEHOLDER,
  modeOff,
  MODES_LABEL,
  runsOnValue,
  type GenesisMode,
} from "../lib/genesisDesk";
import { useProjectTemplateStore } from "../stores/projectTemplateStore";
import { TemplateTickets } from "./TemplateTickets";
import { FadeSwap } from "./primitives/FadeSwap";
import { shortModel } from "../lib/modelLabel";
import { ipc, type ConnectionId, type KeyCheck, type KeyProvider } from "../lib/ipc";
import {
  apiCapable,
  CLI_LABEL,
  connectionName,
  CONNECTION_PROVIDER,
  GIT_INSTALL_COMMAND,
  isCli,
  KEY_PROVIDERS,
  SAVED_UNCHECKED,
} from "../lib/connections";
import { copyToClipboard } from "../lib/clipboard";
import { tourId } from "../lib/tour/ids";
import { ensureDetected, useConnectionStore, wasConnected } from "../stores/connectionStore";
import { pushToast } from "./Toasts";
import { Listbox } from "./controls/Listbox";
import { Reveal } from "./primitives/Reveal";
import { ConnectRows } from "./connect/ConnectRows";
import { Fact } from "./genesis/Fact";
import { ModeChoice, type ModeOption } from "./genesis/ModeChoice";
import { GENESIS_ACTION_CLASS } from "./genesisStyles";
import { errorText } from "../lib/statusReport";

/** The icon of each way to begin. */
const MODE_ICON: Record<GenesisMode, LucideIcon> = { own: Users, gates: Footprints, talk: MessageCircle };

/** The key connections the **Runs on** popover can choose in one click. */
const KEY_CONNECTION_IDS: readonly ConnectionId[] = ["anthropic-key", "openai-key", "deepseek-key"];

type FactId = "runs-on" | "at-most" | "runs-in";

/** What the facts along the desk's foot say for one promise. */
interface DeskFacts {
  /** The budget field, when this promise holds one; null: **At most** reads
   *  `atMost` instead (a crew that can't hold a budget). */
  budget: { text: string; onChange: (text: string) => void; required: boolean; invalid: boolean; under: boolean } | null;
  atMost?: string;
  /** The line under the budget: the estimate, or why there is none. */
  estimate: string | null;
  /** The estimate is a cold-start guess (`· rough`). */
  rough?: boolean;
  estimateTitle?: string;
  /** Where it runs, and what goes with it (`4 approvals`). */
  runsIn: string;
  runsInNote?: string | null;
  /** What **Runs in** discloses; null: nothing to disclose. */
  disclosure: string[] | null;
  /** Why there is no budget (the unpriced explanation). */
  note?: string | null;
}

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
  /** "Think it through": talk this prompt over in a project of its own, a
   *  sketch by this name (#1950), instead of building, on the model picked in
   *  **Runs on** or the connection's one model (null: Talk's own). Omit to
   *  leave that mode out. */
  onSketch?: (prompt: string, name: string, model: string | null) => void;
  /** Icon actions on the desk's bar, before the CTA (`GENESIS_ICON_BUTTON_CLASS`):
   *  the host's own routes, such as opening a folder. */
  actions?: ReactNode;
}

/**
 * The prompt-first genesis block — describe what you want to build; a crew
 * scaffolds it. Shared by the Welcome screen (pre-project) and the New-project
 * wizard's "From a prompt" type. A BLANK name override never wins (an empty name
 * would make the backend git-init the container dir itself).
 *
 * The desk (#1341): three ways to begin sit above one card (a radiogroup: a
 * crew on its own, step by step, think it through). The card holds the
 * prompt and, along its foot, the facts, each opening a popover: what the
 * crew runs on, the most it may cost, where it runs. The budget and the
 * boundary stay readable on the bar, so a First build still starts only on a
 * promise that was on screen at the click (#1336).
 *
 * Setup in one screen (#1319): with nothing connected, the card shows the
 * connect panel in place of the facts (`ConnectRows`: what
 * `detect_connections` found, one click for a signed-in CLI, or a key).
 * Typed keys are saved by the block's one primary CTA, checked against the
 * provider first; the prompt is never lost on any path.
 */
export function GenesisPrompt({ loading = false, onSubmit, onSketch, actions = null }: Props) {
  const [prompt, setPrompt] = useState("");
  const [nameOverride, setNameOverride] = useState<string | null>(null);
  // A template (#1320) primes the block; it never navigates.
  const templateStatus = useProjectTemplateStore((s) => s.status);
  const templateCards = useProjectTemplateStore((s) => s.cards);
  const [templateId, setTemplateId] = useState<string | null>(null);
  const template = templateCards.find((c) => c.id === templateId && c.ready) ?? null;
  const gallery = templateStatus !== "failed";
  const promptRef = useRef<HTMLTextAreaElement>(null);
  // The selection a template's sentence asks for, applied once it is drawn.
  const pendingSelect = useRef<[number, number] | null>(null);
  const [chosenMode, setChosenMode] = useState<GenesisMode>("own");
  const [openFact, setOpenFact] = useState<FactId | null>(null);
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

  /** Choose a template, or clear it (null). Choosing writes its sentence in
   *  the prompt and selects the subject, so the user only replaces that;
   *  words already typed become the subject. Clearing takes the sentence
   *  away only while nothing of the user's is in it. */
  function chooseTemplate(id: string | null) {
    const next = templateCards.find((c) => c.id === id && c.ready) ?? null;
    const untouched = templateUntouched(template, prompt);
    setTemplateId(next?.id ?? null);
    if (!next) {
      if (template && untouched) setPrompt("");
      promptRef.current?.focus();
      return;
    }
    const words = untouched ? "" : template ? templateSubject(template, prompt) : prompt.trim();
    const { text, start } = templatePrefill(next, words);
    pendingSelect.current = [start, text.length];
    setPrompt(text);
  }

  // After a template's sentence is drawn: focus the prompt, select the subject.
  useLayoutEffect(() => {
    const range = pendingSelect.current;
    const el = promptRef.current;
    if (!range || !el) return;
    pendingSelect.current = null;
    el.focus();
    el.setSelectionRange(range[0], range[1]);
  }, [prompt, templateId]);

  // The prompt grows with its text, up to the card's limit, then scrolls.
  useLayoutEffect(() => {
    const el = promptRef.current;
    if (!el) return;
    el.style.height = "auto";
    if (el.scrollHeight > 0) el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [prompt]);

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
      pushToast({ level: "error", title: "Couldn't save the key", body: errorText(e) });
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
      pushToast({ level: "error", title: "Couldn't save the key", body: errorText(e) });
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
  // The way to begin in effect: the chosen one, or step by step when this
  // connection can't do it (a CLI sign-in never builds on its own, #1318).
  const mode: GenesisMode = !onSketch && chosenMode === "talk" ? "own" : effectiveMode(chosenMode, active, kind);
  // The promise the facts state: a First build's only in "on its own".
  const shownKind: PromiseKind | null = !active ? null : mode === "own" ? "first_build" : kind === "first_build" ? "gated" : kind;
  const parsedBudget = parseBudget(budget);
  const quota = quotaLine(usage);
  const budgetMissing = mode === "own" && kind === "first_build" && parsedBudget == null;
  const promiseHolds = !active || mode !== "own" || kind !== "first_build" || (!budgetMissing && !quota?.usedUp);

  // One primary CTA for the whole block. With a key typed but no brief yet it
  // saves the key ("Wake the crew"); otherwise it sets the crew on the brief.
  const wakeOnly = typed.length > 0 && !canGenesis;
  // Full brass ink only when the CTA can act with confidence: a brief plus a
  // connection or a typed key, or a key alone to save. With nothing connected
  // it stays clickable but receded, and points at the panel.
  const primed =
    !gitMissing &&
    (wakeOnly ||
      (mode === "talk"
        ? canSketch && (ready || typed.length > 0)
        : canGenesis && promiseHolds && (ready || typed.length > 0)));

  /** How the build starts. The CTA starts a First build only when the
   *  promise on screen at the click was one, its strip and budget shown,
   *  on the connection it was made for (the backend still has the last
   *  word, and falls back to the gated crew); anything else stages the
   *  gated crew, as **Step by step** always does. */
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
      template ? { id: template.id, subject: templateSubject(template, prompt) } : null,
      startFor(route, shown),
    );
  }

  /** The block's one action: save a typed key, talk it over, or set the
   *  crew going the way the mode in effect says. A First build is asked for
   *  only from "on its own", whose bar states its budget and its sandbox. */
  async function primary() {
    if (wakeOnly) {
      await saveKeys();
      return;
    }
    if (mode === "talk") {
      // A key typed in the panel is saved first; the next click talks.
      if (typed.length > 0) {
        await saveKeys();
        return;
      }
      await sketch();
      return;
    }
    await submit(mode === "own" ? "promise" : "gated");
  }

  async function sketch() {
    if (!canSketch || !onSketch) return;
    await ensureDetected();
    // A sketch is a git project too.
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
    onSketch(prompt.trim(), effectiveName, model ?? current.model);
  }

  /** The facts for the promise `k` (#1318, spec moment 4). The six-line
   *  consent is shown only for a build the first-build boundary covers. */
  function stripProps(k: PromiseKind): DeskFacts {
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
      estimate: estimateLine(est, promise.estimateFailed, local),
      rough: !local && est?.confidence === "rough" && range !== "unpriced",
      estimateTitle: est ? estimateBreakdownTitle(est) : undefined,
    };
    switch (k) {
      case "first_build":
        return {
          ...base,
          budget: field(true),
          runsIn: RUNS_IN_SANDBOX,
          disclosure: active ? consentLines(modelCallsGoTo(active, report), !!template) : null,
        };
      case "cli":
        return {
          ...base,
          budget: field(false),
          runsIn: RUNS_IN_WRITES,
          runsInNote: promise.gates != null ? approvalsLine(promise.gates) : null,
          disclosure: active ? cliLines(active.id, !!template) : null,
        };
      case "unpriced":
        return {
          ...base,
          budget: null,
          atMost: "no budget",
          runsIn: RUNS_STEP_BY_STEP,
          disclosure: null,
          note: UNPRICED_LINE,
        };
      case "gated":
        return {
          ...base,
          budget: field(false),
          runsIn: RUNS_IN_WRITES,
          runsInNote: promise.gates != null ? approvalsLine(promise.gates) : null,
          disclosure: null,
        };
    }
  }

  const cliName = active && isCli(active.id) ? CLI_LABEL[active.id] : null;
  const view = shownKind ? stripProps(shownKind) : null;
  const budgetField = view?.budget ?? null;
  const sliderValue = Math.min(BUDGET_SLIDER.max, Math.max(BUDGET_SLIDER.min, parsedBudget ?? BUDGET_SLIDER.min));
  const toggleFact = (id: FactId) => setOpenFact((o) => (o === id ? null : id));
  const closeFact = useCallback(() => setOpenFact(null), []);

  // The other connections one click can choose: keys Octopush already holds.
  const others = (report?.providers ?? [])
    .flatMap((row) => row.candidates)
    .filter((c) => c.state === "ready" && c.id !== active?.id && KEY_CONNECTION_IDS.includes(c.id));

  const modeOptions: ModeOption<GenesisMode>[] = GENESIS_MODES.filter((id) => id !== "talk" || !!onSketch).map((id) => ({
    id,
    label: MODE_LABEL[id],
    icon: MODE_ICON[id],
    off: modeOff(id, active, kind),
    title: id === "own" ? HINT_OWN : id === "gates" ? HINT_GATES : HINT_TALK,
    tour: id === "own" ? tourId("genesis-mode-own") : id === "gates" ? tourId("first-build-every-gate") : tourId("genesis-sketch"),
  }));

  // The helper line: what the mode in effect does, honest about this Mac.
  const hint =
    report && !active
      ? HINT_CONNECT
      : mode === "talk"
        ? HINT_TALK
        : mode === "gates"
          ? kind === "cli"
            ? HINT_CLI
            : kind === "unpriced"
              ? UNPRICED_LINE
              : HINT_GATES
          : template
            ? HINT_OWN_TEMPLATE
            : HINT_OWN;

  const ctaDisabled =
    mode === "talk"
      ? !(canSketch || wakeOnly) || loading || savingKey || gitMissing
      : !(canGenesis || wakeOnly) || loading || savingKey || gitMissing || (!wakeOnly && !promiseHolds);

  return (
    <div
      className="w-full"
      onKeyDown={(e) => {
        // ⌘↵ sets the block's one action going from anywhere inside it.
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.defaultPrevented) {
          e.preventDefault();
          void primary();
        }
      }}
    >
      <ModeChoice
        ariaLabel={MODES_LABEL}
        options={modeOptions}
        value={mode}
        onChange={(id) => {
          setChosenMode(id);
          setOpenFact(null);
          setSketchNote(false);
        }}
        disabled={loading}
        tour={tourId("genesis-modes")}
      />
      <div
        aria-live="polite"
        className="mb-3 mt-2 flex min-h-[22px] flex-wrap items-center justify-center gap-x-2 gap-y-1 text-center text-[12px] leading-[1.4] text-octo-sage"
      >
        <FadeSwap swapKey={hint}>
          <span title={hint === HINT_OWN ? FIRST_BUILD_ENDS_WITH_TITLE : undefined}>{hint}</span>
        </FadeSwap>
        {active && kind === "cli" && !changing && (
          <button type="button" onClick={() => setChanging(true)} className={GENESIS_ACTION_CLASS}>
            {ADD_AN_API_KEY}
          </button>
        )}
      </div>

      {/* The desk: one card holding the prompt and, along its foot, the facts. */}
      <section
        data-tour="genesis-desk"
        aria-label="The prompt and what it starts"
        className="rounded-[14px] border border-octo-hairline bg-octo-panel shadow-[var(--lift-soft)] transition-colors duration-[var(--dur-quick)] focus-within:border-octo-border-strong"
      >
        {gallery && (
          <Reveal open={!!template}>
            <div className="px-4 pt-3">
              {template && (
                <span
                  key={template.id}
                  data-tour="genesis-template-chip"
                  className="octo-pop-in inline-flex max-w-full items-center gap-2 rounded-md border border-octo-hairline px-2 py-0.5 font-mono text-[11px] text-octo-sage"
                >
                  <span className="truncate">{templateChip(template)}</span>
                  <button
                    type="button"
                    onClick={() => chooseTemplate(null)}
                    title="Clear the template"
                    aria-label="Clear the template"
                    className="inline-flex shrink-0 items-center rounded text-octo-mute transition-colors duration-[var(--dur-quick)] hover:text-octo-ivory focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass"
                  >
                    <X size={11} aria-hidden />
                  </button>
                </span>
              )}
            </div>
          </Reveal>
        )}
        <textarea
          ref={promptRef}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void primary();
            }
            if (e.key === "Escape" && template) {
              e.preventDefault();
              e.stopPropagation();
              chooseTemplate(null);
            }
          }}
          rows={2}
          disabled={loading}
          aria-label={mode === "talk" ? "What do you want to think through" : "What do you want to build"}
          placeholder={template && mode !== "talk" ? templatePlaceholder(template) : MODE_PLACEHOLDER[mode]}
          data-tour="genesis-prompt"
          className="block max-h-[240px] min-h-[84px] w-full resize-none rounded-t-[14px] bg-transparent px-4 pb-2 pt-3.5 font-serif text-[16px] leading-[1.5] text-octo-ivory outline-none placeholder:text-octo-mute disabled:opacity-60"
        />

        {/* Nothing connected: what was found on this Mac, in place of the
            facts. Connected, the same panel opens from Runs on. */}
        <Reveal open={panelOpen}>
          <div ref={panelRef} className="border-t border-octo-hairline px-4 pb-3 pt-3">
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
              <button type="button" onClick={() => setChanging(false)} className={`${GENESIS_ACTION_CLASS} mt-2`}>
                Keep {cliName ?? connectionName(active, report)}
              </button>
            )}
          </div>
        </Reveal>

        <div className="flex flex-wrap items-center gap-x-1 gap-y-1.5 border-t border-octo-hairline px-2.5 py-2">
          {active && (
            <div data-tour="first-build-promise" className="octo-fade-in flex min-w-0 flex-wrap items-center gap-x-1 gap-y-1">
              <Fact
                icon={Plug}
                label="Runs on"
                value={runsOnValue(active, report, model)}
                title="What the crew runs on"
                popLabel="Crew runs on"
                open={openFact === "runs-on"}
                onToggle={() => toggleFact("runs-on")}
                onClose={closeFact}
                tour={tourId("genesis-connection")}
              >
                <ConnectionChoices
                  options={[
                    { id: active.id, label: connectionOption(active.id, active, report), note: connectionAbility(active.unattendedCapable) },
                    ...others.map((c) => ({ id: c.id, label: connectionOption(c.id, active, report), note: connectionAbility(c.unattendedCapable) })),
                  ]}
                  onChoose={(id) => {
                    setOpenFact(null);
                    if (id !== active.id) void useConnectionStore.getState().choose(id);
                  }}
                />
                {keyConnection && models.length > 0 && (
                  <div className="mt-2.5 flex items-center gap-2">
                    <span className="octo-label">Model</span>
                    <div className="min-w-0 flex-1">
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
                  </div>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setOpenFact(null);
                    setChanging(true);
                  }}
                  title="Shows what was found on this Mac"
                  className={`${GENESIS_ACTION_CLASS} mt-2.5`}
                >
                  Connect another
                </button>
              </Fact>

              {view && mode !== "talk" && (
                <Fact
                  icon={CircleDollarSign}
                  label={CLAUSE_AT_MOST}
                  value={budgetField ? (parsedBudget != null ? `$${budgetText(parsedBudget)}` : budgetField.required ? "set a budget" : "no budget") : (view.atMost ?? "no budget")}
                  mono
                  invalid={!!budgetField?.invalid}
                  title={budgetField?.invalid ? NEEDS_BUDGET : "The most this build may cost"}
                  popLabel={CLAUSE_AT_MOST}
                  open={openFact === "at-most"}
                  onToggle={() => toggleFact("at-most")}
                  onClose={closeFact}
                  tour={tourId("genesis-budget")}
                >
                  {budgetField ? (
                    <>
                      <div className="flex items-center gap-2">
                        <span
                          className={`flex h-7 w-fit items-center gap-1 rounded-md border bg-octo-onyx px-2 transition-colors duration-[var(--dur-quick)] ${
                            budgetField.invalid ? "border-octo-rouge" : "border-octo-hairline focus-within:border-[var(--brass-dim)]"
                          }`}
                          title={budgetField.invalid ? NEEDS_BUDGET : undefined}
                        >
                          <span className="font-mono text-[11px] text-octo-mute" aria-hidden>
                            $
                          </span>
                          <input
                            type="text"
                            inputMode="decimal"
                            value={budgetField.text}
                            onChange={(e) => budgetField.onChange(e.target.value)}
                            aria-label="Budget for this build, in dollars"
                            aria-invalid={budgetField.invalid || undefined}
                            placeholder={budgetField.required ? undefined : "no budget"}
                            className="octo-tabular w-14 bg-transparent font-mono text-[12px] text-octo-ivory outline-none placeholder:font-sans placeholder:text-octo-mute"
                          />
                        </span>
                        <input
                          type="range"
                          min={BUDGET_SLIDER.min}
                          max={BUDGET_SLIDER.max}
                          step={BUDGET_SLIDER.step}
                          value={sliderValue}
                          onChange={(e) => budgetField.onChange(budgetText(Number(e.target.value)))}
                          aria-label="Budget"
                          className="min-w-0 flex-1 accent-octo-brass"
                        />
                      </div>
                      {view.estimate && (
                        <p className="octo-tabular m-0 mt-2 font-mono text-[11px] text-octo-sage" title={view.estimateTitle || undefined}>
                          {view.estimate}
                          {view.rough && (
                            <span className="text-octo-mute" title={ROUGH_TITLE}>
                              {" "}
                              · rough
                            </span>
                          )}
                        </p>
                      )}
                      <p className="m-0 mt-2 text-[12px] leading-[1.45] text-octo-sage">
                        {mode === "own" ? BUDGET_STOPS : BUDGET_CHECKED}
                      </p>
                    </>
                  ) : (
                    <p className="m-0 text-[12px] leading-[1.45] text-octo-sage">{view.note ?? UNPRICED_LINE}</p>
                  )}
                </Fact>
              )}

              {view && mode !== "talk" && (
                <Fact
                  icon={view.runsIn === RUNS_STEP_BY_STEP ? Footprints : Shield}
                  label={CLAUSE_RUNS_IN}
                  value={view.runsIn}
                  title={view.runsInNote ? `${view.runsIn} · ${view.runsInNote}` : "What it holds"}
                  popLabel={CLAUSE_RUNS_IN}
                  open={openFact === "runs-in"}
                  onToggle={() => toggleFact("runs-in")}
                  onClose={closeFact}
                  tour={tourId("genesis-runs-in")}
                  wide
                >
                  {view.disclosure || view.runsInNote ? (
                    <>
                      {view.runsInNote && <p className="octo-tabular m-0 mb-2 font-mono text-[11px] text-octo-sage">{view.runsInNote}</p>}
                      {view.disclosure && (
                        <ul data-tour="first-build-consent" className="m-0 flex list-none flex-col gap-1.5 p-0">
                          {view.disclosure.map((line) => (
                            <li key={line} className="text-[12px] leading-[1.45] text-octo-sage">
                              {line}
                            </li>
                          ))}
                        </ul>
                      )}
                    </>
                  ) : null}
                </Fact>
              )}
            </div>
          )}
          {/* The bar's other end: the host's icon actions, then the CTA.
              One group, so a narrow card wraps it whole, to the right. */}
          <div className="ml-auto flex items-center gap-1">
            {actions}
            {/* The block's one primary CTA, always in the ceremonial frame
                (brass-dim border, brass-ghost fill, serif) so it leads the desk
                in every state (#758). Only the ink changes: full brass once it
                can act with confidence, receded otherwise: sage for a brief
                with nothing connected (still clickable: it points at the
                panel), brass/50 when disabled. */}
            <button
              type="button"
              data-tour="genesis-begin"
              onClick={() => void primary()}
              disabled={ctaDisabled}
              title={
                gitMissing
                  ? "A project needs git"
                  : wakeOnly || mode === "talk"
                    ? undefined
                    : budgetMissing
                      ? NEEDS_BUDGET
                      : mode === "own" && quota?.usedUp
                        ? quota.text
                        : undefined
              }
              data-primed={primed ? "true" : undefined}
              className={`${GENESIS_CTA_CLASS} ${primed ? GENESIS_CTA_INK_PRIMED : GENESIS_CTA_INK_RECEDED}`}
            >
              {savingKey ? "Waking the crew…" : wakeOnly ? "Wake the crew" : MODE_CTA[mode]}
              <kbd aria-hidden className="ml-2 hidden font-mono text-[10px] text-octo-mute min-[480px]:inline">
                ⌘↵
              </kbd>
            </button>
          </div>
        </div>
      </section>

      {/* Under the desk: the project's name and what the user must know now. */}
      <div className="mt-2 flex flex-col gap-1.5 px-1">
        {(mode === "talk" ? canSketch : canGenesis) && (
          <label
            data-tour="genesis-project-name"
            className="octo-fade-in flex min-w-0 items-center gap-1.5"
            title="The project's folder name"
          >
            <FolderGit2 size={12} aria-hidden className="shrink-0 text-octo-mute" />
            <span className="octo-label">project</span>
            <input
              value={effectiveName}
              onChange={(e) => setNameOverride(e.target.value)}
              aria-label="Project name"
              className="min-w-0 flex-1 bg-transparent font-mono text-[11px] text-octo-sage outline-none transition-colors focus:text-octo-ivory"
            />
          </label>
        )}
        {budgetField?.under && mode !== "talk" && (
          <p className="octo-fade-in m-0 text-[11px] text-octo-warning" role="status">
            {UNDER_ESTIMATE}
          </p>
        )}
        {notice && active && <p className="octo-fade-in m-0 text-[11px] text-octo-sage">{notice}</p>}
        {active && quota && mode !== "talk" && (
          <p className="m-0 flex items-center gap-1.5 font-mono text-[11px] text-octo-mute">
            <Ticket size={12} aria-hidden className="shrink-0" />
            {quota.usedUp ? (
              <button
                type="button"
                onClick={() =>
                  usage?.limit != null &&
                  useUpgradeStore.getState().show({ feature: "direct.unlimited", used: usage.used, limit: usage.limit })
                }
                title="See the plans"
                className={GENESIS_ACTION_CLASS}
              >
                {quota.text}
              </button>
            ) : (
              <span className="octo-tabular" data-tour="first-build-quota">
                {quota.text}
              </span>
            )}
          </p>
        )}
        {gitMissing && (
          <p className="octo-fade-in m-0 flex flex-wrap items-center gap-1.5 text-[12px] text-octo-sage" role="status">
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
            <button type="button" onClick={() => void useConnectionStore.getState().detect()} className={GENESIS_ACTION_CLASS}>
              Check again
            </button>
          </p>
        )}
        {sketchNote && cliName && (
          <p className="octo-fade-in m-0 text-[12px] text-octo-sage" role="status">
            Talking it through needs an API key or a local model. Building works with {cliName}.
          </p>
        )}
      </div>

      {/* Start from a template (#1320): one row of tickets under the desk. */}
      {gallery && (
        <TemplateTickets status={templateStatus} cards={templateCards} chosen={template?.id ?? null} onChoose={chooseTemplate} disabled={loading} />
      )}
    </div>
  );
}

/**
 * The connections in the **Runs on** popover, the chosen one first. A
 * radiogroup with one tab stop (the chosen one, or the last focused): the
 * arrow keys move between them and wrap, and Space, Enter or a click
 * chooses. The arrows only move, as on the template tickets: choosing a
 * connection re-detects and closes the popover, so it never happens on a
 * keypress that is only looking.
 */
function ConnectionChoices({
  options,
  onChoose,
}: {
  options: { id: ConnectionId; label: string; note: string }[];
  onChoose: (id: ConnectionId) => void;
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const [stop, setStop] = useState(0);
  const at = stop < options.length ? stop : 0;
  return (
    <div
      role="radiogroup"
      aria-label="Connection"
      className="flex flex-col gap-1"
      onKeyDown={(e) => {
        const step = e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : e.key === "ArrowUp" || e.key === "ArrowLeft" ? -1 : 0;
        if (!step || options.length < 2) return;
        e.preventDefault();
        const from = refs.current.findIndex((el) => el === document.activeElement);
        const next = ((from < 0 ? at : from) + step + options.length) % options.length;
        setStop(next);
        refs.current[next]?.focus();
      }}
    >
      {options.map((o, i) => (
        <ConnectionOption
          key={o.id}
          ref={(el) => {
            refs.current[i] = el;
          }}
          checked={i === 0}
          tabIndex={i === at ? 0 : -1}
          onFocus={() => setStop(i)}
          label={o.label}
          note={o.note}
          onChoose={() => onChoose(o.id)}
        />
      ))}
    </div>
  );
}

/** One connection in the **Runs on** popover: its name, what it can do, and
 *  a check on the chosen one. */
function ConnectionOption({
  checked,
  label,
  note,
  onChoose,
  tabIndex,
  onFocus,
  ref,
}: {
  checked: boolean;
  label: string;
  note: string;
  onChoose: () => void;
  tabIndex: number;
  onFocus: () => void;
  ref: (el: HTMLButtonElement | null) => void;
}) {
  return (
    <button
      ref={ref}
      type="button"
      role="radio"
      aria-checked={checked}
      tabIndex={tabIndex}
      onFocus={onFocus}
      onClick={onChoose}
      className={`flex w-full items-start gap-2 rounded-md border px-2.5 py-2 text-left transition-colors duration-[var(--dur-quick)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass ${
        checked ? "border-[color:var(--brass-dim)]" : "border-transparent hover:border-octo-hairline hover:bg-octo-panel-2"
      }`}
    >
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="font-serif text-[14px] leading-[1.3] text-octo-ivory">{label}</span>
        <span className="text-[12px] leading-[1.4] text-octo-sage">{note}</span>
      </span>
      {checked && <Check size={13} aria-hidden className="mt-0.5 shrink-0 text-octo-brass" />}
    </button>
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

export { GENESIS_ACTION_CLASS, GENESIS_CHIP_CLASS, GENESIS_ICON_BUTTON_CLASS } from "./genesisStyles";
