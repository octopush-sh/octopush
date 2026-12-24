# Demo clips — recorder and scenarios

The clip recorder makes the short silent `<slug>.webm` shown in a What's new tip
(contract: [`docs/WHATS-NEW.md`](../../docs/WHATS-NEW.md) §1, §4, §5). It runs the
**real frontend** in headless Chromium with Tauri IPC mocked from a scenario fixture,
performs the changeset's `steps`, and records the screen.

```bash
npm run clips:record -- <version|unreleased> [--slug <s>] [--force] [--verbose]
#   e.g. npm run clips:record -- 0.4.89            # after `whats-new.mjs collect 0.4.89`
#        npm run clips:record -- unreleased --slug run-history-opt-in --verbose
```

| Flag | Meaning |
|---|---|
| `--slug <s>` | Only this changeset. |
| `--force` | Re-record even if `<slug>.webm` already exists. |
| `--verbose` | Vite logs, each step, encode attempts, and **IPC coverage**: every command the app invoked that no scenario fixture answered. |
| `--from <dir>` | Read changesets from another directory (clips are written there). Handy for trying a draft changeset outside the repo. |
| `--keep-raw` | Also keep Playwright's untrimmed recording as `<slug>.raw.webm`. |

A changeset is recorded when it has `area: app`, `steps`, and no clip yet. The clip is
written next to the `.md`; **nothing is committed** — the release routine (or you)
decides. Exit code is 1 if any selected clip failed; the release routine treats that as
"ship without clips".

## Requirements

- **Playwright** — not a project dependency. On a Mac:
  `npm i --no-save playwright && npx playwright install chromium`.
- **ffmpeg** (optional, recommended) — trims the blank lead-in and re-encodes to VP9,
  1280 wide, starting at ~800 kbps / 30 fps and stepping down fps then bitrate until the
  file is ≤ 1.5 MB. If it can't fit, the clip is skipped with a warning. Without ffmpeg
  the raw recording is kept only if it already fits.

## How it works

1. `record.mjs` starts Vite (dev server, free port) and opens
   `clips.html?octo-record=1&scenario=<name>`. `clips.html` → `src/clips/entry.tsx` is a
   harness entry: it is never part of `vite build` (which builds `index.html` alone).
2. The harness clears localStorage, seeds the scenario's keys, installs
   `mockWindows("main")` and `mockIPC(…, { shouldMockEvents: true })` from
   `@tauri-apps/api/mocks` (so `listen`/`emit` work and stores subscribe), **then**
   imports and mounts the real `App`.
3. Commands are answered by the scenario; anything else gets a safe default by name
   (`list_*` → `[]`, `is_*`/`has_*` → `false`, otherwise `null`; the updater reports no
   update) and is logged — that list is what `--verbose` prints.
