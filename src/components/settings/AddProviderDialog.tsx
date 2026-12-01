// Add a provider — a two-step ModalShell wizard (1 · 2). Step 1 is identity
// (name, protocol, local); step 2 is the endpoint. Replaces the inline form's
// native dropdown/checkbox with Atelier controls (Listbox + TogglePill).
import { useState } from "react";
import type { ProviderConfig } from "../../lib/types";
import { ModalShell } from "../ModalShell";
import { Button } from "../controls/Button";
import { DIALOG_FIELD, DIALOG_FRAME, DIALOG_LABEL, Switch } from "./shared";
import { Listbox } from "../controls/Listbox";

type Protocol = "anthropic" | "openai-compatible";

export function AddProviderDialog({
  existingNames,
  onAdd,
  onClose,
}: {
  existingNames: string[];
  onAdd: (p: ProviderConfig) => void;
  onClose: () => void;
}) {
  const [step, setStep] = useState<1 | 2>(1);
  const [name, setName] = useState("");
  const [protocol, setProtocol] = useState<Protocol>("anthropic");
  const [local, setLocal] = useState(false);
  const [baseUrl, setBaseUrl] = useState("");
  const [err, setErr] = useState<string | null>(null);

  const taken = new Set(existingNames.map((n) => n.toLowerCase()));

  function next() {
    const trimmed = name.trim();
    if (!trimmed) {
      setErr("Name is required");
      return;
    }
    if (taken.has(trimmed.toLowerCase())) {
      setErr("A provider with that name already exists");
      return;
    }
    setErr(null);
    // Local providers need no endpoint step — finish immediately.
    if (local) {
      finish();
      return;
    }
    setStep(2);
  }

  function finish() {
    const trimmed = name.trim();
    if (!local && !baseUrl.trim()) {
      setErr("Base URL is required");
      return;
    }
    onAdd({
      name: trimmed,
      apiBase: baseUrl.trim(),
      apiKeyEnv: "",
      models: [],
      rateLimits: {},
      enabled: true,
      protocol,
      local,
    });
  }

  return (
    <ModalShell onClose={onClose} ariaLabel="Add a provider">
      <div className={DIALOG_FRAME}>
        <div className="mb-4 flex items-baseline justify-between">
          <h2 className="text-[15px] font-semibold text-octo-ivory">New provider</h2>
          <div className="font-mono text-[11px] text-octo-mute" aria-label={local ? "Step 1 of 1" : `Step ${step} of 2`}>
            <span className={step === 1 ? "text-octo-ivory" : ""}>1</span>
            {!local && <> · <span className={step === 2 ? "text-octo-ivory" : ""}>2</span></>}
          </div>
        </div>

        {step === 1 ? (
          <div className="space-y-3">
            <div>
              <div className={DIALOG_LABEL}>Name</div>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. my-gateway"
                autoFocus
                className={DIALOG_FIELD}
              />
            </div>
            <div>
              <div className={DIALOG_LABEL}>Protocol</div>
              <Listbox
                ariaLabel="Protocol"
                className="w-full"
                value={protocol}
                onChange={(v) => setProtocol(v as Protocol)}
                options={[
                  { value: "anthropic", label: "Anthropic-compatible" },
                  { value: "openai-compatible", label: "OpenAI-compatible" },
                ]}
              />
            </div>
            <label className="flex cursor-pointer items-center justify-between gap-3 rounded-control bg-octo-panel-2 px-3 py-2">
              <span className="text-[12.5px] text-octo-sage">Runs locally (no API key needed)</span>
              <Switch checked={local} onChange={setLocal} ariaLabel="Runs locally" />
            </label>
          </div>
        ) : (
          <div className="space-y-3">
            <div>
              <div className={DIALOG_LABEL}>Base URL</div>
              <input
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder={protocol === "anthropic" ? "https://api.anthropic.com" : "https://api.example.com/v1"}
                autoFocus
                className={DIALOG_FIELD}
              />
              <p className="mt-1.5 text-[12px] leading-[1.5] text-octo-mute">
                {protocol === "anthropic"
                  ? "Requests go to base URL + /v1/messages. For gateways, use their Anthropic root (e.g. https://api.moonshot.ai/anthropic)."
                  : "Requests go to base URL + /chat/completions. Most providers' base ends in /v1."}
              </p>
            </div>
          </div>
        )}

        {err && <div className="mt-3 text-[12px] text-octo-rouge">{err}</div>}

        <div className="mt-5 flex items-center gap-2">
          {step === 2 && (
            <Button variant="quiet" onClick={() => { setErr(null); setStep(1); }}>
              Back
            </Button>
          )}
          <Button variant="quiet" onClick={onClose} className="ml-auto">
            Cancel
          </Button>
          <Button variant="ink" onClick={step === 1 ? next : finish}>
            {step === 1 ? (local ? "Add a provider" : "Continue") : "Add a provider"}
          </Button>
        </div>
      </div>
    </ModalShell>
  );
}
