import { useId, useState } from "react";
import { Shield } from "lucide-react";
import type { BoundaryProbeEntry, BoundaryProofEntry } from "../../lib/ipc";
import { Reveal } from "../primitives/Reveal";

/** `14:02:11`, the local time of an RFC 3339 stamp; "" when it doesn't parse. */
export function clockSeconds(at: string, locale?: string): string {
  const t = Date.parse(at);
  if (Number.isNaN(t)) return "";
  return new Date(t).toLocaleTimeString(locale ?? [], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

/** A check's outcome as a word (the word carries the meaning; the mark only
 *  repeats it) and its ink. */
export function outcomeWord(outcome: BoundaryProbeEntry["outcome"]): { word: string; ink: string } {
  switch (outcome) {
    case "refused":
      return { word: "refused ✓", ink: "text-octo-verdigris" };
    case "allowed":
      return { word: "allowed ✕", ink: "text-octo-rouge" };
    default:
      return { word: "not proven", ink: "text-octo-warning" };
  }
}

/** The proven proof's closing line, with the time the last check returned. */
export function provenLine(proof: BoundaryProofEntry, locale?: string): string {
  const last = proof.probes[proof.probes.length - 1]?.at ?? proof.at;
  const time = clockSeconds(last, locale);
  return time ? `The crew runs with exactly this profile. ${time}` : "The crew runs with exactly this profile.";
}

function ProbeRow({ probe }: { probe: BoundaryProbeEntry }) {
  const { word, ink } = outcomeWord(probe.outcome);
  return (
    <li
      className="octo-rise-in flex items-baseline gap-3 font-mono text-[12px]"
      title={probe.detail ? `${probe.label}: ${probe.detail}` : undefined}
    >
      <span className="min-w-0 flex-1 truncate text-octo-sage">{probe.label}</span>
      <span className={`shrink-0 ${ink}`}>{word}</span>
    </li>
  );
}

/**
 * A First build's boundary proof in the journal (#1318, spec moment 5a):
 * the checks `Boundary::self_test` ran under the exact profile the stages
 * get, each with how it came out, as the first entry of the build (and of
 * every segment after a park). A proof that held says the crew runs with
 * exactly this profile; one that didn't says the build won't run on its own,
 * shows the checks that didn't hold, and keeps the rest behind **Read what
 * was tested**. Its decision (**Begin it step by step**) is on the bar.
 */
export function BoundaryProof({ proof }: { proof: BoundaryProofEntry }) {
  const [all, setAll] = useState(false);
  const listId = useId();
  const failing = proof.probes.filter((p) => p.outcome !== "refused");
  return (
    <div data-tour="first-build-boundary" data-proven={proof.proven} className="octo-rise-in flex flex-col gap-1.5 py-1">
      {/* The label voice; rouge only when the boundary didn't hold (a
          status, never brass: nothing here is live or beginning). */}
      <span className={`octo-label flex items-center gap-1.5 ${proof.proven ? "" : "text-octo-rouge"}`}>
        <Shield size={11} strokeWidth={1.75} aria-hidden />
        Boundary
      </span>
      {proof.proven ? (
        <>
          <p className="m-0 font-serif text-[14px] text-octo-ivory">Proven before the crew starts.</p>
          <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
            {proof.probes.map((p) => (
              <ProbeRow key={p.probe} probe={p} />
            ))}
          </ul>
          <span className="octo-tabular font-mono text-[11px] text-octo-mute">{provenLine(proof)}</span>
        </>
      ) : (
        <>
          <p className="m-0 font-serif text-[14px] text-octo-ivory">
            The sandbox couldn&apos;t be proven, so this build won&apos;t run on its own.
          </p>
          <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
            {(failing.length > 0 ? failing : proof.probes).map((p) => (
              <ProbeRow key={p.probe} probe={p} />
            ))}
            {failing.length === 0 && proof.probes.length === 0 && (
              <li className="font-mono text-[12px] text-octo-warning">no check ran</li>
            )}
          </ul>
          {proof.probes.length > failing.length && failing.length > 0 && (
            <>
              <button
                type="button"
                onClick={() => setAll((v) => !v)}
                aria-expanded={all}
                aria-controls={listId}
                className="w-fit font-serif text-[13px] text-octo-sage underline decoration-octo-hairline underline-offset-2 transition-colors duration-[180ms] hover:text-octo-ivory"
              >
                {all ? "Hide what was tested" : "Read what was tested"}
              </button>
              <Reveal open={all}>
                <ul id={listId} className="m-0 flex list-none flex-col gap-0.5 p-0">
                  {proof.probes.map((p) => (
                    <ProbeRow key={p.probe} probe={p} />
                  ))}
                </ul>
              </Reveal>
            </>
          )}
        </>
      )}
    </div>
  );
}
