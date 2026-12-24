import { tourId } from "../lib/tour/ids";
import { useEffect, useMemo, useState } from "react";
import { FileUp } from "lucide-react";
import { ipc, type CrewPreview } from "../lib/ipc";
import { ModalShell } from "./ModalShell";
import { Button } from "./controls/Button";
import { SheetFoot, SheetHead, SheetTitle } from "./controls/Sheet";
import { FIELD, SHEET_FRAME } from "../lib/sheetStyles";
import { ModelPicker } from "./ModelPicker";
import { pushToast } from "./Toasts";
import { useCrewImportStore } from "../stores/crewImportStore";
import { usePipelineStore } from "../stores/pipelineStore";
import { useRolesStore } from "../stores/rolesStore";
import { useProvidersStore } from "../stores/providersStore";
import {
  catalogModelIds,
  cliShellLine,
  escalationLine,
  flaggedModels,
  loopLine,
  modelFlagText,
  pickCrewFile,
  POWER_TOOLS,
} from "../lib/crew";

/** Mounts the sheet while the import store says so. */
export function CrewImportHost() {
  const open = useCrewImportStore((s) => s.open);
  const text = useCrewImportStore((s) => s.text);
  const origin = useCrewImportStore((s) => s.origin);
  if (!open) return null;
  // Re-key on the text: a new file starts a fresh review (no stale swaps).
  return <CrewImportSheet key={text} text={text} origin={origin} />;
}

// Backend errors arrive as "other: <sentence>"; the sentence is what to show.
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/^other: /, "");

/**
 * The crew import review. A crew is prompt text plus tool permissions that
 * will run in a worktree, so nothing is saved until the user has seen every
 * stage — writer or read-only, its tools (or, for a CLI stage, the full shell
 * it really gets), its loop and escalation, its full instructions, the custom
 * roles' prompts and any model the app can't price — and confirms. Import
 * never starts a run; the result is a normal, editable custom pipeline.
 */
