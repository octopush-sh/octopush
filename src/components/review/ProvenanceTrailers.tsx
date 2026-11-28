/**
 * ProvenanceTrailers — the commit box's "Add provenance trailers" (#1262).
 *
 * A per-project switch, off by default. On, it shows the trailers the next
 * commit (or amend) will carry, one per distinct model that changed a file
 * in it, each with a way to leave it out, and the project's trailer format.
 * The parent passes the kept trailers to Commit; nothing is added while off.
 */

import { useEffect, useMemo, useState } from "react";
import { X } from "lucide-react";
import { ipc } from "../../lib/ipc";
import {
  DEFAULT_TRAILER_FORMAT,
  commitPaths,
  loadWriters,
  provenanceTrailers,
  trailerFormatError,
  type Writer,
} from "../../lib/provenanceTrailers";

interface Props {
  workspaceId: string;
  workspacePath: string;
  /** Paths of the staged files. */
  staged: string[];
  /** The last commit's sha while Amend is on, else null. */
  amendSha: string | null;
  message: string;
  disabled?: boolean;
  /** The trailers the commit should carry (empty while off). */
  onTrailers: (trailers: string[]) => void;
}

export function ProvenanceTrailers({ workspaceId, workspacePath, staged, amendSha, message, disabled, onTrailers }: Props) {
  // undefined = not read yet; null = off.
  const [format, setFormat] = useState<string | null | undefined>(undefined);
  const [draft, setDraft] = useState(DEFAULT_TRAILER_FORMAT);
  const [found, setFound] = useState<{ writers: Writer[]; paths: string[] } | null>(null);
  const [dropped, setDropped] = useState<string[]>([]);
  const on = format != null;
  const stagedKey = staged.join("\n");

  useEffect(() => {
    let alive = true;
    setFormat(undefined);
    ipc.provenanceTrailerFormat(workspaceId)
      .then((f) => {
        if (!alive) return;
        setFormat(f);
        if (f) setDraft(f);
      })
      .catch(() => { if (alive) setFormat(null); });
    return () => { alive = false; };
  }, [workspaceId]);

  useEffect(() => {
    setFound(null);
    setDropped([]);
    if (!on) return;
    let alive = true;
    void Promise.all([loadWriters(workspaceId), commitPaths(workspacePath, stagedKey ? stagedKey.split("\n") : [], amendSha)])
      .then(([writers, paths]) => { if (alive) setFound({ writers, paths }); })
      .catch(() => { if (alive) setFound({ writers: [], paths: [] }); });
    return () => { alive = false; };
  }, [on, workspaceId, workspacePath, stagedKey, amendSha]);

  const all = useMemo(
    () => (format && found ? provenanceTrailers(found.writers, found.paths, format, message) : []),
    [format, found, message],
  );
  const kept = useMemo(() => all.filter((t) => !dropped.includes(t)), [all, dropped]);
  const keptKey = kept.join("\n");
  useEffect(() => {
    onTrailers(keptKey ? keptKey.split("\n") : []);
  }, [keptKey, onTrailers]);

  const error = trailerFormatError(draft);

  function toggle(next: boolean) {
    const value = next ? (error ? DEFAULT_TRAILER_FORMAT : draft.trim()) : null;
    const before = format;
    setFormat(value);
    if (value) setDraft(value);
    ipc.setProvenanceTrailerFormat(workspaceId, value).catch(() => setFormat(before));
  }

  function saveDraft() {
    if (error || !format || draft.trim() === format) return;
    const value = draft.trim();
    const before = format;
    setFormat(value);
    ipc.setProvenanceTrailerFormat(workspaceId, value).catch(() => setFormat(before));
  }

  if (format === undefined) return null;

  return (
    <div className="space-y-1.5" data-tour="review-provenance">
      <label
        className="flex items-center gap-2 text-[11px] text-octo-sage"
        title="For this project: commits made here name each model that changed their files"
      >
        <input
          type="checkbox"
          checked={on}
          disabled={disabled}
          onChange={(e) => toggle(e.target.checked)}
          aria-label="Add provenance trailers"
          className="accent-octo-brass focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass"
        />
        Add provenance trailers
      </label>
      {on && (
        <div className="octo-rise-in space-y-1 pl-5">
          <input
            type="text"
            value={draft}
            disabled={disabled}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={saveDraft}
            onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
            aria-label="Trailer format"
            title="The trailer format for this project: {model} and {tool} are filled in"
            spellCheck={false}
            data-tour="review-provenance-format"
            className="w-full rounded border border-octo-border-strong bg-octo-onyx px-1.5 py-0.5 font-mono text-[10px] text-octo-ivory outline-none transition-colors focus-visible:ring-1 focus-visible:ring-octo-brass disabled:opacity-50"
          />
          {error && <div className="font-mono text-[9px] text-octo-rouge">{error}</div>}
          {found && (
            kept.length === 0 ? (
              <div className="font-serif text-[11px] text-octo-mute">
                {all.length === 0 ? "No agent changed these files." : "Every trailer left out."}
              </div>
            ) : (
              <ul className="space-y-0.5" data-tour="review-provenance-trailers">
                {kept.map((t) => (
                  <li key={t} className="octo-rise-in group flex items-center gap-1">
                    <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-octo-sage" title={t}>
                      {t}
                    </span>
                    <button
                      type="button"
                      onClick={() => setDropped((d) => [...d, t])}
                      disabled={disabled}
                      aria-label={`Leave out ${t}`}
                      title="Leave this trailer out of the commit"
                      className="shrink-0 rounded p-0.5 text-octo-mute transition-colors hover:text-octo-rouge disabled:opacity-40 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass"
                    >
                      <X size={10} />
                    </button>
                  </li>
                ))}
              </ul>
            )
          )}
        </div>
      )}
    </div>
  );
}
