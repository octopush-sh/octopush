// Settings › Models' "Ask for uncompressed replies" (#1363): a gateway's
// switch for Claude Code's `CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION`, for a
// proxy that cuts compressed replies. The backend sets the variable on the
// Claude CLI stages and Run sessions the provider carries
// (`cli_runner::uncompressed_replies_env`); these mirror its rules.
import type { ClaudeCliVersion } from "./ipc";
import type { ProviderConfig } from "./types";

/** The variable the switch sets. */
export const UNCOMPRESSED_REPLIES_ENV = "CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION";

/** The first Claude Code that reads it. Mirrors
 *  `cli_runner::RESPONSE_COMPRESSION_FLOOR`. */
export const UNCOMPRESSED_REPLIES_FLOOR = "2.1.331";

/** Whether the provider shows the switch: an Anthropic-protocol provider off
 *  this Mac that is a gateway, or the builtin Anthropic with a base URL
 *  override (`baseUrl`, the field's value). Mirrors
 *  `provider_router::asks_uncompressed_replies`. */
export function offersUncompressedReplies(p: ProviderConfig, baseUrl: string): boolean {
  return p.protocol === "anthropic" && !p.local && (p.name !== "anthropic" || baseUrl.trim() !== "");
}

/** `x.y.z` as numbers, a `-beta`/`+build` suffix ignored; null otherwise. */
function versionKey(v: string): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** True when `version` is known and older than the floor. */
function belowFloor(version: string): boolean {
  const v = versionKey(version);
  const f = versionKey(UNCOMPRESSED_REPLIES_FLOOR)!;
  if (!v) return false;
  for (let i = 0; i < 3; i++) {
    if (v[i] !== f[i]) return v[i] < f[i];
  }
  return false;
}

/** The switch's one-line note when this Mac's Claude Code is too old to read
 *  the variable ("Needs Claude Code 2.1.331 or newer; this Mac has
 *  2.1.330."); null for a current or unknown version. */
export function uncompressedRepliesNote(info: ClaudeCliVersion | null): string | null {
  const v = info?.version;
  if (!v || !belowFloor(v)) return null;
  return `Needs Claude Code ${UNCOMPRESSED_REPLIES_FLOOR} or newer; this Mac has ${v}.`;
}

/** `p` with the switch set; off drops the key, as the backend writes it. */
export function withUncompressedReplies(p: ProviderConfig, on: boolean): ProviderConfig {
  const base = { ...p };
  delete base.uncompressedReplies;
  return on ? { ...base, uncompressedReplies: true } : base;
}
