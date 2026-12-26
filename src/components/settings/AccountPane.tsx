// Settings → Account (P1 + P2). Sign in / out, reach Clerk's hosted account
// portal, and upgrade to Pro. The OAuth/PKCE flow + the plan (from Clerk
// public_metadata) live in the Rust core; "Upgrade" opens a Dodo checkout link
// in the browser. This pane only reflects + triggers — no secrets here.
import { Fragment, useEffect } from "react";
import { useAuth } from "../../hooks/useAuth";
import { useEntitlement } from "../../hooks/useEntitlement";
import { ipc } from "../../lib/ipc";
import { awaitProAfterCheckout } from "../../lib/awaitPro";
import { pushToast } from "../Toasts";
import { useSyncPrefsStore } from "../../stores/syncPrefsStore";
import {
  syncStatusLine,
  syncUnsentLine,
  rejectionReason,
  syncRefusedLine,
  syncRefusedTitle,
  SYNC_HELD_TITLE,
  syncHeldLine,
  syncWithheldLine,
  syncWithheldTitle,
  syncRunCapLine,
  syncSummaryLine,
  syncMacs,
  type LineSegment,
} from "../../lib/syncStatusLine";
import { tourId } from "../../lib/tour/ids";
import type { HistoryRefusal, HistoryWithheld, LibraryRejection, SyncAttempt, SyncKind, SyncSummary } from "../../lib/types";
import { ExternalLink, Laptop } from "lucide-react";
import { Button, buttonClass } from "../controls/Button";
import { Chip } from "../controls/Chip";
import { PANE_SECTIONS, PaneHeader, ROW_PAD, SectionTitle, SettingRow, SettingsCard, ToggleRow } from "./shared";

/** Toggle + helper copy for the two cloud syncs. Exported so the website and
 *  tests quote the exact same words. */
export const SYNC_COPY = {
  historyLabel: "Sync run history across your Macs",
  historyDescription:
    "Finished Direct runs upload to Octopush's sync service: task, status, cost, tokens, timestamps, workspace and machine name, and each stage's role and model, plus each stage's journal, artifacts and size-capped diff snapshots of your code. Turning this on also uploads up to 500 past runs from this Mac, with full detail for the 10 most recent. Before a run is uploaded, Octopush replaces anything its Secret guard recognises as a credential.",
  libraryLabel: "Sync custom pipelines & roles",
  libraryDescription:
    "Your custom pipelines and roles upload to Octopush's sync service and follow you to your other Macs. Built-ins never travel.",
  note: "Both are off until you turn them on, and apply only to the account that turned them on; signing out turns both off. Turning this off stops future uploads. Data already synced stays on Octopush's servers.",
  requiresPro: "Requires Pro",
  requiresSignIn: "Sign in with a Pro account to sync",
  offOnly: "Requires Pro to turn on. You can still turn it off.",
} as const;

/** How one Sync row renders. A row dims only when it is truly unavailable:
 *  the account can't sync it (signed out, or no Pro entitlement) AND it is
 *  off. Off-but-available rows stay at full ink, with the off state carried by
 *  the switch alone. Turning OFF is always allowed (the backend agrees) — a
 *  user who lost Pro or signed out must still be able to stop uploads. A write
 *  in flight only blocks clicks (`busy`); it never dims. */
export function syncRowState({
  signedIn,
  entitled,
  on,
  saving,
}: {
  signedIn: boolean;
  entitled: boolean;
  on: boolean;
  saving: boolean;
}): { disabled: boolean; busy: boolean; title: string | undefined } {
  const available = signedIn && entitled;
  const lockedTitle = signedIn ? SYNC_COPY.requiresPro : SYNC_COPY.requiresSignIn;
  return {
    disabled: !available && !on,
    busy: saving,
    title: available ? undefined : on ? SYNC_COPY.offOnly : lockedTitle,
  };
}

/** A sentence's runs, its data in mono (`LineSegment.data`). */
function sentenceWithData(segments: LineSegment[]) {
  return segments.map((s, i) =>
    s.data ? (
      <span key={i} className="font-mono text-[11px]">
        {s.text}
      </span>
    ) : (
      <Fragment key={i}>{s.text}</Fragment>
    ),
  );
}

