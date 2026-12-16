import { useEffect, useRef, type ReactNode } from "react";
import { ModalShell } from "../ModalShell";
import { Button } from "../controls/Button";
import { SheetFoot, SheetHead } from "../controls/Sheet";
import { SHEET_FRAME } from "../../lib/sheetStyles";
import { isExpandChord } from "../../lib/composerRoom";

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
  /** The sheet's size: the canvas's width and most of its height. */
  size: { w: number; h: number };
}

/**
 * The draft, expanded to read and edit (#1714): the composer's text in a
 * sheet at the canvas's width and most of its height, the caret where it
 * was. Return (Esc, Done, a click outside, ⌘⌥E) keeps every edit, since it
 * is the composer's own draft. Here ↵ is a new line, as in any editor this
 * size; ⌘↵ or Send uses the composer's Send, with its rules (a draft holding
 * an agent's brief never runs as a shell command, a held key's repeats never
 * send). Nothing is sent from here otherwise.
 */
export function DraftSheet({ value, onChange, caret, onDone, onSend, canSend, readOnly, note, onPaste, size }: Props) {
  const taRef = useRef<HTMLTextAreaElement>(null);

  // The caret where it was in the composer, and in view.
  useEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(caret.start, caret.end);
    if (caret.start === 0) ta.scrollTop = 0;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const done = () => {
    const ta = taRef.current;
    onDone({ start: ta?.selectionStart ?? value.length, end: ta?.selectionEnd ?? value.length });
  };

  return (
    <ModalShell onClose={done} ariaLabel="The draft, expanded" initialFocus={taRef}>
      <div
        data-tour="talk-draft-sheet"
        className={`${SHEET_FRAME} flex max-w-[calc(100vw-48px)] flex-col`}
        style={{ width: size.w, height: size.h }}
      >
        <SheetHead>
          <span className="octo-label">Draft</span>
        </SheetHead>
        {note && (
          <div className="flex items-center gap-2 border-b border-octo-hairline-soft px-5 py-2 text-[12.5px] text-octo-sage">
            {note}
          </div>
        )}
        <textarea
          ref={taRef}
          aria-label="Message"
          value={value}
          readOnly={readOnly}
          onChange={(e) => onChange(e.target.value)}
          onPaste={onPaste}
          onKeyDown={(e) => {
            if (isExpandChord(e)) {
              e.preventDefault();
              e.stopPropagation();
              done();
              return;
            }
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
