// What a repo's own Claude Code config runs, one mono row per entry, and one
// under an MCP server for each other field of its entry (#2092). A row too
// long for its line opens to the whole of it, as it is written, line breaks
// and all: nothing the person approves is out of their reach (#1922).
import type { RepoHooksRow } from "../lib/repoHooks";
import { StatusLine } from "./StatusLine";

export function RepoHookRows({ rows }: { rows: RepoHooksRow[] }) {
  return (
    <ul className="m-0 mt-0.5 list-none p-0">
      {rows.map(({ line, whole, field }, i) => (
        <li key={i} className={`flex min-w-0 ${field ? "pl-4" : ""}`}>
          <StatusLine
            text={whole}
            // Folded, one of several lines shows them all on one.
            render={(shown) => (shown === whole.trim() ? shown : line)}
            box="flex-1"
            className="font-mono text-[11px] leading-[1.6] text-octo-mute"
          />
        </li>
      ))}
    </ul>
  );
}
