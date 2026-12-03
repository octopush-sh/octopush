// Settings › Projects — what belongs to one project rather than to the app.
// First: whether its reviews follow REVIEW.md from the default branch (#1361).
import { useEffect, useState } from "react";
import { ipc } from "../../lib/ipc";
import { useProjectStore } from "../../stores/projectStore";
import { tourId } from "../../lib/tour/ids";
import { PANE_SECTIONS, PaneHeader, ROW_HELP, ROW_PAD, SectionTitle, SettingsCard, ToggleRow } from "./shared";

/** The section's help: what following REVIEW.md means. Exported for the test. */
export const REVIEW_RULES_HELP =
  "Review's AI pass and every crew's code and security review follow the REVIEW.md at the root of the project's default branch, as committed. A copy edited in a workspace is never followed, so no agent can rewrite the rules it is judged by.";

export function ProjectsPane() {
  const projects = useProjectStore((s) => s.recent);
  // A project not read yet shows the default (on).
  const [on, setOn] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState<Record<string, boolean>>({});

  useEffect(() => {
    let alive = true;
    for (const p of projects) {
      ipc
        .reviewRubricOn(p.id)
        .then((v) => alive && setOn((s) => ({ ...s, [p.id]: v })))
        .catch(() => {});
    }
    return () => {
      alive = false;
    };
  }, [projects]);

  const change = (id: string, v: boolean) => {
    setOn((s) => ({ ...s, [id]: v }));
    setBusy((s) => ({ ...s, [id]: true }));
    ipc
      .setReviewRubricOn(id, v)
      .catch(() => setOn((s) => ({ ...s, [id]: !v })))
      .finally(() => setBusy((s) => ({ ...s, [id]: false })));
  };

  return (
    <>
      <PaneHeader title="Projects" lead="Settings that belong to one project, for every mission in it." />
      <div className={PANE_SECTIONS}>
        <section>
          <SectionTitle help={REVIEW_RULES_HELP}>Follow REVIEW.md</SectionTitle>
          <SettingsCard testId="settings-projects-review-rules" tour={tourId("settings-projects-review-rules")}>
            {projects.length === 0 ? (
              <p className={`${ROW_PAD} ${ROW_HELP} mt-0`}>Open a project to choose its settings.</p>
            ) : (
              projects.map((p) => (
                <ToggleRow
                  key={p.id}
                  label={p.name}
                  description={<span className="font-mono">{p.path}</span>}
                  checked={on[p.id] ?? true}
                  busy={busy[p.id] ?? false}
                  onChange={(v) => change(p.id, v)}
                  testId={`review-rules-${p.id}`}
                />
              ))
            )}
          </SettingsCard>
        </section>
      </div>
    </>
  );
}
