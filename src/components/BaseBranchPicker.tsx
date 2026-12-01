import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronDown, GitBranch } from "lucide-react";
import { MenuSurface } from "./MenuSurface";
import { FOCUS_RING } from "./controls/Button";

/** Above this many branches the menu pins a filter input at the top. */
const FILTER_THRESHOLD = 8;

interface Props {
  /** Local branches, repo default first (as returned by `ipc.listBranches`). */
  branches: string[];
  /** Remote-tracking branches, fully qualified (`origin/dev`). Selecting one
   *  passes the full name through — the backend accepts it as a base. */
  remoteBranches?: string[];
  /** Currently selected base branch, or null while loading / unavailable. */
  value: string | null;
  onSelect: (branch: string) => void;
  /** `inline` (the default): a quiet mono label. `fact`: the keyed fact of
   *  Atelier, refined (#1352, spec §3.2), "From" over the mono branch with a
   *  chevron, as the New mission sheet shows it. The menu is the same. */
  variant?: "inline" | "fact";
}

const LABEL =
  "inline-flex items-center gap-1.5 font-mono text-[10px] tracking-[0.2em] text-octo-sage";

/**
 * Quiet inline control for the workspace creator's branch preview row:
 * shows the base branch the new workspace will start from and, on click,
 * opens the house menu (MenuSurface chrome) to pick any local branch.
 * With no branches to offer it degrades to a static label.
 */
export function BaseBranchPicker({ branches, remoteBranches = [], value, onSelect, variant = "inline" }: Props) {
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null);
  const label = value ?? "default";
  const fact = variant === "fact";
  const empty = branches.length === 0 && remoteBranches.length === 0;

  // The keyed fact: its key in the label voice over the mono value, the
  // icon mute (brass while the menu is open), a chevron when there is a list.
  const factBody = (
    <>
      <GitBranch
        size={14}
        aria-hidden
        className={`shrink-0 transition-colors duration-[var(--dur-quick)] ${menuAt ? "text-octo-brass" : "text-octo-mute"}`}
      />
      <span className="flex min-w-0 flex-col items-start gap-1">
        <span className="octo-label leading-none">From</span>
        <span className="octo-tabular max-w-[168px] truncate font-mono text-[12px] leading-[1.3] text-octo-ivory">{label}</span>
      </span>
      {!empty && <ChevronDown size={11} aria-hidden className="-ml-0.5 shrink-0 self-center text-octo-mute" />}
    </>
  );

  if (fact && empty) {
    return (
      <div role="group" aria-label={`From: ${label}`} title={`Base branch: ${label} — the new branch starts from here`} className="flex items-center gap-2 px-2 py-1.5">
        {factBody}
      </div>
    );
  }

  if (empty) {
    return (
      <span className={LABEL}>
        <GitBranch size={10} className="shrink-0" />
        <span className="max-w-[28ch] truncate" title={label}>
          {label}
        </span>
      </span>
    );
  }

  return (
    <>
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={menuAt !== null}
        title={`Base branch: ${label} — the new branch starts from here`}
        onClick={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          setMenuAt({ x: rect.left, y: rect.bottom + 4 });
        }}
        aria-label={fact ? `From: ${label}` : undefined}
        className={
          fact
            ? `flex items-center gap-2 rounded-control border px-2 py-1.5 text-left transition-colors duration-[var(--dur-quick)] ${FOCUS_RING} ${
                menuAt ? "border-octo-hairline-soft bg-octo-panel-2" : "border-transparent hover:border-octo-hairline-soft hover:bg-octo-panel-2"
              }`
            : `${LABEL} rounded-sm transition-colors duration-[220ms] hover:text-octo-brass focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass`
        }
      >
        {fact ? (
          factBody
        ) : (
          <>
            <GitBranch size={10} className="shrink-0" />
            <span className="max-w-[28ch] truncate">{label}</span>
          </>
        )}
      </button>
      {menuAt && (
        <BranchMenu
          branches={branches}
          remoteBranches={remoteBranches}
          value={value}
          x={menuAt.x}
          y={menuAt.y}
          onSelect={(b) => {
            onSelect(b);
            setMenuAt(null);
          }}
          onDismiss={() => setMenuAt(null)}
        />
      )}
    </>
  );
}

function BranchMenu({
  branches,
  remoteBranches,
  value,
  x,
  y,
  onSelect,
  onDismiss,
}: {
  branches: string[];
  remoteBranches: string[];
  value: string | null;
  x: number;
  y: number;
  onSelect: (branch: string) => void;
  onDismiss: () => void;
}) {
  const [query, setQuery] = useState("");
  const filterable = branches.length + remoteBranches.length > FILTER_THRESHOLD;
  const q = query.trim().toLowerCase();
  const matches = (b: string) => b.toLowerCase().includes(q);
  const visible = q ? branches.filter(matches) : branches;
  const visibleRemote = q ? remoteBranches.filter(matches) : remoteBranches;

  // MenuSurface (useMenuChrome) focuses the first menuitem on open; when the
  // filter input exists it must win instead. MenuSurface is a child component,
  // so its layout effect runs before this one — this reclaims focus last.
  const inputRef = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Bring the currently selected branch into view when the menu opens — with
  // a long, scrollable list it could otherwise sit below the fold.
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>('[data-selected="true"]')
      ?.scrollIntoView?.({ block: "nearest" });
  }, []);

  return (
    <MenuSurface x={x} y={y} ariaLabel="Choose base branch" onDismiss={onDismiss}>
      {filterable && (
        <div className="border-b border-octo-hairline px-3 pb-1.5 pt-0.5">
          <input
            ref={inputRef}
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter branches"
            aria-label="Filter branches"
            className="w-full bg-transparent font-mono text-[11px] text-octo-ivory outline-none placeholder:font-mono placeholder:not-italic placeholder:text-octo-mute"
          />
        </div>
      )}
      <div ref={listRef} className="max-h-[40vh] overflow-y-auto">
        {visible.map((branch) => (
          <BranchItem key={branch} branch={branch} selected={branch === value} onSelect={onSelect} />
        ))}
        {visibleRemote.length > 0 && (
          <>
            {visible.length > 0 && (
              <div role="separator" className="my-1 border-t border-octo-hairline" />
            )}
            <div className="px-3 pb-1 pt-1.5 font-mono text-[9px] uppercase tracking-[0.25em] text-octo-mute">
              REMOTE
            </div>
            {visibleRemote.map((branch) => (
              <BranchItem
                key={branch}
                branch={branch}
                selected={branch === value}
                onSelect={onSelect}
              />
            ))}
          </>
        )}
        {visible.length === 0 && visibleRemote.length === 0 && (
          <div className="px-3 py-2 font-mono text-[11px] text-octo-mute">
            No branches match
          </div>
        )}
      </div>
    </MenuSurface>
  );
}

function BranchItem({
  branch,
  selected,
  onSelect,
}: {
  branch: string;
  selected: boolean;
  onSelect: (branch: string) => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      title={branch}
      data-selected={selected || undefined}
      onClick={() => onSelect(branch)}
      className={`flex w-full items-center gap-2 px-3 py-2 font-mono text-[11px] transition hover:bg-[var(--brass-ghost)] hover:text-octo-brass ${
        selected ? "text-octo-brass" : "text-octo-sage"
      }`}
    >
      <span className="flex w-3 shrink-0 items-center justify-center">
        {selected && <Check size={12} className="text-octo-brass" />}
      </span>
      <span className="truncate">{branch}</span>
    </button>
  );
}
