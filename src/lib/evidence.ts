// The evidence line on a stage's hand-off (#1483): the checks the stage ran,
// read from its own journal by the backend (`orchestrator/evidence.rs`), and
// the claims of its artifact they don't back. Pure, so every surface says it
// the same way. A result the journal can't prove is said to be unknown:
// neither a tick nor an accusation, and its tooltip says why when it can.
import type { CheckClass, ClaimState, RunStage, StageCheck, StageEvidence } from "./ipc";
import { stageTitle } from "./stageMeta";

/** The classes the line shows, in order, with the line's word for each and
 *  what a sentence calls it. */
const CLASSES: { key: CheckClass; word: string; noun: string }[] = [
  { key: "test", word: "tests", noun: "the tests" },
  { key: "build", word: "build", noun: "the build" },
  { key: "lint", word: "lint", noun: "lint" },
  { key: "types", word: "types", noun: "the type checks" },
];

export interface EvidenceItem {
  key: CheckClass;
  /** The words, before and after the time. */
  said: string;
  time: string;
  after: string;
  /** All of it as one text. */
  text: string;
  /** A claim of the hand-off its journal contradicts: said in rouge. */
  contradicted: boolean;
  title: string;
}

/** "41s", "2m 5s"; nothing under a second or when unknown. */
export function fmtRan(ms: number | null): string {
  if (ms == null || ms < 1000) return "";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m${s % 60 ? ` ${s % 60}s` : ""}`;
}

const RESULT: Record<StageCheck["result"], string> = {
  passed: " ✓",
  failed: " ✕",
  timed_out: " timed out",
  backgrounded: " in background",
  refused: " refused",
  unknown: " — result unknown",
};

const CLAIM: Record<ClaimState, string> = {
  not_run: "claimed, not run",
  stale: "claimed, not re-run since the last edit",
  last_failed: "claimed, but last run failed",
  unknown: "claimed, result unknown",
};

/** Why a result is unknown, in a few words (#1920). */
const WHY: Record<NonNullable<StageCheck["why"]>, string> = {
  piped: "It was piped, so its exit status is the last command's, not the check's.",
  background: "It ran in the background, so its result never came back.",
  unread: "Its result couldn't be read.",
};

/** What the journal has on the class, for the tooltip. */
function lastRun(check: StageCheck | undefined, state: ClaimState | undefined, noun: string): string {
  if (!check) {
    return state === "unknown"
      ? `The stage ran something that may have included ${noun}, but its journal can't tell.`
      : `The stage ran no command for ${noun}.`;
  }
  if (check.result === "refused") return `Refused before it ran: ${check.command}`;
  const last = `Last run: ${check.command}`;
  if (check.result === "unknown") {
    const why = check.why && WHY[check.why];
    return `${last}. ${why ?? "Its journal can't prove how that went for the final code."}`;
  }
  return check.result === "backgrounded" ? `${last}. ${WHY.background}` : last;
}

function claimTitle(state: ClaimState, check: StageCheck | undefined, noun: string): string {
  const last = lastRun(check, state, noun);
  const says = `The hand-off says ${noun} passed`;
  switch (state) {
    case "not_run":
      return `${says}. ${last}`;
    case "stale":
      return `${says}, but a file changed after the last run. ${last}`;
    case "last_failed":
      return `${says}, but the last run didn't. ${last}`;
    case "unknown":
      return `${says}. ${last}`;
  }
}

/** The line's items: one per check the stage ran or claimed, none when it
 *  did neither. */
export function evidenceItems(ev: StageEvidence | null | undefined): EvidenceItem[] {
  if (!ev) return [];
  const out: EvidenceItem[] = [];
  for (const { key, word, noun } of CLASSES) {
    const check = ev.checks.find((c) => c.class === key);
    const state = ev.unbacked.find((u) => u.class === key)?.state;
    if (!check && !state) continue;
    let said: string;
    let time = "";
    let after = "";
    if (state) {
      said = `${word} — ${state === "last_failed" && check?.result === "timed_out" ? "claimed, but last run timed out" : CLAIM[state]}`;
    } else {
      said = `${word}${RESULT[check!.result]}`;
      if (check!.result === "passed" || check!.result === "failed") {
        time = fmtRan(check!.ms);
        if (check!.beforeEdit) after = "before the last edit";
      }
    }
    out.push({
      key,
      said,
      time,
      after,
      text: [said, time, after].filter(Boolean).join(" "),
      contradicted: state !== undefined && state !== "unknown",
      title: state ? claimTitle(state, check, noun) : lastRun(check, state, noun),
    });
  }
  return out;
}

/** The note a gate's send-back starts with when a claim is contradicted;
 *  empty otherwise (a result that is only unknown asks for nothing). */
export function unbackedPrefill(ev: StageEvidence | null | undefined): string {
  const wrong = new Set(evidenceItems(ev).filter((i) => i.contradicted).map((i) => i.key));
  const names = CLASSES.filter((c) => wrong.has(c.key)).map((c) => c.noun);
  if (names.length === 0) return "";
  return names.length === 1
    ? `Run ${names[0]} and show the result.`
    : `Run ${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}, and show the results.`;
}

/** The first contradicted claim of a run's stages, as Mission Control's card
 *  says it ("Implement: tests claimed, not run"); null when there is none. */
export function runContradiction(stages: RunStage[]): string | null {
  for (const s of stages) {
    const item = evidenceItems(s.evidence).find((i) => i.contradicted);
    if (item) return `${stageTitle(s)}: ${item.text.replace(" — ", " ")}`;
  }
  return null;
}
