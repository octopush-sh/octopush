// The one renderer for live-journal entries — prose lines, notices, and
// ledger rows for tool calls with their paired results — shared by the Direct
// stage focus (live + archived attempts) and the Talk crew journal, so every
// journal in the app reads identically. Atelier, refined (#1352 PR 8): a tool
// call is a ledger row (icon, the tool in mono caps, its target, its result at
// the right), prose is sans, and a notice is a mono meta line, not a brass
// eyebrow: brass is left for what is live or begins.
import type { ReactElement } from "react";
import { Route } from "lucide-react";
import type { LiveEntry } from "../../lib/ipc";
import { iconForTool } from "../../lib/roleIcons";
import { BoundaryProof } from "./BoundaryProof";

/** A Claude Code sub-agent's entries sit one level in, under the `Agent`
 *  line that spawned them: a hairline on the left, a little indent, nothing
 *  else — the hierarchy is a fact of the journal, not a decoration. */
function nested(e: LiveEntry, base: string): string {
  return e.parent ? `${base} ml-3 border-l border-octo-hairline pl-3` : base;
}

export function buildJournalItems(entries: LiveEntry[]): ReactElement[] {
  const items: ReactElement[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.kind === "boundary") {
      // A First build's boundary proof (#1318): the checks it ran before the
      // crew started, and how each came out.
      items.push(<BoundaryProof key={i} proof={e} />);
    } else if (e.kind === "text") {
      items.push(<div key={i} data-parent={e.parent} className={nested(e, "octo-rise-in font-sans text-[12.5px] leading-[1.55] text-octo-sage")}>{e.text}</div>);
    } else if (e.kind === "notice" && e.firstBuild === "continued") {
      // A decision a First build made on its own (#1318): part of its audit
      // trail, not an alarm.
      items.push(
        <div key={i} data-parent={e.parent} data-first-build="continued" className={nested(e, "octo-rise-in flex items-baseline gap-2 font-mono text-[11px] text-octo-sage")}>
          <span className="translate-y-[1px] shrink-0 text-octo-mute" title="A decision the build made on its own">
            <Route size={12} strokeWidth={1.75} aria-label="A decision the build made on its own" />
          </span>
          <span className="min-w-0">{e.text}</span>
        </div>,
      );
    } else if (e.kind === "notice" && (e.firstBuild === "refused" || e.firstBuild === "ended")) {
      // What the first-build boundary refused, and why the build stopped
      // running on its own: plain sage lines.
      items.push(
        <div key={i} data-parent={e.parent} data-first-build={e.firstBuild} className={nested(e, `octo-rise-in text-octo-sage ${e.firstBuild === "refused" ? "font-mono text-[11px]" : "text-[12px]"}`)}>
          {e.text}
        </div>,
      );
    } else if (e.kind === "notice") {
      items.push(<div key={i} data-parent={e.parent} className={nested(e, "octo-rise-in font-mono text-[11px] text-octo-mute")}>{e.text}</div>);
    } else if (e.kind === "tool") {
      // Pair the result only when it is the very next entry AND belongs to the
      // same level — a spawning Agent line is followed by its sub-agent's
      // entries, and its own result lands later as a standalone line.
      const next = entries[i + 1];
      const res = next && next.kind === "tool_result" && (next.parent ?? null) === (e.parent ?? null) ? next : null;
      if (res) i++; // consume the paired result
      const ToolIcon = iconForTool(e.tool);
      items.push(
        <div key={i} data-parent={e.parent} data-agent-id={e.agentId} className={nested(e, "octo-rise-in flex min-h-6 items-center gap-2 font-mono text-[11px]")}>
          <span className="shrink-0 text-octo-mute" title={e.tool}>
            <ToolIcon size={12} strokeWidth={1.75} />
          </span>
          <span className="min-w-11 max-w-[14ch] shrink-0 truncate text-[10.5px] uppercase tracking-[0.06em] text-octo-mute" title={e.tool}>
            {e.tool}
          </span>
          {e.hint && (
            <span className="min-w-0 truncate text-octo-sage" title={e.hint}>
              {e.hint}
            </span>
          )}
          {res && (
            <span className="ml-auto flex shrink-0 items-center gap-1.5 pl-2 text-[11px]">
              <span className={res.ok ? "text-octo-verdigris" : "text-octo-rouge"}>{res.ok ? "✓" : "✕"}</span>
              <span className="max-w-[28ch] truncate text-octo-mute" title={res.detail}>
                {res.detail}
              </span>
            </span>
          )}
        </div>,
      );
    } else if (e.kind === "tool_result") {
      // orphan result (no preceding tool in buffer) — render compactly
      items.push(
        <div key={i} data-parent={e.parent} className={nested(e, "octo-rise-in flex items-center gap-1.5 font-mono text-[11px] text-octo-mute")}>
          <span className={e.ok ? "text-octo-verdigris" : "text-octo-rouge"}>{e.ok ? "✓" : "✕"}</span>
          <span>{e.detail}</span>
        </div>,
      );
    }
  }
  return items;
}
