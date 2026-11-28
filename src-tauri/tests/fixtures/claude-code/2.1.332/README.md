# Claude Code contract fixtures — v2.1.332 (partial, not a full recording)

Not a full recording. This directory holds a `SYNTHETIC` file instead of
`VERSION`, so `claude_code_contract.rs` doesn't run the full recording suite on
it; only the tests that name these files read them. When a full recording of
2.1.332 (or later) is made, carry these files into it by hand.

## Provenance

| File | Surface | Source |
|---|---|---|
| `skills/deploy-check/SKILL.md` | a committed skill with one inline `` !`…` `` command and one ```` ```! ```` fenced block | **hand-written** for the test, in the documented syntax (code.claude.com/docs/en/skills) |
| `stream-json/skill-shell-disabled.jsonl` | a `claude -p --output-format stream-json --verbose --settings '{"permissions":{"blockWritesOutsideWorkingDirectories":true},"disableSkillShellExecution":true}'` run that loads that skill: a `system/init`, a `Skill` `tool_use`, its `tool_result` with `[shell command execution disabled by policy]` where each command would have run, then a `success` `result` (no refused-settings stop) | **synthetic** — the fields follow `tool-use.jsonl` (2.1.314); the placeholder is the one the skills docs give ("Each command is replaced with `[shell command execution disabled by policy]` instead of being run"). Where the rendered skill text appears in the stream (here, the `Skill` tool's result) and whether a fenced block's fences stay are assumptions. Replace with a scrubbed real capture when one is made |
| `hooks/pre-tool-use-bash-push.json` | the JSON a `PreToolUse` command hook reads on stdin for a `Bash` call (`git push origin main`): `session_id`, `transcript_path`, `cwd`, `permission_mode`, `hook_event_name`, `tool_name`, `tool_input` (`command`, `description`), `tool_use_id` | **synthetic** — field names as the hooks contract names them; ids, paths and the command are made up. What `ship_guard::refusal` reads is `tool_name` and `tool_input.command` only. Replace with a scrubbed real capture when one is made |
| `hooks/pre-tool-use-bash-test.json` | the same for a `Bash` call that only runs the tests (`npm test`) | **synthetic**, as above |
| `hooks/pre-tool-use-mcp.json` | the same for an MCP tool call (`mcp__sample-tracker__create_issue`) | **synthetic**, as above; the server and tool names are made up |
| `hooks/pre-tool-use-deny.json` | what `octopush-mcp guard` prints for the push above: a `hookSpecificOutput` object with `hookEventName: "PreToolUse"`, `permissionDecision: "deny"` and the refusal the model gets as `permissionDecisionReason`; exit 0. For the test call it prints nothing | **Octopush's own output**, kept so a change to it is seen in review |
| `hooks/stage-settings.json` | the `--settings` value of a Claude Code stage in a mission that ships nothing: the write guard, one `PreToolUse` group (`matcher: "*"`) whose one `command` hook runs `octopush-mcp guard`, `disableAllHooks: false` and `disableSkillShellExecution: true` | **Octopush's own output**; the helper path is a placeholder |