/** The last-attempt line under one enabled Sync toggle. Nothing when off.
 *  The sent line is data, muted mono; the failed one is an amber sentence,
 *  sans, with its time and HTTP status in mono (#1638). */
export function SyncStatusNote({
  kind,
  enabled,
  attempt,
}: {
  kind: SyncKind;
  enabled: boolean;
  attempt: SyncAttempt | null;
}) {
  const line = syncStatusLine(kind, enabled, attempt);
  if (!line) return null;
  const voice = line.segments ? "font-sans text-[12px]" : "font-mono text-[11px]";
  return (
    <p
      key={line.text}
      className={`octo-fade-in -mt-1.5 px-3.5 pb-[11px] ${voice} leading-[1.5] ${
        line.tone === "warning" ? "text-octo-warning" : "text-octo-mute"
      }`}
      data-testid={`sync-${kind}-status`}
      data-tour={
        kind === "history"
          ? tourId("settings-account-sync-history-status")
          : tourId("settings-account-sync-library-status")
      }
    >
      {line.segments ? sentenceWithData(line.segments) : line.text}
    </p>
  );
}

/** What Octopush's servers hold for the account (#1633), under the Sync
 *  note: a muted sentence, sans 12px, with its numbers and date in mono.
 *  Nothing until the read answers, and nothing when it fails. */
export function SyncSummaryNote({ summary }: { summary: SyncSummary | null }) {
  const line = syncSummaryLine(summary);
  if (!line?.segments) return null;
  return (
    <p
      key={line.text}
      className="octo-fade-in mt-1 font-sans text-[12px] leading-[1.5] text-octo-mute"
      data-testid="sync-summary"
      data-tour="settings-account-sync-summary"
    >
      {sentenceWithData(line.segments)}
    </p>
  );
}

/** The Macs those runs came from (#1940), under the line that counts them: a
 *  muted row each, this Mac marked, so one that was forgotten and still sends
 *  its runs shows. With another Mac there, how to stop it. */
export function SyncMacsNote({ summary }: { summary: SyncSummary | null }) {
  const macs = syncMacs(summary);
  if (!macs) return null;
  return (
    <div
      className="octo-fade-in mt-2 font-sans text-[12px] leading-[1.5] text-octo-mute"
      data-testid="sync-macs"
      data-tour="settings-account-sync-macs"
    >
      <ul className="flex flex-col gap-1" aria-label="The Macs these runs came from">
        {macs.rows.map((mac) => (
          <li key={mac.key} className="flex min-w-0 items-center gap-1">
            <Laptop size={12} aria-hidden className="mr-1 shrink-0" />
            <span className="truncate text-octo-sage" title={mac.name}>
              {mac.name}
            </span>
            <span className="shrink-0">
              {mac.thisMac ? "· this Mac · " : "· "}
              {sentenceWithData(mac.segments)}
            </span>
          </li>
        ))}
        {macs.more > 0 && (
          <li className="pl-5" title="Macs whose newest run is older than these">
            <span className="font-mono text-[11px]">+{macs.more.toLocaleString("en-US")}</span> more
          </li>
        )}
      </ul>
      {macs.others && <p className="mt-1.5">Each Mac stops sending when you turn history sync off on it.</p>}
    </div>
  );
}

/** A sentence under a Sync toggle about what wasn't synced: sans (a
 *  sentence, not data), amber. */
const REFUSED_NOTE_CLASS =
  "octo-fade-in -mt-1 px-3.5 pb-[11px] font-sans text-[12px] leading-[1.5] text-octo-warning";

/** The amber line under the library toggle naming the items the sync service
 *  refused, and why (#799). Nothing when off or when everything was stored.
 *  The tooltip lists every unsent item. */
