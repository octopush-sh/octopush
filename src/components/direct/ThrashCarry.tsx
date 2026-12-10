// Direct, a stage Claude Code gave up on because its auto-compaction kept
// thrashing (#1455): the files Claude Code named, then what every request of
// the project carries (#959's ledger, `get_request_context`), largest first,
// in tokens and dollars, so the director sees what takes the room before
// trimming it and resuming. Read-only; nothing leaves the Mac.
import { useEffect, useState } from "react";
import { ipc } from "../../lib/ipc";
import type { CarriedItem, RequestContext } from "../../lib/types";
import { formatEstimateUsd, formatTokenCount } from "../../lib/cost";
import { useWorkspaceStore } from "../../stores/workspaceStore";

/** How many of the ledger's items the halt lists. */
const ITEMS_SHOWN = 5;

/** Whether `item` is one of the files Claude Code named: its path ends with
 *  the name, or its label is the name. */
export function isNamed(item: CarriedItem, files: string[]): boolean {
  return files.some((f) => item.label === f || (!!item.path && (item.path === f || item.path.endsWith(`/${f.replace(/^\.\//, "")}`))));
}

/** An item's share of the measured per-request price; null when either is unknown. */
export function itemUsd(item: CarriedItem, ctx: RequestContext): number | null {
  if (ctx.usualUsd == null || !ctx.measuredTokens) return null;
  return (ctx.usualUsd * item.tokens) / ctx.measuredTokens;
}

/** The ledger's one sentence: the measured total and its price, or why there is none. */
export function carrySentence(ctx: RequestContext): string {
  if (ctx.measuredTokens == null) {
    return "Estimated from the files: no session of this project has been measured yet.";
  }
  const price = ctx.usualUsd == null ? "unpriced" : `${formatEstimateUsd(ctx.usualUsd)} at its usual cache rate`;
  return `Every request of this project carries about ${formatTokenCount(ctx.measuredTokens)} tokens, ${price}.`;
}

export function ThrashCarry({ workspaceId, files }: { workspaceId: string; files: string[] }) {
  const projectId = useWorkspaceStore(
    (s) =>
      s.workspaces.find((w) => w.id === workspaceId)?.projectId ??
      Object.values(s.workspacesByProjectId).flat().find((w) => w.id === workspaceId)?.projectId ??
      null,
  );
  const [ctx, setCtx] = useState<RequestContext | null>(null);

  useEffect(() => {
    setCtx(null);
    if (!projectId) return;
    let live = true;
    Promise.resolve()
      .then(() => ipc.getRequestContext(projectId))
      .then((c) => live && setCtx(c))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [projectId]);

  const items = ctx?.items.slice(0, ITEMS_SHOWN) ?? [];
  return (
    <div data-tour="direct-halt-carry" data-testid="direct-halt-carry" className="mb-2 flex flex-col gap-1.5 text-[12px] text-octo-sage">
      {files.length > 0 && (
        <p className="m-0">
          Claude Code named{" "}
          <span className="font-mono text-[11px] text-octo-ivory">{files.join(" · ")}</span>
        </p>
      )}
      {ctx && items.length > 0 && (
        <div className="octo-fade-in flex flex-col gap-1">
          <p className="m-0">{carrySentence(ctx)}</p>
          <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
            {items.map((item) => {
              const named = isNamed(item, files);
              const usd = itemUsd(item, ctx);
              return (
                <li key={`${item.kind}:${item.path ?? item.label}`} className="flex items-baseline gap-3 font-mono text-[11px]">
                  <span className={`min-w-0 flex-1 truncate ${named ? "text-octo-ivory" : ""}`} title={item.path ?? item.label}>
                    {item.label}
                    {named && <span className="ml-2 font-sans text-octo-mute">named</span>}
                  </span>
                  <span className="octo-tabular shrink-0">{formatTokenCount(item.tokens)}</span>
                  <span className="octo-tabular w-14 shrink-0 text-right">{usd == null ? "" : formatEstimateUsd(usd)}</span>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}
