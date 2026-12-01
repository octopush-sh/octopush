import { tourId } from "../lib/tour/ids";
import { useEffect, useRef, useState } from "react";
import { ModalShell } from "./ModalShell";
import { Button } from "./controls/Button";
import { SegmentedControl } from "./controls/SegmentedControl";
import { SheetHead } from "./controls/Sheet";
import { DIALOG_ACTIONS, FIELD, SHEET_FRAME } from "../lib/sheetStyles";

type Choice = "jira" | "epiku" | "none";

/** The project's tracker choice (#1127): which tracker it reads and, for
 *  Epiku, which Epiku project (empty = the one in Settings). */
export interface TrackerChoice {
  choice: Choice | null;
  epikuProject: string | null;
}

interface Props {
  initialValue: string;
  projectName: string;
  /** With it, the modal also offers Jira / Epiku / None; `epikuDefault` is
   *  the project set in Settings, `epikuConnected` whether Epiku is set up. */
  tracker?: TrackerChoice & { epikuDefault: string | null; epikuConnected: boolean };
  onSave: (value: string | null, tracker?: TrackerChoice) => void;
  onClose: () => void;
}

const CHOICES: { id: Choice; label: string }[] = [
  { id: "jira", label: "Jira" },
  { id: "epiku", label: "Epiku" },
  { id: "none", label: "None" },
];

export function JiraProjectKeyModal({ initialValue, projectName, tracker, onSave, onClose }: Props) {
  const [value, setValue] = useState(initialValue);
  // No choice yet reads as Jira, the default; it stays unset unless changed.
  const [choice, setChoice] = useState<Choice>(tracker?.choice ?? "jira");
  const [epikuProject, setEpikuProject] = useState(tracker?.epikuProject ?? "");
  const inputRef = useRef<HTMLInputElement>(null);
  const showJira = !tracker || choice === "jira";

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