export function SyncUnsentNote({
  enabled,
  rejected,
}: {
  enabled: boolean;
  rejected: LibraryRejection[] | null | undefined;
}) {
  const line = syncUnsentLine(enabled, rejected);
  if (!line || !rejected) return null;
  const title = rejected
    .map((r) => `${r.kind === "role" ? "Role" : "Pipeline"} "${r.name?.trim() || r.id}": ${rejectionReason(r.reason)}`)
    .join("\n");
  return (
    <p
      key={line.text}
      className={REFUSED_NOTE_CLASS}
      title={title}
      data-testid="sync-library-unsent"
      data-tour="settings-account-sync-library-unsent"
    >
      {line.text}
    </p>
  );
}

/** The line under the run-history toggle saying how many credentials were
 *  withheld from the runs this Mac uploaded (#1818): a muted sentence, sans,
 *  with its numbers in mono; its tooltip lists the runs. Nothing when off or
 *  when nothing was withheld. */
export function SyncWithheldNote({
  enabled,
  withheld,
}: {
  enabled: boolean;
  withheld: HistoryWithheld[] | null | undefined;
}) {
  const line = syncWithheldLine(enabled, withheld);
  if (!line?.segments || !withheld) return null;
  return (
    <p
      key={line.text}
      className="octo-fade-in -mt-1 px-3.5 pb-[11px] font-sans text-[12px] leading-[1.5] text-octo-mute"
      title={syncWithheldTitle(withheld)}
      data-testid="sync-history-withheld"
      data-tour="settings-account-sync-history-withheld"
    >
      {sentenceWithData(line.segments)}
    </p>
  );
}

/** The amber line under the run-history toggle while runs wait for the next
 *  launch, because a credential saved in Octopush couldn't be read; its
 *  tooltip says what waits, why and what to do. */
export function SyncHeldNote({
  enabled,
  runsHeld,
  heldDetails,
}: {
  enabled: boolean;
  runsHeld: boolean | null | undefined;
  heldDetails: string[] | null | undefined;
}) {
  const line = syncHeldLine(enabled, runsHeld, heldDetails);
  if (!line) return null;
  return (
    <p
      className={REFUSED_NOTE_CLASS}
      title={SYNC_HELD_TITLE}
      data-testid="sync-history-held"
      data-tour="settings-account-sync-history-held"
    >
      {line.text}
    </p>
  );
}

/** The amber lines under the run-history toggle about the runs the sync
 *  service refused (#1603): one when the account is at its run cap, saying
 *  how many of this Mac's runs aren't synced; one counting the rest (runs,
 *  and runs' journals, artifacts and diffs) and why, its tooltip listing each
 *  by run id. A detail waiting for its run says so; one whose run is listed
 *  isn't counted again (#1624). Nothing when off or when everything was
 *  stored. */
export function SyncRefusedNote({
  enabled,
  refused,
  detailRefused,
  cap,
}: {
  enabled: boolean;
  refused: HistoryRefusal[] | null | undefined;
  detailRefused?: HistoryRefusal[] | null;
  cap: number | null | undefined;
}) {
  const all = [...(refused ?? []), ...(detailRefused ?? [])];
  const capLine = syncRunCapLine(enabled, all, cap);
  const line = syncRefusedLine(enabled, all);
  return (
    <>
      {capLine && (
        <p
          key={capLine.text}
          className={REFUSED_NOTE_CLASS}
          data-testid="sync-history-run-cap"
          data-tour="settings-account-sync-history-run-cap"
        >
          {capLine.text}
        </p>
      )}
      {line && (
        <p
          key={line.text}
          className={REFUSED_NOTE_CLASS}
          title={syncRefusedTitle(all)}
          data-testid="sync-history-refused"
          data-tour="settings-account-sync-history-refused"
        >
          {line.text}
        </p>
      )}
    </>
  );
}

