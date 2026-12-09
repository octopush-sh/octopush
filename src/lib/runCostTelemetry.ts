// "Read Run cost from Claude Code's telemetry" (#1304): the copy, in one
// place, for the switch in Settings › Usage and its line in Settings ›
// Privacy. Every sentence must stay exactly true of `otel_run_cost.rs` and
// `otel_receiver.rs`: what the Run terminals get, where the events go, what
// is kept.
import type { OwnTelemetry } from "./types";

/** The switch's label. */
export const RUN_COST_TELEMETRY_LABEL = "Read Run cost from Claude Code's telemetry";

/** What turning it on sends where: the privacy statement, shared by the
 *  switch and the Privacy pane. */
export const RUN_COST_TELEMETRY_PRIVACY =
  "Off by default. When on, Claude Code in Run terminals sends its usage events (model and token counts) to Octopush on this Mac over 127.0.0.1. Its other telemetry events reach Octopush too and are discarded. Nothing leaves your Mac.";

/** What the switch changes, under the privacy statement. */
export const RUN_COST_TELEMETRY_SCOPE =
  "Run terminals opened after you turn it on get Claude Code's OpenTelemetry variables, and each request is booked a few seconds after it is made. Anything else in those terminals that sends OpenTelemetry logs sends them to Octopush too, where they are discarded.";

/** Why the switch does nothing for this user: telemetry of their own,
 *  which Octopush never redirects. */
export function runCostTelemetryBlocked(own: OwnTelemetry): string {
  return `Stays off: ${own.key} is set in ${own.source}, so Claude Code's telemetry already goes where you sent it, and Octopush leaves it there. Run cost keeps coming from Claude Code's transcripts.`;
}

/** The Privacy pane's line, after its lead-in. */
export const RUN_COST_TELEMETRY_PRIVACY_LEAD_IN = "Run cost from Claude Code's telemetry:";
export const RUN_COST_TELEMETRY_PRIVACY_LINE = `${RUN_COST_TELEMETRY_PRIVACY} The switch is in Usage.`;
