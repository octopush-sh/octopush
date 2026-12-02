// Settings → About — installed version and the in-app updater flow.
import { useEffect, useId, useMemo, useState } from "react";
import { Download, RefreshCw, CheckCircle, Loader2 } from "lucide-react";
import { useUpdaterStore, type UpdateChannel } from "../../stores/updaterStore";
import { PANE_SECTIONS, PaneHeader, ROW_HELP, ROW_PAD, ROW_TITLE, SectionTitle, SegmentedRow, SettingsCard, formatRelative } from "./shared";
import { FOCUS_RING, buttonClass } from "../controls/Button";
import { tourId } from "../../lib/tour/ids";
import { OctoMark } from "../icons/OctoMark";
import { openWhatsNewForCurrentVersion } from "../../lib/whatsNewLaunch";
import { ReleaseNotes } from "../ReleaseNotes";
import { installedNotes } from "../../lib/releaseNotes";
import { BUNDLED_FONTS, copyrightNotice, type Acknowledgement } from "../../lib/acknowledgements";

/** Reference links are plain content: sage ink, a quiet underline that turns
 *  ivory on hover. Never brass. Exported for the test. */
export const REFERENCE_LINK_CLASS =
  "text-octo-sage underline decoration-octo-mute underline-offset-2 transition-[text-decoration-color] duration-[var(--dur-quick)] ease-[var(--ease-octo)] hover:decoration-octo-ivory motion-reduce:transition-none";

const CHANNEL_OPTIONS: ReadonlyArray<{ value: UpdateChannel; label: string }> = [
  { value: "stable", label: "Stable" },
  { value: "beta", label: "Beta" },
];

