import { useEffect, useMemo, useRef, useState } from "react";
import { ModalShell } from "./ModalShell";
import { Button } from "./controls/Button";
import { Switch } from "./controls/Switch";
import { DIALOG_ACTIONS, DIALOG_SHEET, DIALOG_TEXT, DIALOG_TITLE, FIELD, FIELD_LABEL } from "../lib/sheetStyles";
import { briefLine, conversationBrief, NOT_SANDBOXED, openingOf, placeLine, SECRETS_UNCHECKED, secretsLine, staysLine } from "../lib/makeProject";
import { deriveProjectName } from "../lib/genesis";
import { errorText } from "../lib/statusReport";
import { ipc, type ProjectContents } from "../lib/ipc";
import type { ProjectInfo } from "../lib/types";
import { useChatStore } from "../stores/chatStore";
import { useRunsStore } from "../stores/runsStore";

const ANSWERING = "Talk is still answering. Wait for it or stop it, so the brief holds all of it";
/** As long as a group's name can be. */
const NAME_MAX = 80;

/** What the secret guard says of a brief (`text`). `clean`: the idea and the
 *  brief without what it found; null when there was nothing to take out. */
interface Checked {
  text: string;
  found: number | "unchecked";
  clean: { idea: string; text: string } | null;
}

/** The brief as the guard sees it: what it finds, and the same without it. */
async function checkBrief(text: string): Promise<Checked> {
  try {
    const found = (await ipc.secretScanText([{ label: "conversation", text }]))?.total ?? 0;
    if (found === 0) return { text, found, clean: null };
    const clean = await ipc.secretRedactText(text);
    return { text, found, clean: { idea: openingOf(clean), text: clean } };
  } catch {
    return { text, found: "unchecked", clean: null };
  }
}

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
  /** The Sketchbook only: a project of its own, by this name, for the idea on
   *  screen. */
  onStartFresh: (name: string, idea: string, brief: string) => Promise<void>;
  onClose: () => void;
}

/**
 * "Make it a project" (#1950): the sketch gets a name and stops being one, in
 * the folder it is in, whatever runs there. It says what stays and where; with
 * only words so far, a crew can start there from the conversation. The old
 * Sketchbook holds every idea, so it offers the one on screen a project of its
 * own instead. A brief leaves the conversation for a crew's models, so the
 * secret guard reads it first, and it goes without what that finds unless the
 * person says otherwise.
 */
export function MakeProjectDialog({ sketch, workspaceId, main, onKeep, onBegin, onStartFresh, onClose }: Props) {
  const messages = useChatStore((s) => s.messagesByWs[workspaceId]);
  const answering = useChatStore((s) => (s.streamingThreadsByWs[workspaceId]?.length ?? 0) > 0);
  const crewAtWork = useRunsStore((s) => s.hasExecutingRun(workspaceId));
  const [name, setName] = useState(sketch.name);
  const [contents, setContents] = useState<ProjectContents | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [checked, setChecked] = useState<Checked | null>(null);
  const [redact, setRedact] = useState(true);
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
  const fresh = !!contents?.sketchbook && brief.said > 0;
  const { idea, text } = brief;
  const offered = crew || fresh;
  useEffect(() => {
    if (!offered) return;
    let live = true;
    void checkBrief(text).then((c) => live && setChecked(c));
    return () => {
      live = false;
    };
  }, [offered, text]);
  const check = checked?.text === text ? checked : null;
  const instead = `Replace ${check?.found === 1 ? "it" : "them"} with [redacted] in the brief`;
  const passed = (redact && check?.clean) || { idea, text };

  const briefBlocked = answering ? ANSWERING : !check ? "Checking the conversation for secrets…" : null;
  const busy = saving ? "Saving…" : null;
  const off = busy ?? (!trimmed ? "Give it a name" : !contents && !error ? "Reading what it holds…" : null);

  async function run(step: () => Promise<void>) {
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
  const crewOff = off ?? (crewAtWork ? "A crew is already at work here" : briefBlocked);
  const begin = () => !crewOff && run(() => onBegin(trimmed, passed.text));
  // The field holds the Sketchbook's own name until another is typed.
  const freshName = trimmed && trimmed !== sketch.name ? trimmed : deriveProjectName(passed.idea);

  return (
    <ModalShell onClose={onClose} closeOnBackdrop={false} ariaLabel="Make it a project" initialFocus={field} panelClassName="w-full max-w-[460px]">
      <form
        data-tour="make-project"
        className={`${DIALOG_SHEET} w-full`}
        onSubmit={(e) => {
          e.preventDefault();
          void (crew ? begin() : keep());
        }}
        // The Enter still held from the button that opened it isn't an answer.
        onKeyDown={(e) => e.key === "Enter" && e.repeat && e.preventDefault()}
      >
        <h2 className={DIALOG_TITLE}>Make it a project</h2>
        <label htmlFor="make-project-name" className={`mt-4 ${FIELD_LABEL}`}>
          Name
        </label>
        <input
          id="make-project-name"
          ref={field}
          value={name}
          maxLength={NAME_MAX}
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
          {offered && check?.found === "unchecked" && <p className={`${DIALOG_TEXT} octo-fade-in`}>{SECRETS_UNCHECKED}</p>}
          {offered && check?.clean && (
            <div data-tour="make-project-secrets" className="octo-fade-in">
              <p className={DIALOG_TEXT}>{secretsLine(Number(check.found))}</p>
              <label className="mt-2 flex items-center gap-2 text-[12.5px] text-octo-ivory">
                <Switch checked={redact} onChange={setRedact} ariaLabel={instead} />
                {instead}
              </label>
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
          {fresh && (
            <Button
              variant="ghost"
              onClick={() => void run(() => onStartFresh(freshName, passed.idea, passed.text))}
              disabledReason={busy ?? briefBlocked}
              title={`A new project, ${freshName}, in ~/Octopush, with this conversation as its crew's brief. The Sketchbook stays as it is.`}
            >
              Start fresh from this idea
            </Button>
          )}
          {crew ? (
            <>
              <Button variant="ghost" onClick={() => void keep()} disabledReason={off}>
                Keep it as a project
              </Button>
              <Button variant="ceremonial" type="submit" disabledReason={crewOff}>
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
