import { tourId } from "../lib/tour/ids";
import { useEffect, useRef, useState } from "react";
import { ModalShell } from "./ModalShell";
import { Button } from "./controls/Button";
import { SegmentedControl } from "./controls/SegmentedControl";
import { SheetHead } from "./controls/Sheet";
import { Switch } from "./controls/Switch";
import { Reveal } from "./primitives/Reveal";
import { DIALOG_ACTIONS, FIELD, SHEET_FRAME } from "../lib/sheetStyles";
import { ipc, type EpikuHandoffStatus } from "../lib/ipc";

type Choice = "jira" | "epiku" | "none";

/** The project's tracker choice (#1127): which tracker it reads and, for
 *  Epiku, which Epiku project (empty = the one in Settings), and whether it
 *  receives hand-offs from Epiku (#1698, off unless turned on). */
export interface TrackerChoice {
  choice: Choice | null;
  epikuProject: string | null;
  receiveHandoffs: boolean;
}

interface Props {
  initialValue: string;
  projectName: string;
  /** The project, so the dialog can say how its hand-offs from Epiku are
   *  being read. */
  projectId?: string;
  /** With it, the modal also offers Jira / Epiku / None; `epikuDefault` is
   *  the project set in Settings, `epikuConnected` whether Epiku is set up. */
  tracker?: TrackerChoice & { epikuDefault: string | null; epikuConnected: boolean };
  onSave: (value: string | null, tracker?: TrackerChoice) => void;
  onClose: () => void;
}

/** The switch's label and the sentence under it (#1698), as the issue
 *  words them: what is asked, what is sent (the pick-up too, #1784), and
 *  that nothing starts. Privacy copy: it must stay exactly true. */
export const RECEIVE_HANDOFFS_LABEL = "Receive hand-offs from Epiku";
export const RECEIVE_HANDOFFS_HELP =
  "Octopush asks Epiku for hand-offs addressed to you and tells Epiku when it has picked one up, sending only your token, the project id and, for a pick-up, the hand-off's id and the name Octopush. Nothing is started for you.";
/** What follows from telling Epiku (#1784; the limits of #1710): a
 *  hand-off picked up leaves Epiku's queue; one kept out, and every one
 *  under a token that can only read, still counts toward Epiku's cap (#1794). */
export const RECEIVE_HANDOFFS_LIMITS =
  "Once Octopush has told Epiku it picked a hand-off up, Epiku stops listing it as queued: it no longer counts toward your limit there, and another Mac with your token gets it only if it read it before then. Epiku isn't told of a hand-off kept out, nor of any with a token that can only read: those stay queued and count toward your limit until they expire, and every Mac with that token receives them. To make room sooner, withdraw one from the assistant that handed it over.";
/** The one line said when Epiku refused a pick-up because the token can
 *  only read (#1784): not an error, hand-offs keep arriving. */
export const ACK_READ_ONLY_LINE = "Epiku isn't told when you pick a hand-off up, because this token can only read.";

