// Registry of demo scenarios (docs/WHATS-NEW.md §4). A changeset's
// `scenario:` must name one of these keys; omitted means "default".
import type { Scenario } from "./types";
import { defaultScenario } from "./default";
import { empty } from "./empty";
import { firstBuild } from "./first-build";
import { firstBuildDecision } from "./first-build-decision";
import { stress } from "./stress";
import { runTwoSessions } from "./run-two-sessions";
import { runFourSessions } from "./run-four-sessions";
import { runGridSolo } from "./run-grid-solo";
import { railGroups } from "./rail-groups";
import { railProjectGroups } from "./rail-project-groups";
import { railGroupsEverywhere } from "./rail-groups-everywhere";
import { directRunning } from "./direct-running";
import { directRunning1m } from "./direct-running-1m";
import { directGate } from "./direct-gate";
import { reviewImages } from "./review-images";
import { talkWork } from "./talk-work";
import { talkMcp } from "./talk-mcp";
import { talkOutcomes } from "./talk-outcomes";
import { talkApproval } from "./talk-approval";
import { talkMentionChats } from "./talk-mention-chats";
import { talkBackground } from "./talk-background";

export const SCENARIOS: Record<string, Scenario> = {
  default: defaultScenario,
  empty,
  "first-build": firstBuild,
  "first-build-decision": firstBuildDecision,
  stress,
  "run-two-sessions": runTwoSessions,
  "run-four-sessions": runFourSessions,
  "run-grid-solo": runGridSolo,
  "rail-groups": railGroups,
  "rail-project-groups": railProjectGroups,
  "rail-groups-everywhere": railGroupsEverywhere,
  "direct-running": directRunning,
  "direct-running-1m": directRunning1m,
  "direct-gate": directGate,
  "review-images": reviewImages,
  "talk-work": talkWork,
  "talk-mcp": talkMcp,
  "talk-outcomes": talkOutcomes,
  "talk-approval": talkApproval,
  "talk-mention-chats": talkMentionChats,
  "talk-background": talkBackground,
};
