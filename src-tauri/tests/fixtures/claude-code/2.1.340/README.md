# Claude Code contract fixtures — v2.1.340 (synthetic only)

Not a recording. This directory holds a `SYNTHETIC` file instead of `VERSION`,
so `claude_code_contract.rs` doesn't run the full recording suite on it; only
the tests that name these files read them.

## Provenance

| File | Surface | Source |
|---|---|---|
| `managed-settings/locked-effort.json` | managed settings that lock Claude Code's effort level (`lockedEffortLevel: "medium"`) | **synthetic** — the 2.1.340 changelog says "Added `lockedEffortLevel` to managed settings, so admins can lock the effort level for their organization" (https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md). That the value is one of the `--effort` level tokens is **assumed**. Replace with a real document when available |
| `managed-settings/max-effort.json` | managed settings that cap Claude Code's effort level (`maxEffortLevel: "high"`) | **synthetic** — the same changelog names `maxEffortLevel` among the managed settings keys ("Fixed a mistyped `maxEffortLevel` … in managed settings being ignored without a warning"). The value's shape is **assumed**, as above |
| `managed-settings/mistyped-effort.json` | managed settings whose effort keys don't read: `lockedEffortLevel` as a number, `maxEffortLevel` misspelt (`"hihg"`) | **synthetic** — the same changelog entry; Octopush reads such a value as unset |
