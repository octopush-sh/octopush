/**
 * RoleEditor — Design B: conversational, prompt-as-hero.
 *
 * The large serif prompt textarea is the visual center.
 * Settings orbit it as an editable natural-language brief
 * with click-to-edit chip controls.
 *
 * Built-in roles are treated as forks: new key + isBuiltin=false.
 */
import { useState } from "react";
import { ipc, type Role } from "../lib/ipc";
import { ModalShell } from "./ModalShell";
import { MenuSurface } from "./MenuSurface";
import { MENU_ITEM, MENU_HEADER, MENU_SEP } from "../lib/menuStyles";
import { Check, ChevronDown } from "lucide-react";
import { Button, FOCUS_RING } from "./controls/Button";
import { SegmentedControl } from "./controls/SegmentedControl";
import { SheetFoot, SheetHead } from "./controls/Sheet";
import { SHEET_FRAME } from "../lib/sheetStyles";

// ─── Key derivation ───────────────────────────────────────────────────────────

/** Derives a stable role key from a display name.
 *  Lowercases, turns non-alphanumeric runs to `_`, collapses repeats, trims `_`. */
export function deriveRoleKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
}

// ─── Types ────────────────────────────────────────────────────────────────────

type ArtifactKind = Role["artifactKind"];
type Environment = Role["environment"];
type Substrate = Role["defaultSubstrate"];

const TOOL_KEYS = ["read_file", "list_files", "grep", "glob", "write_file", "edit_file", "run_command"] as const;
type ToolKey = (typeof TOOL_KEYS)[number];

const ARTIFACT_LABELS: Record<ArtifactKind, string> = {
  plan: "plan",
  review: "review",
  diff: "diff",
  tests: "tests",
  note: "note",
};

// ─── Chip menu ───────────────────────────────────────────────────────────────

interface ChipMenuProps {
  label: string;
  /** Amber coloring for Action environment context */
  warn?: boolean;
  /** Menu content builder — receives a close() fn */
  menu: (close: () => void) => React.ReactNode;
}

function ChipMenu({ label, warn, menu }: ChipMenuProps) {
  const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null);

  const open = (e: React.MouseEvent) => {
    e.stopPropagation();
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setAnchor({ x: rect.left, y: rect.bottom + 4 });
  };
  const close = () => setAnchor(null);

  return (
    <>
      <button
        type="button"
        onClick={open}
        aria-expanded={anchor !== null}
        className={[
          `inline-flex cursor-pointer items-center gap-0.5 rounded-control border-b px-1 align-baseline transition-colors duration-[var(--dur-quick)] ${FOCUS_RING}`,
          warn
            ? "border-octo-warning text-octo-warning hover:bg-[var(--warning-ghost)]"
            : "border-octo-border-strong text-octo-ivory hover:bg-octo-panel-2",
        ].join(" ")}
      >
        {label}
        <ChevronDown size={12} aria-hidden className="text-octo-mute" />
      </button>
      {anchor && (
        <MenuSurface
          x={anchor.x}
          y={anchor.y}
          ariaLabel={`Change ${label}`}
          onDismiss={close}
          widthClass="w-[180px]"
        >
          {menu(close)}
        </MenuSurface>
      )}
    </>
  );
}

// ─── Default state factory ────────────────────────────────────────────────────

function defaultRole(): Role {
  return {
    key: "",
    label: "",
    description: "",
    promptBody: "",
    artifactKind: "note",
    environment: "worktree",
    canLoop: false,
    defaultTools: ["read_file", "list_files"],
    defaultSubstrate: "api",
    defaultCheckpoint: false,
    tokenEstIn: 4000,
    tokenEstOut: 1000,
    isBuiltin: false,
  };
}

// ─── Props ────────────────────────────────────────────────────────────────────

interface Props {
  /** When set, pre-fills the editor. Built-ins are forked (fresh key, isBuiltin=false). */
  initial?: Role;
  onSaved: (r: Role) => void;
  onClose: () => void;
}

// ─── Component ───────────────────────────────────────────────────────────────

