import { useMemo, useRef, useState } from "react";
import { Plus, X, Pencil, Check, Search, ClipboardCopy, Pin, PinOff, RefreshCw } from "lucide-react";
import { CompanionSection } from "./CompanionSection";
import { CompanionLink } from "./CompanionLink";
import { COMPANION_ICON_BTN } from "../lib/companionStyles";
import { tourId } from "../lib/tour/ids";
import { useTourStore } from "../stores/tourStore";

export interface CompanionHistoryChat {
  id: string;
  title: string;
  meta: string;
  pinned?: boolean;
}

interface Props {
  chats: CompanionHistoryChat[];
  activeChatId: string | null;
  onSelectChat: (id: string) => void;
  onNewChat: () => void;
  onDeleteChat?: (id: string) => void;
  onRenameChat?: (id: string, title: string) => void;
  /** Ask the fast tier for a fresh title (#1137). Resolves once it's settled. */
  onRegenerateTitle?: (id: string) => Promise<unknown> | void;
  /** Export a conversation (e.g. copy as Markdown). */
  onExportChat?: (id: string) => void;
  /** Pin/unpin a conversation to the top of the list. */
  onPinChat?: (id: string, pinned: boolean) => void;
  /** The threads with an in-flight turn — each shows a live pulse dot. */
  streamingChatIds?: string[];
}