export function CrewImportSheet({ text, origin }: { text: string; origin: string | null }) {
  const close = useCrewImportStore((s) => s.close);
  const show = useCrewImportStore((s) => s.show);
  const providers = useProvidersStore((s) => s.providers);
  const [preview, setPreview] = useState<CrewPreview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [swaps, setSwaps] = useState<Record<string, string>>({});
  const [paste, setPaste] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    void useProvidersStore.getState().refresh();
  }, []);

  const swapPairs = useMemo(() => Object.entries(swaps) as [string, string][], [swaps]);

  useEffect(() => {
    if (!text) return;
    let alive = true;
    ipc
      .previewCrew(text, swapPairs)
      .then((p) => {
        if (!alive) return;
        setPreview(p);
        setLoadError(null);
      })
      .catch((e) => {
        if (!alive) return;
        setPreview(null);
        setLoadError(errorText(e));
      });
    return () => {
      alive = false;
    };
  }, [text, swapPairs]);

  const catalog = useMemo(() => catalogModelIds(providers), [providers]);
  // Flags are computed on the file's models, so a replaced model keeps its row.
  const [flags, setFlags] = useState<ReturnType<typeof flaggedModels>>([]);
  useEffect(() => {
    if (preview && swapPairs.length === 0) setFlags(flaggedModels(preview, catalog));
  }, [preview, catalog, swapPairs.length]);

  const add = async () => {
    if (!preview?.ok) return;
    setSaving(true);
    setSaveError(null);
    try {
      await ipc.importCrew(text, swapPairs);
      // The crew is saved; a failed list refresh must not read as a failed import.
      await Promise.allSettled([usePipelineStore.getState().load(), useRolesStore.getState().load()]);
      pushToast({ level: "success", title: "Crew added to your library", body: preview.name });
      close();
    } catch (e) {
      setSaveError(errorText(e));
      setSaving(false);
    }
  };

  const writers = preview?.stages.filter((s) => !s.readOnly).length ?? 0;
  const cliStages = preview?.stages.filter((s) => s.cliDialect !== null).length ?? 0;
  const claudeCliStages = preview?.stages.filter((s) => s.cliDialect === "claude").length ?? 0;

  return (
    <ModalShell onClose={close} closeOnBackdrop={false} ariaLabel="Import a crew" panelClassName="w-full max-w-[720px]">
      <div
        data-tour="crew-import-sheet"
        className={`${SHEET_FRAME} flex max-h-[84vh] flex-col`}
      >
        <SheetHead onClose={close}>
          <span className="octo-label shrink-0">Import a crew</span>
          {origin && <span className="min-w-0 truncate font-mono text-[11px] text-octo-mute">{origin}</span>}
        </SheetHead>
        <div className="px-5 pb-3 pt-[22px]">
          <SheetTitle
            title={preview ? preview.name || "Untitled crew" : "Bring in a crew"}
            lead={preview?.description || undefined}
          />
          <p className="m-0 mt-2 text-[12px] text-octo-mute">
            Nothing runs on import. Read what each stage may do before you add it.
          </p>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-5 pt-2">
          {!text ? (
            <div className="octo-fade-in flex flex-col gap-3">
              <textarea
                value={paste}
                onChange={(e) => setPaste(e.target.value)}
                aria-label="Crew JSON"
                placeholder="Paste a crew's JSON here"
                className={`${FIELD} h-40 resize-none p-3 font-mono text-[11.5px]`}
              />
              <div className="flex items-center gap-2">
                <Button variant="ghost" disabled={!paste.trim()} onClick={() => show(paste.trim(), "pasted")}>
                  Review this crew
                </Button>
                <Button variant="quiet" icon={FileUp} title="Choose a crew file" onClick={() => void pickCrewFile()}>
                  or choose a .octocrew.json file
                </Button>
              </div>
            </div>
          ) : loadError ? (
            <div className="octo-fade-in">
              <p className="m-0 text-[12.5px] text-octo-rouge">{loadError}</p>
              <Button variant="quiet" className="-ml-2.5 mt-2" onClick={() => show("")}>
                Try another crew
              </Button>
            </div>
          ) : !preview ? (
            <p className="m-0 text-[13px] text-octo-mute">Reading the crew…</p>
          ) : (
            <div className="octo-fade-in flex flex-col gap-5">
              {preview.problems.length > 0 && (
                <ul className="m-0 list-none p-0" data-testid="crew-problems">
                  {preview.problems.map((p) => (
                    <li key={p} className="text-[12.5px] text-octo-rouge">{p}</li>
                  ))}
                </ul>
              )}

              {flags.length > 0 && (
                <section>
                  <p className="octo-label mb-2">Models to check</p>
                  {flags.map((f) => (
                    <div key={f.model} className="flex items-center gap-3 py-1" data-testid="crew-model-flag">
                      <span className="min-w-0 break-all font-mono text-[11.5px] text-octo-ivory">{f.model}</span>
                      <span className="shrink-0 text-[12px] text-octo-warning">{modelFlagText(f)}</span>
                      <div className="ml-auto w-[220px] shrink-0">
                        <ModelPicker
                          activeModel={swaps[f.model] ?? f.model}
                          onSelectModel={(m) => setSwaps((prev) => ({ ...prev, [f.model]: m }))}
                        />
                      </div>
                    </div>
                  ))}
                </section>
              )}

              <section>
                <p className="octo-label mb-2">
                  {preview.stages.length} {preview.stages.length === 1 ? "stage" : "stages"} · {writers} can change files
                  {cliStages > 0 && (
                    <span className="text-octo-warning"> · {cliStages} with a full shell (CLI)</span>
                  )}
                </p>
                {cliStages > 0 && (
                  <p className="m-0 mb-3 text-[12px] leading-[1.5] text-octo-warning" data-testid="crew-cli-note">
                    CLI stages run the agent with your shell and git credentials.
                    {claudeCliStages > 0 &&
                      " Claude Code stages may also load this repo's .claude/settings.json hooks and .mcp.json servers."}
                  </p>
                )}
                <ol className="m-0 flex list-none flex-col gap-3 p-0">
                  {preview.stages.map((s) => (
                    <li
                      key={s.position}
                      data-testid="crew-stage"
                      className={`rounded-pop border px-3 py-2.5 ${s.problem ? "border-octo-rouge" : "border-octo-hairline-soft"} bg-octo-onyx`}
                    >
                      <div className="flex items-baseline gap-2">
                        <span className="font-mono text-[11px] text-octo-mute">{s.position + 1}</span>
                        <span className="min-w-0 break-words text-[13.5px] font-semibold text-octo-ivory">{s.label}</span>
                        <span
                          className={`ml-auto shrink-0 text-[12px] ${s.readOnly ? "text-octo-sage" : "text-octo-warning"}`}
                          title={s.readOnly ? "Can't change the worktree" : "Can change files in the worktree"}
                        >
                          {s.readOnly ? "read-only" : "writer"}
                        </span>
                        {s.parallelSafe && !s.readOnly && (
                          <span
                            className="shrink-0 text-[12px] text-octo-warning"
                            title="Its author says that what it writes doesn't clash with the stages beside it, so it may run while another one writes"
                            data-testid="crew-stage-side-by-side"
                          >
                            side by side
                          </span>
                        )}
                      </div>
                      {/* One fact per row, each wrapping: nothing that grants power can be cut off. */}
                      <dl className="m-0 mt-1.5 grid grid-cols-[auto_1fr] items-baseline gap-x-3 gap-y-0.5 font-mono text-[11px] [&_dt]:font-sans [&_dt]:text-[12px]">
                        <dt className="text-octo-mute">role</dt>
                        <dd className="m-0 min-w-0 break-all text-octo-sage">{s.role}</dd>
                        <dt className="text-octo-mute">runs on</dt>
                        <dd className="m-0 min-w-0 break-all text-octo-sage" data-testid="crew-stage-substrate">
                          {s.substrate === "cli" ? "CLI" : s.substrate === "api" ? "API" : s.substrate}
                        </dd>
                        <dt className="text-octo-mute">model</dt>
                        <dd className="m-0 min-w-0 break-all text-octo-sage">
                          {s.agentModel}
                          {s.effort ? ` · effort ${s.effort}` : ""}
                        </dd>
                        {escalationLine(s) && (
                          <>
                            <dt className="text-octo-mute">escalation</dt>
                            <dd className="m-0 min-w-0 break-all text-octo-sage" data-testid="crew-stage-escalation">
                              {escalationLine(s)}
                            </dd>
                          </>
                        )}
                        {loopLine(s) && (
                          <>
                            <dt className="text-octo-mute">loop</dt>
                            <dd className="m-0 min-w-0 break-words text-octo-sage" data-testid="crew-stage-loop">
                              {loopLine(s)}
                            </dd>
                          </>
                        )}
                        {s.checkpoint && (
                          <>
                            <dt className="text-octo-mute">gate</dt>
                            <dd className="m-0 text-octo-sage">waits for you</dd>
                          </>
                        )}
                      </dl>
                      {s.actionRole && (
                        <p className="m-0 mt-1 text-[12px] text-octo-warning">may commit, push and run release commands</p>
                      )}
                      {cliShellLine(s) ? (
                        <p className="m-0 mt-1 text-[12px] text-octo-warning" data-testid="crew-stage-shell">
                          {cliShellLine(s)}
                        </p>
                      ) : (
                        <p className="m-0 mt-1 break-words font-mono text-[11px]" data-testid="crew-stage-tools">
                          {s.tools.map((t, i) => (
                            <span key={t} className={POWER_TOOLS.has(t) ? "text-octo-warning" : "text-octo-sage"}>
                              {i > 0 ? " · " : ""}
                              {t}
                            </span>
                          ))}
                        </p>
                      )}
                      {s.warnings.map((w) => (
                        <p key={w} className="m-0 mt-1 text-[12px] text-octo-warning" data-testid="crew-stage-warning">
                          {w}
                        </p>
                      ))}
                      {s.instructions && (
                        <pre className="m-0 mt-2 max-h-48 overflow-auto whitespace-pre-wrap rounded-control bg-octo-panel-2 p-2 font-mono text-[11px] leading-[1.5] text-octo-ivory">
                          {s.instructions}
                        </pre>
                      )}
                      {/* The backend's message already names the stage once. */}
                      {s.problem && <p className="m-0 mt-1.5 text-[12.5px] text-octo-rouge">{s.problem}</p>}
                    </li>
                  ))}
                </ol>
              </section>

              {preview.roles.length > 0 && (
                <section>
                  <p className="octo-label mb-2">Custom roles</p>
                  <div className="flex flex-col gap-3">
                    {preview.roles.map((r) => (
                      <div key={r.originalKey} data-testid="crew-role" className="rounded-pop border border-octo-hairline-soft bg-octo-onyx px-3 py-2.5">
                        <div className="flex items-baseline gap-2">
                          <span className="text-[13.5px] font-semibold text-octo-ivory">{r.label}</span>
                          <span className="font-mono text-[11px] text-octo-mute">{r.key}</span>
                          <span className="ml-auto text-[12px] text-octo-sage">
                            {r.fate === "renamed"
                              ? `saved as ${r.key} · ${r.originalKey} is taken here`
                              : r.fate === "existing"
                                ? "already in your library"
                                : "new role"}
                          </span>
                        </div>
                        <pre className="m-0 mt-2 max-h-48 overflow-auto whitespace-pre-wrap rounded-control bg-octo-panel-2 p-2 font-mono text-[11px] leading-[1.5] text-octo-ivory">
                          {r.promptBody}
                        </pre>
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </div>
          )}
        </div>

        <SheetFoot
          keys={
            saveError ? (
              <span className="font-sans text-[12.5px] text-octo-rouge">{saveError}</span>
            ) : preview && !preview.ok ? (
              <span className="font-sans text-[12.5px] text-octo-rouge">Fix the crew file first — nothing was saved.</span>
            ) : null
          }
        >
          <Button variant="quiet" onClick={close}>
            Cancel
          </Button>
          <Button variant="ink" tour={tourId("crew-import-add")} disabled={!preview?.ok || saving} onClick={() => void add()}>
            Add this crew to my library
          </Button>
        </SheetFoot>
      </div>
    </ModalShell>
  );
}
