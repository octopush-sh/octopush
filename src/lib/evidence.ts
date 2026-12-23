// The evidence line on a stage's hand-off (#1483): the checks the stage's
// last attempt ran, read from its own journal by the backend
// (`orchestrator/evidence.rs`), and the claims of its artifact they don't
// back. Pure, so every surface says it the same way.
import type { CheckClass, RunStage, StageCheck, StageEvidence } from "./ipc";
import { stageTitle } from "./stageMeta";

/** The classes the line shows, in order (an install is no check). */
const SHOWN: CheckClass[] = ["test", "build", "lint"];
const WORD: Record<CheckClass, string> = { test: "tests", build: "build", lint: "lint", install: "install" };
const NOUN: Record<CheckClass, string> = {
  test: "the tests",
  build: "the build",
  lint: "lint and the type checks",
  install: "the install",
};

export interface EvidenceItem {
  key: CheckClass;
  text: string;
  /** A claim of the hand-off its journal doesn't back: said in rouge. */
  contradicted: boolean;
  title: string;
}

/** " 41s", " 2m 5s"; nothing under a second or when unknown. */
export function fmtRan(ms: number | null): string {
  if (ms == null || ms < 1000) return "";
  const s = Math.round(ms / 1000);
  if (s < 60) return ` ${s}s`;
  const m = Math.floor(s / 60);
  return ` ${m}m${s % 60 ? ` ${s % 60}s` : ""}`;
}

function ranText(c: StageCheck): string {
  const word = WORD[c.class];
  const said =
    c.result === "passed" ? `${word} ✓${fmtRan(c.ms)}`
    : c.result === "failed" ? `${word} ✕${fmtRan(c.ms)}`
    : c.result === "timed_out" ? `${word} timed out`
    : c.result === "refused" ? `${word} refused`
    : `${word} in background`;
  return c.beforeEdit ? `${said} before the last edit` : said;
}

/** The line's items: one per check the stage ran or claimed, none when it
 *  did neither. */
export function evidenceItems(ev: StageEvidence | null | undefined): EvidenceItem[] {
  if (!ev) return [];
  const out: EvidenceItem[] = [];
  for (const key of SHOWN) {
    const check = ev.checks.find((c) => c.class === key);
    const claim = ev.unbacked.find((u) => u.class === key);
    const last = !check
      ? `The stage ran no command for ${NOUN[key]}.`
      : check.result === "refused"
        ? `Refused before it ran: ${check.command}`
        : `Last run: ${check.command}`;
    if (claim) {
      const notRun = claim.state === "not_run";
      out.push({
        key,
        text: `${WORD[key]} — ${notRun ? "claimed, not run" : "claimed, but last run failed"}`,
        contradicted: true,
        title: notRun
          ? `The hand-off says ${NOUN[key]} pass, but no passing run of them came after the stage's last edit. ${last}`
          : `The hand-off says ${NOUN[key]} pass, but their last run didn't. ${last}`,
      });
    } else if (check) {
      out.push({ key, text: ranText(check), contradicted: false, title: last });
    }
  }
  return out;
}

/** The note a gate's send-back starts with when a claim isn't backed;
 *  empty when every claim is. */
export function unbackedPrefill(ev: StageEvidence | null | undefined): string {
  const names = SHOWN.filter((k) => ev?.unbacked.some((u) => u.class === k)).map((k) => NOUN[k]);
  if (names.length === 0) return "";
  return names.length === 1
    ? `Run ${names[0]} and show the result.`
    : `Run ${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}, and show the results.`;
}

/** The first unbacked claim of a run's stages, as Mission Control's card
 *  says it ("Implement: tests claimed, not run"); null when there is none. */
export function runContradiction(stages: RunStage[]): string | null {
  for (const s of stages) {
    const item = evidenceItems(s.evidence).find((i) => i.contradicted);
    if (item) return `${stageTitle(s)}: ${item.text.replace(" — ", " ")}`;
  }
  return null;
}