export function CompanionHistory({
  chats,
  activeChatId,
  onSelectChat,
  onNewChat,
  onDeleteChat,
  onRenameChat,
  onRegenerateTitle,
  onExportChat,
  onPinChat,
  streamingChatIds,
}: Props) {
  // A tour pointing into a row's actions shows them, as a hover would.
  const tourTarget = useTourStore((s) => s.target);
  // Rows whose title is being regenerated (the action waits, disabled).
  const [regenerating, setRegenerating] = useState<ReadonlySet<string>>(new Set());
  function regenerate(id: string) {
    if (!onRegenerateTitle || regenerating.has(id)) return;
    setRegenerating((s) => new Set(s).add(id));
    void Promise.resolve(onRegenerateTitle(id))
      .catch(() => {})
      .finally(() =>
        setRegenerating((s) => {
          const next = new Set(s);
          next.delete(id);
          return next;
        }),
      );
  }
  // Roving keyboard nav: ↑/↓ move focus between row buttons (M11).
  const listRef = useRef<HTMLUListElement>(null);
  function onRowKeyDown(e: React.KeyboardEvent) {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const rows = Array.from(
      listRef.current?.querySelectorAll<HTMLButtonElement>("[data-row-select]") ?? [],
    );
    const i = rows.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0) return;
    e.preventDefault();
    const next = e.key === "ArrowDown" ? i + 1 : i - 1;
    rows[Math.max(0, Math.min(rows.length - 1, next))]?.focus();
  }
  const [query, setQuery] = useState("");
  // Row-local transient states (one at a time): editing a title / confirming a
  // delete. Keyed by chat id so a re-render keeps the right row in its state.
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [confirmingId, setConfirmingId] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? chats.filter((c) => c.title.toLowerCase().includes(q)) : chats;
  }, [chats, query]);

  function startRename(c: CompanionHistoryChat) {
    setConfirmingId(null);
    setDraft(c.title);
    setEditingId(c.id);
  }
  function saveRename(id: string) {
    const next = draft.trim();
    setEditingId(null);
    if (next) onRenameChat?.(id, next);
  }

  return (
    <CompanionSection
      title="Chats"
      count={chats.length > 0 ? chats.length : null}
      storageKey="chats"
      testId="companion-chats"
      action={
        <button
          type="button"
          onClick={onNewChat}
          aria-label="New conversation"
          title="New conversation"
          className={COMPANION_ICON_BTN}
        >
          <Plus size={13} aria-hidden />
        </button>
      }
    >

      {/* Filter — appears once there are enough conversations to need it. */}
      {chats.length > 4 && (
        // A find field like the rail's: a 26px well on `panel-2`.
        <div className="px-3.5 pb-1.5">
          <label className="flex h-[26px] items-center gap-1.5 rounded-control bg-octo-panel-2 px-2 text-octo-mute focus-within:outline-[1.5px] focus-within:outline-offset-1 focus-within:outline-octo-brass">
            <Search size={12} aria-hidden className="shrink-0" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter conversations"
              aria-label="Filter conversations"
              className="w-full bg-transparent text-[12px] text-octo-ivory outline-none placeholder:text-octo-mute"
            />
          </label>
        </div>
      )}

      <ul
        ref={listRef}
        onKeyDown={onRowKeyDown}
        data-tour="companion-chats-list"
        className="flex flex-col gap-px px-2"
      >
        {chats.length === 0 && (
          <li className="px-1.5 py-1">
            <div className="text-[12.5px] leading-relaxed text-octo-mute">No conversations yet.</div>
            <CompanionLink onClick={onNewChat} className="mt-1">
              Begin a new conversation
            </CompanionLink>
          </li>
        )}
        {chats.length > 0 && filtered.length === 0 && (
          <li className="px-1.5 py-1 text-[12.5px] text-octo-mute">No matches.</li>
        )}
        {filtered.map((c) => {
          const active = c.id === activeChatId;
          const editing = c.id === editingId;
          const confirming = c.id === confirmingId;
          const live = !!streamingChatIds?.includes(c.id);
          return (
            <li key={c.id}>
              {/* The open chat is the list's one raised card (`panel` +
                  `--lift-soft`, spec §3.5); every other row takes `panel-2`
                  only under the pointer, so a hovered row can never look
                  like a second selection. */}
              <div
                data-active={active ? "true" : undefined}
                className={`octo-rise-in group relative flex items-center rounded-control transition-[background-color,box-shadow] duration-[220ms] ease-[var(--ease-octo)] ${
                  active ? "bg-octo-panel shadow-[var(--lift-soft)]" : "hover:bg-octo-panel-2"
                }`}
              >
                {editing ? (
                  <input
                    autoFocus
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onBlur={() => saveRename(c.id)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        saveRename(c.id);
                      }
                      if (e.key === "Escape") setEditingId(null);
                    }}
                    aria-label="Conversation title"
                    className="min-w-0 flex-1 rounded-control bg-transparent px-1.5 py-1.5 text-[12.5px] text-octo-ivory outline-none ring-1 ring-octo-brass"
                  />
                ) : (
                  <button
                    type="button"
                    data-row-select
                    aria-current={active ? "true" : undefined}
                    title={c.title}
                    onClick={() => onSelectChat(c.id)}
                    className="flex min-h-[26px] min-w-0 flex-1 items-center gap-1.5 rounded-control px-1.5 py-1 text-left focus-visible:outline-[1.5px] focus-visible:outline-offset-[-1.5px] focus-visible:outline-octo-brass"
                  >
                    {live && (
                      <span
                        aria-label="Generating"
                        title="Generating…"
                        className="inline-block h-1.5 w-1.5 shrink-0 animate-pulse rounded-full"
                        style={{ background: "var(--color-octo-brass)" }}
                      />
                    )}
                    {!live && c.pinned && (
                      <Pin size={10} className="shrink-0 text-octo-brass" aria-label="Pinned" />
                    )}
                    <span className="min-w-0 flex-1">
                      {/* Two lines, not one: similar titles usually part ways
                          past the first ~35 characters. The full title is the
                          row's tooltip. */}
                      {/* Keyed by the title, so a new one (generated,
                          regenerated, renamed) crossfades in. */}
                      <span
                        key={c.title}
                        data-testid="chat-row-title"
                        className={`octo-fade-in line-clamp-2 break-words text-[12.5px] leading-snug ${
                          active ? "text-octo-ivory" : "text-octo-sage group-hover:text-octo-ivory"
                        }`}
                      >
                        {c.title}
                      </span>
                      <span className="mt-0.5 block font-mono text-[10px] text-octo-mute">
                        {c.meta}
                      </span>
                    </span>
                  </button>
                )}

                {/* Row actions — confirm-delete swaps in over the default set. */}
                {!editing && confirming ? (
                  <span className="flex shrink-0 items-center gap-0.5 pr-0.5">
                    <span className="text-[12px] font-medium text-octo-rouge">Delete?</span>
                    <button
                      type="button"
                      onClick={() => {
                        setConfirmingId(null);
                        onDeleteChat?.(c.id);
                      }}
                      title="Confirm delete"
                      aria-label="Confirm delete"
                      className="flex items-center justify-center rounded p-1 text-octo-rouge transition hover:bg-octo-rouge/15"
                    >
                      <Check size={13} />
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmingId(null)}
                      title="Cancel"
                      aria-label="Cancel delete"
                      className="flex items-center justify-center rounded p-1 text-octo-mute transition hover:text-octo-sage"
                    >
                      <X size={13} />
                    </button>
                  </span>
                ) : !editing ? (
                  // The actions OVERLAY the row's right end on a panel fade
                  // (`.octo-row-actions-fade`) instead of taking width, so
                  // revealing them never rewraps the title (#756). Opacity
                  // only: the buttons stay in the tab order, focus-within
                  // reveals them, and their rings are inset so the row's
                  // rounded edge can't clip them. The overlay itself lets
                  // clicks through, so its fade padding never steals the end
                  // of the title; only the buttons catch the pointer.
                  <span
                    data-testid="chat-row-actions"
                    data-chat-row-actions={c.id}
                    className={`octo-row-actions-fade pointer-events-none absolute inset-y-0 right-0 flex items-center rounded-r-control pl-5 pr-0.5 duration-[220ms] ease-[var(--ease-octo)] group-hover:opacity-100 focus-within:opacity-100 ${
                      tourTarget?.closest?.("[data-chat-row-actions]")?.getAttribute("data-chat-row-actions") === c.id
                        ? "opacity-100"
                        : "opacity-0"
                    }`}
                  >
                    {onPinChat && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onPinChat(c.id, !c.pinned);
                        }}
                        title={c.pinned ? "Unpin conversation" : "Pin conversation"}
                        aria-label={c.pinned ? "Unpin conversation" : "Pin conversation"}
                        className={`pointer-events-auto flex items-center justify-center rounded p-1 transition hover:bg-octo-panel hover:text-octo-ivory focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-octo-brass ${
                          c.pinned ? "text-octo-brass" : "text-octo-mute"
                        }`}
                      >
                        {c.pinned ? <PinOff size={12} /> : <Pin size={12} />}
                      </button>
                    )}
                    {onRenameChat && (
                      <button
                        type="button"
                        onClick={() => startRename(c)}
                        title="Rename conversation"
                        aria-label="Rename conversation"
                        className="pointer-events-auto flex items-center justify-center rounded p-1 text-octo-mute transition hover:bg-octo-panel hover:text-octo-ivory focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-octo-brass"
                      >
                        <Pencil size={12} />
                      </button>
                    )}
                    {onRegenerateTitle && (
                      <button
                        type="button"
                        data-tour={tourId("companion-chat-regenerate-title")}
                        disabled={regenerating.has(c.id)}
                        onClick={(e) => {
                          e.stopPropagation();
                          regenerate(c.id);
                        }}
                        title={regenerating.has(c.id) ? "Regenerating the title…" : "Regenerate title"}
                        aria-label="Regenerate title"
                        className="pointer-events-auto flex items-center justify-center rounded p-1 text-octo-mute transition hover:bg-octo-panel hover:text-octo-ivory disabled:opacity-50 disabled:hover:bg-transparent disabled:hover:text-octo-mute focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-octo-brass"
                      >
                        <RefreshCw size={12} />
                      </button>
                    )}
                    {onExportChat && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onExportChat(c.id);
                        }}
                        title="Copy conversation as Markdown"
                        aria-label="Copy conversation as Markdown"
                        className="pointer-events-auto flex items-center justify-center rounded p-1 text-octo-mute transition hover:bg-octo-panel hover:text-octo-ivory focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-octo-brass"
                      >
                        <ClipboardCopy size={12} />
                      </button>
                    )}
                    {onDeleteChat && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setEditingId(null);
                          setConfirmingId(c.id);
                        }}
                        title="Delete conversation"
                        aria-label="Delete conversation"
                        className="pointer-events-auto flex items-center justify-center rounded p-1 text-octo-mute transition hover:bg-octo-rouge/15 hover:text-octo-rouge focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-octo-brass"
                      >
                        <X size={14} />
                      </button>
                    )}
                  </span>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
    </CompanionSection>
  );
}
