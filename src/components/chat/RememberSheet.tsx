/**
 * RememberSheet — Talk's "Remember this" (#1164). Opens on a user turn with
 * one rule drafted from that exchange (the conversation's own provider, fast
 * tier, billed to the thread as origin `memory`), which the user edits, and
 * the choice of where it goes: this workspace's CLAUDE.local.md (the
 * default) or the project's CLAUDE.md. "Remember it" appends the rule under
 * "## Remembered in Talk"; the toast that follows offers Undo for 12 s, and
 * the Companion's "follows" row re-reads the files.
 */
import { useEffect, useRef, useState } from "react";
import { BookmarkPlus } from "lucide-react";
import { ModalShell } from "../ModalShell";
import { Button } from "../controls/Button";
import { OptionList } from "../controls/OptionList";
import { SheetFoot, SheetHead, SheetTitle } from "../controls/Sheet";
import { FIELD, FIELD_LABEL, SHEET_BODY, SHEET_FRAME } from "../../lib/sheetStyles";
import { pushToast } from "../Toasts";
import { ipc } from "../../lib/ipc";
import { tourId } from "../../lib/tour/ids";
import type { ChatMessage, InstructionTarget } from "../../lib/types";
import {
  MAX_RULE_CHARS,
  TARGETS,
  UNDO_MS,
  draftFailureNote,
  draftNote,
  rememberError,
  requestRuleDraft,
  targetFile,
} from "../../lib/rememberRule";
import { useInstructionsStore } from "../../stores/instructionsStore";

interface Props {
  workspaceId: string;
  workspacePath: string;
  threadId: string;
  messageId: number;
  messages: ChatMessage[];
  /** The model the conversation runs on when its answer names none. */
  fallbackModel: string;
  onClose: () => void;
}

/** The answer's model after the ask, else the conversation's. */
function exchangeModel(messages: ChatMessage[], askId: number, fallback: string): string {
  const at = messages.findIndex((m) => m.id === askId);
  for (const m of messages.slice(at + 1)) {
    if (m.role === "user") break;
    if (m.role === "assistant" && m.model) return m.model;
  }
  return fallback;
}

export function RememberSheet({ workspaceId, workspacePath, threadId, messageId, messages, fallbackModel, onClose }: Props) {
  const bump = useInstructionsStore((s) => s.bump);
  const [rule, setRule] = useState("");
  const [drafting, setDrafting] = useState(true);
  const [note, setNote] = useState<{ text: string; tone: "mute" | "sage" } | null>(null);
  const [target, setTarget] = useState<InstructionTarget>("local");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  // Once the user types, a late draft never overwrites the field.
  const typed = useRef(false);
  const inFlight = useRef(false);

  useEffect(() => {
    let live = true;
    void requestRuleDraft({
      threadId,
      workspaceId,
      model: exchangeModel(messages, messageId, fallbackModel),
      messages,
      askId: messageId,
    }).then((out) => {
      if (!live) return;
      setDrafting(false);
      if ("failure" in out) {
        setNote({ text: draftFailureNote(out.failure), tone: "sage" });
        return;
      }
      setNote({ text: draftNote(out.model, out.costUsd), tone: "mute" });
      if (!typed.current) setRule(out.rule);
    });
    return () => {
      live = false;
    };
    // Once, for the turn the sheet opened on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const text = rule.replace(/\s+/g, " ").trim();
  const canSave = text.length > 0 && !busy;

  async function undo(to: InstructionTarget, previous: string | null, written: string) {
    const file = targetFile(to);
    try {
      await ipc.undoAppendInstruction(workspacePath, to, previous, written);
      bump(workspaceId);
      pushToast({ level: "success", title: `The rule is out of ${file}.` });
    } catch (e) {
      pushToast({ level: "error", title: "Couldn't undo the rule.", body: rememberError(e) });
    }
  }

  async function save() {
    if (!canSave || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    const to = target;
    const file = targetFile(to);
    try {
      const done = await ipc.appendInstruction(workspacePath, to, text);
      bump(workspaceId);
      onClose();
      pushToast({
        level: "success",
        title: `Remembered in ${file}.`,
        body: "Talk follows it from the next turn.",
        timeout: UNDO_MS,
        action: { label: "Undo", onClick: () => void undo(to, done.previous, done.written) },
      });
    } catch (e) {
      setError(rememberError(e));
      inFlight.current = false;
      setBusy(false);
    }
  }

  return (
    <ModalShell onClose={onClose} closeOnBackdrop={false} ariaLabel="Remember this" panelClassName="w-full max-w-[520px]" initialFocus={inputRef}>
      <div data-tour="talk-remember-sheet" className={`${SHEET_FRAME} w-full`}>
        <SheetHead onClose={onClose}>
          <span title="Remember this" className="inline-flex text-octo-mute">
            <BookmarkPlus size={14} strokeWidth={1.75} aria-hidden />
          </span>
          <span className="octo-label">Remember this</span>
        </SheetHead>
        <div className={SHEET_BODY}>
          <SheetTitle
            title="A rule Talk keeps from now on"
            lead="One line, added under “Remembered in Talk” in the file you choose. Every later conversation here reads it."
          />
          <label htmlFor="remember-rule" className={`mt-5 ${FIELD_LABEL}`}>
            The rule
          </label>
          <input
            id="remember-rule"
            ref={inputRef}
            data-tour="talk-remember-rule"
            value={rule}
            maxLength={MAX_RULE_CHARS}
            placeholder={drafting ? "Drafting a rule from this exchange…" : "Write one rule, in a sentence"}
            onChange={(e) => {
              typed.current = true;
              setRule(e.target.value);
              setError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void save();
              }
            }}
            className={`${FIELD} h-9`}
          />
          {note && (
            <p
              data-tour="talk-remember-note"
              className={`octo-rise-in mt-1.5 text-[12px] leading-[1.45] ${note.tone === "sage" ? "text-octo-sage" : "text-octo-mute"}`}
            >
              {note.text}
            </p>
          )}
          <div className={`mt-4 ${FIELD_LABEL}`}>
            Where it goes
          </div>
          <div data-tour="talk-remember-target">
            <OptionList
              options={TARGETS}
              value={target}
              onChoose={(t) => {
                setTarget(t);
                setError(null);
              }}
              ariaLabel="Where the rule goes"
              autoFocus={false}
            />
          </div>
          {error && (
            <p role="alert" className="octo-rise-in mt-3 text-[12.5px] leading-[1.5] text-octo-rouge">
              {error}
            </p>
          )}
        </div>
        <SheetFoot keys="↵ remember · Esc close">
          <Button variant="quiet" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="ink" disabled={!canSave} tour={tourId("talk-remember-save")} onClick={() => void save()}>
            Remember it
          </Button>
        </SheetFoot>
      </div>
    </ModalShell>
  );
}