export function AboutPane() {
  const phase = useUpdaterStore((s) => s.phase);
  const update = useUpdaterStore((s) => s.update);
  const progress = useUpdaterStore((s) => s.progress);
  const error = useUpdaterStore((s) => s.error);
  const currentVersion = useUpdaterStore((s) => s.currentVersion);
  const lastCheckedAt = useUpdaterStore((s) => s.lastCheckedAt);
  const checkForUpdates = useUpdaterStore((s) => s.checkForUpdates);
  const installAndRelaunch = useUpdaterStore((s) => s.installAndRelaunch);
  const channel = useUpdaterStore((s) => s.channel);
  const setChannel = useUpdaterStore((s) => s.setChannel);
  const loadPrefs = useUpdaterStore((s) => s.loadPrefs);
  const notesForInstalled = useMemo(() => installedNotes(currentVersion), [currentVersion]);

  const checking = phase === "checking";
  const installing = phase === "downloading" || phase === "installing";

  // Resolve the version once on mount via the updater store helper.
  useEffect(() => {
    void loadPrefs().catch(() => {});
    if (!currentVersion) {
      // Triggering a check side-effect populates currentVersion.
      checkForUpdates(false);
    }
    // We only want to do this once at mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const lastChecked = lastCheckedAt ? formatRelative(lastCheckedAt) : "never";

  return (
    <>
      <PaneHeader title="About" lead={currentVersion ? `Octopush v${currentVersion}` : "Octopush"} />

      <div className={PANE_SECTIONS}>
        <SettingsCard>
          {/* Version row: the Octo, the installed version, the one action. */}
          <div className={`flex items-center gap-3 ${ROW_PAD}`}>
            <OctoMark size={36} />
            <div className="min-w-0 flex-1">
              <div className={ROW_TITLE}>
                Installed version{" "}
                <span className="octo-tabular font-mono text-[12.5px] font-normal text-octo-ivory">
                  {currentVersion ? `v${currentVersion}` : "—"}
                </span>
              </div>
              <div className={ROW_HELP}>The IDE for agentic developers — eight arms, zero wasted tokens.</div>
            </div>
            <button
              type="button"
              data-tour="about-check-updates"
              onClick={() => checkForUpdates(true)}
              disabled={checking || installing}
              className={buttonClass("ghost", checking || installing)}
            >
              {checking ? <Loader2 size={13} className="animate-spin" aria-hidden /> : <RefreshCw size={13} aria-hidden />}
              {checking ? "Looking for a newer version…" : "Look for a newer version"}
            </button>
          </div>

          {phase === "no-update" && (
            <div className={`octo-fade-in flex items-center gap-2 ${ROW_PAD} text-[12.5px] text-octo-sage`}>
              <CheckCircle size={14} className="text-octo-verdigris" aria-hidden />
              <span>You're on the latest version.</span>
              <span className="ml-auto font-mono text-[11px] text-octo-mute">Checked {lastChecked}</span>
            </div>
          )}

          {phase === "error" && error && (
            <div className={`octo-fade-in ${ROW_PAD} text-[12.5px] leading-[1.5] text-octo-rouge`}>
              Could not check for updates: {error}
            </div>
          )}

          {/* State feedback */}
          {(phase === "available" || phase === "downloading" || phase === "installing") && update && (
            <div className={`octo-fade-in ${ROW_PAD}`}>
              <div className="flex items-start gap-3">
                <Download size={14} className="mt-0.5 shrink-0 text-octo-mute" aria-hidden />
                <div className="min-w-0 flex-1">
                  <div className="octo-label">New version</div>
                  <div className="mt-0.5 text-[13.5px] font-semibold text-octo-ivory">
                    Octopush {update.version} is ready.
                  </div>
                  {update.body?.trim() && (
                    <div className="octo-selectable mt-2 max-h-[280px] overflow-y-auto">
                      <ReleaseNotes markdown={update.body} />
                    </div>
                  )}
                </div>
              </div>

              {phase === "downloading" && progress > 0 && progress < 100 && (
                <div className="mt-3">
                  <div
                    className="h-1 overflow-hidden rounded-sm bg-octo-panel-2"
                    role="progressbar"
                    aria-valuenow={progress}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-label="Download progress"
                  >
                    <div
                      className="h-full rounded-sm bg-octo-brass transition-[width] duration-[var(--dur-quick)] ease-[var(--ease-octo)]"
                      style={{ width: `${progress}%` }}
                    />
                  </div>
                  <div className="octo-tabular mt-1 font-mono text-[11px] text-octo-mute">
                    Downloading · {progress}%
                  </div>
                </div>
              )}

              <div className="mt-3 flex">
                <button
                  type="button"
                  onClick={installAndRelaunch}
                  disabled={installing}
                  className={`ml-auto ${buttonClass("ink", installing)}`}
                >
                  {installing ? <Loader2 size={13} className="animate-spin" aria-hidden /> : <Download size={13} aria-hidden />}
                  Install and relaunch
                </button>
              </div>
            </div>
          )}
        </SettingsCard>

        {/* Update channel */}
        <SettingsCard tour={tourId("about-update-channel")}>
          <SegmentedRow
            label="Update channel"
            description="Beta gets the nightly builds first; Stable gets them once they are promoted. Going back to Stable never downgrades — it just stops offering betas."
            value={channel}
            options={CHANNEL_OPTIONS}
            onChange={(c) => void setChannel(c)}
            ariaLabel="Update channel"
            testId="update-channel-segmented"
          />
        </SettingsCard>

        {/* Notes for the installed version, when known */}
        {notesForInstalled && currentVersion && (
          <section className="octo-fade-in">
            <SectionTitle>In v{currentVersion}</SectionTitle>
            <SettingsCard>
              <div className={`octo-selectable max-h-[320px] overflow-y-auto ${ROW_PAD}`} data-testid="installed-notes">
                <ReleaseNotes markdown={notesForInstalled} />
              </div>
            </SettingsCard>
          </section>
        )}

        {/* Notices for the third-party assets the app bundles (#1403) */}
        <section data-tour="about-acknowledgements">
          <SectionTitle help="The fonts Octopush ships, each with its copyright notice and the license it comes under.">
            Acknowledgements
          </SectionTitle>
          <SettingsCard>
            {BUNDLED_FONTS.map((font) => (
              <AcknowledgementRow key={font.name} item={font} />
            ))}
          </SettingsCard>
        </section>

        {/* Reference info */}
        <ul className="space-y-1.5 text-[12.5px] leading-[1.55] text-octo-sage">
          <li>
            <a
              href="https://github.com/octopush-sh/octopush"
              target="_blank"
              rel="noopener"
              className={REFERENCE_LINK_CLASS}
            >
              github.com/octopush-sh/octopush
            </a>
          </li>
          <li>
            <button
              type="button"
              data-tour="about-whats-new"
              onClick={() => void openWhatsNewForCurrentVersion()}
              className={`${REFERENCE_LINK_CLASS} rounded-control ${FOCUS_RING}`}
            >
              What's in this version
            </button>
          </li>
          <li className="text-octo-mute">Updates are verified with an Ed25519 signature before install.</li>
        </ul>
      </div>
    </>
  );
}

/** One bundled asset: its name, what it's for, its copyright notice, and the
 *  full license text, folded until asked for. */
function AcknowledgementRow({ item }: { item: Acknowledgement }) {
  const [open, setOpen] = useState(false);
  const textId = useId();
  return (
    <div className={ROW_PAD}>
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className={ROW_TITLE}>
            {item.name}{" "}
            <span className="font-mono text-[11px] font-normal text-octo-mute">{item.license}</span>
          </div>
          <div className={ROW_HELP}>{item.use}</div>
          <p className="octo-selectable mt-1 text-[12px] leading-[1.5] text-octo-mute">{copyrightNotice(item.text)}</p>
        </div>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={textId}
          onClick={() => setOpen((o) => !o)}
          className={buttonClass("quiet")}
        >
          {open ? "Hide the license" : "Read the license"}
        </button>
      </div>
      <div
        className="grid transition-[grid-template-rows] duration-[var(--dur-standard)] ease-[var(--ease-octo)] motion-reduce:transition-none"
        style={{ gridTemplateColumns: "minmax(0, 1fr)", gridTemplateRows: open ? "1fr" : "0fr" }}
      >
        <div className="min-h-0 overflow-hidden" inert={!open} aria-hidden={!open}>
          <pre
            id={textId}
            aria-label={`${item.name} license`}
            className="octo-selectable mt-2.5 max-h-[320px] overflow-y-auto whitespace-pre-wrap break-words rounded-control bg-octo-panel-2 p-3 font-mono text-[11px] leading-[1.55] text-octo-sage"
          >
            {item.text.trim()}
          </pre>
        </div>
      </div>
    </div>
  );
}
