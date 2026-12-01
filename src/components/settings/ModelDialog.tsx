// Add/edit a single model — a focused ModalShell dialog instead of an inline,
// permanently-expanded form (no more nested boxes). Preserves the non-edited
// fields of an existing model so editing cost/context never drops capabilities.
import { useState } from "react";
import type { ModelInfo } from "../../lib/types";
import { modelTakenLine } from "../../lib/builtinModelIds";
import { ModalShell } from "../ModalShell";
import { Button } from "../controls/Button";
import { DIALOG_FIELD, DIALOG_FRAME, DIALOG_LABEL } from "./shared";

export function ModelDialog({
  providerName,
  initial,
  takenIds = [],
  reservedIds = {},
  onSubmit,
  onClose,
}: {
  providerName: string;
  initial?: ModelInfo;
  /** Ids already used by other models in this provider — rejected as duplicates. */
  takenIds?: string[];
  /** Ids another builtin provider ships, lowercased, to its name (#1337):
   *  refused, except the id an edited model was stored under. */
  reservedIds?: Record<string, string>;
  onSubmit: (m: ModelInfo) => void;
  onClose: () => void;
}) {
  const [id, setId] = useState(initial?.id ?? "");
  const [name, setName] = useState(initial?.displayName ?? "");
  const [inC, setInC] = useState(String(initial?.inputCostPerM ?? 0));
  const [outC, setOutC] = useState(String(initial?.outputCostPerM ?? 0));
  const [ctx, setCtx] = useState(String(initial?.maxContext ?? 200000));
  const [err, setErr] = useState<string | null>(null);

  function submit() {
    const trimmed = id.trim();
    if (!trimmed) {
      setErr("Model id is required");
      return;
    }
    if (takenIds.includes(trimmed)) {
      setErr("A model with that id already exists");
      return;
    }
    const owner = reservedIds[trimmed.toLowerCase()];
    if (owner && trimmed !== initial?.id) {
      setErr(modelTakenLine(trimmed, owner));
      return;
    }
    onSubmit({
      ...(initial ?? {
        cacheReadCostPerM: 0,
        cacheCreationCostPerM: 0,
        supportsVision: false,
        supportsTools: true,
        tags: [],
      }),
      id: id.trim(),
      displayName: name.trim() || id.trim(),
      inputCostPerM: Number(inC) || 0,
      outputCostPerM: Number(outC) || 0,
      maxContext: Number(ctx) || 200000,
      // A model with no price (the connect panel's, #1319 C3) stays
      // unpriced until a price is set here; then it is priced.
      unpriced: initial?.unpriced === true && !(Number(inC) > 0) && !(Number(outC) > 0) ? true : undefined,
    });
  }

  return (
    <ModalShell onClose={onClose} ariaLabel={initial ? "Edit model" : "Add model"}>
      <div className={`${DIALOG_FRAME} w-[420px]`}>
        <div className="octo-label mb-1">{initial ? "Edit model" : "Add model"}</div>
        <h2 className="mb-4 text-[15px] font-semibold text-octo-ivory">{providerName}</h2>

        <div className="space-y-3">
          <DialogField label="Model ID">
            <input
              value={id}
              onChange={(e) => setId(e.target.value)}
              placeholder="model id (e.g. claude-3-5-sonnet-20241022)"
              autoFocus
              className={DIALOG_FIELD}
            />
          </DialogField>

          <DialogField label="Display name">
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="display name (optional)"
              className={DIALOG_FIELD}
            />
          </DialogField>

          <div className="flex gap-2">
            <DialogField label="Cost in /M" className="flex-1">
              <input
                type="number" min="0" step="0.01" value={inC}
                onChange={(e) => setInC(e.target.value)} placeholder="0"
                className={DIALOG_FIELD}
              />
            </DialogField>
            <DialogField label="Cost out /M" className="flex-1">
              <input
                type="number" min="0" step="0.01" value={outC}
                onChange={(e) => setOutC(e.target.value)} placeholder="0"
                className={DIALOG_FIELD}
              />
            </DialogField>
            <DialogField label="Context" className="flex-1">
              <input
                type="number" min="0" step="1000" value={ctx}
                onChange={(e) => setCtx(e.target.value)} placeholder="200000"
                className={DIALOG_FIELD}
              />
            </DialogField>
          </div>

          {err && <div className="text-[12px] text-octo-rouge">{err}</div>}
        </div>

        <div className="mt-5 flex items-center justify-end gap-2">
          <Button variant="quiet" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="ink" onClick={submit}>
            {initial ? "Save model" : "Add model"}
          </Button>
        </div>
      </div>
    </ModalShell>
  );
}

function DialogField({ label, className = "", children }: {
  label: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={className}>
      <div className={DIALOG_LABEL}>{label}</div>
      {children}
    </div>
  );
}
