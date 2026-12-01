/**
 * Definition picker — shown when workspace search finds more than one
 * plausible declaration of a symbol and none of them clearly wins.
 *
 * Without a language server the ranking in `lib/definitionSearch.ts` can be
 * confident (one candidate, or one that beats the rest by a full tier) or it
 * can be genuinely unsure. This surface is what "unsure" looks like: the
 * reader picks, in one keystroke, instead of being dropped somewhere plausible
 * and having to work out where they landed.
 */

import { Command } from "cmdk";
import { useEffect, useRef } from "react";
import type { DefinitionCandidate } from "../../lib/definitionSearch";
import { ModalShell } from "../ModalShell";
import { PALETTE_FRAME, PALETTE_QUERY, PALETTE_ROW } from "../../lib/sheetStyles";

interface Props {
  /** The symbol the reader asked about — shown so the list has a subject. */
  symbol: string;
  candidates: DefinitionCandidate[];
  onPick: (candidate: DefinitionCandidate) => void;
  onClose: () => void;
}

export function DefinitionPicker({ symbol, candidates, onPick, onClose }: Props) {
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    listRef.current?.focus();
  }, []);

  return (
    <ModalShell onClose={onClose} align="top" topOffset="pt-[16vh]" ariaLabel="Go to definition">
      <div className={`${PALETTE_FRAME} w-[620px] max-w-[92vw]`}>
        <Command loop shouldFilter={false}>
          <div className={PALETTE_QUERY}>
            <span className="octo-label shrink-0">Definitions</span>
            <span className="truncate font-mono text-[13px] text-octo-ivory">{symbol}</span>
            <span className="ml-auto shrink-0 font-mono text-[11px] text-octo-mute">
              {candidates.length} candidates
            </span>
          </div>
          <Command.List
            ref={listRef}
            className="max-h-[380px] overflow-y-auto py-1.5"
            // cmdk owns arrow/Enter once something inside has focus.
            tabIndex={-1}
          >
            {candidates.map((c) => (
              <Command.Item
                key={`${c.file}:${c.line}`}
                value={`${c.file}:${c.line}`}
                onSelect={() => onPick(c)}
                className={`${PALETTE_ROW} flex-col items-stretch gap-0.5 py-1.5 text-[12.5px]`}
              >
                <div className="flex items-baseline gap-2">
                  <span className="truncate font-mono text-[12px] text-octo-ivory">{c.file}</span>
                  <span className="shrink-0 font-mono text-[11px] text-octo-sage">:{c.line}</span>
                </div>
                <div className="truncate font-mono text-[11px] leading-[1.5] text-octo-sage">{c.preview}</div>
              </Command.Item>
            ))}
          </Command.List>
        </Command>
      </div>
    </ModalShell>
  );
}