export function AccountPane() {
  const { status, signingIn, error, signIn, cancelSignIn, signOut, refresh } = useAuth();
  const { plan, reload, hasFeature } = useEntitlement();
  const isPro = plan === "pro";
  const historySync = useSyncPrefsStore((s) => s.historySync);
  const librarySync = useSyncPrefsStore((s) => s.librarySync);
  const syncSaving = useSyncPrefsStore((s) => s.saving);
  const syncError = useSyncPrefsStore((s) => s.error);
  const loadSyncPrefs = useSyncPrefsStore((s) => s.load);
  const setSyncPref = useSyncPrefsStore((s) => s.setPref);
  const syncStatus = useSyncPrefsStore((s) => s.status);
  const loadSyncStatus = useSyncPrefsStore((s) => s.loadStatus);
  const syncSummary = useSyncPrefsStore((s) => s.summary);
  const openSyncSummary = useSyncPrefsStore((s) => s.openSummary);
  const closeSyncSummary = useSyncPrefsStore((s) => s.closeSummary);
  const historyRow = syncRowState({
    signedIn: status.signedIn,
    entitled: hasFeature("history.sync"),
    on: historySync,
    saving: syncSaving === "history",
  });
  const libraryRow = syncRowState({
    signedIn: status.signedIn,
    entitled: hasFeature("library.sync"),
    on: librarySync,
    saving: syncSaving === "library",
  });

  useEffect(() => {
    void loadSyncPrefs();
  }, [loadSyncPrefs, status.signedIn]);

  useEffect(() => {
    void loadSyncStatus();
  }, [loadSyncStatus, status.signedIn, historySync, librarySync]);

  // What the account holds (#1633): read only while signed in with run-history
  // or library sync on, since the published privacy policy says the app talks
  // to the sync service only once a sync is turned on. Read once when the pane
  // opens (or a sync is turned on), again after a sync (`runSyncBackfill`),
  // never polled. Closing the pane, signing out or turning the last sync off
  // forgets it.
  const summaryShown = status.signedIn && (historySync || librarySync);
  useEffect(() => {
    if (!summaryShown) return;
    void openSyncSummary();
    return () => closeSyncSummary();
  }, [summaryShown, openSyncSummary, closeSyncSummary]);

  // On opening the pane while signed in, re-fetch identity (to pick up a plan
  // change after a just-completed checkout) and reload the entitlement.
  useEffect(() => {
    if (!status.signedIn) return;
    void (async () => {
      await refresh();
      await reload();
    })();
  }, [status.signedIn, refresh, reload]);

  const openPortal = async () => {
    try {
      const url = await ipc.authAccountPortalUrl();
      await ipc.openFileInSystem(url);
    } catch (e) {
      console.error("Failed to open the account portal:", e);
      pushToast({ level: "error", title: "Couldn't open the account portal" });
    }
  };

  const upgrade = async () => {
    try {
      const url = await ipc.billingCheckoutUrl();
      await ipc.openFileInSystem(url);
      awaitProAfterCheckout();
    } catch (e) {
      console.error("Failed to open checkout:", e);
      pushToast({ level: "error", title: "Couldn't open checkout" });
    }
  };

  return (
    <>
      <PaneHeader
        title="Account"
        lead="Sign-in, plan and sync."
      />

      <div className={PANE_SECTIONS}>
        <p className="-mt-2 text-[12.5px] leading-[1.55] text-octo-sage">
          Octopush is free and local-first. An account unlocks Pro — the multi-agent orchestration harness and optional sync across your Macs. Your provider keys never leave this device; your runs and library stay local unless you turn on sync.
        </p>

        {status.signedIn ? (
          <section>
            <SectionTitle>Signed in</SectionTitle>
            <SettingsCard>
              <SettingRow
                title={<span className="block truncate">{status.name || status.email || "Signed in"}</span>}
                help={
                  status.email && status.name ? (
                    <span className="block truncate font-mono text-[11.5px] text-octo-mute">{status.email}</span>
                  ) : undefined
                }
                control={<Chip strong={isPro} testId="account-plan">{isPro ? "Pro" : "Free"}</Chip>}
              />
              <div className={`flex flex-wrap items-center gap-2 ${ROW_PAD}`}>
                <Button variant="quiet" onClick={() => void signOut()} className="-ml-2.5 hover:text-octo-rouge">
                  Sign out of Octopush
                </Button>
                <Button variant="ghost" onClick={() => void openPortal()} className="ml-auto">
                  Manage your account
                  <ExternalLink size={13} aria-hidden />
                </Button>
                {!isPro && (
                  <Button variant="ink" onClick={() => void upgrade()}>
                    Upgrade to Pro
                  </Button>
                )}
              </div>
            </SettingsCard>
            {!isPro && (
              <p className="mt-2 text-[12.5px] leading-[1.55] text-octo-mute">
                Pro unlocks the full multi-agent orchestration harness — unlimited Direct
                runs, parallel and background runs, and full run history. Checkout opens in
                your browser.
              </p>
            )}
          </section>
        ) : (
          <section>
            <SectionTitle>Sign in</SectionTitle>
            <SettingsCard>
              <div className={`flex items-center gap-3 ${ROW_PAD}`}>
                <p className="min-w-0 flex-1 text-[12.5px] leading-[1.55] text-octo-sage">
                  Sign-in opens your browser — create an account or sign in there, then return to Octopush.
                </p>
                {signingIn && (
                  <Button variant="quiet" onClick={() => void cancelSignIn()} className="hover:text-octo-rouge">
                    Cancel
                  </Button>
                )}
                <button
                  type="button"
                  disabled={signingIn}
                  onClick={() => void signIn()}
                  className={buttonClass("ink", signingIn)}
                >
                  {signingIn ? "Waiting for your browser…" : "Sign in"}
                </button>
              </div>
            </SettingsCard>
            {error && (
              // A sentence, so sans, like the sync error below (#1642).
              <p
                key={error}
                className="octo-fade-in mt-2 font-sans text-[12px] leading-[1.5] text-octo-rouge"
                data-testid="account-error"
              >
                {error}
              </p>
            )}
          </section>
        )}

        <section data-testid="sync-section">
          <SectionTitle>Sync</SectionTitle>
          <SettingsCard>
          <div>
            <ToggleRow
              label={SYNC_COPY.historyLabel}
              description={SYNC_COPY.historyDescription}
              checked={historySync}
              disabled={historyRow.disabled}
              busy={historyRow.busy}
              title={historyRow.title}
              onChange={(v) => void setSyncPref("history", v)}
              testId="sync-history-toggle"
            />
            <SyncStatusNote kind="history" enabled={historySync} attempt={syncStatus.history} />
            <SyncWithheldNote enabled={historySync} withheld={syncStatus.historyWithheld} />
            <SyncHeldNote
              enabled={historySync}
              runsHeld={syncStatus.historyRunsHeld}
              heldDetails={syncStatus.historyHeldDetails}
            />
            <SyncRefusedNote
              enabled={historySync}
              refused={syncStatus.historyRefused}
              detailRefused={syncStatus.historyDetailRefused}
              cap={syncStatus.historyRunCap}
            />
          </div>
          <div>
            <ToggleRow
              label={SYNC_COPY.libraryLabel}
              description={SYNC_COPY.libraryDescription}
              checked={librarySync}
              disabled={libraryRow.disabled}
              busy={libraryRow.busy}
              title={libraryRow.title}
              onChange={(v) => void setSyncPref("library", v)}
              testId="sync-library-toggle"
            />
            <SyncStatusNote kind="library" enabled={librarySync} attempt={syncStatus.library} />
            <SyncUnsentNote enabled={librarySync} rejected={syncStatus.libraryRejected} />
          </div>
          </SettingsCard>
          <p className="mt-2 text-[12px] leading-[1.5] text-octo-mute" data-testid="sync-note">
            {SYNC_COPY.note}
          </p>
          {summaryShown && <SyncSummaryNote summary={syncSummary} />}
          {summaryShown && <SyncMacsNote summary={syncSummary} />}
          {syncError && (
            <p
              className="octo-fade-in mt-1.5 font-sans text-[12px] leading-[1.5] text-octo-rouge"
              data-testid="sync-error"
            >
              Couldn't change sync: {syncError}
            </p>
          )}
        </section>
      </div>
    </>
  );
}
