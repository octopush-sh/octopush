// Settings → Account (P1 + P2). Sign in / out, reach Clerk's hosted account
// portal, and upgrade to Pro. The OAuth/PKCE flow + the plan (from Clerk
// public_metadata) live in the Rust core; "Upgrade" opens a Dodo checkout link
// in the browser. This pane only reflects + triggers — no secrets here.
import { useEffect } from "react";
import { useAuth } from "../../hooks/useAuth";
import { useEntitlement } from "../../hooks/useEntitlement";
import { ipc } from "../../lib/ipc";
import { awaitProAfterCheckout } from "../../lib/awaitPro";
import { pushToast } from "../Toasts";
import { useSyncPrefsStore } from "../../stores/syncPrefsStore";
import { syncStatusLine, syncUnsentLine, rejectionReason } from "../../lib/syncStatusLine";
import { tourId } from "../../lib/tour/ids";
import type { LibraryRejection, SyncAttempt, SyncKind } from "../../lib/types";
import { PaneHeader, SectionTitle, SettingsCard, ToggleRow } from "./shared";

/** Toggle + helper copy for the two cloud syncs. Exported so the website and
 *  tests quote the exact same words. */
export const SYNC_COPY = {
  historyLabel: "Sync run history across your Macs",
  historyDescription:
    "Finished Direct runs upload to Octopush's sync service: task, status, cost, tokens, timestamps, workspace and machine name, and each stage's role and model, plus each stage's journal, artifacts and size-capped diff snapshots of your code. Turning this on also uploads up to 500 past runs from this Mac, with full detail for the 10 most recent.",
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

/** The last-attempt line under one enabled Sync toggle (muted mono; amber
 *  when the last attempt failed). Nothing when off. */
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
  return (
    <p
      key={line.text}
      className={`octo-fade-in -mt-1.5 px-3.5 pb-[11px] font-mono text-[11px] leading-[1.5] ${
        line.tone === "warning" ? "text-octo-warning" : "text-octo-mute"
      }`}
      data-testid={`sync-${kind}-status`}
      data-tour={
        kind === "history"
          ? tourId("settings-account-sync-history-status")
          : tourId("settings-account-sync-library-status")
      }
    >
      {line.text}
    </p>
  );
}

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
      className="octo-fade-in -mt-1 px-3.5 pb-[11px] font-mono text-[11px] leading-[1.5] text-octo-warning"
      title={title}
      data-testid="sync-library-unsent"
      data-tour="settings-account-sync-library-unsent"
    >
      {line.text}
    </p>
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
        lead="Octopush is free and local-first. An account unlocks Pro — the multi-agent orchestration harness and optional sync across your Macs. Your provider keys never leave this device; your runs and library stay local unless you turn on sync."
      />

      <div className="space-y-8">
        {status.signedIn ? (
          <div className="space-y-4">
            <SectionTitle>Signed in</SectionTitle>
            <div className="rounded-lg border border-octo-hairline bg-octo-panel-2 px-4 py-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="truncate font-serif text-[16px] text-octo-ivory">
                    {status.name || status.email || "Signed in"}
                  </div>
                  {status.email && status.name && (
                    <div className="mt-0.5 truncate font-mono text-xs text-octo-mute">
                      {status.email}
                    </div>
                  )}
                </div>
                <span
                  className={`shrink-0 rounded-md border px-2 py-0.5 font-mono text-[11px] uppercase tracking-wide ${
                    isPro
                      ? "border-[var(--brass-dim)] text-octo-brass"
                      : "border-octo-hairline text-octo-mute"
                  }`}
                >
                  {isPro ? "Pro" : "Free"}
                </span>
              </div>
              <div className="mt-4 flex flex-wrap gap-2">
                {!isPro && (
                  <button
                    type="button"
                    onClick={() => void upgrade()}
                    className="rounded-md bg-octo-brass px-3 py-1.5 font-serif text-sm text-octo-onyx transition-colors duration-[180ms] hover:bg-octo-brass-hi"
                  >
                    Upgrade to Pro
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void openPortal()}
                  className="inline-flex items-center justify-center gap-1.5 rounded-md border border-octo-border-strong px-3 py-2 font-serif text-[12px] text-octo-sage transition-colors duration-[180ms] hover:text-octo-ivory"
                >
                  Manage your account ↗
                </button>
                <button
                  type="button"
                  onClick={() => void signOut()}
                  className="inline-flex items-center justify-center gap-1.5 rounded-md border border-octo-border-strong px-3 py-2 font-serif text-[12px] text-octo-mute transition-colors duration-[180ms] hover:border-octo-rouge hover:text-octo-rouge"
                >
                  Sign out of Octopush
                </button>
              </div>
            </div>
            {!isPro && (
              <p className="text-[13px] leading-relaxed text-octo-mute">
                Pro unlocks the full multi-agent orchestration harness — unlimited Direct
                runs, parallel and background runs, and full run history. Checkout opens in
                your browser.
              </p>
            )}
          </div>
        ) : (
          <div className="space-y-4">
            <SectionTitle>Sign in</SectionTitle>
            <p className="text-[13px] leading-relaxed text-octo-mute">
              Sign-in opens your browser — create an account or sign in there, then return to Octopush.
            </p>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={signingIn}
                onClick={() => void signIn()}
                className="rounded-lg bg-octo-brass px-5 py-2.5 font-serif text-base text-octo-onyx transition-colors duration-[180ms] hover:bg-octo-brass-hi disabled:opacity-40"
              >
                {signingIn ? "Waiting for your browser…" : "Sign in"}
              </button>
              {signingIn && (
                <button
                  type="button"
                  onClick={() => void cancelSignIn()}
                  className="inline-flex items-center justify-center gap-1.5 rounded-md border border-octo-border-strong px-3 py-2 font-serif text-[12px] text-octo-mute transition-colors duration-[180ms] hover:border-octo-rouge hover:text-octo-rouge"
                >
                  Cancel
                </button>
              )}
            </div>
            {error && <p className="font-mono text-xs text-octo-rouge">{error}</p>}
          </div>
        )}

        <div className="space-y-2" data-testid="sync-section">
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
          <p className="pt-1 text-[12px] leading-[1.55] text-octo-mute" data-testid="sync-note">
            {SYNC_COPY.note}
          </p>
          {syncError && (
            <p className="octo-fade-in font-mono text-xs text-octo-rouge">
              Couldn't change sync: {syncError}
            </p>
          )}
        </div>
      </div>
    </>
  );
}
