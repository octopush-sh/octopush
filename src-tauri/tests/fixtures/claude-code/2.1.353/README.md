# Claude Code contract fixtures — v2.1.353 (partial, synthetic only)

Not a recording: a `SYNTHETIC` file stands here instead of `VERSION`, so only
the tests that name the file read it. Whoever wrote it had no Claude Code
sign-in. Replace it with a recording of 2.1.353 or later, and fix
`cli_runner::BackgroundWatch` to the events it shows.

`stream-json/background-subagent.jsonl`: a stage starts its tests in a
background subagent (`Agent` with `run_in_background`), answers that they run
(`result` 1), and the subagent's report starts a second turn with the real
answer (`result` 2).

From Claude Code's [headless docs](https://code.claude.com/docs/en/headless):
the run stays open for background subagents and workflows until each finishes
or a 10-minute cap ends the wait, and "a message such as a task notification can
follow a result and start another turn". The other event shapes follow the
2.1.351 fixture.

**Assumed**, to check against a recording:

- the `system/task_started` and `system/task_notification` events, their
  `task_id`, `tool_use_id`, `task_type` and `status` fields, the `local_agent`
  and `local_workflow` types, and `stopped` for work Claude Code stopped;
- that a background subagent's call comes back before the subagent streams
  anything, and a foreground one's after;
- that each `result`'s `usage` is its own turn's while `total_cost_usd` is the
  session's (`joined_result_line` also takes a running `usage`);
- when a task's notification comes, relative to the `result`.

The line Claude Code writes on stderr when its cap runs out isn't here: two
wordings of it are in `tests.rs` (`background_wait_tests`), from public reports.

To record it: in a scratch project whose tests take a minute, run
`claude -p --output-format stream-json --verbose --permission-mode bypassPermissions`
with a prompt that asks for the tests in a background subagent and then for
their result. Keep stdout and stderr; scrub ids and paths.