export function RoleEditor({ initial, onSaved, onClose }: Props) {
  // Fork built-ins: start from their values but strip the built-in flag and
  // derive a fresh key so saving never mutates the original.
  const init: Role = initial
    ? { ...initial, isBuiltin: false, key: initial.isBuiltin ? "" : initial.key }
    : defaultRole();

  const [label, setLabel] = useState(init.label);
  const [description, setDescription] = useState(init.description);
  const [key, setKey] = useState(init.key);
  const [promptBody, setPromptBody] = useState(init.promptBody);
  const [artifactKind, setArtifactKind] = useState<ArtifactKind>(init.artifactKind);
  const [environment, setEnvironment] = useState<Environment>(init.environment);
  const [canLoop, setCanLoop] = useState(init.canLoop);
  const [tools, setTools] = useState<Set<ToolKey>>(new Set(init.defaultTools as ToolKey[]));
  const [substrate, setSubstrate] = useState<Substrate>(init.defaultSubstrate);
  const [checkpoint, setCheckpoint] = useState(init.defaultCheckpoint);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // When the user edits the label, auto-derive the key (unless they've
  // manually set a custom key that differs — in which case leave it alone).
  const [keyManual, setKeyManual] = useState(!!init.key);

  const handleLabelChange = (next: string) => {
    setLabel(next);
    if (!keyManual) {
      setKey(deriveRoleKey(next));
    }
  };

  const handleKeyChange = (next: string) => {
    setKey(next);
    setKeyManual(true);
  };

  const selectEnvironment = (env: Environment) => {
    setEnvironment(env);
    if (env === "action") {
      setCheckpoint(true);
      setSubstrate("cli");
    }
  };

  const toggleTool = (tool: ToolKey) => {
    setTools((prev) => {
      const next = new Set(prev);
      if (next.has(tool)) {
        next.delete(tool);
      } else {
        next.add(tool);
      }
      return next;
    });
  };

  const isAction = environment === "action";

  // Natural-language brief helper text
  const toolsLabel = (() => {
    const t = [...tools];
    if (t.length === 0) return "no tools";
    if (t.includes("write_file") && t.includes("run_command")) return "full tools";
    if (t.includes("run_command")) return "read + run tools";
    if (t.includes("write_file")) return "read + write tools";
    return "read-only tools";
  })();

  const canSave = label.trim().length > 0 && key.trim().length > 0 && promptBody.trim().length > 0 && !saving;

  const handleSave = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    try {
      const role: Role = {
        key: key.trim(),
        label: label.trim(),
        description: description.trim(),
        promptBody: promptBody.trim(),
        artifactKind,
        environment,
        canLoop,
        defaultTools: [...tools],
        defaultSubstrate: substrate,
        defaultCheckpoint: checkpoint,
        tokenEstIn: init.tokenEstIn,
        tokenEstOut: init.tokenEstOut,
        isBuiltin: false,
      };
      const saved = await ipc.saveRole(role);
      onSaved(saved);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setSaving(false);
    }
  };

  return (
    <ModalShell
      onClose={onClose}
      ariaLabel="Role editor"
      panelClassName="w-full max-w-[600px]"
      closeOnBackdrop={false}
    >
      <div className={`${SHEET_FRAME} flex flex-col`}>
        <SheetHead onClose={onClose}>
          <span className="octo-label">Role</span>
        </SheetHead>

        {/* ── Top: name (the sheet's headline) + key + environment ───── */}
        <div className="flex items-center gap-2.5 px-5 pt-[18px]">
          {/* Inline-editable name */}
          <input
            type="text"
            value={label}
            onChange={(e) => handleLabelChange(e.target.value)}
            placeholder="Role name"
            aria-label="Role name"
            autoFocus
            className="min-w-[60px] flex-1 border-b border-transparent bg-transparent pb-0.5 font-serif text-[24px] text-octo-ivory outline-none transition-colors duration-[var(--dur-quick)] placeholder:text-octo-mute hover:border-octo-border-strong focus:border-octo-brass"
          />

          {/* Derived key display */}
          <span className="shrink-0 text-[12px] text-octo-mute">
            key{" "}
            <input
              type="text"
              value={key}
              onChange={(e) => handleKeyChange(e.target.value)}
              aria-label="Role key"
              title="Unique identifier (auto-derived from name)"
              className="inline w-[120px] border-b border-transparent bg-transparent font-mono text-[11.5px] text-octo-ivory outline-none transition-colors duration-[var(--dur-quick)] hover:border-octo-border-strong focus:border-octo-brass"
            />
          </span>

          {/* Environment flip */}
          {/* An action role takes its warning ink when chosen: it may commit,
              push and release. */}
          <SegmentedControl
            ariaLabel="Environment"
            size="sm"
            moveOnly
            value={isAction ? "action" : "worktree"}
            onChange={(v) => selectEnvironment(v)}
            options={[
              { value: "worktree", label: "Worktree" },
              { value: "action", label: "Action", activeClass: "bg-[var(--warning-ghost)] text-octo-warning" },
            ]}
          />
        </div>

        {/* ── Description subtitle ───────────────────────────────────── */}
        <div className="px-5 pt-1">
          <input
            type="text"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="One-line description (shown in the palette)"
            aria-label="Role description"
            className="w-full border-b border-transparent bg-transparent pb-0.5 text-[13px] text-octo-sage outline-none transition-colors duration-[var(--dur-quick)] placeholder:text-octo-mute hover:border-octo-border-strong focus:border-octo-brass"
          />
        </div>

        {/* ── Hero prompt ────────────────────────────────────────────── */}
        <div className="px-5 pb-1.5 pt-4">
          <textarea
            value={promptBody}
            onChange={(e) => setPromptBody(e.target.value)}
            placeholder="Describe this role's job. The agent reads this as its core instruction."
            aria-label="Role prompt"
            rows={5}
            className="w-full resize-none rounded-control border border-octo-border-strong bg-octo-onyx px-3 py-2 text-[14px] leading-[1.6] text-octo-ivory outline-none transition-colors duration-[var(--dur-quick)] placeholder:text-octo-mute focus:border-octo-brass"
          />
        </div>

        {/* ── Brief ("Octopush reads your role as...") ─────────────────── */}
        <div className="mx-5 border-t border-octo-hairline-soft pb-1 pt-3">
          <p className="octo-label mb-2">Octopush reads your role as</p>
          <p className="text-[14px] leading-[2.0] text-octo-sage">
            {isAction ? (
              <>
                An{" "}
                <ChipMenu
                  label="Action"
                  warn
                  menu={(close) => (
                    <>
                      <p className={MENU_HEADER}>Environment</p>
                      {(["worktree", "action"] as const).map((env) => (
                        <button
                          key={env}
                          type="button"
                          role="menuitem"
                          className={MENU_ITEM}
                          onClick={() => { selectEnvironment(env); close(); }}
                        >
                          {env === environment && <Check size={12} aria-hidden className="shrink-0 text-octo-brass" />}
                          {env}
                        </button>
                      ))}
                    </>
                  )}
                />{" "}
                role that may use{" "}
                <ChipMenu
                  label={toolsLabel}
                  warn
                  menu={(close) => (
                    <>
                      <p className={MENU_HEADER}>Tools</p>
                      {TOOL_KEYS.map((t) => (
                        <button
                          key={t}
                          type="button"
                          role="menuitem"
                          className={MENU_ITEM}
                          onClick={() => { toggleTool(t); close(); }}
                        >
                          {tools.has(t) && <Check size={12} aria-hidden className="shrink-0 text-octo-brass" />}
                          {t}
                        </button>
                      ))}
                    </>
                  )}
                />
                , runs on{" "}
                <ChipMenu
                  label={substrate.toUpperCase()}
                  menu={(close) => (
                    <>
                      <p className={MENU_HEADER}>Substrate</p>
                      {(["api", "cli"] as const).map((s) => (
                        <button
                          key={s}
                          type="button"
                          role="menuitem"
                          className={MENU_ITEM}
                          onClick={() => { setSubstrate(s); close(); }}
                        >
                          {s === substrate && <Check size={12} aria-hidden className="shrink-0 text-octo-brass" />}
                          {s.toUpperCase()}
                        </button>
                      ))}
                    </>
                  )}
                />
                , and{" "}
                <ChipMenu
                  label={checkpoint ? "pauses for approval" : "runs unattended"}
                  warn
                  menu={(close) => (
                    <>
                      <p className={MENU_HEADER}>Checkpoint</p>
                      {([true, false] as const).map((v) => (
                        <button
                          key={String(v)}
                          type="button"
                          role="menuitem"
                          className={MENU_ITEM}
                          onClick={() => { setCheckpoint(v); close(); }}
                        >
                          {v === checkpoint && <Check size={12} aria-hidden className="shrink-0 text-octo-brass" />}
                          {v ? "pause for approval" : "run unattended"}
                        </button>
                      ))}
                    </>
                  )}
                />{" "}
                before it runs. Produces a{" "}
                <ChipMenu
                  label={ARTIFACT_LABELS[artifactKind]}
                  menu={(close) => (
                    <>
                      <p className={MENU_HEADER}>Artifact kind</p>
                      {(["plan", "review", "diff", "tests", "note"] as const).map((k) => (
                        <button
                          key={k}
                          type="button"
                          role="menuitem"
                          className={MENU_ITEM}
                          onClick={() => { setArtifactKind(k); close(); }}
                        >
                          {k === artifactKind && <Check size={12} aria-hidden className="shrink-0 text-octo-brass" />}
                          {k}
                        </button>
                      ))}
                    </>
                  )}
                />
                .
              </>
            ) : (
              <>
                A{" "}
                <ChipMenu
                  label={ARTIFACT_LABELS[artifactKind]}
                  menu={(close) => (
                    <>
                      <p className={MENU_HEADER}>Artifact kind</p>
                      {(["plan", "review", "diff", "tests", "note"] as const).map((k) => (
                        <button
                          key={k}
                          type="button"
                          role="menuitem"
                          className={MENU_ITEM}
                          onClick={() => { setArtifactKind(k); close(); }}
                        >
                          {k === artifactKind && <Check size={12} aria-hidden className="shrink-0 text-octo-brass" />}
                          {k}
                        </button>
                      ))}
                    </>
                  )}
                />{" "}
                role that works in the{" "}
                <ChipMenu
                  label="worktree"
                  menu={(close) => (
                    <>
                      <p className={MENU_HEADER}>Environment</p>
                      {(["worktree", "action"] as const).map((env) => (
                        <button
                          key={env}
                          type="button"
                          role="menuitem"
                          className={MENU_ITEM}
                          onClick={() => { selectEnvironment(env); close(); }}
                        >
                          {env === environment && <Check size={12} aria-hidden className="shrink-0 text-octo-brass" />}
                          {env}
                        </button>
                      ))}
                    </>
                  )}
                />
                , uses{" "}
                <ChipMenu
                  label={toolsLabel}
                  menu={(close) => (
                    <>
                      <p className={MENU_HEADER}>Default tools</p>
                      {TOOL_KEYS.map((t) => (
                        <button
                          key={t}
                          type="button"
                          role="menuitem"
                          className={MENU_ITEM}
                          onClick={() => toggleTool(t)}
                        >
                          {tools.has(t) ? (
                            <Check size={12} aria-hidden className="shrink-0 text-octo-brass" />
                          ) : (
                            <Check size={12} aria-hidden className="invisible shrink-0" />
                          )}
                          {t}
                          {t === "run_command" && !tools.has(t) && (
                            <span className="ml-auto text-[11px] text-octo-mute">click to add</span>
                          )}
                        </button>
                      ))}
                      <div className={MENU_SEP} />
                      <button
                        type="button"
                        role="menuitem"
                        className={MENU_ITEM}
                        onClick={() => close()}
                      >
                        Done
                      </button>
                    </>
                  )}
                />
                , and{" "}
                <ChipMenu
                  label={canLoop ? "loops back" : "runs once"}
                  menu={(close) => (
                    <>
                      <p className={MENU_HEADER}>Loop behavior</p>
                      {([true, false] as const).map((v) => (
                        <button
                          key={String(v)}
                          type="button"
                          role="menuitem"
                          className={MENU_ITEM}
                          onClick={() => { setCanLoop(v); close(); }}
                        >
                          {v === canLoop && <Check size={12} aria-hidden className="shrink-0 text-octo-brass" />}
                          {v ? "can loop back when it finds problems" : "runs once and finishes"}
                        </button>
                      ))}
                    </>
                  )}
                />{" "}
                when it finds problems. Runs on{" "}
                <ChipMenu
                  label={substrate.toUpperCase()}
                  menu={(close) => (
                    <>
                      <p className={MENU_HEADER}>Substrate</p>
                      {(["api", "cli"] as const).map((s) => (
                        <button
                          key={s}
                          type="button"
                          role="menuitem"
                          className={MENU_ITEM}
                          onClick={() => { setSubstrate(s); close(); }}
                        >
                          {s === substrate && <Check size={12} aria-hidden className="shrink-0 text-octo-brass" />}
                          {s.toUpperCase()}
                        </button>
                      ))}
                    </>
                  )}
                />{" "}
                and{" "}
                <ChipMenu
                  label={checkpoint ? "pauses for approval" : "does not pause"}
                  menu={(close) => (
                    <>
                      <p className={MENU_HEADER}>Checkpoint</p>
                      {([true, false] as const).map((v) => (
                        <button
                          key={String(v)}
                          type="button"
                          role="menuitem"
                          className={MENU_ITEM}
                          onClick={() => { setCheckpoint(v); close(); }}
                        >
                          {v === checkpoint && <Check size={12} aria-hidden className="shrink-0 text-octo-brass" />}
                          {v ? "pause for approval" : "do not pause"}
                        </button>
                      ))}
                    </>
                  )}
                />{" "}
                first.
              </>
            )}
          </p>
        </div>

        {error && <p className="mx-5 mt-2 text-[12.5px] text-octo-rouge">{error}</p>}

        {/* ── Foot ───────────────────────────────────────────────────── */}
        <SheetFoot keys="global library · reusable anywhere">
          <Button variant="quiet" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="ink" disabled={!canSave} onClick={() => void handleSave()}>
            {saving ? "Saving…" : "Save role"}
          </Button>
        </SheetFoot>
      </div>
    </ModalShell>
  );
}
