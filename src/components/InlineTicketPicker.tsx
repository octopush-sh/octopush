import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight } from "lucide-react";
import { ACTIVE_ROW } from "../lib/menuStyles";
import { SEGMENT_TRAY, segmentClass } from "./controls/SegmentedControl";
import type { Issue, StatusCategory, TrackerKind } from "../lib/types";
import { ipc } from "../lib/ipc";
import { isIssueKey } from "../lib/detectIssueKey";
import { pickerListCopy } from "../lib/issueTrackerSelectors";

const STATUS_DOT: Record<StatusCategory, string> = {
  todo: "text-octo-mute",
  inProgress: "text-state-blue",
  done: "text-octo-verdigris",
  unknown: "text-octo-sage",
};

interface Props {
  candidates: Issue[];
  projectKey: string | null;
  /** The project whose tracker verifies a typed key (#1127). */
  projectId?: string | null;
  /** The project's tracker: Epiku's list is the project's open stories, not
   *  the user's assigned tickets (#1283). */
  tracker?: TrackerKind | null;
  onPick: (key: string) => void;
  onCancel: () => void;
}

export function InlineTicketPicker({ candidates, projectKey, projectId = null, tracker = null, onPick, onCancel }: Props) {
  const copy = pickerListCopy(tracker);
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<"project" | "all">(projectKey ? "project" : "all");
  const [highlight, setHighlight] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => { inputRef.current?.focus(); }, []);

  const results = useMemo(() => {
    const scoped =
      scope === "project" && projectKey
        ? candidates.filter((i) => i.key.startsWith(projectKey + "-"))
        : candidates;
    if (!query) return scoped.slice(0, 8);
    const q = query.toLowerCase();
    return scoped
      .filter((i) => i.key.toLowerCase().includes(q) || i.summary.toLowerCase().includes(q))
      .slice(0, 8);
  }, [candidates, scope, projectKey, query]);

  useEffect(() => { setHighlight(0); }, [query, scope]);

  const showFallback = results.length === 0 && isIssueKey(query);

  async function pickFallback() {
    try {
      await ipc.getIssue(query, projectId);
      onPick(query);
    } catch {
      // Quiet — surface remains the picker; user can clear and retry.
    }
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Escape") { e.preventDefault(); onCancel(); return; }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setHighlight((h) => Math.min(h + 1, results.length - 1));
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      setHighlight((h) => Math.max(h - 1, 0));
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (showFallback) { void pickFallback(); return; }
      const picked = results[highlight];
      if (picked) onPick(picked.key);
    }
  }

  return (
    <div>
      {/* Scope: the small segmented control's look (Atelier, refined,
          #1352), kept as toggle buttons; no pills. */}
      <div className="mb-2.5 flex items-center gap-2">
        <span className="octo-label">Scope</span>
        <div className={`${SEGMENT_TRAY} inline-flex`}>
          <button
            type="button"
            onClick={() => setScope("project")}
            aria-pressed={scope === "project"}
            className={segmentClass({ chosen: scope === "project", size: "sm", mono: true })}
            disabled={!projectKey}
            title={projectKey ?? ""}
          >
            {projectKey ?? "—"}
          </button>
          <button
            type="button"
            onClick={() => setScope("all")}
            aria-pressed={scope === "all"}
            className={segmentClass({ chosen: scope === "all", size: "sm" })}
          >
            All
          </button>
        </div>
      </div>

      {/* Input */}
      <div className="relative">
        <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 font-mono text-octo-brass">
          ⟶
        </span>
        <input
          ref={inputRef}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder="search by key or summary…"
          className="h-8 w-full rounded-control border border-octo-border-strong bg-octo-onyx pl-8 pr-14 font-mono text-[12px] text-octo-ivory outline-none transition-colors duration-[var(--dur-quick)] placeholder:font-sans placeholder:text-[13px] placeholder:text-octo-mute focus:border-octo-brass"
        />
        <button
          type="button"
          onClick={onCancel}
          title="Cancel (Esc)"
          className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded-control px-1.5 font-mono text-[10.5px] text-octo-mute transition-colors hover:bg-octo-panel-2 hover:text-octo-ivory"
        >
          Esc
        </button>
      </div>

      {/* Hints */}
      <div className="mt-1.5 flex gap-3 font-mono text-[10.5px] text-octo-mute">
        <span>↑↓ navigate</span>
        <span>↵ select</span>
        <span>Esc cancel</span>
      </div>

      {/* Results */}
      <div className="mt-2.5 border-t border-octo-hairline-soft pt-1.5">
        {results.map((r, idx) => (
          <button
            key={r.key}
            type="button"
            onClick={() => onPick(r.key)}
            onMouseEnter={() => setHighlight(idx)}
            // Square on the left, where the inset brass edge runs straight.
            className={`flex h-8 w-full items-center gap-2 rounded-r-control px-2 text-left transition-colors duration-[var(--dur-quick)] ${
              idx === highlight ? ACTIVE_ROW : ""
            }`}
          >
            <span
              aria-hidden
              className={`h-[6px] w-[6px] rounded-full ${STATUS_DOT[r.statusCategory]}`}
              style={{ background: "currentColor" }}
            />
            <span className="font-mono text-[11.5px] text-octo-ivory">{r.key}</span>
            <span className="flex-1 truncate text-[12.5px] text-octo-sage">{r.summary}</span>
            <span className="shrink-0 text-[12px] text-octo-mute">{r.statusName}</span>
          </button>
        ))}

        {showFallback && (
          <div className="mt-1 border-t border-octo-hairline-soft pt-1.5">
            <button
              type="button"
              onClick={() => void pickFallback()}
              aria-label={`Use ${query}`}
              className={`flex h-8 w-full items-center gap-2 rounded-r-control px-2 text-left ${ACTIVE_ROW}`}
            >
              <span
                aria-hidden
                className="h-[6px] w-[6px] rounded-full text-octo-mute"
                style={{ background: "currentColor" }}
              />
              <span className="font-mono text-[11.5px] text-octo-ivory">{query}</span>
              <span className="flex-1 truncate text-[12.5px] text-octo-sage">
                ({copy.notListed} — verified on link)
              </span>
              <span className="flex shrink-0 items-center gap-1 text-[12.5px] font-medium text-octo-ivory">
                Use <ArrowRight size={13} aria-hidden className="text-octo-brass" />
              </span>
            </button>
          </div>
        )}

        {results.length === 0 && !showFallback && (
          <p className="px-2 py-1.5 text-[12.5px] text-octo-mute">
            {copy.noMatches}
          </p>
        )}
      </div>
    </div>
  );
}
