# Codex CLI contract fixtures — v0.180.0

Output of the `codex` CLI 0.180.0 that Octopush builds argv from (#1529). The
tests in `src-tauri/src/codex_contract.rs` read it: every test that needs a
file this directory has runs over it too. It has no `cli-help.txt`, `resume/`
or `stream-json/` recording, so the tests that need those run on `0.169.0`
only.

Since 0.175.0 `-c/--config` is deprecated and refuses a key Codex doesn't
know. Recorded with the real Codex, 0.175.0 through 0.180.0, no login, with
`HOME` and `CODEX_HOME` in a throwaway directory and `--skip-git-repo-check`.
Nothing Octopush passes is refused:

| What a stage passes with `-c` | 0.175.0 | 0.180.0 |
|---|---|---|
| `approval_policy="never"` | accepted | accepted |
| `sandbox_workspace_write.network_access=true` | accepted | accepted |
| `sandbox_workspace_write.writable_roots=[…]` | accepted | accepted |
| `model_reasoning_effort="high"` | accepted | accepted, with a warning: "deprecated. Use --effort <LEVEL>." |
| `sqlite_home="…"` | accepted | accepted |
| `log_dir="…"` | accepted | accepted, with a warning since 0.179.0: "deprecated. Set log_dir in config.toml." |
| a key it doesn't know | exit 1: ``Error: unknown configuration field `made_up_key` for -c/--config. Use a dedicated flag or set the key in config.toml.`` | the same |

Also seen: `--effort <LEVEL>` exists from 0.180.0, on `exec` and on
`exec resume`; 0.175.0 to 0.179.0 answer `error: unexpected argument
'--effort' found`. From 0.176.0 on, without a login, Codex writes
``Error: Not logged in. Run `codex login` or set CODEX_API_KEY.`` and exits 1
before any JSON event, so an accepted key ends on that line.

What Octopush does with it: from 0.180.0 a stage's effort is `--effort
<level>` (`cli_runner::CODEX_EFFORT_FLAG_SINCE`), on fresh and resumed runs;
an older or unknown version keeps `-c model_reasoning_effort`. `log_dir` stays
on `-c` until a stage's own Codex home has a `config.toml` to carry it
(`sandbox::codex_home_overrides`). "Not logged in" reads as a sign-in stop
(`cli_runner::CODEX_SIGNED_OUT_LINE`).

## Provenance

| File | Surface | Source |
|---|---|---|
| `version.txt` | `codex --version` | **real** |
| `exec-help.txt` | `codex exec --help` | **real** |
| `exec-resume-help.txt` | `codex exec resume --help`: lists `--effort`, `-c`, `-m`, `--json`, `--skip-git-repo-check`, `--dangerously-bypass-approvals-and-sandbox`; still **no** `-s/--sandbox`, `-C/--cd` or `--add-dir`. Its stdin wording changed: "If omitted or `-`, read the prompt from stdin" | **real** |
| `config/<key>.stderr` | `codex exec --json -c <key>=<value> -`, one file per key in the table above, and `made_up_key` | **real** lines, transcribed from the recording notes in #1529: the warning lines are reduced to the words quoted there, and the `Not logged in` line ends each accepted key's run |
