import { tourId } from "../../lib/tour/ids";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useCallback } from "react";
import { clsx } from "clsx";
import { useChatStore } from "../../stores/chatStore";
import { useBudgetsStore, BUDGET_CAP_MSG } from "../../stores/budgetsStore";
import { useWorkspaceStore, findWorkspaceProjectId } from "../../stores/workspaceStore";
import { blockingCap, type CapStanding } from "../../lib/budgetCaps";
import { useProvidersStore } from "../../stores/providersStore";
import { estimateNextTurnTokens, estimatePerMessageCost } from "../../lib/cost";
import { ipc } from "../../lib/ipc";
import type { ModelInfo, SkillMeta, SkippedDefinition } from "../../lib/types";
import { findActiveMention, applyMention } from "../../lib/mentions";
import {
  blockTokens,
  capRefs,
  chatRefs,
  contextMentionItems,
  dirsOf,
  extractContextRefs,
  groupMentionRows,
  quoteToken,
  removeContextToken,
  sessionRefs,
  type ContextCatalog,
} from "../../lib/talkContext";
import { findSymbolRows, isSymbolQuery, type SymbolRow } from "../../lib/talkSymbols";
import {
  resolveContextBlocks,
  scanContextBlocks,
  withContext,
  type ResolvedBlock,
} from "../../lib/talkContextResolve";
import type { SecretRefusal } from "../../lib/secretGuard";
import { useTerminalsStore } from "../../stores/terminalsStore";
import { ContextChips } from "./ContextChips";
import { ModelPicker } from "../ModelPicker";
import { EffortSelector } from "./EffortSelector";
import { PermissionModeControl } from "./PermissionModeControl";
import { usePermissionModeStore } from "../../stores/permissionModeStore";
import { isModeChord } from "../../lib/permissionModes";
import { isModalOpen } from "../ModalShell";
import { MentionPopover, type MentionRowLabel } from "./MentionPopover";
import { SlashMenu, matchingSkipped } from "./SlashMenu";
import { ComposerEstimate } from "./ComposerEstimate";
import { CommandHistoryPopover } from "./CommandHistoryPopover";
import { AttachmentTray } from "./AttachmentTray";
import { fileToAttachment } from "../../lib/attachments";
import { isShellEscape, parseShellCommand } from "../../lib/shellCommand";
import { applySkillMention, findActiveSkillMention } from "../../lib/skillMentions";
import { SkillHighlights } from "./SkillHighlights";
import { FadeSwap } from "../primitives/FadeSwap";
import { SecretGuardDialog } from "../SecretGuardDialog";
import { Reveal } from "../primitives/Reveal";
import { BudgetCapLine } from "./BudgetCapLine";
import { Bot, CircleHelp, Maximize2, Paperclip, Plug, Square, TerminalSquare, WifiOff, X } from "lucide-react";
import { draftCarriesBrief, useHandoffStore, type HeldHandoff } from "../../stores/handoffStore";
import { handoffProvenance } from "../../lib/handoffs";
import { Button, IconAction } from "../controls/Button";
import { LIFTED_GROUND } from "../../lib/menuStyles";
import { usePopoverFit } from "../genesis/Fact";
import { useOnline } from "../../hooks/useOnline";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import {
  COMPOSER_MIN_PX,
  clampManual,
  isExpandChord,
  manualMax,
  resizeStep,
  roomHeight,
  sharePercent,
  sheetSize,
} from "../../lib/composerRoom";
import { composerWindowKey, useComposerPrefs } from "../../stores/composerPrefsStore";
import { useCanvasBox } from "../../hooks/useCanvasBox";
import { DraftSheet, type DraftCaret } from "./DraftSheet";
import { scrollCaretIntoView } from "../../lib/caretScroll";
import { useConnectionStore } from "../../stores/connectionStore";
import { connectHint } from "../../lib/talkModel";
import { conversationModel, settleTalkModel } from "../../lib/talkStart";

interface Props {
  workspaceId: string;
  workspacePath: string;
  /** Open Settings › Budgets (the budget line's "Raise the cap"). */
  onOpenBudgets?: () => void;
  /** Open Settings › Models (the connect line's "Connect a provider"). */
  onOpenModels?: () => void;
}

const NO_SYMBOLS: SymbolRow[] = [];

/**
 * The TALK composer — a single bounded box with the textarea and a quiet
 * control bar (model · cost · send) along its base. Extracted from ChatView
 * (P1) so later phases (attachments, @file, slash, stop) plug into one place.
 *
 * Behavior is preserved verbatim from the prior inline implementation:
 * autosizing textarea, Enter-to-send, ⌘K focus, arrow-key prompt history,
 * budget-cap gating. The covering tests live in ChatView.test.tsx.
 *
 * The draft's room (#1714): it grows with its text up to a share of the
 * canvas and scrolls after that; its top edge takes a height of the
 * person's choosing; ⌘⌥E (or the bar's Maximize2) opens it in a sheet to
 * read and edit; a seeded brief opens readable, at its start. Tests in
 * Composer.room.test.tsx.
 */
