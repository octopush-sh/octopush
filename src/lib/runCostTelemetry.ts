// "Read Run cost from Claude Code's telemetry" (#1304): the copy, in one
// place, for the switch in Settings › Usage and its line in Settings ›
// Privacy. Every sentence must stay exactly true of `otel_run_cost.rs` and
// `otel_receiver.rs`: what the Run terminals get, where the events go, what
// is kept.
import type { OwnTelemetry } from "./types";

/** The switch's label. */
export const RUN_COST_TELEMETRY_LABEL = "Read Run cost from Claude Code's telemetry";

/** What turning it on sends where, and what is kept: the privacy statement,
 *  shared by the switch and the Privacy pane. */
export const RUN_COST_TELEMETRY_PRIVACY =
  "Off by default. When on, Claude Code in Run terminals sends its telemetry events to Octopush on this Mac over 127.0.0.1. For each request, including stopped or retried ones that Claude Code's transcripts leave out, Octopush keeps the model, the model's provider-neutral name, token counts, request id, Claude Code's own request id when there is no other, session id, time, speed and whether the reply ended early. Account and identity attributes, and every other event, are discarded. Nothing leaves your Mac.";

/** What the switch changes, under the privacy statement. */
export const RUN_COST_TELEMETRY_SCOPE =
  "Run terminals opened after you turn it on get Claude Code's OpenTelemetry logs variables, and each request is booked a few seconds after it is made. Other OpenTelemetry programs started in those terminals then send their logs to Octopush, which discards them, instead of to their usual collector.";

/** Why the switch is off and unavailable: a telemetry setup of the user's
 *  own, which Octopush never touches. */
export function runCostTelemetryBlocked(own: OwnTelemetry): string {
  return `Stays off: ${own.key} is set in ${own.source}, so you have your own telemetry setup for Claude Code, and Octopush leaves it alone. Run cost keeps coming from Claude Code's transcripts.`;
}

/** Why the switch does nothing for now: a place that could hold such a
 *  setup couldn't be read, and in doubt nothing is injected. */
export function runCostTelemetryUnreadable(what: string): string {
  return `Stays off: Octopush couldn't read ${what}, so it can't tell whether you have your own telemetry setup for Claude Code. Run cost keeps coming from Claude Code's transcripts.`;
}

/** The Privacy pane's line, after its lead-in. */
export const RUN_COST_TELEMETRY_PRIVACY_LEAD_IN = "Run cost from Claude Code's telemetry:";
export const RUN_COST_TELEMETRY_PRIVACY_LINE = `${RUN_COST_TELEMETRY_PRIVACY} The switch is in Usage.`;