function clock(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** The quiet status line under the switch: when hand-offs were last read,
 *  or why the last read failed and when it is tried again; how many were
 *  kept out, and why; and, with a token that can only read, that Epiku
 *  isn't told of a pick-up. Empty while nothing is known. */
export function handoffStatusLine(status: EpikuHandoffStatus | null): { text: string; failed: boolean } | null {
  if (!status?.receiving) return null;
  const parts: string[] = [];
  let failed = false;
  if (status.error) {
    failed = true;
    const retry = status.retryAt ? clock(status.retryAt) : "";
    parts.push(`Couldn't read hand-offs: ${status.error.replace(/\.$/, "")}.${retry ? ` Trying again at ${retry}.` : ""}`);
  } else if (status.readAt) {
    parts.push(`Hand-offs read at ${clock(status.readAt)}.`);
  } else {
    parts.push("Hand-offs are read once a minute while Octopush is open.");
  }
  if (status.refused > 0) {
    const n = status.refused;
    parts.push(`${n} hand-off${n === 1 ? "" : "s"} kept out${status.refusedWhy ? `: the latest because ${status.refusedWhy}` : ""}.`);
  }
  if (status.ackReadOnly) parts.push(ACK_READ_ONLY_LINE);
  return { text: parts.join(" "), failed };
}

const CHOICES: { id: Choice; label: string }[] = [
  { id: "jira", label: "Jira" },
  { id: "epiku", label: "Epiku" },
  { id: "none", label: "None" },
];

export function JiraProjectKeyModal({ initialValue, projectName, projectId, tracker, onSave, onClose }: Props) {
  const [value, setValue] = useState(initialValue);
  // No choice yet reads as Jira, the default; it stays unset unless changed.
  const [choice, setChoice] = useState<Choice>(tracker?.choice ?? "jira");
  const [epikuProject, setEpikuProject] = useState(tracker?.epikuProject ?? "");
  const [receiveHandoffs, setReceiveHandoffs] = useState(tracker?.receiveHandoffs ?? false);
  const [handoffStatus, setHandoffStatus] = useState<EpikuHandoffStatus | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const showJira = !tracker || choice === "jira";

  // How this project's hand-offs are read now (saved settings, not the
  // dialog's unsaved ones).
  useEffect(() => {
    if (!tracker || !projectId || typeof ipc.getEpikuHandoffStatus !== "function") return;
    let live = true;
    ipc
      .getEpikuHandoffStatus(projectId)
      .then((st) => {
        if (live) setHandoffStatus(st);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [tracker, projectId]);
  const statusLine = handoffStatusLine(handoffStatus);

  // Focus input on mount
  useEffect(() => {
    inputRef.current?.focus();
  }, [choice]);

  function handleSave() {
    const trimmed = value.trim();
    const jiraKey = trimmed === "" ? null : trimmed;
    if (!tracker) return onSave(jiraKey);
    const unchanged = tracker.choice === null && choice === "jira";
    onSave(jiraKey, {
      choice: unchanged ? null : choice,
      epikuProject: choice === "epiku" && epikuProject.trim() !== "" ? epikuProject.trim() : null,
      // The switch as it was last shown (offered only under Epiku): turned
      // off, then the tracker changed away, it saves off; never touched, it
      // keeps the saved value.
      receiveHandoffs,
    });
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter") {
      e.preventDefault();
      handleSave();
    }
  }

  return (
    <ModalShell onClose={onClose} ariaLabel={tracker ? "Issue tracking" : "Set Jira project key"}>
      <div className={`${SHEET_FRAME} flex w-[420px] max-w-[92vw] flex-col`}>
        <SheetHead onClose={onClose}>
          <span className="octo-label">{tracker ? "Issue tracking" : "Set Jira project key"}</span>
          {projectName && <span className="min-w-0 truncate text-[12.5px] text-octo-sage">{projectName}</span>}
        </SheetHead>

        <div className="p-5">
          {tracker && (
            <div className="mb-4">
              <SegmentedControl
                ariaLabel="Tracker"
                tour={tourId("project-issue-tracker")}
                value={choice}
                onChange={setChoice}
                options={CHOICES.map((c) => ({ value: c.id, label: c.label }))}
              />
            </div>
          )}
          {showJira && (
            <div key="jira" className="octo-fade-in">
              <p className="mb-3 text-[13px] leading-[1.5] text-octo-sage">
                Enter the Jira project key (e.g. <span className="font-mono text-octo-ivory">PROJ</span>). Leave blank to clear the override.
              </p>
              <input
                ref={inputRef}
                type="text"
                value={value}
                onChange={(e) => setValue(e.target.value)}
                onKeyDown={handleKeyDown}
                placeholder="PROJ"
                aria-label="Jira project key"
                className={`${FIELD} h-8 font-mono text-[12.5px]`}
              />
            </div>
          )}
          {tracker && choice === "epiku" && (
            <div key="epiku" className="octo-fade-in">
              <p className="mb-3 text-[13px] leading-[1.5] text-octo-sage">
                {tracker.epikuConnected
                  ? `Read stories from this Epiku project. Leave blank to use ${tracker.epikuDefault ?? "the one in Settings"}.`
                  : "Connect Epiku in Settings › Integrations › Issue tracking first."}
              </p>
              <input
                ref={inputRef}
                type="text"
                value={epikuProject}
                onChange={(e) => setEpikuProject(e.target.value)}
                onKeyDown={handleKeyDown}
                placeholder={tracker.epikuDefault ?? "your-project"}
                aria-label="Epiku project"
                className={`${FIELD} h-8 font-mono text-[12.5px]`}
              />
              {tracker.epikuConnected && (
                <div data-tour="project-epiku-handoffs" className="mt-4 flex items-start gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="text-[13px] font-medium leading-[1.35] text-octo-ivory">{RECEIVE_HANDOFFS_LABEL}</div>
                    <p className="mt-0.5 text-[12px] leading-[1.5] text-octo-sage">{RECEIVE_HANDOFFS_HELP}</p>
                    <p data-tour="project-epiku-handoffs-limits" className="mt-1 text-[12px] leading-[1.5] text-octo-mute">
                      {RECEIVE_HANDOFFS_LIMITS}
                    </p>
                    <Reveal open={receiveHandoffs && statusLine !== null}>
                      <p
                        role="status"
                        data-tour="project-epiku-handoffs-status"
                        className={`pt-1.5 text-[12px] leading-[1.5] ${statusLine?.failed ? "text-octo-rouge" : "text-octo-mute"}`}
                      >
                        {statusLine?.text}
                      </p>
                    </Reveal>
                  </div>
                  <Switch
                    checked={receiveHandoffs}
                    onChange={setReceiveHandoffs}
                    ariaLabel={RECEIVE_HANDOFFS_LABEL}
                    testId="project-epiku-handoffs-switch"
                  />
                </div>
              )}
            </div>
          )}
          {tracker && choice === "none" && (
            <p key="none" className="octo-fade-in text-[13px] text-octo-sage">
              This project shows no tickets and no backlog.
            </p>
          )}
          <div className={DIALOG_ACTIONS}>
            <Button variant="quiet" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="ink" onClick={handleSave}>
              Save
            </Button>
          </div>
        </div>
      </div>
    </ModalShell>
  );
}
