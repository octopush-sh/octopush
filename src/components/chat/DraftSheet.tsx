import { useEffect, useRef, type ReactNode } from "react";
import { ModalShell } from "../ModalShell";
import { Button } from "../controls/Button";
import { SheetFoot, SheetHead } from "../controls/Sheet";
import { SHEET_FRAME } from "../../lib/sheetStyles";
import { isExpandChord } from "../../lib/composerRoom";
import { scrollCaretIntoView } from "../../lib/caretScroll";

/** Where the caret (and the selection) sits in the draft. */
export interface DraftCaret {
  start: number;
  end: number;
}

interface Props {
  /** The composer's draft: one text, edited here or there. */
  value: string;
  onChange: (value: string) => void;
  /** Where the caret was in the composer; it opens there. */
  caret: DraftCaret;
  /** Esc, Done, a click outside or ⌘⌥E: back to the composer, with the
   *  caret where it is here. Nothing is sent. */
  onDone: (caret: DraftCaret) => void;
  /** The composer's own Send: same path, same rules. */
  onSend: () => void;
  /** Whether Send can be used now (the composer's own answer). */
  canSend: boolean;
  /** While a turn runs the draft can be read, not changed. */
  readOnly: boolean;
  /** The composer's line about the draft (a hand-off's provenance, or why
   *  Send ran nothing), shown here too. */
  note: ReactNode | null;
  onPaste?: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void;
  /** The images that go with the draft (the composer's attachment tray), so
   *  Send here never sends what can't be seen. */
  attachments?: ReactNode;
  /** A brief seeded while the sheet is open: the caret goes to its start and
   *  the focus stays here (`seq` tells one request from the next). */
  caretRequest?: { pos: number; seq: number } | null;
  /** The sheet's size: the canvas's width and most of its height. */
  size: { w: number; h: number };
}

/**
 * The draft, expanded to read and edit (#1714): the composer's text in a
 * sheet at the canvas's width and most of its height, the caret where it
 * was, and the images that go with it. Return (Esc, Done, a click outside,
 * ⌘⌥E anywhere on the sheet) keeps every edit, since it
 * is the composer's own draft. Here ↵ is a new line, as in any editor this
 * size; ⌘↵ or Send uses the composer's Send, with its rules (a draft holding
 * an agent's brief never runs as a shell command, a held key's repeats never
 * send). Nothing is sent from here otherwise.
 */
export function DraftSheet({
  value,
  onChange,
  caret,
  onDone,
  onSend,
  canSend,
  readOnly,
  note,
  onPaste,
  attachments,
  caretRequest,
  size,
}: Props) {
  const taRef = useRef<HTMLTextAreaElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);

  // The caret where it was in the composer, and in view (WebKit doesn't
  // scroll to it on its own).
  useEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(caret.start, caret.end);
    scrollCaretIntoView(ta, caret.end);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A brief seeded while open is read from its start, here.
  useEffect(() => {
    const ta = taRef.current;
    if (!ta || !caretRequest) return;
    const pos = Math.min(caretRequest.pos, ta.value.length);
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(pos, pos);
    scrollCaretIntoView(ta, pos);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [caretRequest?.seq]);

  const done = () => {
    const ta = taRef.current;
    onDone({ start: ta?.selectionStart ?? value.length, end: ta?.selectionEnd ?? value.length });
  };

  return (
    <ModalShell onClose={done} ariaLabel="The draft, expanded" initialFocus={taRef}>
      <div
        ref={frameRef}
        data-tour="talk-draft-sheet"
        className={`${SHEET_FRAME} flex max-w-[calc(100vw-48px)] flex-col`}
        style={{ width: size.w, height: size.h }}
        // ⌘⌥E returns from anywhere on the sheet (the draft, Done, Send),
        // never from a dialog opened over it (an image's preview, portaled
        // outside this frame).
        onKeyDown={(e) => {
          if (!isExpandChord(e) || !frameRef.current?.contains(e.target as Node)) return;
          e.preventDefault();
          e.stopPropagation();
          done();
        }}
      >
        <SheetHead>
          <span className="octo-label">Draft</span>
        </SheetHead>
        {note && (
          <div className="flex items-center gap-2 border-b border-octo-hairline-soft px-5 py-2 text-[12.5px] text-octo-sage">
            {note}
          </div>
        )}
        {attachments}
        <textarea
          ref={taRef}
          aria-label="Message"
          value={value}
          readOnly={readOnly}
          onChange={(e) => onChange(e.target.value)}
          onPaste={onPaste}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey) {
              e.preventDefault();
              e.stopPropagation();
              // As the composer's ↵: a held key sends once, never again on
              // its repeats; the Send path itself says what can't go.
              if (e.repeat) return;
              onSend();
            }
          }}
          placeholder="Ask anything.  @ file · / skill · $ command"
          className="min-h-0 w-full flex-1 resize-none bg-transparent px-5 py-4 font-sans text-[14px] leading-[1.5] text-octo-ivory outline-none placeholder:font-sans placeholder:text-octo-mute"
        />
        <SheetFoot keys="⌘↵ send · Esc back to the composer">
          <Button variant="ghost" onClick={done} title="Back to the composer, with your edits (Esc)">
            Done
          </Button>
          <Button
            variant="ink"
            kbd="⌘↵"
            onClick={onSend}
            disabled={!canSend}
            title="Send (⌘↵)"
            aria-label="Send (⌘↵)"
          >
            Send
          </Button>
        </SheetFoot>
      </div>
    </ModalShell>
  );
}
