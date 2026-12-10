// Settings → Models → Model tiers. Three provider-agnostic names — fast,
// balanced, strong — each mapped to one configured model. A sub-agent
// definition's `model: haiku` (Claude Code vocabulary) or an `Agent` call's
// `model: "fast"` resolves here, so the same skill runs on whatever provider
// this machine uses. Persisted read-modify-write in settings.json
// (`modelTiers`); an unset tier falls back to a substring match over the
// configured ids, exactly as before this section existed.
import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { ipc } from "../../lib/ipc";
import { tourId } from "../../lib/tour/ids";
import { ModelPicker } from "../ModelPicker";
import { IconAction } from "../controls/Button";
import { SectionTitle, SettingRow, SettingsCard } from "./shared";

export type ModelTier = "fast" | "balanced" | "strong";

export const MODEL_TIERS: Array<{ tier: ModelTier; label: string; description: string }> = [
  { tier: "fast", label: "Fast", description: "Cheap and quick — what a definition's `haiku` or a call's `fast` asks for." },
  { tier: "balanced", label: "Balanced", description: "The everyday model — `sonnet` / `balanced`." },
  { tier: "strong", label: "Strong", description: "Deepest reasoning, highest cost — `opus` / `strong`." },
];

// A description's `backticked` spans are identifiers: render them in mono, as
// the intro above does, never as literal backticks.
function TierDescription({ text }: { text: string }) {
  return (
    <>
      {text.split("`").map((part, i) =>
        i % 2 === 1 ? (
          <span key={i} className="font-mono">
            {part}
          </span>
        ) : (
          part
        ),
      )}
    </>
  );
}

export function ModelTiersSection() {
  const [tiers, setTiers] = useState<Record<string, string>>({});
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    ipc
      .getSettings()
      .then((s) => setTiers(s.modelTiers ?? {}))
      .catch(() => {});
  }, []);

  async function persist(next: Record<string, string>) {
    setTiers(next);
    try {
      const current = await ipc.getSettings();
      await ipc.saveSettings({ ...current, modelTiers: next });
      setSaved(true);
      setTimeout(() => setSaved(false), 1500);
    } catch {
      // Leave the picker where the user put it; the next change retries.
    }
  }

  function setTier(tier: ModelTier, modelId: string | null) {
    const next = { ...tiers };
    if (modelId) next[tier] = modelId;
    else delete next[tier];
    void persist(next);
  }

  return (
    <section data-testid="model-tiers">
      <SectionTitle
        help={
          <>
            Provider-agnostic names a sub-agent can ask for. A Claude Code agent definition saying
            <span className="font-mono"> model: haiku</span> and an Agent call saying
            <span className="font-mono"> model: "fast"</span> both run on whatever you map here — so the same
            skill works on any provider. Unmapped tiers fall back to a name match over your configured models.
          </>
        }
      >
        Model tiers
      </SectionTitle>
      <SettingsCard>
        {MODEL_TIERS.map(({ tier, label, description }) => (
          <SettingRow
            key={tier}
            testId={`tier-${tier}`}
            title={label}
            help={<TierDescription text={description} />}
            control={
              <>
                <ModelPicker
                  activeModel={tiers[tier] ?? ""}
                  onSelectModel={(m) => setTier(tier, m)}
                  variant="fact"
                  tour={tier === "fast" ? tourId("settings-models-tier") : undefined}
                />
                {tiers[tier] && (
                  <IconAction icon={X} label={`Clear ${label.toLowerCase()} tier`} onClick={() => setTier(tier, null)} />
                )}
              </>
            }
          />
        ))}
      </SettingsCard>
      {saved && <div className="octo-fade-in mt-1.5 font-mono text-[11px] text-octo-verdigris">Saved</div>}
    </section>
  );
}
