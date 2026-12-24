import { useEffect, useMemo, useState } from "react";
import { Search } from "lucide-react";
import { ipc } from "../lib/ipc";
import type { GhIssue } from "../lib/types";
import { ModalShell } from "./ModalShell";
import { SheetHead, SheetTitle } from "./controls/Sheet";
import { SHEET_FRAME } from "../lib/sheetStyles";
import { StatusLine } from "./StatusLine";
import { errorText, reportTime, statusReport } from "../lib/statusReport";

/** Pick an open GitHub issue for the "Ship it" flow. Preflights readiness
 *  FIRST — the crew's `pull_request` stage needs a github.com origin and an
 *  authenticated `gh`, and discovering that mid-run (after the crew already
 *  built the change) is the failure mode this modal exists to prevent. Every
 *  issue value renders as inert text. */
export function GithubIssuePicker({
  workspacePath,
  onPick,
  onClose,
}: {
  workspacePath: string;
  onPick: (issue: GhIssue) => void;
  onClose: () => void;
}) {
  const [state, setState] = useState<
    | { kind: "loading" }
    | { kind: "no-remote" }
    | { kind: "no-auth" }
    | { kind: "error"; message: string }
    | { kind: "ready"; issues: GhIssue[] }
  >({ kind: "loading" });
  const [filter, setFilter] = useState("");

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const readiness = await ipc.githubShipReadiness(workspacePath);
        if (cancelled) return;
        if (!readiness.githubRemote) {
          setState({ kind: "no-remote" });
          return;
        }
        if (!readiness.ghAuthenticated) {
          setState({ kind: "no-auth" });
          return;
        }
        const issues = await ipc.listGithubIssues(workspacePath);
        if (!cancelled) setState({ kind: "ready", issues });
      } catch (e) {
        if (!cancelled) setState({ kind: "error", message: errorText(e) });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [workspacePath]);

  const filtered = useMemo(() => {
    if (state.kind !== "ready") return [];
    // "#42" must match — the rows themselves display the number that way.
    const q = filter.trim().toLowerCase().replace(/^#/, "");
    if (!q) return state.issues;
    return state.issues.filter(
      (i) => i.title.toLowerCase().includes(q) || String(i.number).includes(q),
    );
  }, [state, filter]);

  return (
    <ModalShell onClose={onClose} ariaLabel="Ship a GitHub issue" panelClassName="w-full max-w-[560px]">
      <div className={`${SHEET_FRAME} flex max-h-[64vh] flex-col`}>
        <SheetHead onClose={onClose}>
          <span className="octo-label">Ship an issue</span>
        </SheetHead>
        <div className="px-5 pb-3 pt-[22px]">
          <SheetTitle title="Pick an issue — the crew takes it from here." />
        </div>

        {state.kind === "loading" && (
          <p className="px-5 py-10 text-center text-[13px] text-octo-sage">Reading open issues…</p>
        )}

        {state.kind === "no-remote" && (
          <p className="px-5 py-10 text-center text-[13px] text-octo-sage">
            This project has no GitHub remote — the crew would have nowhere to open the pull request.
          </p>
        )}

        {state.kind === "no-auth" && (
          <div className="px-5 py-10 text-center">
            <p className="text-[13px] text-octo-sage">
              The GitHub CLI isn't signed in — the crew needs it to open the pull request.
            </p>
            <p className="mt-2 font-mono text-[11px] text-octo-mute">
              Run <span className="text-octo-ivory">gh auth login</span> in a terminal, then try again.
            </p>
          </div>
        )}

        {state.kind === "error" && (
          <StatusLine
            text={state.message}
            lines={6}
            copy={() => statusReport(state.message, [["Where", "GitHub issues"], ["Time", reportTime(Date.now())]])}
            box="justify-center px-5 py-10"
            className="font-mono text-[11.5px] leading-[1.5] text-octo-mute"
          />
        )}

        {state.kind === "ready" && (
          <>
            <div className="mx-5 mb-2 flex h-8 items-center gap-2 rounded-control border border-octo-border-strong bg-octo-onyx px-2.5 focus-within:border-octo-brass">
              <Search size={13} className="shrink-0 text-octo-mute" aria-hidden />
              <input
                autoFocus
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder="Filter by title or number"
                aria-label="Filter issues"
                className="w-full bg-transparent text-[13px] text-octo-ivory outline-none placeholder:text-octo-mute"
              />
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto border-t border-octo-hairline-soft p-1.5">
              {filtered.length === 0 ? (
                <p className="px-5 py-10 text-center text-[13px] text-octo-mute">
                  {state.issues.length === 0 ? "No open issues." : "Nothing matches."}
                </p>
              ) : (
                <ul>
                  {filtered.map((issue) => (
                    <li key={issue.number}>
                      <button
                        type="button"
                        onClick={() => onPick(issue)}
                        title="Put the crew on this issue"
                        className="block w-full rounded-control px-3.5 py-2 text-left transition-colors duration-[var(--dur-quick)] hover:bg-octo-panel-2 focus-visible:bg-octo-panel-2 focus-visible:outline-[1.5px] focus-visible:outline-offset-[-1.5px] focus-visible:outline-octo-brass"
                      >
                        <div className="flex items-baseline gap-2">
                          <span className="octo-tabular shrink-0 font-mono text-[11.5px] text-octo-mute">
                            #{issue.number}
                          </span>
                          <span className="min-w-0 flex-1 truncate text-[13px] text-octo-ivory">
                            {issue.title}
                          </span>
                        </div>
                        {issue.body.trim() && (
                          <p className="mt-0.5 truncate text-[12px] text-octo-sage">
                            {issue.body.split("\n")[0].slice(0, 120)}
                          </p>
                        )}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </>
        )}
      </div>
    </ModalShell>
  );
}
