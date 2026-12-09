import { ipc, type RunDetail } from "./ipc";
import { pushToast } from "../components/Toasts";

/** Run statuses that have settled: nothing more will happen to the run. */
const SETTLED = new Set(["completed", "aborted", "failed"]);

/** Whether a run's provenance can be exported (#1425): it has settled and its
 *  stages made at least one commit for the statement to name. */
export function canExportProvenance(detail: RunDetail | undefined): boolean {
  return !!detail?.run && SETTLED.has(detail.run.status) && (detail.provenanceSubjects ?? 0) > 0;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0].replace(/^other: /, "");

/** Export provenance: the native save dialog, then a toast naming the file. */
export async function exportRunProvenance(runId: string): Promise<void> {
  try {
    const path = await ipc.saveRunAttestation(runId);
    if (path) pushToast({ level: "success", title: "Provenance saved", body: path });
  } catch (e) {
    pushToast({ level: "error", title: "Couldn't export the provenance", body: errorText(e) });
  }
}