4. Steps: if the app exposes `window.__octoTour.play` (the guided-tour runner), the
   recorder calls `play(steps, { mode: "record" })`. Otherwise it drives them itself:
   `open:` goes through the real surface registry (`src/lib/tour/surfaces.ts`), it waits
   for `[data-tour="<target>"]`, draws a caption + spotlight (`overlay.mjs`, styled only
   with the app's CSS tokens) and performs `click` / `hover` / `type`. Steps whose
   target never appears are skipped, as in the tour.
5. Video: 1280×800, recorded per changeset in its own browser context. A warm-up load
   runs first so Vite's compile time never lands in a clip.

`window.__octoClips` (harness → recorder): `ready`, `scenario`, `log` (`calls`,
`defaulted`, `failed`), `openSurface(name)`, `emit(event, payload)` to fire a backend
event at the app. `<html data-octo-record="1">` is set while recording, for UI that should
behave differently on camera.

## Scenarios

Plain TypeScript in [`scenarios/`](scenarios/), typed against `src/lib/types.ts` /
`src/lib/ipc.ts`, so `npm run typecheck` catches fixture drift. A changeset picks one
with `scenario:` (default: `default`).

| Name | State |
|---|---|
| `default` | Signed-in Pro user · project "octopush" with workspaces `main` and `run-history-sync` (active, Talk mode) · a finished 4-stage Direct run ($0.41 vs $1.87 baseline) · a 3-message Talk thread · Anthropic, OpenAI and Ollama configured. |
| `empty` | Fresh install — no projects (Welcome screen), signed out, free plan. |
| `first-build` | `empty` with an Anthropic key connected, the First build and Greenfield crews in the catalog and a rough $0.30–$0.90 estimate, so the genesis block shows the First build's promise strip (#1318). |
| `first-build-decision` | `default` with a First build waiting at its one decision in the active workspace: five stages, one review loop, three steps it took on its own, $0.62 of $2.00, its sandbox proven; the reviewer's two open notes are offered in Ask for changes (#1318). |
| `run-two-sessions` | `default` with two sessions (`zsh`, `claude`) in the active workspace, so Run offers Open beside. |
| `run-four-sessions` | `default` with four sessions (`zsh`, `claude`, `tests`, `dev`) in the active workspace, so Run can show three and four panes. |
| `review-images` | `default` with images in the active workspace's working tree: `docs/images/runs-by-week.png` changed (880 × 500 → 960 × 560), `docs/images/logo.png` is new on a transparent ground, and `fixtures/sample-export.zip` grew. The images are drawn on a canvas as they are asked for (#1890). |
| `run-grid-solo` | `default` with five sessions (`zsh`, `claude`, `tests`, `dev`, `logs`) in the active workspace, the first four already in Run's 2×2 grid, so a click on `logs` shows it on its own and Back to the grid returns. |
| `rail-groups` | `default` with eight missions and two mission groups in the rail ("Vulnerability fixes", "PR reviews"), a loose mission before them and one after. |
| `rail-project-groups` | `default` with seven projects in the rail: the pinned `octopush`, two project groups ("Client work" with three projects, "Side projects" with two) and a loose project after them. Moves, pins and reorders last until the page reloads. |
| `rail-groups-everywhere` | `default` with a project group ("Client work": `acme-api`, `acme-web`), a mission group ("Fixes") in `acme-api`, a crew at work in one of its missions (Mission Control reads `Fixes · fix-json-parser`) and an archived mission of the group. Moves and new groups last until the page reloads. |
| `direct-running` | `default` with a crew at work in the active workspace (`run-history-sync`): its Implement stage runs on Claude Code (the CLI substrate) with a context reading of 142k / 200k (`ctx 71%`), and no effort, escalation or ran-on note, so the run card keeps the reading on its meta line. |
| `direct-gate` | `default` with a crew parked at Implement's gate in the active workspace: Plan is done, Implement waits with its hand-off and diff, and its evidence line reads `ran tests ✓ 41s · lint — claimed, not run` (its hand-off says lint is clean; it ran no lint), in the focus pane and under the decision bar's row. |
| `talk-work` | `default` with a longer Talk thread in the active workspace: an ask, narration and two rounds of tool calls (the second, six calls, folds into one summary row), a long answer with code and a list, then a short follow-up and its answer. Turn times are minutes before the page loads. |
| `talk-mcp` | `default` with three MCP servers in the Companion's "can use" row: `docs-server` connected with 12 tools, `example-remote` failed to start, `issue-tracker` not started yet and off in the open conversation. Toggles last until the page reloads. |
| `talk-outcomes` | `default` with a Talk thread whose calls end every way: a `cargo test` that fails (exit 101), the fix and a pass, a `git push --force` you denied, and a round of six calls (it folds) with a failed lint in it. |
| `talk-approval` | `default` with a Talk turn parked on an approval card in the active workspace: the agent ran the tests and asks to force-push a rebased branch. The card comes back through `pending_approvals`, as after a reload, and waits until it is answered. |
| `talk-mention-chats` | `default` with an older conversation in the active workspace ("Auth refactor": one ask and its answer, with a digest for `@chat:`) and a `parseToken` definition in `src/lib/tokens.ts` that a whole-word search finds, so Talk's `@` popover shows its Conversations and Definitions groups. |
| `talk-background` | `default` with the agent's background processes in the active workspace's live process panel (#1160): a dev server on port 40020 (`npm run dev`), a type-checker in another conversation ("Docs pass") and a test run that ended a minute ago with exit 1, each with a few lines of synthetic output. |

Adding one: create `scenarios/<name>.ts` exporting a `Scenario` (`types.ts`), register
it in `scenarios/index.ts`, and run a recording with `--verbose` to see which commands
still fall back to defaults. A command handler is a value, or `(args) => value` for
results that depend on the invoke arguments; throwing rejects the invoke.

## Tests

`node --test scripts/clips/lib.test.mjs` (changeset selection, encode-ladder
decisions; run in CI's repo-rules job) and `src/clips/dispatcher.test.ts` (Vitest).
Browser recording is deliberately not run in CI.
