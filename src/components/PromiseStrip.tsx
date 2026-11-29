import { useId, useState, type ReactNode } from "react";
import { ChevronRight, Shield } from "lucide-react";
import type { Run, RunDetail } from "../lib/ipc";
import {
  FIRST_BUILD_ENDS_WITH,
  FIRST_BUILD_ENDS_WITH_TITLE,
  budgetClause,
  firstBuildOnItsOwn,
  proofTitle,
  sandboxClause,
} from "../lib/firstBuild";
import { CLAUSE_AT_MOST, CLAUSE_ENDS_WITH, CLAUSE_RUNS_IN, NEEDS_BUDGET, ROUGH_TITLE, UNDER_ESTIMATE } from "../lib/promise";
import { FadeSwap } from "./primitives/FadeSwap";
import { Reveal } from "./primitives/Reveal";

/** The promise before the click (spec moment 4): three labelled clauses on
 *  hairlines, the budget the one editable value, the consent behind **Runs
 *  in**. */
export interface PromisedStripProps {
  mode: "promised";
  /** The sans line above the clauses. */
  headline: string;
  /** How the build ends (a template's own end, or the open one). */
  endsWith: string;
  endsWithTitle?: string;
  /** The budget field, when this promise holds one; null: the clause reads
   *  `atMost` instead (a crew that can't hold a budget). */
  budget: { text: string; onChange: (text: string) => void; required: boolean; invalid: boolean; under: boolean } | null;
  /** The value of **At most** with no field (`unpriced`). */
  atMost?: string;
  /** The line under the budget: the estimate, or why there is none. */
  estimate: string | null;
  /** The estimate is a cold-start guess (`· rough`). */
  rough?: boolean;
  estimateTitle?: string;
  /** Where it runs, and the line under it (`4 approvals`). */
  runsIn: string;
  runsInNote?: string | null;
  /** The disclosure behind **Runs in**; null: none (nothing to disclose). */
  disclosure: string[] | null;
  /** A line under the clauses (the unpriced explanation). */
  note?: string | null;
  /** Under the clauses, after the note: the quota line and its links. */
  children?: ReactNode;
}

/** The promise while the crew works (spec moment 5b): one compact line in
 *  the run header. */
export interface LiveStripProps {
  mode: "live";
  run: Run;
  detail: RunDetail;
}

/**
 * The First build's promise strip (#1318, B3): one object for the whole
 * flow. Under the prompt it is promised (`promised`); in the run header it
 * is live (`live`), its amount changing in place; on the result card it comes
 * back as the receipt (`ResultCard`'s rows, `lib/promise.ts`
 * `firstBuildRanIn`).
 */
export function PromiseStrip(props: PromisedStripProps | LiveStripProps) {
  return props.mode === "live" ? <LivePromise run={props.run} detail={props.detail} /> : <PromisedStrip {...props} />;
}

const EYEBROW = "font-mono text-[9px] uppercase tracking-[0.2em] text-octo-mute";
const VALUE = "font-mono text-[12px] text-octo-ivory";

function Clause({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1 px-3 py-2 first:pl-0 last:pr-0">
      <span className={EYEBROW}>{label}</span>
      {children}
    </div>
  );
}

