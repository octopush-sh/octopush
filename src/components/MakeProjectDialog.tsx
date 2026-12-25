import { useEffect, useMemo, useRef, useState } from "react";
import { ModalShell } from "./ModalShell";
import { Button } from "./controls/Button";
import { DIALOG_ACTIONS, DIALOG_SHEET, DIALOG_TEXT, DIALOG_TITLE, FIELD, FIELD_LABEL } from "../lib/sheetStyles";
import { briefLine, conversationBrief, NOT_SANDBOXED, placeLine, staysLine } from "../lib/makeProject";
import { errorText } from "../lib/statusReport";
import { ipc, type ProjectContents } from "../lib/ipc";
import type { ProjectInfo } from "../lib/types";
import { useChatStore } from "../stores/chatStore";
import { useRunsStore } from "../stores/runsStore";

const ANSWERING = "Talk is still answering. Wait for it or stop it, so the brief holds all of it";

interface Props {
  sketch: ProjectInfo;
  /** The workspace on screen, whose conversation would be a crew's brief. */
  workspaceId: string;
  /** That workspace is the sketch's own folder, not a mission's: a crew starts
   *  a project only there. */
  main: boolean;
  /** The sketch becomes a project by this name, where it is. */
  onKeep: (name: string) => Promise<void>;
  /** The same, and a crew staged with this brief. */
  onBegin: (name: string, brief: string) => Promise<void>;
  /** The Sketchbook only: a project of its own for the idea on screen. */
  onStartFresh: (idea: string, brief: string) => Promise<void>;
  onClose: () => void;
}

/**
 * "Make it a project" (#1950): the sketch gets a name and stops being one, in
 * the folder it is in, whatever runs there. It says what stays and where; with
 * only words so far, a crew can start there from the conversation. The old
 * Sketchbook holds every idea, so it offers the one on screen a project of its
 * own instead.
 */
export function MakeProjectDialog({ sketch, workspaceId, main, onKeep, onBegin, onStartFresh, onClose }: Props) {
  const messages = useChatStore((s) => s.messagesByWs[workspaceId]);
  const answering = useChatStore((s) => (s.streamingThreadsByWs[workspaceId]?.length ?? 0) > 0);
  const crewAtWork = useRunsStore((s) => s.hasExecutingRun(workspaceId));
  const [name, setName] = useState(sketch.name);
  const [contents, setContents] = useState<ProjectContents | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const field = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let live = true;
    ipc
      .projectContents(sketch.id)
      .then((c) => live && setContents(c))
      .catch((e: unknown) => live && setError(errorText(e)));
    return () => {
      live = false;
    };
  }, [sketch.id]);

  const trimmed = name.trim();
  const brief = useMemo(() => conversationBrief(messages ?? []), [messages]);
  const crew = main && !!contents?.onlyWords && !contents.sketchbook && brief.said > 0;
  const crewBlocked = crewAtWork
    ? "A crew is already at work here"
    : answering
      ? ANSWERING
      : null;
  const busy = saving ? "Saving…" : null;
  const off = busy ?? (!trimmed ? "Give it a name" : !contents && !error ? "Reading what it holds…" : null);

  async function run(step: () => Promise<void>) {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      await step();
    } catch (e) {
      setError(errorText(e));
      setSaving(false);
    }
  }
  const keep = () => !off && run(() => onKeep(trimmed));
  const begin = () => !off && !crewBlocked && run(() => onBegin(trimmed, brief.text));

  return (
    <ModalShell onClose={onClose} closeOnBackdrop={false} ariaLabel="Make it a project" initialFocus={field} panelClassName="w-full max-w-[460px]">
      <form
        data-tour="make-project"
        className={`${DIALOG_SHEET} w-full`}
        onSubmit={(e) => {
          e.preventDefault();
          void (crew ? begin() : keep());
        }}
      >
        <h2 className={DIALOG_TITLE}>Make it a project</h2>
        <label htmlFor="make-project-name" className={`mt-4 ${FIELD_LABEL}`}>
          Name
        </label>
        <input
          id="make-project-name"
          ref={field}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onFocus={(e) => e.target.select()}
          spellCheck={false}
          className={`${FIELD} h-8`}
        />

        {/* The slot keeps its height while the folder is read. */}
        <div className="min-h-[104px]">
          {contents && (
            <div className="octo-fade-in">
              <p className={DIALOG_TEXT}>{crew ? briefLine(brief, contents.images) : staysLine(contents, brief.said > 0)}</p>
              <div className="mt-3 flex items-baseline gap-2.5">
                <span className="octo-label shrink-0">Folder</span>
                <span className="min-w-0 break-all font-mono text-[11.5px] text-octo-ivory">{contents.folder}</span>
              </div>
              <p className="m-0 mt-1 text-[12px] leading-[1.5] text-octo-mute">{placeLine(contents)}</p>
              {!contents.sandboxed && <p className={DIALOG_TEXT}>{NOT_SANDBOXED}</p>}
            </div>
          )}
          {error && (
            <p role="alert" className="octo-fade-in m-0 mt-2 text-[12px] leading-[1.5] text-octo-rouge">
              {error}
            </p>
          )}
        </div>

        <div className={DIALOG_ACTIONS}>
          <Button variant="quiet" onClick={onClose}>
            Cancel
          </Button>
          {contents?.sketchbook && brief.said > 0 && (
            <Button
              variant="ghost"
              onClick={() => void run(() => onStartFresh(brief.idea, brief.text))}
              disabledReason={busy ?? (answering ? ANSWERING : null)}
              title="A new project in ~/Octopush, with this conversation as its crew's brief. The Sketchbook stays as it is."
            >
              Start fresh from this idea
            </Button>
          )}
          {crew ? (
            <>
              <Button variant="ghost" onClick={() => void keep()} disabledReason={off}>
                Keep it as a project
              </Button>
              <Button variant="ceremonial" type="submit" disabledReason={off ?? crewBlocked}>
                Begin step by step
              </Button>
            </>
          ) : (
            <Button variant="ink" type="submit" disabledReason={off}>
              Keep it as a project
            </Button>
          )}
        </div>
      </form>
    </ModalShell>
  );
}