export function Composer({ workspaceId, workspacePath, onOpenBudgets, onOpenModels }: Props) {
  const streaming = useChatStore((s) => s.getStreaming(workspaceId));
  const error = useChatStore((s) => s.getError(workspaceId));
  const messages = useChatStore((s) => s.getMessages(workspaceId));
  const model = useChatStore((s) => s.model);
  const setModel = useChatStore((s) => s.setModel);
  const noTalkModel = useChatStore((s) => s.noTalkModel);
  const connections = useConnectionStore((s) => s.report);
  const send = useChatStore((s) => s.send);
  const runShell = useChatStore((s) => s.runShell);
  const shellSecret = useChatStore((s) => s.shellSecretByWs[workspaceId] ?? null);
  const resolveShellSecret = useChatStore((s) => s.resolveShellSecret);
  const shellCwd = useChatStore((s) => s.getShellCwd(workspaceId));
  const shellCwdAbs = useChatStore((s) => s.getShellCwdAbs(workspaceId));
  const shellHistory = useChatStore((s) => s.getShellHistory(workspaceId));
  const loadShellHistory = useChatStore((s) => s.loadShellHistory);
  const stop = useChatStore((s) => s.stop);
  const setSkillNames = useChatStore((s) => s.setSkillNames);
  const attachments = useChatStore((s) => s.getAttachments(workspaceId));
  const addAttachment = useChatStore((s) => s.addAttachment);
  const removeAttachment = useChatStore((s) => s.removeAttachment);
  const overrideActive = useBudgetsStore((s) => s.overrideActive);
  const enableOverride = useBudgetsStore((s) => s.enableOverride);
  const budgets = useBudgetsStore((s) => s.budgets);
  const spend = useBudgetsStore((s) => s.spend);
  const recordedCap = useChatStore((s) => s.budgetCapByWs[workspaceId] ?? null);
  const projectId = useWorkspaceStore((s) => findWorkspaceProjectId(s, workspaceId));
  const threadId = useChatStore((s) => s.getActiveThread(workspaceId));
  const cycleMode = usePermissionModeStore((s) => s.cycle);

  // Talk's model is one the person can run (#2042): settled when the shown
  // conversation (or the model it last ran on) changes; when only the
  // connections or the catalog change, the chip keeps a model that still runs.
  const modelCatalog = useProvidersStore((s) => s.providers);
  const conversationKey = `${workspaceId}:${threadId ?? ""}:${conversationModel(messages) ?? ""}`;
  const settledKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const keep = settledKeyRef.current === conversationKey;
    settledKeyRef.current = conversationKey;
    void settleTalkModel(workspaceId, keep);
  }, [workspaceId, conversationKey, connections, modelCatalog]);

  const [input, setInputState] = useState("");
  // The draft holds a brief an outside agent handed over (#1686): one line
  // above the card says so (dismissing it only hides it). The stored brief
  // stays until Talk accepts the draft holding it, or the draft is emptied;
  // leaving the workspace unsent gives the draft back to its own workspace.
  // The ref mirrors it for the effects.
  const [heldHandoff, setHeldHandoffState] = useState<HeldHandoff | null>(null);
  const [handoffNoteHidden, setHandoffNoteHidden] = useState(false);
  // Send was pressed on a `$` / `/run` draft while it holds a hand-off: the
  // note says why nothing ran, until the draft changes.
  const [handoffShellRefused, setHandoffShellRefused] = useState(false);
  const heldHandoffRef = useRef<HeldHandoff | null>(null);
  function setHeldHandoff(held: HeldHandoff | null) {
    heldHandoffRef.current = held;
    setHeldHandoffState(held);
    setHandoffNoteHidden(false);
    setHandoffShellRefused(false);
  }
  // Ref mirrors input so key handlers always read the latest value without a
  // stale closure (the arrow-history logic depends on this).
  const inputRef = useRef("");
  function setInput(val: string) {
    inputRef.current = val;
    setInputState(val);
  }

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // The highlight backdrop behind the textarea (scroll-synced).
  const highlightRef = useRef<HTMLDivElement>(null);

  // ── The draft's room (#1714) ────────────────────────────────────────
  // The draft fits its text up to a share of the canvas (what is left of it
  // after the composer's own chrome), or keeps the
  // height chosen on the card's top edge (per window, persisted); a seeded
  // brief opens readable. The layout effect below sets the height after
  // every change of text, chosen height, brief or canvas.
  const rootRef = useRef<HTMLDivElement>(null);
  const canvas = useCanvasBox(rootRef);
  const windowKey = useMemo(composerWindowKey, []);
  const storedHeight = useComposerPrefs((s) => s.heightByWindow[windowKey] ?? null);
  const setStoredHeight = useComposerPrefs((s) => s.setHeight);
  // While a drag is under way its height shows; it is stored on release.
  const [dragHeight, setDragHeightState] = useState<number | null>(null);
  const dragHeightRef = useRef<number | null>(null);
  const dragFromRef = useRef<{ y: number; h: number } | null>(null);
  function setDragHeight(px: number | null) {
    dragHeightRef.current = px;
    setDragHeightState(px);
  }
  const manualHeight = dragHeight ?? storedHeight;
  // A seeded brief open to be read: the draft is at least as tall as
  // fitting it makes it, until it is sent, emptied or resized.
  const [briefOpen, setBriefOpenState] = useState(false);
  const briefOpenRef = useRef(false);
  function setBriefOpen(open: boolean) {
    briefOpenRef.current = open;
    setBriefOpenState(open);
  }
  // The next height change glides (a send, a brief, a keyboard step, a
  // reset); typing and dragging never do.
  const glideNextRef = useRef(false);
  // The draft's height now: the handle's value.
  const [roomPx, setRoomPx] = useState(COMPOSER_MIN_PX);
  // A seeded brief's start, where the caret goes once it is shown.
  const briefStartRef = useRef<number | null>(null);
  const [briefTick, setBriefTick] = useState(0);
  // The draft expanded in its sheet, opened with this caret (null: closed).
  const [expandedAt, setExpandedAt] = useState<DraftCaret | null>(null);
  const returnCaretRef = useRef<DraftCaret | null>(null);
  // A brief seeded while the sheet is open: its caret goes there (#1717).
  const [sheetCaret, setSheetCaret] = useState<{ pos: number; seq: number } | null>(null);
  // The composer's own chrome (the lines above the card, the attachments,
  // the chips, the bar, its padding): everything but the draft. The draft's
  // shares are of the canvas left after it, so the bar stays in view (#1717).
  const [chromePx, setChromePx] = useState(0);
  const roomH = Math.max(COMPOSER_MIN_PX, canvas.h - chromePx);
  // Prompt history — refs so handleKeyDown sees current values without
  // re-creating the handler each render.
  const historyRef = useRef<string[]>([]);
  const historyIdxRef = useRef<number>(-1); // -1 = not navigating

  // ── @file mentions ──────────────────────────────────────────────────
  // Worktree file catalog (loaded once per workspace) + the active mention
  // popover state. The context catalog below turns it into what `@` can name.
  const [files, setFiles] = useState<string[]>([]);
  const [mention, setMention] = useState<{ query: string; start: number; caret: number } | null>(null);
  const [mentionItems, setMentionItems] = useState<string[]>([]);
  const [mentionIndex, setMentionIndex] = useState(0);

  // ── /skill mentions ─────────────────────────────────────────────────
  // A skill is invoked per message: `/name` anywhere in the text (several
  // allowed), inserted from the menu or typed by hand, highlighted inline
  // while drafting, and resolved by the backend when the turn runs. Nothing
  // is pinned to the conversation — the next message starts clean.
  const [skills, setSkills] = useState<SkillMeta[]>([]);
  // Skill files the backend left unread, named under the menu's skills.
  const [skippedSkills, setSkippedSkills] = useState<SkippedDefinition[]>([]);
  const skillNames = useMemo(() => skills.map((s) => s.name), [skills]);
  const [slash, setSlash] = useState<{ query: string; start: number; caret: number } | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const slashOpen = slash !== null;
  // The menu's rows follow the catalog live: a reload that lands while the
  // menu is open fills it, and the highlight, the chips and the backend all
  // read the same list.
  const slashItems = useMemo(() => {
    if (!slash) return [];
    const q = slash.query.toLowerCase();
    return q ? skills.filter((s) => s.name.toLowerCase().includes(q)) : skills;
  }, [slash, skills]);
  const slashSkipped = useMemo(
    () => (slash ? matchingSkipped(skippedSkills, slash.query) : []),
    [slash, skippedSkills],
  );
  // The backend rescans the worktree on every turn, so the composer's list
  // is refreshed whenever the menu opens (and once per workspace) — the
  // highlight is the user's only signal of what will be invoked.
  const skillsReqRef = useRef(0);
  const reloadSkills = useCallback(() => {
    const req = ++skillsReqRef.current;
    ipc
      .listSkills(workspacePath)
      .then((s) => {
        if (req !== skillsReqRef.current) return;
        setSkills(s);
        // The thread's sent messages read their `/name` tokens as chips too.
        setSkillNames(workspaceId, s.map((k) => k.name));
      })
      .catch(() => {});
    ipc
      .listSkippedSkills(workspacePath)
      .then((s) => {
        if (req === skillsReqRef.current) setSkippedSkills(s);
      })
      .catch(() => {});
  }, [workspacePath, workspaceId, setSkillNames]);
  useEffect(() => {
    reloadSkills();
    return () => {
      skillsReqRef.current++;
    };
  }, [reloadSkills]);

  function closeSlash() {
    setSlash(null);
    setSlashIndex(0);
  }

  /** The `/query` left of the caret opens the skill menu (filtered by the
   *  query) — at line start or after whitespace, anywhere in the message. A
   *  `$`-direct command line never does, and a query that matches no skill
   *  closes it (a `/etc` mid-sentence is prose, not a request). */
  function refreshSlash(value: string, caret: number) {
    if (/^\s*\$(\s|$)/.test(value)) {
      closeSlash();
      return;
    }
    const m = findActiveSkillMention(value, caret);
    if (!m) {
      closeSlash();
      return;
    }
    const q = m.query.toLowerCase();
    // A query that names only a skipped skill file keeps the menu open, so
    // its "skipped" row says why there is no such skill.
    if (q && !skills.some((s) => s.name.toLowerCase().includes(q)) && matchingSkipped(skippedSkills, q).length === 0) {
      closeSlash();
      return;
    }
    closeMention();
    closeCmdHist();
    if (!slash) reloadSkills();
    setSlash({ ...m, caret });
    setSlashIndex(0);
  }

  /** Insert `/name ` in place of the typed `/query`, caret after it. */
  function selectSkill(skill: SkillMeta) {
    if (!slash) return;
    const { text, caret } = applySkillMention(inputRef.current, slash.start, slash.caret, skill.name);
    pendingCaretRef.current = caret;
    setInput(text);
    closeSlash();
  }

  // ── `$` command-recall palette ───────────────────────────────────────
  const [cmdHistOpen, setCmdHistOpen] = useState(false);
  const [cmdHistItems, setCmdHistItems] = useState<string[]>([]);
  const [cmdHistIndex, setCmdHistIndex] = useState(0);
  useEffect(() => {
    void loadShellHistory(workspaceId);
  }, [workspaceId, loadShellHistory]);

  function closeCmdHist() {
    setCmdHistOpen(false);
    setCmdHistItems([]);
    setCmdHistIndex(0);
  }

  /** In command mode, surface recent commands filtered by the partial command
   *  typed so far. Matches a bare `$` or `$ <partial>` only (a space after `$`),
   *  mirroring parseShellCommand — so a normal chat message that merely starts
   *  with `$` (e.g. `$HOME not set?`) doesn't hijack the composer. */
  function refreshCmdHist(value: string) {
    const m = /^\$(?:\s+(.*))?$/s.exec(value);
    if (!m || (m[1] ?? "").includes("\n")) {
      closeCmdHist();
      return;
    }
    const q = (m[1] ?? "").trim().toLowerCase();
    const items = (q ? shellHistory.filter((c) => c.toLowerCase().includes(q)) : shellHistory)
      // Don't offer the exact thing already typed.
      .filter((c) => c.toLowerCase() !== q)
      .slice(0, 8);
    if (items.length === 0) {
      closeCmdHist();
      return;
    }
    closeMention();
    closeSlash();
    setCmdHistOpen(true);
    setCmdHistItems(items);
    setCmdHistIndex(0);
  }

  function selectCommand(command: string) {
    const next = `$ ${command}`;
    setInput(next);
    closeCmdHist();
    pendingCaretRef.current = next.length;
    textareaRef.current?.focus();
  }
  // Caret to apply after a mention insertion re-renders the textarea.
  const pendingCaretRef = useRef<number | null>(null);
  // Tracks the onBlur dismiss timer so it can be cleared on unmount.
  const blurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
  }, []);
  // True while @file mentions are being read+expanded on send — blocks a second
  // send during that async window (streaming only flips once send() runs).
  const expandingRef = useRef(false);
  const [expanding, setExpanding] = useState(false);
  // Mirrors historyIdxRef >= 0 for the UI — shows a "History" hint while the
  // user is navigating ↑/↓ through past prompts.
  const [historyActive, setHistoryActive] = useState(false);
  // Toggles the `?` keyboard/mode reference popover above the bar.
  const [helpOpen, setHelpOpen] = useState(false);
  const helpRef = useRef<HTMLDivElement>(null);
  const online = useOnline();

  useEffect(() => {
    let cancelled = false;
    ipc
      .listWorkspaceFiles(workspacePath)
      .then((paths) => {
        if (!cancelled) setFiles(paths);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [workspacePath]);

  // ── Context mentions (#962) ─────────────────────────────────────────
  // What an `@` token may name: a file (or its line range), a folder, a Run
  // session of this workspace, or the diff. Sessions are keyed by id+label
  // so a busy flag flipping doesn't rebuild the catalog.
  const terminals = useTerminalsStore((s) => s.getTerminals(workspaceId));
  const sessionsKey = terminals.map((t) => `${t.id}\u0000${t.label}`).join("\u0001");
  const sessions = useMemo(
    () => sessionRefs(terminals),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sessionsKey],
  );
  // The workspace's other conversations `@chat:` can name (#1162): this
  // workspace's only, never the one the message goes to.
  const threads = useChatStore((s) => s.getThreads(workspaceId));
  const activeThread = useChatStore((s) => s.getActiveThread(workspaceId));
  const chats = useMemo(() => chatRefs(threads, activeThread), [threads, activeThread]);
  const catalog: ContextCatalog = useMemo(
    () => ({ files: new Set(files), dirs: dirsOf(files), sessions, chats }),
    [files, sessions, chats],
  );
  // A message attaches at most MAX_MENTIONS blocks; the rest stay prose and
  // the chips say so (#1046).
  const { kept: contextRefs, over: contextOver } = useMemo(
    () => capRefs(extractContextRefs(input, catalog)),
    [input, catalog],
  );
  // Each chip's token estimate, from its block as resolved now. Send
  // resolves again, so a session or diff that moved on is sent fresh. An
  // estimate goes when its token leaves the draft (and on send), so adding
  // the token back estimates it again. A token is resolved once while its
  // estimate is in flight — typing on doesn't throw the read away and start
  // another diff or folder stat (#1046); `estimateGenRef` drops answers that
  // land after a send or a workspace switch.
  const [tokensByToken, setTokensByToken] = useState<Record<string, number>>({});
  /** Why a resolved block can't be included (a named pipe, #1190), by token. */
  const [missingByToken, setMissingByToken] = useState<Record<string, string>>({});
  const inFlightRef = useRef(new Set<string>());
  const liveTokensRef = useRef(new Set<string>());
  const estimateGenRef = useRef(0);
  useEffect(() => {
    const live = new Set(contextRefs.map((r) => r.token));
    liveTokensRef.current = live;
    setTokensByToken((prev) => {
      const keys = Object.keys(prev);
      if (keys.every((k) => live.has(k))) return prev;
      return Object.fromEntries(keys.filter((k) => live.has(k)).map((k) => [k, prev[k]]));
    });
  }, [contextRefs]);
  useEffect(() => {
    const missing = contextRefs.filter((r) => tokensByToken[r.token] == null && !inFlightRef.current.has(r.token));
    if (missing.length === 0) return;
    const t = setTimeout(() => {
      const gen = estimateGenRef.current;
      for (const r of missing) inFlightRef.current.add(r.token);
      void resolveContextBlocks(missing, workspacePath, files, workspaceId).then((blocks) => {
        if (gen !== estimateGenRef.current) return;
        for (const r of missing) inFlightRef.current.delete(r.token);
        const live = blocks.filter((b) => liveTokensRef.current.has(b.ref.token));
        if (live.length === 0) return;
        setTokensByToken((prev) => ({
          ...prev,
          ...Object.fromEntries(live.map((b) => [b.ref.token, blockTokens(b.text)])),
        }));
        setMissingByToken((prev) => {
          const next = { ...prev };
          for (const b of live) {
            if (b.missing) next[b.ref.token] = b.missing;
            else delete next[b.ref.token];
          }
          return next;
        });
      });
    }, 250);
    return () => clearTimeout(t);
  }, [contextRefs, tokensByToken, workspacePath, workspaceId, files]);
  /** Forget every estimate, and any still in flight (send, workspace switch). */
  function resetEstimates() {
    estimateGenRef.current++;
    inFlightRef.current = new Set();
    setTokensByToken({});
    setMissingByToken({});
  }

  // A message whose blocks the secret guard flagged waits here for the
  // confirm (#1046): "Leave it out" sends it without those blocks; Escape
  // sends nothing and gives the draft back.
  const [contextGuard, setContextGuard] = useState<{
    refusal: SecretRefusal;
    flagged: Set<number>;
    /** The flagged blocks whose scan couldn't run. */
    unchecked: Set<number>;
    blocks: ResolvedBlock[];
    outgoing: string;
    /** What was typed, put back in the composer if the send is cancelled. */
    draft: string;
    workspaceId: string;
    workspacePath: string;
    /** The hand-off the draft holds (#1686), held again if it is cancelled. */
    handoff: HeldHandoff | null;
  } | null>(null);
  const contextGuardRef = useRef(contextGuard);
  contextGuardRef.current = contextGuard;
  const workspaceIdRef = useRef(workspaceId);
  workspaceIdRef.current = workspaceId;
  const contextTokens = contextRefs.reduce((n, r) => n + (tokensByToken[r.token] ?? 0), 0);

  function removeContext(token: string) {
    setInput(removeContextToken(inputRef.current, token));
    textareaRef.current?.focus();
  }

  // `@` followed by an identifier also offers its definitions (#1162),
  // searched once the query rests; each inserts its `@path#Lx-y`.
  const [symbols, setSymbols] = useState<{ query: string; rows: SymbolRow[] } | null>(null);
  const symbolQuery = mention && isSymbolQuery(mention.query) ? mention.query : null;
  useEffect(() => {
    if (!symbolQuery) return;
    let cancelled = false;
    const t = setTimeout(() => {
      findSymbolRows(workspacePath, symbolQuery, catalog.files)
        .then((rows) => {
          if (!cancelled) setSymbols({ query: symbolQuery, rows });
        })
        .catch(() => {});
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [symbolQuery, workspacePath, catalog.files]);
  const symbolRows = symbols && symbols.query === symbolQuery ? symbols.rows : NO_SYMBOLS;
  // The popover's rows in the order shown and keyed through: context, then
  // conversations, then definitions.
  const mentionRows = useMemo(
    () => groupMentionRows(mentionItems, symbolRows.map((r) => r.token)),
    [mentionItems, symbolRows],
  );
  const mentionTokens = useMemo(() => mentionRows.map((r) => r.token), [mentionRows]);
  const mentionLabels = useMemo(() => {
    const out: Record<string, MentionRowLabel> = {};
    for (const c of chats) out[`chat:${c.slug}`] = { name: c.title, detail: `chat:${c.slug}` };
    for (const r of symbolRows) {
      out[r.token] = { name: r.name, detail: `${r.file}:${r.start === r.end ? r.start : `${r.start}–${r.end}`}` };
    }
    return out;
  }, [chats, symbolRows]);

  function closeMention() {
    setMention(null);
    setMentionItems([]);
    setMentionIndex(0);
  }

  /** Recompute the active mention from the textarea's current value + caret. */
  function refreshMention(value: string, caret: number) {
    const m = findActiveMention(value, caret);
    // A `#L10-40` being typed after a path is a range, not a new search.
    if (!m || m.query.includes("#")) {
      closeMention();
      return;
    }
    const items = contextMentionItems(m.query, files, catalog.dirs, catalog.sessions, catalog.chats);
    closeSlash();
    closeCmdHist();
    setMention({ ...m, caret });
    setMentionItems(items);
    setMentionIndex(0);
  }

  function selectMention(path: string) {
    if (!mention) return;
    const { text, caret } = applyMention(inputRef.current, mention.start, mention.caret, quoteToken(path));
    pendingCaretRef.current = caret;
    setInput(text);
    closeMention();
  }

  // After a mention insertion, restore focus + caret to the textarea.
  useEffect(() => {
    if (pendingCaretRef.current == null) return;
    const ta = textareaRef.current;
    const pos = pendingCaretRef.current;
    pendingCaretRef.current = null;
    if (ta) {
      ta.focus();
      ta.setSelectionRange(pos, pos);
    }
  }, [input]);

  // The draft's height (#1714): measured at `auto`, then set, before paint.
  // A discrete change glides from the height shown (`.octo-glide-height`);
  // the reading position is kept.
  useLayoutEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    const glide = glideNextRef.current;
    glideNextRef.current = false;
    const before = ta.offsetHeight;
    const top = ta.scrollTop;
    // The chrome, measured with the draft at the height shown.
    const chrome = measureChrome(ta);
    if (chrome !== chromePx) setChromePx(chrome);
    ta.classList.remove("octo-glide-height");
    // A chosen height doesn't follow the text (unless a brief is open), so
    // the text is measured only when it counts.
    let content = 0;
    if (manualHeight === null || briefOpen) {
      ta.style.height = "auto";
      content = ta.scrollHeight;
    }
    const canvasH = Math.max(COMPOSER_MIN_PX, canvas.h - chrome);
    const target = roomHeight({ content, manual: manualHeight, canvasH, brief: briefOpen });
    if (glide && before > 0 && before !== target) {
      ta.style.height = `${before}px`;
      void ta.offsetHeight; // the glide starts from the height shown
      ta.classList.add("octo-glide-height");
    }
    ta.style.height = `${target}px`;
    ta.scrollTop = top;
    syncHighlight(ta);
    setRoomPx(target);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [input, manualHeight, canvas.h, briefOpen, chromePx]);

  /** Everything the composer shows but the draft: its height less the
   *  draft's. */
  function measureChrome(ta: HTMLTextAreaElement): number {
    const root = rootRef.current;
    return root ? Math.max(0, Math.round(root.offsetHeight - ta.offsetHeight)) : 0;
  }
  // The chrome changes without the draft (a line revealed above the card,
  // an image attached, a chip, the bar wrapping): read it again then.
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const ta = textareaRef.current;
      if (ta) setChromePx(measureChrome(ta));
    });
    observer.observe(root);
    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A seeded brief is read from its start: the caret there, the draft
  // scrolled to its top (#1714).
  useEffect(() => {
    const start = briefStartRef.current;
    if (start === null) return;
    briefStartRef.current = null;
    // Seeded while the draft is expanded: it is read there, and the focus
    // stays in the sheet, never behind its scrim (#1717).
    if (expandedAt !== null) {
      setSheetCaret((r) => ({ pos: start, seq: (r?.seq ?? 0) + 1 }));
      return;
    }
    const ta = textareaRef.current;
    if (!ta) return;
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(start, start);
    scrollCaretIntoView(ta, start);
    syncHighlight(ta);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [briefTick]);

  /** A chosen height (null: fit the draft again). It ends a brief's
   *  reading room: the person chose. */
  function chooseHeight(px: number | null, glide: boolean) {
    if (px === storedHeight && !briefOpenRef.current) return;
    glideNextRef.current = glide;
    setBriefOpen(false);
    setStoredHeight(windowKey, px);
  }

  /** ⌘⌥E or the bar's Maximize2: the draft in its sheet, the caret where
   *  it is. */
  function expandDraft() {
    const ta = textareaRef.current;
    const len = inputRef.current.length;
    closeMention();
    closeSlash();
    closeCmdHist();
    setSheetCaret(null);
    setExpandedAt({ start: ta?.selectionStart ?? len, end: ta?.selectionEnd ?? len });
  }
  /** Back from the sheet, every edit kept: the caret where it was there. */
  function returnFromDraft(caret: DraftCaret) {
    returnCaretRef.current = caret;
    setExpandedAt(null);
  }
  // Runs after the sheet's ModalShell gave the focus back to its opener.
  useEffect(() => {
    if (expandedAt !== null) return;
    const caret = returnCaretRef.current;
    if (!caret) return;
    returnCaretRef.current = null;
    const ta = textareaRef.current;
    if (!ta || ta.disabled) return;
    const len = ta.value.length;
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(Math.min(caret.start, len), Math.min(caret.end, len));
    scrollCaretIntoView(ta, Math.min(caret.end, len));
    syncHighlight(ta);
  }, [expandedAt]);
  /** An edit in the sheet: the composer's draft, as if typed there. */
  function editDraft(value: string) {
    setInput(value);
    historyIdxRef.current = -1;
    if (historyActive) setHistoryActive(false);
    if (!value.trim()) setBriefOpen(false);
  }

  // Reset per-workspace prompt history when switching workspaces.
  useEffect(() => {
    // An unsent draft holding a hand-off's brief (#1686) goes back to its
    // own workspace, with its provenance, as a draft the secret guard holds
    // does below: the brief is never lost to a switch.
    const handoff = heldHandoffRef.current;
    if (handoff && handoff.workspaceId !== workspaceId && inputRef.current.trim()) {
      useHandoffStore.getState().giveBack(handoff, inputRef.current);
    }
    setHeldHandoff(null);
    historyRef.current = [];
    historyIdxRef.current = -1;
    setInput("");
    closeMention();
    closeSlash();
    resetEstimates();
    // A message held by the secret guard isn't sent: its draft waits in its
    // own workspace's composer.
    const held = contextGuardRef.current;
    if (held && held.workspaceId !== workspaceId) {
      useChatStore.getState().seedComposer(held.workspaceId, held.draft);
      if (held.handoff) useHandoffStore.getState().holdFor(held.handoff);
    }
    setContextGuard(null);
    expandingRef.current = false;
    setExpanding(false);
    setBriefOpen(false);
    setExpandedAt(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId]);

  // A fork from a turn opens with that turn's text as the draft, once
  // (after whatever is already typed).
  // Declared after the reset above: effects run in order, so a composer that
  // mounts with a seed keeps it.
  const composerSeed = useChatStore((s) => s.composerSeedByWs[workspaceId] ?? null);
  const takeComposerSeed = useChatStore((s) => s.takeComposerSeed);
  useEffect(() => {
    if (composerSeed === null) return;
    // Read before the take, which clears it.
    const isBrief = useChatStore.getState().composerBriefByWs?.[workspaceId] === true;
    const seed = takeComposerSeed(workspaceId);
    if (seed === null) return;
    // A half-typed message is never replaced: the seed goes after it. A seed
    // ends a history recall: what the composer holds is a new draft now, so
    // the recall keys (↑ ↓ Esc) can't replace or wipe it.
    const typed = inputRef.current;
    historyIdxRef.current = -1;
    setHistoryActive(false);
    const next = typed.trim() ? `${typed.replace(/\s+$/, "")}\n\n${seed}` : seed;
    setInput(next);
    // A brief an outside agent handed over (#1686) says where it came from.
    const handoff = useHandoffStore.getState().takeProvenance(workspaceId);
    if (handoff) setHeldHandoff(handoff);
    // A brief (Test this ticket, a hand-off) opens readable (#1714): the
    // draft grows to its cap, whatever height was chosen, and is read from
    // the brief's start. Nothing is sent.
    if (isBrief || handoff) {
      if (next !== typed) glideNextRef.current = true;
      setBriefOpen(true);
      briefStartRef.current = next.length - seed.length;
      setBriefTick((t) => t + 1);
    }
    if (expandedAt === null) textareaRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [composerSeed, workspaceId, takeComposerSeed]);

  // The hand-off's draft was emptied (#1686): its stored brief is cleared.
  function finishHandoff() {
    const held = heldHandoffRef.current;
    if (!held) return;
    setHeldHandoff(null);
    void useHandoffStore.getState().finish(held);
  }
  // Taken off the composer as its draft is sent: cleared once Talk accepts
  // the turn (`onDispatched`), held again if the send is refused (the budget
  // cap, no conversation, a busy turn) or called off (the secret guard). A
  // `$` draft never takes it: Send refuses to run one that carries the brief,
  // and puts the brief back as the next draft after one that doesn't.
  function detachHandoff(): HeldHandoff | null {
    const held = heldHandoffRef.current;
    if (held) setHeldHandoff(null);
    return held;
  }
  function rehold(held: HeldHandoff | null) {
    if (!held) return;
    if (workspaceIdRef.current === held.workspaceId) setHeldHandoff(held);
    else useHandoffStore.getState().holdFor(held);
  }
  function dispatched(held: HeldHandoff | null) {
    if (held) void useHandoffStore.getState().finish(held);
  }
  useEffect(() => {
    setHandoffShellRefused(false);
    const held = heldHandoffRef.current;
    if (held && held.workspaceId === workspaceId && !input.trim()) finishHandoff();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [input]);
  // Unmounted with the draft unsent (a project switch), it goes back too.
  useEffect(
    () => () => {
      const held = heldHandoffRef.current;
      if (held && inputRef.current.trim()) useHandoffStore.getState().giveBack(held, inputRef.current);
    },
    [],
  );

  // Text handed over from another surface (Review's "Ask Talk about this"):
  // appended to the draft on its own word, caret after it, focus here.
  // Declared after the reset above so a hand-off that mounts the composer
  // isn't wiped by it.
  const draftInsert = useChatStore((s) => s.draftInsertByWs[workspaceId]);
  useEffect(() => {
    if (!draftInsert) return;
    const text = useChatStore.getState().takeDraftInsert(workspaceId);
    if (!text) return;
    const cur = inputRef.current;
    const next = cur && !/\s$/.test(cur) ? `${cur} ${text}` : cur + text;
    pendingCaretRef.current = next.length;
    setInput(next);
  }, [draftInsert, workspaceId]);

  // ── Inline cost preview ─────────────────────────────────────────────
  const refreshCatalog = useProvidersStore((s) => s.refresh);
  useEffect(() => {
    void refreshCatalog();
  }, [refreshCatalog]);
  const activeModelInfo: ModelInfo | null = (() => {
    for (const p of modelCatalog) {
      for (const m of p.models) {
        if (m.id === model) return m;
      }
    }
    return null;
  })();
  // The context chips ride on the estimate too.
  const estimatedTokens = estimateNextTurnTokens(messages, input) + contextTokens;
  const inlineCost =
    activeModelInfo && estimatedTokens > 0
      ? estimatePerMessageCost(activeModelInfo, estimatedTokens)
      : null;

  // ── Image attachments (paste / drag-drop / file picker) ─────────────
  async function addFiles(files: FileList | File[]) {
    for (const file of Array.from(files)) {
      const att = await fileToAttachment(file);
      if (att) addAttachment(workspaceId, att);
    }
  }

  function handlePaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
    // Pasted screenshots live in clipboardData.items (kind 'file'), NOT in
    // .files (which is empty for clipboard images in Chromium/WebKit).
    const imgs = Array.from(e.clipboardData.items)
      .filter((it) => it.kind === "file" && it.type.startsWith("image/"))
      .map((it) => it.getAsFile())
      .filter((f): f is File => f != null);
    if (imgs.length > 0) {
      e.preventDefault();
      void addFiles(imgs);
    }
  }

  function handleDrop(e: React.DragEvent<HTMLDivElement>) {
    if (e.dataTransfer.files.length === 0) return;
    e.preventDefault();
    void addFiles(e.dataTransfer.files);
  }

  async function pickAttachments() {
    try {
      const selected = await openFileDialog({
        multiple: true,
        filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "gif", "webp"] }],
      });
      const paths = Array.isArray(selected) ? selected : selected ? [selected] : [];
      for (const path of paths) {
        try {
          const att = await ipc.readAttachment(path);
          addAttachment(workspaceId, att);
        } catch {
          // skip unreadable / oversized files
        }
      }
    } catch {
      // dialog cancelled / unavailable
    }
  }

  // True between compositionstart/end (IME for CJK etc.). While composing, the
  // popover refreshes are skipped so they don't react to half-composed input.
  const composingRef = useRef(false);

  function runPopoverRefresh(value: string, caret: number) {
    refreshMention(value, caret);
    refreshSlash(value, caret);
    refreshCmdHist(value);
  }

  /** Keep the highlight backdrop on the textarea's grid: same scroll offset,
   *  and the same right edge — a non-overlay scrollbar (WebKitGTK, WebView2,
   *  "always show scroll bars") narrows the textarea's content box, so the
   *  backdrop pads by that width or long lines would wrap one column apart. */
  function syncHighlight(ta: HTMLTextAreaElement) {
    const hl = highlightRef.current;
    if (!hl) return;
    hl.scrollTop = ta.scrollTop;
    const gutter = Math.max(0, ta.offsetWidth - ta.clientWidth);
    hl.style.paddingRight = gutter > 0 ? `calc(1rem + ${gutter}px)` : "";
  }

  function handleInput(e: React.ChangeEvent<HTMLTextAreaElement>) {
    const val = e.target.value;
    setInput(val);
    historyIdxRef.current = -1; // any manual edit exits history navigation
    if (historyActive) setHistoryActive(false);
    if (!composingRef.current) runPopoverRefresh(val, e.target.selectionStart ?? val.length);
    // Emptied, a brief's reading room ends; the height follows in the
    // layout effect.
    if (!val.trim()) setBriefOpen(false);
    syncHighlight(e.target);
  }

  /** Send the draft. True when it went (the composer gave it up, whatever
   *  comes of the turn); false when nothing was sent. */
  const handleSend = useCallback((): boolean => {
    const trimmed = inputRef.current.trim();
    // Allow an image-only send (attachments, no text).
    const hasAttachments =
      useChatStore.getState().getAttachments(workspaceId).length > 0;
    if ((!trimmed && !hasAttachments) || streaming || expandingRef.current) return false;
    const shellCmd = parseShellCommand(trimmed);
    // Nothing to run a turn on (#2042): the draft stays and the line above
    // the card says what to connect. A shell command needs no model.
    if (shellCmd === null && useChatStore.getState().noTalkModel) return false;
    // A draft carrying an agent's brief (#1686) never runs as shell: the
    // person's own `$ …` before it would carry the brief's lines into the
    // script. Nothing is sent; the draft and its hand-off stay, and the note
    // says why. With the brief taken out, the command runs.
    const holding = heldHandoffRef.current;
    if (
      shellCmd !== null &&
      holding?.workspaceId === workspaceId &&
      draftCarriesBrief(trimmed, holding.brief)
    ) {
      setHandoffNoteHidden(false);
      setHandoffShellRefused(true);
      return false;
    }
    const handoff = detachHandoff();
    // The draft goes back to its chosen height, or to one line, gliding.
    if (inputRef.current !== "") glideNextRef.current = true;
    setBriefOpen(false);
    setInput("");
    // The next draft estimates its tokens afresh (a diff or session moves on).
    resetEstimates();
    historyIdxRef.current = -1;
    setHistoryActive(false);
    closeMention();
    closeSlash();
    closeCmdHist();
    // Prepend to history, de-duplicating only consecutive duplicates. History
    // keeps the user's literal text (with @mentions / `$`), not the expansion.
    if (historyRef.current[0] !== trimmed) {
      historyRef.current = [trimmed, ...historyRef.current];
    }

    // `$ <cmd>` / `/run <cmd>` — run directly in the thread's shell, no LLM.
    // Any staged attachments are intentionally left in the tray (a shell
    // command doesn't consume images): they stay visible and ride the user's
    // next actual chat message instead of being dropped here.
    if (shellCmd) {
      void runShell(workspaceId, workspacePath, shellCmd).then((outcome) => {
        // Held by the secret guard: its confirm carries the command on.
        if (outcome === "refused") giveBack(workspaceId, trimmed);
        // The person took the brief out to run their own command: it was
        // never part of it, so it comes back as the next draft, still held
        // and stored, whatever became of the command.
        if (handoff?.brief !== undefined) useHandoffStore.getState().giveBack(handoff, handoff.brief);
        else rehold(handoff);
      });
      return true;
    }

    // `\$…` / `\/run …` escape hatch: a leading backslash sends the literal
    // text to the agent instead of running it.
    const outgoing = isShellEscape(trimmed) ? trimmed.slice(1) : trimmed;

    // Expand the @ mentions — files, line ranges, folders, Run sessions, the
    // diff — into fenced context blocks appended to the message, so the model
    // receives them. The thread shows the ask as typed, each block a chip
    // that opens it (#1150). Each block is capped at 64k; one that can't be
    // read says so in the message.
    // At most MAX_MENTIONS ride along. Before anything is sent, the secret
    // guard reads every block; a finding, or a block it couldn't scan, waits
    // for the confirm (#1046).
    const refs = capRefs(extractContextRefs(outgoing, catalog)).kept;
    if (refs.length === 0) {
      send(workspaceId, workspacePath, outgoing, undefined, {
        onDispatched: () => dispatched(handoff),
        onRefused: () => {
          giveBack(workspaceId, trimmed);
          rehold(handoff);
        },
      });
      return true;
    }
    expandingRef.current = true;
    setExpanding(true);
    let held = false;
    void (async () => {
      try {
        const blocks = await resolveContextBlocks(refs, workspacePath, files, workspaceId);
        const verdict = await scanContextBlocks(blocks);
        if (verdict) {
          // Answered after a workspace switch: nothing is sent, and the
          // draft waits in its own workspace's composer.
          if (workspaceIdRef.current !== workspaceId) {
            useChatStore.getState().seedComposer(workspaceId, trimmed);
            rehold(handoff);
            return;
          }
          held = true;
          setContextGuard({ ...verdict, blocks, outgoing, draft: trimmed, workspaceId, workspacePath, handoff });
          return;
        }
        sendWithContext(workspaceId, workspacePath, outgoing, trimmed, blocks, undefined, undefined, handoff);
      } finally {
        if (!held) {
          expandingRef.current = false;
          setExpanding(false);
        }
      }
    })();
    return true;
  }, [streaming, send, runShell, workspaceId, workspacePath, catalog, files]);

  /** Send the typed text with its blocks, and where each one sits (#1150).
   *  `draft` is what the composer held, given back if the send is refused. */
  function sendWithContext(wsId: string, wsPath: string, typed: string, draft: string, blocks: ResolvedBlock[], leaveOut?: Set<number>, unchecked?: Set<number>, handoff: HeldHandoff | null = null) {
    const { content, context } = withContext(typed, blocks, leaveOut, unchecked);
    send(wsId, wsPath, content, undefined, {
      context,
      onDispatched: () => dispatched(handoff),
      onRefused: () => {
        giveBack(wsId, draft);
        rehold(handoff);
      },
    });
  }

  /** A send refused before it ran (a turn already running in this
   *  conversation, the budget cap) gives its draft back, before anything
   *  typed since; to its own workspace's composer if the user moved on. */
  function giveBack(wsId: string, draft: string) {
    if (workspaceIdRef.current !== wsId) {
      useChatStore.getState().seedComposer(wsId, draft);
      return;
    }
    const typed = inputRef.current;
    const text = typed.trim() ? `${draft}\n\n${typed}` : draft;
    pendingCaretRef.current = text.length;
    setInput(text);
  }

  /** The confirm's answer: send without the flagged blocks (each says it was
   *  left out, and why), or with them for this one message. */
  function resolveContextGuard(sendAnyway: boolean) {
    const g = contextGuard;
    if (!g) return;
    setContextGuard(null);
    expandingRef.current = false;
    setExpanding(false);
    sendWithContext(g.workspaceId, g.workspacePath, g.outgoing, g.draft, g.blocks, sendAnyway ? undefined : g.flagged, g.unchecked, g.handoff);
    textareaRef.current?.focus();
  }

  /** Escape or closing the confirm: nothing is sent, and the draft comes
   *  back (before anything typed since). */
  function cancelContextGuard() {
    const g = contextGuard;
    if (!g) return;
    setContextGuard(null);
    expandingRef.current = false;
    setExpanding(false);
    const typed = inputRef.current;
    const draft = typed.trim() ? `${g.draft}\n\n${typed}` : g.draft;
    pendingCaretRef.current = draft.length;
    setInput(draft);
    rehold(g.handoff);
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    // ── `$` command-recall palette takes precedence while open ──
    if (cmdHistOpen && cmdHistItems.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setCmdHistIndex((i) => (i + 1) % cmdHistItems.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setCmdHistIndex((i) => (i - 1 + cmdHistItems.length) % cmdHistItems.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        selectCommand(cmdHistItems[cmdHistIndex]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        closeCmdHist();
        return;
      }
    }

    // ── Slash (skill) menu takes precedence while open ──
    if (slashOpen && e.key === "Escape") {
      e.preventDefault();
      closeSlash();
      return;
    }
    if (slashOpen && slashItems.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSlashIndex((i) => (i + 1) % slashItems.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSlashIndex((i) => (i - 1 + slashItems.length) % slashItems.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        selectSkill(slashItems[Math.min(slashIndex, slashItems.length - 1)]);
        return;
      }
    }

    // ── Mention popover takes precedence over history/send while open ──
    if (mention && mentionTokens.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMentionIndex((i) => (i + 1) % mentionTokens.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMentionIndex((i) => (i - 1 + mentionTokens.length) % mentionTokens.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        selectMention(mentionTokens[Math.min(mentionIndex, mentionTokens.length - 1)]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        closeMention();
        return;
      }
    }

    const hist = historyRef.current;
    const idx = historyIdxRef.current;

    if (e.key === "ArrowUp" && !e.shiftKey) {
      if (inputRef.current === "" || idx >= 0) {
        e.preventDefault();
        const next = Math.min(hist.length - 1, idx + 1);
        historyIdxRef.current = next;
        setHistoryActive(next >= 0);
        if (next >= 0) setInput(hist[next] ?? "");
        return;
      }
    }
    if (e.key === "ArrowDown" && !e.shiftKey && idx >= 0) {
      e.preventDefault();
      const next = idx - 1;
      historyIdxRef.current = next;
      setHistoryActive(next >= 0);
      setInput(next < 0 ? "" : hist[next] ?? "");
      return;
    }
    if (e.key === "Escape" && idx >= 0) {
      e.preventDefault();
      setInput("");
      historyIdxRef.current = -1;
      setHistoryActive(false);
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      // A held Enter sends once, never again on its repeats: a key held from
      // another surface (a card opened with Enter) can't send a draft it
      // just seeded.
      if (e.repeat) return;
      handleSend();
    }
  }

  // The cap that blocks Talk here (#1309): one the cached figures show
  // reached, or the last refusal's while it still stands (no rollover since,
  // not raised or removed). The same cap the Companion's meter shows. A
  // backend refusal naming a cap Talk can't read blocks until the next turn.
  const cap = blockingCap(budgets, spend, { workspaceId, projectId }, recordedCap);
  const capBlocks = cap !== null || (error === BUDGET_CAP_MSG && recordedCap === null);
  // The line keeps its words while it folds away.
  const shownCapRef = useRef<CapStanding | null>(null);
  if (cap) shownCapRef.current = cap;
  const canSend =
    !streaming &&
    !expanding &&
    (input.trim().length > 0 || attachments.length > 0) &&
    (!noTalkModel || parseShellCommand(input.trim()) !== null) &&
    (!capBlocks || overrideActive);

  /** "Send this turn anyway": the next turn skips the cap; a draft waiting
   *  in the box goes now. */
  function sendAnyway() {
    enableOverride();
    const hasDraft = inputRef.current.trim().length > 0 || attachments.length > 0;
    if (hasDraft && !streaming) handleSend();
    else textareaRef.current?.focus();
  }

  // The TALK shell's cwd badge — shown once the user has `cd`'d away from the
  // workspace root. The label is computed once in the backend (single source);
  // here we just render it (empty string ⇒ at root ⇒ no badge).
  const cwdLabel = shellCwd || null;

  // Which composer popover (if any) owns the keyboard right now, and the id of
  // its active option — wires the textarea's aria-activedescendant so screen
  // readers announce the highlighted @file / skill / recent-command row.
  const activePopover = mention ? "mention" : slashOpen ? "slash" : cmdHistOpen ? "cmdhist" : null;
  const activeDescendant =
    activePopover === "mention" && mentionTokens.length
      ? `mention-opt-${mentionIndex}`
      : activePopover === "slash" && slashItems.length
        ? `slash-opt-${slashIndex}`
        : activePopover === "cmdhist" && cmdHistItems.length
          ? `cmdhist-opt-${cmdHistIndex}`
          : undefined;

  // The line about a hand-off's brief: where it came from, or why Send ran
  // nothing. Above the card, and in the expanded draft's sheet.
  const handoffLine = (
    <FadeSwap swapKey={handoffShellRefused ? "refused" : "provenance"} className="flex min-w-0 flex-1 items-center gap-2">
      <Bot size={14} aria-hidden className={`shrink-0 ${handoffShellRefused ? "text-octo-warning" : "text-octo-mute"}`} />
      <span className="min-w-0 flex-1">
        {handoffShellRefused
          ? "Nothing ran: this draft holds an agent's brief, so it never runs as a shell command. Take the brief out to run your command (the brief comes back after it), or start with \\ to give it all to the agent."
          : handoffProvenance(heldHandoff?.via)}
      </span>
    </FadeSwap>
  );

  // The handle's reading: the draft's share of the canvas.
  const roomPercent = sharePercent(roomPx, canvas.h);

  return (
    <div
      ref={rootRef}
      className="mx-auto w-full max-w-[752px] px-4 pb-4 pt-2"
      // The permission mode's chord (#1231) and the expand chord (#1714)
      // answer only inside the Composer, never under a dialog.
      onKeyDown={(e) => {
        if (isExpandChord(e) && !isModalOpen()) {
          e.preventDefault();
          e.stopPropagation();
          expandDraft();
          return;
        }
        if (!isModeChord(e) || isModalOpen()) return;
        e.preventDefault();
        e.stopPropagation();
        if (threadId) void cycleMode(threadId);
      }}
    >
      {/* Offline (spec §4.3): one line above the card says what still
          works; the model selector offers the local models first. */}
      <Reveal open={!online}>
        <p
          role="status"
          data-tour="talk-offline"
          className="flex items-center gap-2 px-1 pb-2 text-[12.5px] text-octo-sage"
        >
          <WifiOff size={14} aria-hidden className="shrink-0 text-octo-warning" />
          You're offline. Cloud models can't answer; a local model still can.
        </p>
      </Reveal>
      {/* Nothing Talk can run on (#2042): what to connect, instead of a
          turn that fails on a missing key. */}
      <Reveal open={noTalkModel}>
        <div
          role="status"
          data-tour="talk-connect"
          className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1 pb-2 text-[12.5px] text-octo-sage"
        >
          <span className="flex min-w-0 items-center gap-2">
            <Plug size={14} aria-hidden className="shrink-0 text-octo-mute" />
            {connectHint(connections)}
          </span>
          {onOpenModels && (
            <span className="ml-auto flex items-center">
              <Button variant="quiet" tour={tourId("talk-connect-open")} onClick={onOpenModels}>
                Connect a provider
              </Button>
            </span>
          )}
        </div>
      </Reveal>
      {/* A reached budget cap: one quiet line above the box, not an alarm
          in the canvas. */}
      <Reveal open={capBlocks}>
        <BudgetCapLine
          cap={cap ?? (capBlocks ? null : shownCapRef.current)}
          armed={overrideActive}
          onRaise={onOpenBudgets}
          onSendAnyway={sendAnyway}
        />
      </Reveal>
      {/* A brief an outside agent handed over (#1686), here or through
          Epiku (#1698): where it came from, and that nothing has gone
          anywhere yet. */}
      <Reveal open={heldHandoff !== null && !handoffNoteHidden}>
        <div
          role="status"
          data-tour="talk-handoff-note"
          className="flex items-center gap-2 px-1 pb-2 text-[12.5px] text-octo-sage"
        >
          {/* The provenance and the refusal crossfade, icon tint with them. */}
          {handoffLine}
          {/* Hides the line only: the brief stays held, and stored, until
              its draft is sent or emptied. */}
          <IconAction icon={X} label="Dismiss this note" onClick={() => setHandoffNoteHidden(true)} className="-my-1.5" />
        </div>
      </Reveal>
      {/* The composer card (spec §3.1): panel, a soft hairline that turns
          strong while the focus is inside, 12px, the soft lift. */}
      <div
        onDrop={handleDrop}
        onDragOver={(e) => e.preventDefault()}
        data-tour="talk-composer"
        className="relative rounded-card border border-octo-card-edge bg-octo-card shadow-[var(--lift-card)] transition-colors duration-[var(--dur-quick)] ease-[var(--ease-octo)] focus-within:border-octo-border-strong"
      >
        <AttachmentTray
          attachments={attachments}
          onRemove={(i) => removeAttachment(workspaceId, i)}
        />
        <ContextChips
          refs={contextRefs}
          tokensByToken={tokensByToken}
          missingByToken={missingByToken}
          onRemove={removeContext}
          over={contextOver}
        />
        {mention && (
          <MentionPopover
            heading="Add context"
            items={mentionTokens}
            groups={mentionRows.map((r) => r.group)}
            labels={mentionLabels}
            activeIndex={mentionIndex}
            onSelect={selectMention}
            onHover={setMentionIndex}
          />
        )}
        {slashOpen && (
          <SlashMenu
            items={slashItems}
            skipped={slashSkipped}
            activeIndex={slashIndex}
            onSelect={selectSkill}
            onHover={setSlashIndex}
          />
        )}
        {cmdHistOpen && (
          <CommandHistoryPopover
            items={cmdHistItems}
            activeIndex={cmdHistIndex}
            onSelect={selectCommand}
            onHover={setCmdHistIndex}
          />
        )}
        {/* The draft and, behind it, its highlights: every `/skill` token
            the worktree knows gets a brass wash so the skills riding with
            THIS message read as such in the sentence itself. The backdrop
            mirrors the textarea's metrics exactly and scrolls with it.
            While a turn runs the draft dims and waits; the bar's Stop
            stays at full ink. */}
        <div className={clsx("relative transition-opacity duration-[var(--dur-quick)]", streaming && "opacity-60")}>
          <SkillHighlights text={input} skillNames={skillNames} scrollRef={highlightRef} />
        <textarea
          ref={textareaRef}
          data-tour="talk-composer-input"
          value={input}
          role="combobox"
          aria-label="Message"
          aria-expanded={activePopover !== null}
          aria-controls={activePopover ? `${activePopover}-popover` : undefined}
          aria-activedescendant={activeDescendant}
          aria-autocomplete="list"
          onChange={handleInput}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(e) => {
            composingRef.current = false;
            const ta = e.currentTarget;
            runPopoverRefresh(ta.value, ta.selectionStart ?? ta.value.length);
          }}
          onScroll={(e) => syncHighlight(e.currentTarget)}
          // Recompute the mention on every caret move (click, ArrowLeft/Right,
          // Home/End) — not just on typing — so the popover closes when the
          // caret leaves the trigger and mention.caret never goes stale.
          onSelect={(e) => {
            refreshMention(e.currentTarget.value, e.currentTarget.selectionStart ?? 0);
            refreshSlash(e.currentTarget.value, e.currentTarget.selectionStart ?? 0);
          }}
          onBlur={() => {
            // Let a popover mouse-down selection land first (it preventDefaults
            // blur), then dismiss on a genuine focus loss. Tracked so it can be
            // cleared on unmount.
            if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
            blurTimerRef.current = setTimeout(() => {
              closeMention();
              closeSlash();
              closeCmdHist();
            }, 120);
          }}
          disabled={streaming}
          placeholder={"Ask anything.  @ file · / skill · $ command"}
          rows={1}
          // Its height is set by the room's layout effect (#1714).
          className="relative block min-h-[var(--composer-min-h)] w-full resize-none bg-transparent px-4 pb-1.5 pt-3.5 font-sans text-[14px] leading-[1.5] text-octo-ivory outline-none placeholder:text-octo-mute"
        />
        </div>

        {/* The draft's top edge (#1714): drag it, or ↑ / ↓ with it focused
            (⇧ for a finer step), to choose the draft's height, from one
            line to 70% of the canvas left after the composer's chrome, kept
            for this window; a double-click
            or ↵ fits the draft to its text again. Over the card's hairline,
            clear of its corners; after the draft in the tab order. */}
        <div
          role="separator"
          tabIndex={0}
          aria-orientation="horizontal"
          aria-label="Resize the draft"
          aria-valuenow={roomPercent}
          aria-valuemin={sharePercent(COMPOSER_MIN_PX, canvas.h)}
          aria-valuemax={sharePercent(manualMax(roomH), canvas.h)}
          aria-valuetext={manualHeight === null ? `Fits the draft, ${roomPercent}% of the canvas` : `${roomPercent}% of the canvas`}
          title="Drag to resize · Double-click to fit the draft"
          data-tour="talk-composer-resize"
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            e.currentTarget.setPointerCapture?.(e.pointerId);
            dragFromRef.current = { y: e.clientY, h: roomPx };
          }}
          onPointerMove={(e) => {
            const from = dragFromRef.current;
            if (!from) return;
            // A press that never moves chooses nothing (a double-click's
            // presses among them). The first move ends a brief's reading
            // room, in the same render as the height it shows, so nothing
            // jumps.
            if (briefOpenRef.current) setBriefOpen(false);
            // The draft is pinned at its foot: up makes it taller.
            setDragHeight(clampManual(from.h + (from.y - e.clientY), roomH));
          }}
          onPointerUp={() => {
            const px = dragHeightRef.current;
            dragFromRef.current = null;
            if (px !== null) setStoredHeight(windowKey, px);
            setDragHeight(null);
          }}
          onPointerCancel={() => {
            dragFromRef.current = null;
            setDragHeight(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowUp" || e.key === "ArrowDown") {
              e.preventDefault();
              const step = resizeStep(canvas.h, e.shiftKey);
              const next = clampManual(roomPx + (e.key === "ArrowUp" ? step : -step), roomH);
              // A held arrow moves without gliding.
              chooseHeight(next, !e.repeat);
            } else if (e.key === "Enter") {
              e.preventDefault();
              chooseHeight(null, true);
            }
          }}
          onDoubleClick={() => chooseHeight(null, true)}
          className="group absolute inset-x-4 -top-[4px] z-10 h-2 cursor-row-resize touch-none focus-visible:outline-none"
        >
          <span
            aria-hidden
            className="absolute inset-x-0 top-[3px] h-[2px] rounded-control transition-colors duration-[var(--dur-quick)] ease-[var(--ease-octo)] group-hover:bg-[var(--brass-faint)] group-focus-visible:bg-[var(--brass-dim)]"
          />
        </div>

        {/* The action bar (spec §3.1): a soft hairline, then the facts and
            selectors (model · effort · mode), the icon actions, a spacer,
            the estimate in its fixed slot and exactly one primary, Send
            (ink) or Stop (ghost). The estimate and Send/Stop are one group
            held to the right: from a zero basis it fills the room left on
            the line; the estimate never squeezes or wraps, it sheds by rungs
            as the bar narrows, so the bar stays on one line as long as the
            group's narrowest form fits. Only past that (Talk's seat at its
            40-column minimum) does the group wrap, whole, onto a second
            line, keeping the right edge. The bar is the query container of
            the estimate's own demotion ladder (ComposerEstimate). */}
        <div className="octo-composerbar flex flex-wrap items-center gap-x-0.5 gap-y-1.5 border-t border-octo-hairline-soft px-2.5 py-2">
          <ModelPicker activeModel={model} onSelectModel={setModel} autoOption variant="fact" offline={!online} tour={tourId("talk-model")} />
          <EffortSelector />
          {threadId && <PermissionModeControl threadId={threadId} streaming={streaming} />}
          <IconAction icon={Paperclip} label="Attach an image" onClick={pickAttachments} tour={tourId("talk-attach")} />
          {/* The draft in a sheet, to read and edit it whole (#1714). */}
          <IconAction
            icon={Maximize2}
            label="Expand the draft ⌘⌥E"
            aria-keyshortcuts="Meta+Alt+E"
            onClick={expandDraft}
            tour={tourId("talk-composer-expand")}
          />
          <div ref={helpRef} className="relative">
            <IconAction
              icon={CircleHelp}
              label="Shortcuts & input modes"
              aria-expanded={helpOpen}
              aria-haspopup="dialog"
              onClick={() => setHelpOpen((v) => !v)}
            />
            {helpOpen && <ComposerHelp anchorRef={helpRef} onClose={() => setHelpOpen(false)} />}
          </div>

          {cwdLabel && (
            <span
              className="ml-1 flex items-center gap-1 rounded-control bg-octo-panel-2 px-[7px] py-0.5 font-mono text-[11px] text-octo-sage"
              title={`TALK shell working directory: ${shellCwdAbs || shellCwd}`}
            >
              <TerminalSquare size={12} aria-hidden className="text-octo-mute" />
              {cwdLabel}
            </span>
          )}

          <div className="flex flex-1 basis-0 items-center justify-end gap-2">
          <ComposerEstimate
            cost={inlineCost}
            tokens={estimatedTokens}
            modelName={activeModelInfo ? activeModelInfo.displayName || activeModelInfo.id : ""}
            unpriced={activeModelInfo?.unpriced === true}
          />

          {/* Send while idle, Stop while streaming — crossfades in one slot so
              the bar never shifts (stability S2). */}
          <FadeSwap swapKey={streaming ? "stop" : "send"}>
            {streaming ? (
              <Button
                variant="ghost"
                icon={Square}
                onClick={() => stop(workspaceId)}
                title="Stop (Esc)"
                aria-label="Stop (Esc)"
                tour={tourId("talk-stop")}
              >
                Stop
              </Button>
            ) : (
              <Button
                variant="ink"
                kbd="↵"
                onClick={handleSend}
                disabled={!canSend}
                title="Send (Enter)"
                aria-label="Send (Enter)"
                tour={tourId("talk-send")}
              >
                Send
              </Button>
            )}
          </FadeSwap>
          </div>
        </div>
      </div>

      {/* While ↑ / ↓ walk the prompt history, one quiet line says so. */}
      <Reveal open={historyActive}>
        <p className="px-1 pt-1.5 text-[11.5px] text-octo-mute">
          History · ↑↓ to navigate · Esc to exit
        </p>
      </Reveal>
      {/* A `$` command the secret guard refused (#819): ask, then re-run
          with exactly these findings confirmed, or leave it out. */}
      {shellSecret && (
        <SecretGuardDialog
          action="command"
          refusal={shellSecret.refusal}
          onLeaveOut={() => void resolveShellSecret(workspaceId, false)}
          onOverride={() => void resolveShellSecret(workspaceId, true)}
        />
      )}
      {/* An `@` block that holds a possible secret, or that the guard
          couldn't scan (#1046): its kind and block, never the value; "Leave
          it out" is the default, Escape cancels the send. */}
      {contextGuard && (
        <SecretGuardDialog
          action="message"
          refusal={contextGuard.refusal}
          onClose={cancelContextGuard}
          onLeaveOut={() => resolveContextGuard(false)}
          onOverride={() => resolveContextGuard(true)}
        />
      )}
      {/* The draft expanded (#1714): the same text, the same Send. */}
      {expandedAt && (
        <DraftSheet
          value={input}
          onChange={editDraft}
          caret={expandedAt}
          onDone={returnFromDraft}
          onSend={() => {
            // Sent (text, images or both): back to the composer, empty. Held
            // (a `$` draft holding a brief), the sheet stays and its line
            // says why.
            if (handleSend()) returnFromDraft({ start: 0, end: 0 });
          }}
          canSend={canSend}
          readOnly={streaming}
          note={heldHandoff && !handoffNoteHidden ? handoffLine : null}
          onPaste={handlePaste}
          attachments={<AttachmentTray attachments={attachments} onRemove={(i) => removeAttachment(workspaceId, i)} />}
          caretRequest={sheetCaret}
          size={sheetSize(canvas, { w: window.innerWidth, h: window.innerHeight })}
        />
      )}
    </div>
  );
}

/** The composer's input modes and keys, one click away in the bar (the `?`
 *  icon): the `@` / `/` / `$` modes and the shortcuts, discoverable without
 *  standing chrome. A popover above the bar (spec §3.2): Escape, a click
 *  outside or the focus leaving it closes it (Escape gives the focus back to
 *  the icon). It slides to stay inside the canvas (`usePopoverFit`). */
function ComposerHelp({ anchorRef, onClose }: { anchorRef: React.RefObject<HTMLDivElement | null>; onClose: () => void }) {
  // The bar sits in Talk's clipped canvas: the popover slides (and, in a
  // narrow canvas, narrows) to stay whole, as a fact's does.
  const pop = useRef<HTMLDivElement>(null);
  const fit = usePopoverFit(true, pop);
  const rows: { key: string; desc: string }[] = [
    { key: "@ file", desc: "Reference a file — its contents ride along with the message" },
    { key: "@ more", desc: "path#L10-40 lines · folder/ listing · session:name output · diff · chat:name conversation · a name's definition" },
    { key: "/ skill", desc: "Invoke a skill with this message — several allowed, none sticks" },
    { key: "$ cmd", desc: "Run a command in the shared shell (also /run cmd)" },
    { key: "\\$ …", desc: "Send a literal $… to the agent instead of running it" },
    { key: "Enter", desc: "Send · ⇧↵ newline · ↑ ↓ history" },
    { key: "Esc", desc: "Stop the running turn" },
    { key: "⌘⌥P", desc: "Next permission mode: Plan only, Ask first, Edit freely" },
    { key: "⌘⌥E", desc: "Expand the draft to read and edit it whole; again to come back" },
  ];
  useEffect(() => {
    const giveBack = () => anchorRef.current?.querySelector<HTMLElement>("button")?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
      giveBack();
    };
    const onDown = (e: MouseEvent) => {
      if (anchorRef.current?.contains(e.target as Node)) return;
      onClose();
    };
    const onFocusOut = (e: FocusEvent) => {
      const next = e.relatedTarget;
      if (next instanceof Element && !anchorRef.current?.contains(next)) onClose();
    };
    const node = anchorRef.current;
    node?.addEventListener("focusout", onFocusOut);
    document.addEventListener("keydown", onKey, true);
    // Capture, so a press that starts a window drag still closes it: Tauri's
    // own `document` listener stops a press on the window bar (a drag region)
    // before any bubble listener after it.
    document.addEventListener("mousedown", onDown, true);
    return () => {
      node?.removeEventListener("focusout", onFocusOut);
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onDown, true);
    };
  }, [anchorRef, onClose]);
  return (
    <div
      ref={pop}
      role="dialog"
      aria-label="Composer help"
      className={`octo-menu-enter absolute bottom-full left-0 z-30 mb-2 w-[min(22rem,84vw)] rounded-pop border border-octo-hairline p-3 ${LIFTED_GROUND}`}
      style={{ transformOrigin: fit.left ? "bottom center" : "bottom left", left: fit.left || undefined, maxWidth: fit.maxWidth }}
    >
      <p className="octo-label m-0 mb-2 leading-none">Input modes & shortcuts</p>
      <ul className="flex flex-col gap-1.5">
        {rows.map((r) => (
          <li key={r.key} className="flex items-baseline gap-2">
            <span className="w-12 shrink-0 font-mono text-[11px] text-octo-ivory">{r.key}</span>
            <span className="text-[12px] leading-snug text-octo-sage">{r.desc}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