function PromisedStrip(p: PromisedStripProps) {
  const [open, setOpen] = useState(false);
  const disclosureId = useId();
  const budgetBorder = p.budget?.invalid
    ? "border-octo-rouge"
    : "border-octo-hairline focus-within:border-[var(--brass-dim)]";
  return (
    <div data-tour="first-build-promise" className="octo-fade-in mt-3">
      <FadeSwap swapKey={p.headline}>
        <p className="m-0 text-[12px] leading-[1.4] text-octo-sage">{p.headline}</p>
      </FadeSwap>
      <div className="mt-2 grid grid-cols-3 divide-x divide-octo-hairline border-y border-octo-hairline">
        <Clause label={CLAUSE_ENDS_WITH}>
          <FadeSwap swapKey={p.endsWith}>
            <span className={`${VALUE} block truncate`} title={p.endsWithTitle ?? p.endsWith}>
              {p.endsWith}
            </span>
          </FadeSwap>
        </Clause>
        <Clause label={CLAUSE_AT_MOST}>
          {p.budget ? (
            <span
              className={`flex h-6 w-fit items-center gap-1 rounded-md border bg-octo-onyx px-1.5 transition-colors duration-[180ms] ${budgetBorder}`}
              title={p.budget.invalid && p.budget.required ? NEEDS_BUDGET : undefined}
            >
              <span className="font-mono text-[11px] text-octo-mute" aria-hidden>
                $
              </span>
              <input
                type="text"
                inputMode="decimal"
                value={p.budget.text}
                onChange={(e) => p.budget?.onChange(e.target.value)}
                aria-label="Budget for this build, in dollars"
                aria-invalid={p.budget.invalid || undefined}
                placeholder={p.budget.required ? undefined : "no budget"}
                className="octo-tabular w-14 bg-transparent font-mono text-[12px] text-octo-ivory outline-none placeholder:font-serif placeholder:text-octo-mute"
              />
            </span>
          ) : (
            <span className={`${VALUE} text-octo-mute`}>{p.atMost ?? ""}</span>
          )}
          {p.estimate && (
            <span className="octo-tabular truncate font-mono text-[11px] text-octo-sage" title={p.estimateTitle || undefined}>
              {p.estimate}
              {p.rough && (
                <span className="text-octo-mute" title={ROUGH_TITLE}>
                  {" "}
                  · rough
                </span>
              )}
            </span>
          )}
        </Clause>
        <Clause label={CLAUSE_RUNS_IN}>
          {p.disclosure ? (
            <button
              type="button"
              onClick={() => setOpen((v) => !v)}
              aria-expanded={open}
              aria-controls={disclosureId}
              title={open ? "Hide what it holds" : "What this holds"}
              className={`${VALUE} flex min-w-0 items-center gap-1 text-left transition-colors duration-[180ms] hover:text-octo-brass focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass`}
            >
              <span className="truncate">{p.runsIn}</span>
              <ChevronRight
                size={11}
                aria-hidden
                className="shrink-0 text-octo-mute transition-transform duration-[220ms]"
                style={{ transform: open ? "rotate(90deg)" : "none" }}
              />
            </button>
          ) : (
            <span className={`${VALUE} truncate`}>{p.runsIn}</span>
          )}
          {p.runsInNote && <span className="octo-tabular font-mono text-[11px] text-octo-sage">{p.runsInNote}</span>}
        </Clause>
      </div>
      {p.budget?.under && (
        <p className="octo-fade-in m-0 mt-1.5 text-[11px] text-octo-warning" role="status">
          {UNDER_ESTIMATE}
        </p>
      )}
      {p.disclosure && (
        <Reveal open={open}>
          <ul id={disclosureId} data-tour="first-build-consent" className="m-0 mt-2 flex list-none flex-col gap-1 p-0">
            {p.disclosure.map((line) => (
              <li key={line} className="text-[12px] leading-[1.45] text-octo-sage">
                {line}
              </li>
            ))}
          </ul>
        </Reveal>
      )}
      {p.note && <p className="octo-fade-in m-0 mt-1.5 text-[12px] leading-[1.4] text-octo-sage">{p.note}</p>}
      {p.children}
    </div>
  );
}

/** The run header's compact promise (spec moment 5b; was the B2 chip): how
 *  it ends, what it spent of its budget, and where it runs. The amount
 *  changes in place; the sandbox clause's title lists each check of the
 *  latest proof. Once the posture ended the third clause reads `step by
 *  step`. */
function LivePromise({ run, detail }: { run: Run; detail: RunDetail }) {
  const onItsOwn = firstBuildOnItsOwn(detail);
  const sandbox = sandboxClause(onItsOwn, detail.boundaryProof);
  const ends = detail.endsWith || FIRST_BUILD_ENDS_WITH;
  return (
    <span
      data-tour="first-build-chip"
      className="octo-fade-in flex min-w-0 shrink items-center gap-1.5 truncate font-mono text-[11px] text-octo-mute"
    >
      <span className="truncate" title={detail.endsWith ? ends : FIRST_BUILD_ENDS_WITH_TITLE}>
        ends with {ends}
      </span>
      <span aria-hidden>·</span>
      <span className="octo-tabular shrink-0 text-octo-sage">{budgetClause(run.costUsd, run.budgetUsd)}</span>
      {sandbox && (
        <>
          <span aria-hidden>·</span>
          <span
            className="flex shrink-0 items-center gap-1"
            title={onItsOwn ? proofTitle(detail.boundaryProof) : "This build no longer runs on its own: every next stage waits for you."}
          >
            {onItsOwn && <Shield size={10} aria-hidden />}
            {sandbox}
          </span>
        </>
      )}
    </span>
  );
}
