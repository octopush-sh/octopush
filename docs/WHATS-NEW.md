# What's new — the contract

Every user-visible change ships with a **changeset**: a small Markdown file written in the
same PR as the code. One file feeds four things, so they can never disagree:

1. the **release notes** (GitHub release body and the updater's `latest.json` `notes`, which
   the in-app update alert shows);
2. the **What's new modal** shown after an update (tips);
3. the **guided tour** behind each tip's *Show me* button (highlights the real UI);
4. the **recorded clip** shown in the tip (the recorder performs the same steps on the real
   frontend with mocked IPC).

## 1. The changeset file

Path: `whats-new/unreleased/<slug>.md` — `slug` is kebab-case, unique, ≤ 48 chars.
PRs with no user-visible change (refactors, CI, tests, dependency bumps) add none.

```markdown
---
title: Run history syncs only if you turn it on      # ≤ 60 chars, English, user-facing
kind: feature            # feature | improvement | fix
area: app                # app | api | web — only `app` entries reach the in-app modal
highlight: true          # optional (default: false for fix, true otherwise). true ⇒ a tip in the modal
scenario: default        # optional demo fixture the tour preview and clip recorder start from (§4)
steps:                   # optional; drives the tour AND the clip. Omit for text-only tips.
  - open: settings/account          # optional: a named surface to open first (§3)
    target: settings-account-sync   # a data-tour id that exists in src/ (§2)
    caption: Turn on run-history sync here — it's off until you do.
    action: none                    # none | click | hover | type (the tour never acts; the recorder does)
  - target: settings-account-sync-note
    caption: Turning it off stops future uploads.
---
Cloud sync is now opt-in and off by default, per account. Turn on **Sync run history** in
Settings › Account when you want your runs on your other Macs.
```

Rules (enforced by `node scripts/whats-new.mjs check`, which CI runs):

- Frontmatter keys and enum values exactly as above; unknown keys are an error.
- `title` ≤ 60 chars; body 1–3 sentences, ≤ 400 chars, Markdown inline only.
- Every `target` must exist as `data-tour="<id>"` somewhere in `src/`; every `open` must be a
  registered surface (§3); `text` is required when `action: type`.
- At most 6 steps. A clip, if committed, lives next to the file as `<slug>.webm`, ≤ 1.5 MB.
- UI copy rules from `CLAUDE.md` apply: English, calm, no hype.

## 2. `data-tour` ids

A tour or clip can only point at elements that carry a stable `data-tour="<id>"` attribute.
Ids are kebab-case, scoped by surface (`settings-account-sync`, `direct-launcher-begin`,
`review-ai-pass`). Adding an id to an element is cheap and encouraged; renaming one breaks
changesets that use it, so `check` catches it. Retiring an element whose id a **released**
changeset points at: in the same PR, remove that step from the released changeset (its
text stays as the record of what shipped) and the id's row from the table below, so `check`
stays green and no tour points at an element that no longer exists. The registry of surfaces and the tour runner
live in `src/lib/tour/`.

An id assigned through a variable (one per mode, one per settings tab) is written as
`tourId("mode-run")` (`src/lib/tour/ids.ts`, the identity function) so `check` still sees it.

Current anchors:

| Id | Element | Where |
|---|---|---|
| `rail` | The workspace rail | `WorkspaceRail.tsx` |
| `rail-search` | Rail head: the find field (placeholder "Find a project or mission"; title "Find a project, group or mission") | `WorkspaceRail.tsx` |
| `rail-group-header` · `rail-group-members` | Rail, only in a project with a mission group: the first group's header line (chevron, name; folded, its count) · its run of indented missions (only while the group has missions) | `RailMissionGroup.tsx` via `WorkspaceRail.tsx` |
| `rail-section-header` · `rail-section-projects` | Rail, only with a project group: the first group's header line (its name as a label; folded, its count) · its run of projects (only while the group has projects) | `RailProjectSection.tsx` via `WorkspaceRail.tsx` |
| `rail-add-project` | Rail head: the "Add a project" button | `WorkspaceRail.tsx` |
| `rail-project-new-mission` | Rail, on a project line (revealed on hover and focus): its "New mission in …" `+` | `WorkspaceRail.tsx` |
| `rail-recently-closed` | Rail foot: the "Recently closed" button that opens the drawer of closed projects (only while a project is closed; expanded rail only) | `RecentlyClosedDrawer.tsx` via `WorkspaceRail.tsx` |
| `rail-state-filter` | Rail search line: the state filter (Every mission · Needs you · Working · Idle) | `RailStateFilter.tsx` via `WorkspaceRail.tsx` |
| `rail-merged-archive` | Rail row meta: "merged · archive?" (only on an idle mission whose PR is merged and worktree clean) | `WorkspaceRail.tsx` |
| `window-bar` | The window bar (the 44px bar at the top: identity, modes, the mode's action) | `WindowBar.tsx` |
| `bar-rail-toggle` · `bar-tail` · `bar-scratchpad` · `bar-history` · `bar-companion-toggle` | Window bar: the rail toggle · the mode's status tail (only with something to report, shed at ≤ 1439px) · Scratchpad · History · the Companion toggle | `WindowBar.tsx` |
| `bar-new-chat` · `bar-import-crew` | Window bar: the mode's one action — Talk's **New chat** · Direct's **Import crew** (each only in its mode; Review and Run have none) | `App.tsx` via `WindowBar.tsx` |
| `rail-settings` | Rail foot, at its right: the Settings gear (`⌘,`) | `WorkspaceRail.tsx` |
| `status-identity` | Status bar, left: the live Octo and `Octopush · project` | `PerfMonitorBar.tsx` |
| `mode-switcher` | The mode switcher (whole control; the window bar's centre) | `ModeSwitcher.tsx` |
| `mode-talk` · `mode-run` · `mode-review` · `mode-direct` | One mode segment | `ModeSwitcher.tsx` |
| `header-branch` | Window bar, identity cluster: the branch fact (hover, click or focus opens its mission popover) | `ContextHeader.tsx` |
| `header-ports` | Window bar, the branch fact's mission popover: the **Ports** row (`40020–40029`; only once the workspace has a block) | `ContextHeader.tsx` |
| `header-ports-serving` | Window bar, the branch fact's mission popover, in the **Ports** row: the `:40021` links after the range, one per port the workspace serves in its block, or the warning-tone "Serving on :3000, outside this workspace's ports …" line when nothing serves in the block (only while it serves something) | `ContextHeader.tsx` |
| `header-sandbox` · `header-sandbox-confirm` | Window bar, identity cluster, with a mission: the sandbox toggle (`Shield` while the sandbox is in effect, `ShieldOff` otherwise) · the dialog that confirms turning it off | `HeaderSandbox.tsx` via `ContextHeader.tsx` |
| `pr-chip-checks` | Window bar, identity cluster, PR chip: the CI checks glyph (only on an open/draft PR whose checks could be read; failing adds "Fix failing checks…" beside it) | `ContextHeader.tsx` |
| `pr-chip-retarget` | Window bar, identity cluster, PR chip: "Retarget to main" (only on a stacked mission's open/draft PR still based on the branch it started from, once that layer's PR merged) | `ContextHeader.tsx` |
| `genesis-key-save` · `genesis-begin` · `genesis-sketch` | Genesis block (Welcome / New-project "From a prompt"): the Anthropic key field in the connect panel (only while it shows a field) · the one primary CTA ("Set a crew on it", "Begin step by step" or "Think it through" by the way to begin; "Wake the crew" with a key and no brief) · the "Think it through" way to begin (only when the host starts sketches) | `connect/ConnectRows.tsx` · `GenesisPrompt.tsx` |
| `welcome-new-study` · `welcome-open-folder` | Welcome, on the prompt card's bar: the "Begin a new study" icon · the "Open a folder from disk" icon (⌘O) | `WelcomeScreen.tsx` |
| `genesis-modes` · `genesis-mode-own` · `genesis-desk` · `genesis-prompt` | Genesis block (Welcome / New-project "From a prompt"): the ways to begin (the radiogroup) · "A crew, on its own" · the prompt card · the prompt itself | `genesis/ModeChoice.tsx` · `GenesisPrompt.tsx` |
| `genesis-project-name` | Genesis block, under the card: the project's folder name, editable (only once there is a prompt or a template; in "Think it through", once there is a prompt) | `GenesisPrompt.tsx` |
| `rail-sketch` | Rail, on a sketch's project line: the mute "Sketch" label (only with a sketch; expanded rail only) | `WorkspaceRail.tsx` |
| `talk-make-project` | Talk Companion, at its foot: "Make it a project" (only in a sketch) | `Companion.tsx` |
| `sketch-offer` | Talk Companion, at its top: "This sketch is becoming a project. Nothing moves.", the button and "Not now" (once in a sketch's life, after a turn that left a project file) | `SketchOffer.tsx` |
| `make-project` | The "Make it a project" dialog: its name, what stays and the folder (only while it is open) | `MakeProjectDialog.tsx` |
| `make-project-secrets` | That dialog: the possible secrets a crew's brief would carry, and the switch that takes them out (only when it offers a brief and the secret guard found some) | `MakeProjectDialog.tsx` |
| `genesis-budget` · `genesis-runs-in` | Genesis block, connected, on the card's bar: the **At most** fact · the **Runs in** fact (neither in "Think it through") | `GenesisPrompt.tsx` |
| `welcome-recent-open-it` | Welcome, Recent: a project's "Open it" beside `kept … · opens as …` (only for a project that keeps a recipe, #1321) | `WelcomeScreen.tsx` |
| `connect-panel` · `connect-claude-code` · `connect-codex` · `connect-other` · `connect-provenance` | The connect panel (genesis block with nothing connected, and Settings › Models' empty state): the panel · "Use Claude Code" (only when Claude Code is installed) · "Use Codex" (only when Codex is installed) · the "Other providers" header · the provenance line | `connect/ConnectRows.tsx` |
| `connect-ollama` · `connect-compatible` | The connect panel, under "Other providers" (only once it is unfolded): the Ollama row · "Add its base URL", which unfolds the OpenAI-compatible form (only while no provider the user added is set up) | `connect/ConnectRows.tsx` |
| `genesis-connection` | Genesis block, connected: the **Runs on** fact on the card's bar | `GenesisPrompt.tsx` |
| `genesis-templates` · `genesis-template-chip` | Genesis block (Welcome / New-project "From a prompt"): the template row, "Start from a template" and its four tickets (only once the templates could be read; four placeholders while they are) · the chip at the top of the prompt card, "template · landing page · ends with a page you can open" and its clear button (only while a template is chosen) | `TemplateTickets.tsx` · `GenesisPrompt.tsx` |
| `first-build-promise` · `first-build-consent` · `first-build-quota` · `first-build-every-gate` | Genesis block: the facts on the prompt card's bar (Runs on · At most · Runs in; only once connected) · the disclosure in the **Runs in** popover (only while it is open) · the Free quota line under the card (only on a plan with a cap) · the "Step by step" way to begin | `GenesisPrompt.tsx` · `genesis/ModeChoice.tsx` |
| `first-build-chip` · `first-build-idle` · `first-build-boundary` · `first-build-unproven` · `first-build-halt` | Direct, a First build: the run header's compact promise · the decision bar's "Nothing to approve." line while it runs on its own · the boundary proof at the top of its first stage's journal (or the line while it is tested) · the bar when the proof didn't hold · the bar when a stage halted | `PromiseStrip.tsx` · `RunControlBar.tsx` · `direct/BoundaryProof.tsx` · `StageFocus.tsx` |
| `first-build-decision` · `first-build-changes` · `first-build-keep` · `first-build-kept` | Direct, a First build at its last gate: the decision bar · its "Ask for changes" · its "Keep it" · the ledger's "Kept." moment (only once kept) | `RunControlBar.tsx` · `RunLedger.tsx` |
| `first-build-budget` · `first-build-raise` · `first-build-stop-and-look` · `first-build-keep-what-exists` · `first-build-offline` | Direct, a First build stopped: the budget bar · its "Raise it to … and continue" · "Stop and look at what exists" · "Keep what exists" (only once looking) · the bar when its provider can't be reached | `RunControlBar.tsx` |
| `direct-launcher-connection` | Direct launcher, only when a connection's lineup changed where stages run: "every stage runs on the CLI, as your connection does" | `PipelineSetup.tsx` |
| `direct-launcher-brief` | Direct launcher: the brief card (the brief and its bar) | `PipelineSetup.tsx` |
| `direct-launcher-begin` | Direct launcher, the brief bar's right end: "Begin the run ⌘↵" | `PipelineSetup.tsx` |
| `direct-launcher-ship-issue` · `direct-launcher-budget` | Direct launcher, the brief bar: "Ship an issue" · the **At most** fact (the budget; its popover holds the input and the estimate) | `PipelineSetup.tsx` |
| `direct-launcher-runs-in` · `direct-launcher-unattended` | Direct launcher, the brief bar: the **Runs in** fact (a sandbox / this Mac / read-only; only with a mission) · the unattended fact ("Runs unattended" on Pro, `Pro` with its upsell popover on Free) | `UnattendedReadiness.tsx` via `PipelineSetup.tsx` |
| `direct-launcher-offline` | Direct launcher, under the headline while the Mac is offline: "You're offline. A crew on cloud models can't start; …" | `PipelineSetup.tsx` |
| `direct-launcher-stage-line` · `direct-launcher-runs-left` | Direct launcher, under the ticket rail: the chosen crew's stage line (the card with the pencil that unfolds the crew editor) · the runs-left line ("21 runs left this month"; only once the usage is read) | `direct/StageFlow.tsx` · `PipelineSetup.tsx` |
| `direct-launcher-plan-resume` | Direct launcher, under the chosen crew's stage line: the "Resume after a plan limit" switch and its note (only while the crew has a Claude Code CLI stage) | `PipelineSetup.tsx` |
| `direct-launcher-estimate` | Direct launcher, the Crew line: the "est. $low–$high" range (hover for the per-stage breakdown; once the estimate arrives) | `PipelineSetup.tsx` |
| `direct-launcher-managed-effort` | Direct launcher, crew editor (unfolded from the stage line's pencil): the line under a Claude Code CLI stage's card, "Effort set by your organization: medium" (only while Claude Code's managed settings lock the effort, or cap it below the stage's level; a tour finds the first) | `direct/StageFlow.tsx` |
| `direct-launcher-default-effort` · `direct-launcher-pin-effort` | Direct launcher, crew editor: the line under a Claude Code CLI stage's card, "Effort: left to Claude Code (medium unless set elsewhere)" · its **Pin medium** (only on a stage with no effort of its own on Opus 5.6 or Sonnet 5.6, with Claude Code 2.1.354 or newer; the pin only when the saved stage is one, not a model picked for this run; a tour finds the first) | `direct/StageFlow.tsx` |
| `builder-stage-default-effort` | Pipeline builder, Stage inspector, under the Reasoning control: "Effort: left to Claude Code (medium unless set elsewhere)" and **Pin medium** (on the same stages) | `builder/StageInspector.tsx` |
| `direct-launcher-suggestion` | Direct launcher, under the stage line: "1 suggestion · Plan escalates in 7 of 10 runs", which opens the suggestions (only when this Mac's runs of the crew support one) | `direct/CrewSuggestionLine.tsx` via `PipelineSetup.tsx` |
| `direct-launcher-cli-version` | Direct launcher: the amber "Update Claude Code" note (only on an old CLI) | `PipelineSetup.tsx` |
| `direct-launcher-model-floor` | Direct launcher: the amber "Fable 5.2 needs Claude Code 2.1.321 or newer" line (only when a Claude Code CLI stage's model or escalation model needs a newer CLI) | `PipelineSetup.tsx` |
| `direct-launcher-known-bad` | Direct launcher: the amber "Claude Code 2.1.329 drops the retry gateway models need … update Claude Code." line (only on that exact release, when a Claude Code CLI stage or its escalation runs a gateway model) | `PipelineSetup.tsx` |
| `direct-launcher-home-instructions` | Direct launcher: the quiet "Claude Code 2.1.347+ skips ~/.claude/CLAUDE.md because CLAUDE_CONFIG_DIR points at …" line (only when the crew has a Claude Code CLI stage, Claude Code is 2.1.347 or newer and the user's `CLAUDE_CONFIG_DIR` lacks the instructions `~/.claude` has) | `PipelineSetup.tsx` |
<<<<<<< HEAD
| `direct-launcher-auto-memory` · `direct-launcher-auto-memory-open` | Direct launcher: the amber "This repo's Claude Code memory is 312 lines (31 KB), past the 200-line / 25 KB that Claude Code loads, …" note · its **Open MEMORY.md** (only when the crew has a Claude Code CLI stage, the mission isn't sandboxed and the repo's auto memory is over either limit; the button only with a workspace to open it in) | `PipelineSetup.tsx` |
| `direct-launcher-codex-read-only` | Direct launcher: the amber "A read-only Codex stage can't run in a sandboxed mission yet." line (only when a read-only CLI stage runs on Codex in a sandboxed or readonly mission; when one only escalates onto Codex it reads "A read-only stage escalates onto Codex, … Pick a Claude escalation model.") | `PipelineSetup.tsx` |
||||||| 8ef23cbd
| `direct-launcher-codex-read-only` | Direct launcher: the amber "A read-only Codex stage can't run in a sandboxed mission yet." line (only when a read-only CLI stage runs on Codex in a sandboxed or readonly mission; when one only escalates onto Codex it reads "A read-only stage escalates onto Codex, … Pick a Claude escalation model.") | `PipelineSetup.tsx` |
=======
| `direct-launcher-user-settings` | Direct launcher: the amber "~/.claude/settings.json isn't valid JSON (line 4): crew stages skip the whole file, …" line (only when the crew has a Claude Code CLI stage and the user's own Claude Code `settings.json` isn't a JSON object, or can't be read) | `PipelineSetup.tsx` |
| `direct-launcher-codex-read-only` | Direct launcher: the amber "A read-only Codex stage can't run in a sandboxed mission yet." line (only when a read-only CLI stage runs on Codex in a sandboxed mission; when one only escalates onto Codex it reads "A read-only stage escalates onto Codex, … Pick a Claude escalation model.") | `PipelineSetup.tsx` |
| `direct-launcher-mcp-withheld` | Direct launcher, on the chosen crew's stage line: the mute `Unplug` mark after a read-only Claude Code CLI stage, its tooltip "MCP tools are off for this read-only stage; … Withheld: github, tracker." (only while the repo's `.mcp.json` or the user's Claude Code config has a server; a tour finds the first) | `direct/StageFlow.tsx` |
>>>>>>> origin/main
| `direct-launcher-codex-commit` | Direct launcher: the amber "Ship runs on Codex, whose sandbox keeps .git read-only, so it can't commit or push." line (only when an Action-role CLI stage runs on Codex outside a sandboxed mission) | `PipelineSetup.tsx` |
| `direct-launcher-codex-trust` | Direct launcher: the amber "Codex will ignore this repo's .codex/ settings and MCP servers" line and how to trust the project (only when a Codex CLI stage would skip a `.codex/` dir in an untrusted project) | `PipelineSetup.tsx` |
| `direct-launcher-repo-hooks` | Direct launcher, under the launch line: "This repo's own Claude Code config runs 2 hooks and 1 MCP server." and one row per entry (only when a Claude Code CLI stage is in the crew and the worktree's `.claude/settings.json`, `.mcp.json`, skills or commands run something) | `PipelineSetup.tsx` |
| `direct-launcher-repo-hooks-ack` | Direct launcher, in the repo-config notice: the quiet **Run with these** (only while the hooks, servers or skill shell commands it lists aren't approved for this version, or changed since approved) | `PipelineSetup.tsx` |
| `direct-launcher-repo-hooks-off` | Direct launcher, in the repo-config notice: "Off by your Claude Code settings: these hooks won't run in this crew." and one row per hook or skill shell command it turns off (only when the user's own Claude Code settings set `disableAllHooks` or `disableSkillShellExecution` on Claude Code 2.1.353 or later and no local or managed setting says otherwise; for hooks, outside a mission that ships nothing) | `PipelineSetup.tsx` |
| `direct-launcher-wont-load` | Direct launcher, in the repo-config notice: "Won't load in Claude CLI stages: frontmatter over 64 KB…" and one row per file path (only when a Claude Code CLI stage is in the crew and a skill, command or agent file's frontmatter is over 64 KB) | `PipelineSetup.tsx` |
| `talk-slash-cli-note` | The `/` skill menu (Talk's composer, a Direct brief): the mute "frontmatter over 64 KB: Claude Code 2.1.340+ won't load it" line under the first such skill (only while one is listed) | `chat/SlashMenu.tsx` |
| `direct-launcher-skill-shell-off` | Direct launcher, under the repo-config notice: the "Don't run skill shell commands in crews" switch and its line (only when a Claude Code CLI stage is in the crew and the repo's skills or commands run shell commands, or the project has it on) | `PipelineSetup.tsx` |
| `pipeline-model-superseded` | Direct launcher, above the selected crew's description: "Fable 5.1 → Fable 5.2: about 20% cheaper per token." with "Switch this crew" / "Keep 5.1" (only while a stage or escalation of that crew uses a superseded model and the user hasn't kept it) | `direct/SupersededModelLine.tsx` via `PipelineSetup.tsx` |
| `direct-launcher-model-retirement` | Direct launcher, a note between the brief card and Crew: "Sonnet 4.5 retires Nov 30, so a stage on it will fail from then on." with "Switch to Sonnet 5.5" (only while a stage, launcher pick or escalation of the selected crew uses a model within 30 days of its retirement, or past it) | `direct/RetiringModelLine.tsx` via `PipelineSetup.tsx` |
| `direct-launcher-low-disk` | Direct launcher: the amber "Only 1.4 GB free" note between the brief card and Crew (only under 2 GB free) | `PipelineSetup.tsx` |
| `direct-run-track` | Direct canvas: the run track's scrolling rail of stage cards (its edges fade while they hide stages; the chevrons sit outside it) | `RunFlow.tsx` |
| `direct-run-header` · `direct-focus-pane` · `direct-focus-gate` | Direct run view: the run header's "Stage 2 of 3" label · the focus pane, the one card under the track (the stage's journal, or the result card at the run's end) · the gate switch in the focus pane's header (only on a stage the run hasn't reached) | `DirectCanvas.tsx` · `StageFocus.tsx` |
| `direct-same-files` · `direct-waits-for-sibling` | Direct run view: the amber line above the decision bar, "src/api.rs was changed by both …" (only while two stages that ran side by side changed the same file and nobody let the run go on since) · the bar that says when you can decide (only while a stage waits on you and one beside it is still at work) | `DirectCanvas.tsx` · `RunControlBar.tsx` |
| `direct-halt-cause` | Direct run bar, on a halted stage: the role and its cause ("Tester Bash `npm test` gave no result for 11 minutes") | `RunControlBar.tsx` |
| `direct-gate-document` · `direct-gate-comment-compose` · `direct-gate-comments` | Direct focus pane, only on a stage parked at its gate with a text artifact: the artifact as a commentable document · the comment composer (only after **Comment** was used on a selected or keyboard-marked passage) · the "your comments · N" list (only with comments) | `comments/CommentableDocument.tsx` via `StageFocus.tsx` |
| `direct-gate-comment-count` | Direct run bar, at a gate with comments: "Plan: 2 comments go with your decision." (or, with no stage left to take them, "Plan: 2 comments. No stage follows to take them: …") | `RunControlBar.tsx` |
| `direct-halt-carry` | Direct run bar, on a stage Claude Code gave up on because it kept compacting, in the open "why this halted" panel: the files Claude Code named and what every request of the project carries, in tokens and dollars | `direct/ThrashCarry.tsx` via `RunControlBar.tsx` |
| `direct-halt-drop-call` | Direct run bar, on a halted stage whose resumed session waits on a tool that's gone (`tool_deferred_unavailable`, with a session): "Drop the call and continue" | `RunControlBar.tsx` |
| `direct-halt-account-continue` · `direct-halt-account-fresh` | Direct run bar, on a halted stage whose resume Claude Code refused because the session began on another Claude account or API key: "Continue on this account" (only with a session) · "Start this stage fresh" | `RunControlBar.tsx` |
| `direct-halt-rerun-feedback` | Direct run bar, on a halted stage whose primary action is Re-run: "Re-run with feedback" | `RunControlBar.tsx` |
| `direct-stage-ran-on` | Direct run track, on a stage card's meta line: the amber "ran on sonnet-5-5" note (only when Claude Code ran the stage on another model than it asked for) | `RunFlow.tsx` |
| `direct-stage-refused` · `direct-focus-refused` | Direct run track, on a finished stage card's live line · the focus pane's header beside the tokens: the amber "2 tool calls refused" (only when Claude Code refused calls in the stage's last attempt) | `RunFlow.tsx` · `StageFocus.tsx` |
| `direct-focus-evidence` · `direct-gate-evidence` | Direct focus pane, above a finished stage's hand-off · the gate's decision bar, under its row: the evidence line, `ran tests ✓ 41s · build ✓ · lint — claimed, not run` (only when the stage ran a check or its hand-off claims one) | `direct/EvidenceLine.tsx` via `StageFocus.tsx` · `RunControlBar.tsx` |
| `mission-control-card-evidence` · `review-companion-evidence` | Mission Control's settled card: the rouge "Implement: tests claimed, not run" before its epitaph (only when the stage's journal contradicts a claim) · Review Companion, under the Changed by chips: the evidence line of the stage that last changed the diff (only when it has one) | `MissionControl.tsx` · `direct/EvidenceLine.tsx` via `CompanionReview.tsx` |
| `direct-stage-context` · `direct-focus-context` | Direct run track, on a running Claude Code stage card's meta line (shed when it doesn't fit) · the focus pane's header beside the tokens: the context reading, `ctx 71%` on the card · `ctx 142k / 200k` in the header, amber and rouge as Claude Code nears compaction (only when the model's window is known) | `RunFlow.tsx` · `StageFocus.tsx` |
| `direct-focus-compact` | Direct focus pane's header, after the context reading: "may compact near 400k" (Claude Code 2.1.334 or newer on a built-in native-1M model) or "compacts near 250k" (the user's own `CLAUDE_CODE_AUTO_COMPACT_WINDOW`); only when that point is short of the window, and gone once a reading runs clearly past it (back after Claude Code compacts a resumed stage near the window's end) | `StageFocus.tsx` |
| `direct-stage-waiting` | Direct run track, only while a running stage has no activity yet: its card's live line "waiting for first tool call" | `RunFlow.tsx` |
| `direct-ledger-strip` · `direct-ledger-usage-unreported` · `direct-ledger-usage-unreported-stage` | Direct run ledger: the cost strip (click unfolds the per-stage breakdown) · the strip's "· N stage(s) usage not reported" fragment after the spent figure (only when a Codex stage ended before its last turn reported usage, or a stopped Claude stage streamed usage with no price — a subagent model or fast mode; visible collapsed, budget or not) · that stage's "usage not reported" cell (once unfolded) | `RunLedger.tsx` |
| `direct-launcher-import-crew` · `direct-launcher-repo-crews` | Direct launcher: "Import a crew" on the Crew line · the "From this repo" group (only when the worktree has `.octopush/crews/*.octocrew.json`) | `PipelineSetup.tsx` |
| `builder-turns` · `builder-turns-side-by-side` | Pipeline builder, above the action bar: the amber line "Docs will wait for API: …" (only while branches of the crew will take turns) · its button "Their files don't clash: run them side by side" (only when a switch settles it) | `builder/CrewTurnsLine.tsx` |
| `builder-export-crew` | Pipeline builder, top-right toolbar: "Export crew…" (saved pipelines only) | `PipelineBuilder.tsx` |
| `crew-import-sheet` · `crew-import-add` | Crew import review sheet, while open: the sheet · "Add this crew to my library" | `CrewImportSheet.tsx` |
| `palette-import-crew` | Command palette, Actions: "Import a crew…" | `CommandPalette.tsx` |
| `palette-open-it` | Command palette, Actions: "Open what this workspace builds" (only with an active workspace) | `CommandPalette.tsx` |
| `palette-talk` | Command palette: the Talk group (New conversation · Switch conversation… · Copy conversation as Markdown · Focus the waiting approval card, only while one waits; only with an active workspace) | `CommandPalette.tsx` |
| `talk-switcher-input` · `talk-switcher-row` | ⌘⌥K in Talk, while open: the conversation switcher's query input · its first conversation row (only with one) | `chat/ConversationSwitcher.tsx` |
| `builder-stage-reasoning` | Pipeline builder, Stage inspector: the Reasoning control (label + effort segments) | `builder/StageInspector.tsx` |
| `builder-stage-managed-effort` | Pipeline builder, Stage inspector, under the Reasoning control of a Claude Code CLI stage: "Effort set by your organization: medium" (or "Effort capped by your organization: high"; only while Claude Code's managed settings lock the effort, or cap it below the stage's level) | `builder/StageInspector.tsx` |
| `builder-stage-mcp` | Pipeline builder, Stage inspector: the "MCP servers" field (one toggle chip per server, all off by default; disabled on a CLI stage) | `builder/StageMcpServers.tsx` via `StageInspector.tsx` |
| `builder-stage-track-record` | Pipeline builder, Stage inspector of a saved stage: the Track record section (its toggle, the record, the micro-history and suggestions) | `builder/TrackRecord.tsx` via `StageInspector.tsx` |
| `run-starting` | Run canvas, until the shell draws its prompt: the "Starting shell in …" line | `TerminalPane.tsx` |
| `run-session-header` | Run canvas, a pane running an agent CLI with room for it: the session header (the agent, its version and model where known, the worktree) | `run/SessionHeader.tsx` via `TerminalPane.tsx` |
| `run-session-hooks-off` | Run canvas, in a Claude Code session's header: the mute "hooks off" fact, its tooltip the full line (only when the session started while the user's own Claude Code settings set `disableAllHooks: true`) | `run/SessionHeader.tsx` |
| `run-card` | Run, with a session: the terminal card (the session tabs in its head, the panes in its body) | `run/RunCard.tsx` |
| `run-empty-open` | Run, with no session: the empty state's ink **Open terminal** | `run/RunEmptyState.tsx` |
| `run-offline` | Run, only while offline: the line above the card, "You're offline. Sessions on this Mac keep working; …" | `run/RunCard.tsx` |
| `run-terminal-ground` | The Run card's head, before the layout button: the terminal ground toggle (Moon / Sun) | `run/SessionTabs.tsx` |
| `run-session-line` · `run-session-cell` · `run-new-session` | The Run card's head: the session tabs (the tabs, `+`, the ground toggle and the layout button at the right end) · the focused session's tab (its name, status dot and chevron; an icon tab opens its instant label on hover or keyboard focus) · the one `+`, *New session* | `run/SessionTabs.tsx` |
| `run-layout` · `run-layout-two` | Session tabs: the layout button · its menu's "Two, side by side" row (while the menu is open) | `run/SessionTabs.tsx` |
| `run-session-slot` · `run-session-off-grid` · `run-pane-picker` | Session tabs, only while the grid has two or more panes: the slot glyph of the first named tab whose session is in the grid · the first tab whose session is neither in the grid nor on screen (a click shows it on its own) · the Show in pane picker's header (while it is open: ⌥-click with four panes full, a session menu's *Show in pane…*, or ⌘D on a session shown on its own with four panes full) | `run/SessionTabs.tsx` |
| `run-start-grid` | A session's menu, for a session in no grid while the workspace has one: **Start a new grid** (while the menu is open) | `run/SessionTabs.tsx` |
| `run-solo-strip` · `run-solo-back` | Run canvas, only while a session is shown on its own over the grid: the strip "Shown on its own · your 4 panes wait in the grid" · its "Back to the grid" button | `run/RunPanes.tsx` |
| `run-setup-session` | Session tabs: the tab of a workspace's setup terminal (only while the workspace has one) | `run/SessionTabs.tsx` |
| `run-pane-caption` · `run-open-beside` | Run canvas, only with two or more panes: the first pane's label (a lone pane has none since the session tabs, owner feedback on v0.4.169) · the focused session tab's chevron, whose menu holds "Open beside" (tours that pointed at the old caption's `⋯`, or before it at the rail flyout's Open beside, land here) | `run/RunPanes.tsx` · `run/SessionTabs.tsx` |
| `run-pane-divider` · `run-empty-seat` | Run canvas, only with two or more panes: the first (main) divider · the empty seat (only while there is one) | `run/RunPanes.tsx` |
| `run-pane-waiting` | Run canvas, only with two or more panes: the first pane's label suffix "· waiting on permission" / "· waiting on your input" (only while Claude Code's hooks say that session waits on you) | `run/PaneWaiting.tsx` via `run/RunPanes.tsx` |
| `talk-process-panel` | Talk: the live process panel under the conversation (only while it has a live process, a background process, a notice or an error to show) | `chat/LiveProcessPanel.tsx` |
| `talk-process-row` · `talk-process-status` | Talk live process panel: a background process the agent started, one row each with who started it, its id, command, port, status, output toggle and Stop, its workspace, conversation and uptime under it (only while one runs or ended in the last 10 minutes; a tour finds the first) · its status (`running`, `exit 1`, `stopped`) | `chat/BackgroundProcessRow.tsx` via `chat/LiveProcessPanel.tsx` |
| `talk-process-port` · `talk-process-output` · `talk-process-stop` | Talk live process panel, on a process's row: its port, which opens in the browser (only while it serves one) · the toggle of its output view · its Stop (only while it runs) | `chat/BackgroundProcessRow.tsx` |
| `talk-process-notice` · `talk-live-origin` | Talk live process panel: the one line a mode switch leaves when it stopped processes (only until dismissed) · the live terminal's mark of who started it, you or the agent (only while a live process runs) | `chat/LiveProcessPanel.tsx` |
| `talk-seat-toggle` | Talk canvas: the `SquareTerminal` icon that opens or closes the terminal seat beside the conversation | `chat/TalkSeat.tsx` |
| `talk-seat-leave` | Talk canvas, while the terminal seat is open: the minus on its caption, "Leave the view · the session keeps running" | `chat/TalkSeat.tsx` |
| `talk-turn-actions` · `talk-turn-rewind` · `talk-turn-fork` | Talk, on a message you sent (revealed on hover or focus, and while a tour points at it): its row of actions · "Rewind files to here" (only when that turn took a checkpoint) · "Fork from here" | `chat/ChatCanvas.tsx` |
| `talk-turn-remember` | Talk, on a message you sent (in its hover/focus action row): "Remember this" (`BookmarkPlus`; every such turn carries it, a tour finds the first) | `chat/ChatCanvas.tsx` |
| `talk-remember-sheet` · `talk-remember-rule` · `talk-remember-note` · `talk-remember-target` · `talk-remember-save` | Talk's "Remember this" sheet, while open: the sheet · the rule's field · the line under it (the draft's model and cost, or why there is no draft; once the draft answered) · "Where it goes" (This workspace only · The project) · "Remember it" | `chat/RememberSheet.tsx` |
| `talk-rewind-dialog` · `talk-rewind-outside` · `talk-rewind-confirm` | Talk rewind confirm, while open: the dialog · the amber "changed outside this conversation" line (only when such a file is listed) · "Rewind the files" | `chat/RewindDialog.tsx` |
| `talk-rewind-untouched` · `talk-rewind-storage` · `talk-rewind-undo` | Talk rewind confirm, while open: the list of paths left untouched (only when there is one) · the line saying where checkpoints are stored · "Undo the rewind" (only after a rewind stopped part-way) | `chat/RewindDialog.tsx` |
| `talk-turn-changes` · `talk-turn-changes-review` | Talk, under the answer of a finished turn that changed files: its changes row ("4 files changed · +38 −6" and the file names; a tour finds the first) · its "Review these changes" | `chat/TurnChanges.tsx` via `chat/ChatCanvas.tsx` |
| `review-diff-turn` | Review toolbar, in the diff source control: the "This turn" segment (only once a Talk turn's "Review these changes" was used in the workspace) | `ReviewCanvas.tsx` |
| `talk-turn-no-checkpoint` | Talk, on a message you sent whose checkpoint was skipped (in its hover/focus action row): the "This turn has no checkpoint" mark | `chat/ChatCanvas.tsx` |
| `talk-turn-ask` | Talk: a message you sent, a `panel-2` block to the right with its actions and the time (every such turn carries it; a tour finds the first) | `ChatMessage.tsx` |
| `talk-turn-context` | Talk, under a message you sent with `@` context: its row of chips, one per block, each opening the block as sent (only on such a message; a tour finds the first) | `chat/SentContext.tsx` |
| `talk-work` · `talk-work-fold` | Talk: the model's work in a turn, its narration and tool calls on one hairline (only when a turn has some) · the summary row of a round of more than five calls (only when one has) | `chat/WorkBlock.tsx` |
| `talk-player` | Talk: the Player pinned at the canvas's foot, its label and mono detail ("Writing docs/report.md… 14 KB · 42s"; only while a turn runs or an approval waits) | `OctoPlayer.tsx` via `chat/OctoStatus.tsx` |
| `talk-crew-ending` | Talk crew card, on a finished sub-agent's row: its ending word (`stopped by you`, `stopped`, `turn limit`, `needs a decision`; only on a row that ended one of those ways; a tour finds the first) | `chat/CrewCard.tsx` |
| `talk-crew-stop` | Talk crew card, on a running sub-agent's row: its own Stop, "Stop this sub-agent" (⌘. while focus is in the row; only while it runs and isn't being continued; a tour finds the first) | `chat/CrewCard.tsx` |
| `talk-error-action` | Talk: an error card's one action ("Try again", "Configure API key" or "Copy error details"; only on a turn that ended on an error, a tour finds the first) | `chat/ChatCanvas.tsx` |
| `talk-tool-verdict` | Talk, on a resolved tool row that failed or was denied: its mono verdict after the summary (`exit 1`, `timed out`, `denied`; every such row carries it, a tour finds the first) | `ToolCallCard.tsx` |
| `companion-project-servers` | Companion › Conversation, under "can use": the "project servers" row, one chip per server of the project's `.claude/mcp.json` with its state, and a revoke button on an approved one (only while the project defines one) | `CompanionProjectServers.tsx` |
| `talk-approval` | Talk: an approval card waiting on you for a command the agent flagged (focused only by a click, Tab or ⌘⌥A, never by itself; with it focused, ⌘↵ approves and Esc denies; only while one waits) | `chat/ApprovalCard.tsx` |
| `talk-ask-first-approval` | Talk: an Ask first card waiting on you, a file change with its diff or a command that may write (only while one waits; never focused by itself) | `chat/ApprovalCard.tsx` |
| `talk-approval-trust` | Talk: an MCP approval card's lasting answers, "Always allow this tool" and "Trust <server>" (only in Edit freely, on a tool not marked destructive, while the card waits) | `chat/ApprovalCard.tsx` |
| `talk-composer` | Talk: the composer card (the draft and its bar) | `chat/Composer.tsx` |
| `talk-composer-input` | Talk composer: the draft textarea | `chat/Composer.tsx` |
| `talk-model` · `talk-effort` | Talk composer bar: the model selector (`Cpu`, the model's name, a chevron) · the effort selector (`Gauge`, Swift · Standard · Deep) | `ModelPicker.tsx` via `chat/Composer.tsx` · `chat/EffortSelector.tsx` |
| `talk-attach` · `talk-send` · `talk-stop` | Talk composer bar: Attach an image · Send (the ink button; while no turn runs) · Stop (a ghost; while a turn runs) | `chat/Composer.tsx` |
| `talk-offline` | Talk composer: the line above the card while the Mac is offline ("You're offline. Cloud models can't answer; a local model still can.") | `chat/Composer.tsx` |
| `talk-handoff-note` | Talk composer: the line above the card while its draft holds a brief an outside agent handed over ("Written by an agent through Octopush's MCP server. Nothing is sent until you send it."; only then) | `chat/Composer.tsx` |
| `talk-composer-resize` · `talk-composer-expand` | Talk composer: the card's top edge, the draft's resize handle ("Resize the draft"; drag, ↑ / ↓ while focused, double-click to fit the draft) · the bar's Expand the draft (`Maximize2`, ⌘⌥E) | `chat/Composer.tsx` |
| `talk-draft-sheet` | Talk, while the draft is expanded (⌘⌥E or the bar's Maximize2): its sheet, the draft with Done and Send | `chat/DraftSheet.tsx` |
| `talk-budget-cap` | Talk composer: the budget line above the box (only while a cap covering the conversation is reached): the cap's scope and amount, "Raise the cap", "Send this turn anyway" | `chat/BudgetCapLine.tsx` via `chat/Composer.tsx` |
| `talk-permission-mode` | Talk composer bar: the permission-mode selector (Plan only · Ask first · Edit freely) | `chat/PermissionModeControl.tsx` |
| `talk-empty-starters` | Talk, in a conversation with no messages yet: the row of starters ("Review what changed" · "Ask about a file" · "Explain this workspace"), each filling the draft without sending | `chat/ChatCanvas.tsx` |
| `talk-context-chip` | Talk composer, above the draft: the first context chip (a file, line range, folder, Run session or diff the draft's `@` tokens name; only while there is one) | `chat/ContextChips.tsx` |
| `talk-mention-chats` · `talk-mention-symbols` | Talk composer, `@` popover: the Conversations group (the workspace's other conversations; only while one is listed) · the Definitions group (where the identifier typed is defined; only once the search found one) | `chat/MentionPopover.tsx` via `chat/Composer.tsx` |
| `talk-context-cap` | Talk composer, at the end of the context chips: "10 at most · 2 more sent as text" (only while the draft names more than 10 mentions) | `chat/ContextChips.tsx` |
| `talk-composer-estimate` | Talk composer: the cost estimate beside Send ("≈ $0.02 · 3k tokens"; only once there is something to estimate) | `chat/ComposerEstimate.tsx` |
| `run-session-waiting` | Session tabs: the brass status dot of the first session Claude Code's hooks say waits on you while it isn't in focus: on its tab, or on the `+N` / `N sessions` button when it has no tab (only while one does) | `run/SessionTabs.tsx` |
| `run-switcher-waiting` | ⌘⌥K switcher (or Open beside), while open: the first row's "· waiting on permission" / "· waiting on your input" (only while a listed session waits) | `run/SessionSwitcher.tsx` |
| `run-pair-input` · `run-pair-pick` · `run-pair-pane` | Pairing switcher (Open beside), while open: its query input · its first session row (only when a session is off screen) · with four panes full, after a pick (or `⌥⏎` in ⌘⌥K): the pane step's first pane row | `run/SessionSwitcher.tsx` · `run/PaneRows.tsx` |
| `run-spawn-failed` · `run-spawn-retry` | Run canvas, only when a session didn't start: the rouge label · "Try the shell again" | `TerminalPane.tsx` |
| `mission-setup-script` · `mission-setup-template` | New-mission wizard step 3: the setup-script field · the line saying it becomes the project's setup script | `MissionCreator.tsx` |
| `mission-setup-conductor` | New-mission wizard step 3: "From .conductor/settings.toml · edit before it runs" (only while the field holds a Conductor repo's setup script exactly as read) | `MissionCreator.tsx` |
| `mission-intent-test` · `backlog-test-ticket` | New-mission wizard step 1: the "Test a ticket" card · Backlog ticket menu: "Test this ticket" | `MissionCreator.tsx` · `BacklogRowContextMenu.tsx` |
| `mission-share` · `mission-share-install` · `mission-share-sandbox` | New-mission wizard step 3: the "Share with new missions" list (only when the main checkout has a dependency folder or env file to share) · its amber "This setup script runs…" line (only while a dependency folder is on and the setup script installs or cleans) · its amber "A sandboxed mission gets neither the links nor the env files" line (only while an entry is on and Runs in is "a sandbox") | `MissionCreator.tsx` |
| `routines-run-now-phase` | Settings › Routines, only while Run now is in flight: the row's phase line ("running the setup script…") | `settings/RoutinesPane.tsx` |
| `routines-login-expiry` · `mission-control-login-expiry` | Settings › Routines (above the list) · Mission Control header: the claude.ai sign-in note (only within 10 days of its end, or after it) | `ClaudeLoginNote.tsx` via `settings/RoutinesPane.tsx` · `MissionControl.tsx` |
| `routines-model-retirement` | Settings › Routines: the first row's "Sonnet 4.5 retires Nov 30, so this routine will fail from then on." (only while a Routine's crew uses a model within 30 days of its retirement, or past it) | `settings/RoutinesPane.tsx` |
| `routines-repo-hooks` | Settings › Routines: the first row's repo hooks line and its **Run with these** (only while a Routine's project has hooks that aren't approved) | `RepoHooksNote.tsx` via `settings/RoutinesPane.tsx` |
| `routines-skip-hooks-changed` | Settings › Routines: the first row's "Skipped: this repo's hooks changed since you approved them." (or "…aren't approved yet."), beside its **Run with these** for the version that fire read (only while a Routine's last fire skipped on its project's unapproved hooks and they still aren't approved) | `RepoHooksNote.tsx` via `settings/RoutinesPane.tsx` |
| `routines-upsell-cta` | Settings › Routines, Free only: the upgrade banner's "Put your crews on a schedule with Pro" | `settings/RoutinesPane.tsx` |
| `logbook-production` | Logbook room, Pro only: the production metrics over the list (once a mission counts) | `ProductionSummary.tsx` via `LogbookRoom.tsx` |
| `logbook-upsell-cta` | Logbook room, Free only: "Open the full logbook with Pro" | `LogbookRoom.tsx` |
| `review-mode-tail` | Review: the window bar's status tail ("2 files changed · +2 −1"; only with changes) | `ReviewTail.tsx` |
| `review-companion-verdict` | Review Companion: the readiness verdict ("2 files to review."), under a title naming the same state (To review · Ready to commit? · Conflicts · Working tree) | `CompanionReview.tsx` |
| `review-companion-collision` | Review Companion, under the verdict: "Will conflict with refund-webhooks in 1 file." + "Open refund-webhooks" (only while the workspace overlaps another) | `CompanionReview.tsx` |
| `review-companion-secret` | Review Companion, under the verdict: "possible secret · GitHub token in src/a.ts:3" + "Show it" (only while the staged diff holds what Commit's secret guard would stop for) | `CompanionReview.tsx` |
| `review-diff-source` | Review toolbar: the "Working tree" / "Since base · N commits" small segmented control (only while the workspace has commits since its base, or a Talk turn was opened here) | `ReviewCanvas.tsx` |
| `review-diff-readonly` | Review toolbar: the lock beside that toggle (only in the read-only Since base view) | `ReviewCanvas.tsx` |
| `review-companion-ahead` | Review Companion, Branch & publish: "3 commits ahead of main" (only with commits since the base) | `CompanionReview.tsx` |
| `review-companion-scan-branch` · `review-companion-scan-result` | Review Companion, Branch & publish, only with commits since the base: "Scan this branch's commits" (then "Scan again"; hidden while a scan runs) · its result ("No possible secrets in 3 commits." or what it found; only once a scan answered) | `CompanionReview.tsx` |
| `review-ai-pass` | Review toolbar: the review pass icon, "Review this change with a model" (diff view, with changes) | `ReviewCanvas.tsx` |
| `ai-review-partial` | AI review drawer, under the summary: "Read the first 2 of 14 files; the rest wasn't reviewed." (only when the review read part of the diff) | `review/AiReviewPanel.tsx` |
| `ai-review-rubric` · `ai-review-rubric-edited` | AI review drawer, under the summary: "Followed REVIEW.md from main (abc1234)." (only when the review followed the repo's REVIEW.md) · "This change edits REVIEW.md; the review followed main's copy." (only when the workspace's copy differs) | `review/AiReviewPanel.tsx` |
| `settings-projects-review-rules` | Settings › Projects: the "Follow REVIEW.md" card, one switch per open project | `settings/ProjectsPane.tsx` |
| `review-accept-all` | Review: "Accept all", the ink button at the toolbar's end, next to the diff (diff view, with changes) | `ReviewCanvas.tsx` |
| `review-toolbar-more` | Review: "More view options" (only while the canvas toolbar is ≤ 600px wide; hidden at 1280×800) | `ReviewCanvas.tsx` |
| `review-editor` | Review, Editor view: the code editor pane (tabs excluded, status bar included) | `EditorPane.tsx` |
| `review-editor-ask-talk` | Review, Editor view, status bar: "Ask Talk about this" (only while text is selected) | `EditorStatusBar.tsx` |
| `review-sidebar` | Review: the Changes/Files navigator (expanded, or its icon strip) | `ReviewSidebar.tsx` |
| `review-diff-hunk` | Review diff: one hunk (its rail and highlighted lines; the first on screen) | `review/FileDiffSection.tsx` |
| `review-hunk-comment` · `review-comment-composer` · `review-comment-add` | Review diff, working tree only: a hunk rail's "Ask for a change" icon (the first on screen) · the inline comment field under a hunk · its "Ask for this change" (both only while one is open) | `review/HunkRail.tsx` · `review/HunkComments.tsx` |
| `review-comment-pick-keys` | Review diff, in the open "Ask for a change" field's header: "⌥↑ ⌥↓ lines · ⇧ extends" | `review/HunkComments.tsx` |
| `review-companion-comments` · `review-companion-send-comments` | Review Companion, only while a comment is waiting: the "For the agent" tray · its "Send to the agent" | `review/CommentTray.tsx` |
| `review-companion-gate-comments` | Review Companion tray, beside "as send-back to Implementer": ", with 2 comments on Reviewer" (only while the waiting gate has inline comments) | `review/CommentTray.tsx` |
| `review-file-no-lines` | Review diff, working tree only: the first card of a changed file the diff has no lines for, its line saying why ("Past the diff's 1 MB limit, …"), or its reading state while its lines are on their way ("Reading this file's changes…"); only while there is one | `review/FileDiffSection.tsx` via `review/DiffView.tsx` |
| `review-file-changed-by` · `review-companion-changed-by` | Review diff: the first file card's "Changed by" line under its path (`implement · claude-haiku-5-5 · loop 2`, or "changed outside the crew"; only in a workspace a crew ran in, not in the This turn view) · Review Companion: the "Changed by" chips, one per stage, each a filter to its files (same condition) | `review/FileDiffSection.tsx` · `CompanionReview.tsx` |
| `review-companion-built-crew` · `review-companion-built-untracked` | Review Companion, How this change was built: "The crew changed 1 file: implement." (only while a crew stage changed a file on the canvas) · "No agent edits tracked for AccountPane.tsx — likely hand-written …" (only while some, not all, files were touched by neither a stage nor a Talk turn) | `CompanionReview.tsx` |
| `review-binary-summary` · `review-image-view` · `review-image-enlarge` | Review diff: the summary line of the first binary file's card (`PNG image  880 × 500 → 960 × 560 · 40 KB → 52 KB`; only with a binary in the diff) · on it, the Side by side / Swipe control (only on a changed image with both versions to show) · the icon that opens the image at the window's size (only on an image) | `review/BinaryBody.tsx` |
| `review-file-viewed` · `review-file-changed` | Review diff, file header: the "Mark as viewed" check icon (pressed once viewed) · the "Changed since viewed" chip (only after a viewed file changed) | `review/FileDiffSection.tsx` |
| `review-provenance` · `review-provenance-format` · `review-provenance-trailers` | Review commit box (with a workspace): the "Add provenance trailers" switch and what it opens · its trailer-format field (only while on) · the list of trailers the commit will carry (only while on and an agent changed a committed file) | `review/ProvenanceTrailers.tsx` via `ChangesPanel.tsx` |
| `review-open-pr` | Review: "Open a pull request" (published branch, no PR yet, `gh` signed in) | `ChangesPanel.tsx` |
| `review-commit` | Review navigator, under the commit card: the split Commit button (Commit · the chevron for Commit and push) | `ChangesPanel.tsx` |
| `pr-composer-create` | PR composer: "Open the pull request" | `PrComposer.tsx` |
| `pr-composer-stacked` | PR composer, under the branch line: "auth isn't merged yet, so this PR stacks on its branch." and "Open it against main instead" (only for a stacked mission, while the base is the lower layer's branch) | `PrComposer.tsx` |
| `pr-composer-draft-note` | PR composer, once a draft answered: the note under the form ("Drafted by claude-sonnet-5-5 · $0.02") | `PrComposer.tsx` |
| `settings-nav-<tab>` | Settings nav item, for `general` `projects` `editor` `models` `routines` `appearance` `usage` `shortcuts` `privacy` `integrations` `account` `about` | `Settings.tsx` |
| `settings-editor-font-size` | Settings › Editor: the Font size row (its title, help and stepper) | `settings/EditorPane.tsx` |
| `settings-editor-command` | Settings › Editor: the Editor command row (its field, and the "Detected: …" editors in its help) | `settings/EditorPane.tsx` |
| `settings-shortcuts-modes` | Settings › Shortcuts, Navigation: the first mode row ("Run mode" `⌘⇧1`) | `settings/ShortcutsPane.tsx` |
| `settings-models-add-provider` · `settings-models-add-model` | Settings › Models: "Connect another provider" under the provider list · "Bring in another model" in the selected provider's Models header | `settings/ModelsPane.tsx` |
| `settings-models-tier` | Settings › Models › Model tiers: the Fast tier's model selector (`Cpu`, the model's name or "Choose a model", a chevron) | `settings/ModelTiersSection.tsx` |
| `settings-models-providers` | Settings › Models: the provider list (each line's dot says its key's state, #1289) | `settings/ModelsPane.tsx` |
| `settings-models-list` | Settings › Models: the selected provider's list of models (only while it has one) | `settings/ModelsPane.tsx` |
| `settings-models-uncompressed` · `settings-models-uncompressed-note` | Settings › Models, on an Anthropic gateway's card (or Anthropic's, with a base URL override): the "Ask for uncompressed replies" switch · its amber "Needs Claude Code 2.1.331 or newer" line (only on an older Claude Code) | `settings/ModelsPane.tsx` |
| `settings-models-shadowed` · `settings-models-route-here` · `settings-models-routed` | Settings › Models, under a model row: "Set aside: OpenAI ships gpt-4o, so its calls and price are OpenAI's." (only on an entry stored under the id of a builtin that is on, and not sent through its provider; a tour finds the first) · its "Send them to Corp-gateway instead" · the sage "Corp-gateway takes gpt-4o's calls and price, not OpenAI." and "Give them back to OpenAI" (only on an entry the user sends through its provider) | `settings/ModelsPane.tsx` |
| `settings-claude-code-card` · `settings-claude-cli-version` · `settings-claude-cli-update` | Settings › Integrations: the Claude Code card · its installed-CLI version line · the amber update note (only on an old CLI or one missing a security fix) | `settings/IntegrationsPane.tsx` |
| `settings-integrations-project-link` | Settings › Integrations › Jira, Project links: the first project's name (only with a project opened) | `settings/IssueTrackingSection.tsx` |
| `settings-integrations-epiku` · `settings-epiku-status` | Settings › Integrations › Issue tracking: the Epiku entry in the tracker list · its connection status line ("Connected · 2 stories", only once Epiku is selected) | `settings/IssueTrackingSection.tsx` |
| `project-issue-tracker` | Project menu › Issue tracking…, while open: the Jira · Epiku · None choice | `JiraProjectKeyModal.tsx` |
| `project-epiku-handoffs` · `project-epiku-handoffs-status` | Project menu › Issue tracking…, with Epiku chosen and connected: the "Receive hand-offs from Epiku" switch and its sentence · its quiet status line (when hand-offs were read, why a read failed, how many were kept out, and that Epiku isn't told of a pick-up when the token can only read; only while the saved switch is on and something is known) | `JiraProjectKeyModal.tsx` |
| `project-epiku-handoffs-limits` | Project menu › Issue tracking…, with Epiku chosen and connected, under the switch's sentence: "Once Octopush has told Epiku it picked a hand-off up, …" (its limits) | `JiraProjectKeyModal.tsx` |
| `settings-mcp-servers` · `settings-mcp-trust` | Settings › Integrations › MCP Servers: the whole section · a server's trust lines with their revoke buttons (only with something trusted) | `settings/McpServersSection.tsx` |
| `settings-mcp-project-approvals` | Settings › Integrations, under MCP Servers: "Approved project servers", each with its revoke button (only while one is approved) | `settings/ProjectMcpApprovals.tsx` |
| `settings-mcp-reconnect` | Settings › Integrations › MCP Servers: the first server's Reconnect icon button (only with a server configured) | `settings/McpServersSection.tsx` |
| `settings-mcp-edit` | Settings › Integrations › MCP Servers: the first server's Edit icon button (only with a server configured and no form open on it) | `settings/McpServersSection.tsx` |
| `settings-mcp-add` · `settings-mcp-type` | Settings › Integrations › MCP Servers: "Add MCP server" (disabled while a form is open) · the open form's Local command / Remote URL choice (only while the add or edit form is open) | `settings/McpServersSection.tsx` · `settings/McpServerForm.tsx` |
| `settings-readiness-card` · `settings-readiness-again` · `settings-readiness-checked` | Settings › General: the Readiness card · its "Check again" ("Run the check" before the first run) · the "Checked 2m ago" meta (once a check answered) | `settings/ReadinessCard.tsx` |
| `settings-readiness-disk` | Settings › General, Readiness card: the Disk space row | `settings/ReadinessCard.tsx` |
| `settings-readiness-claude-settings` | Settings › General, Readiness card: the Claude Code settings row (only when a saved crew or Routine has a Claude Code CLI stage and the user's own Claude Code `settings.json` isn't a JSON object, or can't be read) | `settings/ReadinessCard.tsx` |
| `settings-readiness-codex` | Settings › General, Readiness card: the Codex CLI row (only when a saved crew or Routine has a Codex CLI stage) | `settings/ReadinessCard.tsx` |
| `settings-readiness-claude-note` | Settings › General, Readiness card: the Claude Code row's sage "Recommended: Claude Code 2.1.354…" note listing each missing fix (only below 2.1.354, to anyone on an older Claude Code; the ExitWorktree fix only while a Run-mode session runs Claude Code) | `settings/ReadinessCard.tsx` |
| `settings-readiness-home-instructions` | Settings › General, Readiness card: the Claude Code row's sage "Claude Code 2.1.347+ skips ~/.claude/CLAUDE.md because CLAUDE_CONFIG_DIR points at …" notice (only under the same condition as the launcher's line, whatever the crews) | `settings/ReadinessCard.tsx` |
| `settings-readiness-hooks-off` | Settings › General, Readiness card: the Claude Code row's sage "Your Claude Code settings turn hooks off (disableAllHooks in ~/.claude/settings.json), …" notice (only while the user's own Claude Code settings set `disableAllHooks: true` and "Let Claude Code say what it's waiting on" is on) | `settings/ReadinessCard.tsx` |
| `settings-readiness-gateway-key` | Settings › General, Readiness card: the Claude Code row's warning-tone "Claude Code 2.1.353 no longer sends your gateway token as x-api-key. …" line (only on Claude Code 2.1.353 or newer, while the stage env has `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN` and nothing that sets x-api-key: no `ANTHROPIC_API_KEY`, `ANTHROPIC_CUSTOM_HEADERS` or `apiKeyHelper`) | `settings/ReadinessCard.tsx` |
| `settings-readiness-sonnet-thinking` | Settings › General, Readiness card: the Claude Code row's warning-tone "CLAUDE_CODE_EXTRA_BODY sets thinking to disabled or between_tools, which Sonnet 5.6 (the sonnet alias) refuses …" line (only while `CLAUDE_CODE_EXTRA_BODY`, in the stage env or the `env` block of `~/.claude/settings.json`, sets thinking to `disabled` or `between_tools`) | `settings/ReadinessCard.tsx` |
| `settings-readiness-models` | Settings › General, Readiness card: the Crew models row (only while a saved crew or Routine uses a model within 30 days of its retirement, or past it) | `settings/ReadinessCard.tsx` |
| `settings-readiness-repo-hooks` | Settings › General, Readiness card: the first Repo hooks row (one per open project, or project of a Routine, whose hooks aren't approved; only while one is) | `settings/ReadinessCard.tsx` |
| `settings-readiness-auto-memory` | Settings › General, Readiness card: the first Claude Code memory row (one per open project whose repo's auto memory is past what Claude Code loads, while a saved crew or Routine has a Claude Code CLI stage; only while one is) | `settings/ReadinessCard.tsx` |
| `settings-account-sync-history-status` · `settings-account-sync-library-status` | Settings › Account › Sync: the last-attempt line under the run-history · library toggle (only while that toggle is on and an attempt was recorded) | `settings/AccountPane.tsx` |
| `settings-account-sync-library-unsent` | Settings › Account › Sync: the amber line under the library toggle naming the items the sync service refused (only while library sync is on and an item is unsent) | `settings/AccountPane.tsx` |
| `settings-account-sync-history-run-cap` · `settings-account-sync-history-refused` | Settings › Account › Sync, under the run-history toggle: the amber line saying the account is at its run limit and how many of this Mac's runs aren't synced · the amber line counting the other runs (and runs' journals, artifacts and diffs) the sync service refused, and why (each only while run-history sync is on and such a refusal is known) | `settings/AccountPane.tsx` |
| `settings-account-sync-history-held` | Settings › Account › Sync, under the run-history toggle: the amber line saying that runs from this Mac wait for the next launch because a saved credential couldn't be read (only while run-history sync is on and something waits) | `settings/AccountPane.tsx` |
| `settings-account-sync-history-withheld` | Settings › Account › Sync, under the run-history toggle: the line saying how many secrets were withheld from the runs this Mac uploaded, "3 secrets withheld from 2 runs" (only while run-history sync is on and this launch withheld one) | `settings/AccountPane.tsx` |
| `settings-account-sync-summary` | Settings › Account › Sync, under the note: the line saying what Octopush's servers hold for the account, "On Octopush's servers: 312 runs (290 with details), 14 pipelines & roles · newest run Dec 12" (only while signed in with run-history or library sync on, once the service answered) | `settings/AccountPane.tsx` |
| `settings-account-sync-macs` | Settings › Account › Sync, under the line saying what Octopush's servers hold: the list of the Macs those runs came from, this one marked (only while signed in with run-history or library sync on, once the service answered and holds a run) | `settings/AccountPane.tsx` |
| `settings-claude-hooks` | Settings › General › Attention: "Let Claude Code say what it's waiting on" | `settings/GeneralPane.tsx` |
| `settings-notify-elsewhere` · `settings-notify-elsewhere-url` · `settings-notify-elsewhere-test` · `settings-notify-elsewhere-payload` | Settings › General › Attention, "Notify me elsewhere": the row · its webhook URL field · "Send a test" · the "The message's fields" disclosure (only once the preview loaded) | `settings/NotifyElsewhereRow.tsx` |
| `settings-menu-bar` | Settings › General › Attention: "Show in menu bar" (the menu bar Octo, #718) | `settings/GeneralPane.tsx` |
| `settings-quiet-claude-code` | Settings › Privacy: the "Quiet Claude Code in crews and Routines" toggle | `settings/PrivacyPane.tsx` |
| `settings-usage-telemetry` | Settings › Usage › Run cost: the "Read Run cost from Claude Code's telemetry" toggle | `settings/RunCostTelemetryRow.tsx` via `settings/UsagePane.tsx` |
| `settings-plan-resume` | Settings › General › Crews: "Resume after a plan limit", the default of every crew that hasn't chosen | `settings/GeneralPane.tsx` |
| `settings-secret-guard` | Settings › General › Safety: "Guard commits against secrets" | `settings/GeneralPane.tsx` |
| `secret-guard-dialog` | The secret guard's confirm (only after a commit, push, PR or Talk `$` command is refused for a possible secret, or a Talk message's `@` block holds one): "Leave it out" · "Commit regardless" (for a message, "Send regardless") | `SecretGuardDialog.tsx` via `ChangesPanel.tsx` · `PrComposer.tsx` · `chat/Composer.tsx` |
| `secret-guard-preview` | The secret guard's confirm, with one finding that has a masked preview: the mono `sk-ant-…9fQ2` line under the lead | `SecretGuardDialog.tsx` |
| `talk-secret-approval` | Talk timeline, only while the secret guard holds an agent's commit, push or `gh pr create`: the inline "Possible secret" card ("Leave it out" · "Run regardless") | `chat/ApprovalCard.tsx` via `chat/ChatCanvas.tsx` |
| `direct-secret-hold` | Direct run bar, on an Action stage held by the secret guard: "Held before Pull request: possible secret · …" | `RunControlBar.tsx` |
| `settings-appearance-terminal-ground` | Settings › Appearance: the Terminal section (the **Terminal ground** row, Theme · Other, then the terminal options and the preview) | `settings/AppearancePane.tsx` |
| `settings-terminal-font` · `settings-terminal-density` · `settings-terminal-preview` | Settings › Appearance › Terminal: the **Font** row · the **Density** row (Compact · Comfortable · Roomy) · the preview at the card's foot | `settings/TerminalOptions.tsx` |
| `settings-appearance-legacy` | Settings › Appearance: the Legacy theme group (Dark, Midnight, Solarized Dark; only when the theme list has any) | `settings/AppearancePane.tsx` |
| `about-whats-new` | Settings › About: "What's in this version" | `settings/AboutPane.tsx` |
| `about-acknowledgements` | Settings › About: the Acknowledgements section (each bundled font, its copyright notice and "Read the license") | `settings/AboutPane.tsx` |
| `whats-new-digest` · `whats-new-digest-fixes` · `whats-new-digest-walk` · `whats-new-digest-changelog` | What's new dialog, only on the digest page of an upgrade with more than 12 tips: the list of feature and improvement titles · "and 21 fixes" (only with a fix) · "Walk through them" · "Read the changelog" (the dialog steps aside while a tour runs and no surface opens it, so no step points at these yet) | `WhatsNewModal.tsx` |
| `palette-input` | Command palette input | `CommandPalette.tsx` |
| `palette-models` | Command palette: the Talk model group (headed "Models" before #1575) | `CommandPalette.tsx` |
| `palette-models-more` | Command palette, Talk model group: "Show all models" (only with no query and more than three models) | `CommandPalette.tsx` |
| `palette-workspaces` | Command palette: the Workspaces group (every open project's workspaces, needs-you first) | `CommandPalette.tsx` |
| `palette-groups` | Command palette: the Groups section (every rail group of the open projects, in rail order; only when there is one) | `CommandPalette.tsx` |
| `file-finder-input` · `file-finder-results` | ⌘P / ⌘⇧F palette: the query input · the virtualized file list (files mode, with matches) | `WorkspaceSearchPalette.tsx` |
| `file-finder-mode` · `file-finder-tab-hint` | ⌘P / ⌘⇧F palette: the `Files` / `Text` mode word at the start of the search line (a click switches mode) · the footer's "Tab · search text" / "Tab · find files" | `WorkspaceSearchPalette.tsx` |
| `file-finder-capped` | ⌘P footer: "Showing the first 20,000 files" (only when the listing hit the cap) | `WorkspaceSearchPalette.tsx` |
| `companion-run-context` · `companion-run-changes` · `companion-run-read-diff` | Run Companion: the Context section (only while the focused pane is an agent session Octopush has usage for) · the Changes section · its "Read the diff" link (only with something to read in Review) | `CompanionRun.tsx` |
| `companion-mission-foot` | The Companion's foot, in every mode: the mission line (worked time · saving · spend), which opens the Logbook (only with a mission) | `CompanionFoot.tsx` via `Companion.tsx` |
| `companion-run-open-it` | Run Companion, Changes section: the "Open it" link, beside "Read the diff" (always shown) | `CompanionRun.tsx` |
| `open-it-dialog` · `open-it-command` · `open-it-also-runs` · `open-it-project-code` · `open-it-reads` · `open-it-global-config` · `open-it-downloads` · `open-it-evidence` · `open-it-suggested` · `open-it-changed` · `open-it-begin` · `open-it-result` | The "Open it" dialog (#1310): the dialog · the exact line a recipe runs (not for a static page) · the package scripts and project files it runs (only when it runs some) · its "runs project code" line (only then) · the package manager settings it reads (only for a line that calls one) · the note that the user's own global package manager settings apply too (only for a recipe that reaches a package manager) · what it may download, in the warning tone (only for a recipe that downloads, #1314) · its evidence · the line naming a recipe the repo's `run.json` suggests (only for one) · what changed since it was chosen (only for one chosen before and changed) · its CTA (not for an unknown workspace) · what came of the run (only after it) | `OpenItDialog.tsx` |
| `result-card` · `result-window` · `result-receipt` · `result-next-slice` | The result card at the end of a build (#1321): the card (Direct's focus pane at the run's end; under Talk's last turn that changed files; Run Companion › Changes once a session ended a build) · its window (the framed page, or the line and its CTA, then the output) · its receipt (Direct only) · its foot's "Give it the next slice" (Direct, once the run completed) | `ResultCard.tsx`, `direct/DirectResult.tsx` |
| `companion-chats-list` | Companion › Chats: the conversation list | `CompanionHistory.tsx` |
| `companion-chat-regenerate-title` | Companion › Chats, a row's actions (revealed on hover or focus, and while a tour points at it): "Regenerate title" (every row carries it; a tour finds the first) | `CompanionHistory.tsx` |
| `companion-follows` | Talk Companion › Conversation: the "follows" row, one name per instruction file Talk and its sub-agents follow (the CLAUDE.md chain, or AGENTS.md; only while the worktree has one) | `CompanionInstructions.tsx` via `CompanionContext.tsx` |
| `companion-can-use` | Talk Companion › Conversation: the "can use" row, one toggle chip per MCP server, then the skills and agents counts (only while the workspace has a server, a skill or a sub-agent type) | `CompanionMcpScope.tsx` via `CompanionContext.tsx` |
| `companion-can-use-skills` · `companion-can-use-agents` | Talk Companion › Conversation, "can use" row: `skills · N`, which opens the skills (a click adds `/name` to the draft; only with a skill) · `agents · N`, which opens the sub-agent types with their tier or model and tools (only with one) | `CompanionCatalog.tsx` via `CompanionMcpScope.tsx` |
| `companion-grants` | Talk Companion › Conversation: the "allowed" row, one entry per grant the conversation holds, each with a revoke button (only while it holds one) | `CompanionGrants.tsx` via `CompanionContext.tsx` |
| `companion-claude-plan` | Direct Companion, current run: the Claude plan line (only once a Claude-plan stage reported) | `ClaudePlanLine.tsx` |
| `companion-export-provenance` | Direct Companion, current run: "Export provenance" (only on a settled run whose stages made a commit) | `CompanionCurrentRun.tsx` |
| `usage-headline` | Settings › Usage: the headline stats row (Cost · Per active day · Last 24 hours · Cache hit), also while the ledger is read | `settings/UsagePane.tsx` |
| `usage-claude-plan` | Settings › Usage: the Claude plan card (only once a Claude-plan stage reported) | `settings/ClaudePlanCard.tsx` |
| `usage-source-estimated` | Settings › Usage, Where it went: the `≈ $2.50` cost of a source whose spend includes replies that ended early (stopped, or broke off), its tooltip saying how many (only on such a source; a tour finds the first) | `settings/UsagePane.tsx` |
| `usage-managed-pricing` | Settings › Usage, under the headline: "Your organization set Claude Code's rates on this Mac (…)" (only while managed Claude Code settings carry a `modelPricing` table) | `settings/ManagedPricingNote.tsx` via `settings/UsagePane.tsx` |
| `fleet-chip` | Window bar, right track: the fleet chip (`2 needs you` · `1 in flight` · `✓ 3 done`; only while the board has something) | `RunsTray.tsx` |
| `mission-control-away` | Mission Control header: "While you were away" line | `MissionControl.tsx` |
| `mission-control-sign-in` | Mission Control, a needs-you card whose stage an expired Claude sign-in stopped: its live line "Claude sign-in expired: run `claude auth login`, then resume." (only then) | `MissionControl.tsx` |
| `rail-menu-start-after` | Mission menu (rail, not on the project's main workspace): "Start after…" (while the menu is open) | `WorkspaceContextMenu.tsx` |
| `starts-after-dialog` · `starts-after-auto-start` · `starts-after-branch-from` | The Start after dialog, while open · its "Start the run on its own" switch (only when the project has another mission) · its "Start from its branch" switch (only then, and while When is "Run passes last gate") | `StartsAfterDialog.tsx` |
| `rail-prerequisite` · `mission-control-card-prerequisite` | Rail row meta: the mute hourglass of a mission waiting on another · that mission's Mission Control card: the "Starts after …" line (only while it waits and has a card) | `PrerequisiteMark.tsx` via `WorkspaceRail.tsx` · `MissionControl.tsx` |
| `rail-collision` | Rail row meta: the `GitCompareArrows` collision mark, amber for a file overlap, rouge for a confirmed conflict (only while another live workspace of the project changes the same files) | `CollisionMark.tsx` via `WorkspaceRail.tsx` |
| `mission-control-card-collision` | Mission Control, a non-settled crew card: the "overlaps auth-flow · 2 files" meta segment (only while its workspace overlaps another) | `MissionControl.tsx` |
| `mission-control-card-task` · `mission-control-card-workspace` · `mission-control-card-spent` | Mission Control crew card: its task title · the workspace name in its meta row · the spent figure in its ledger foot | `MissionControl.tsx` |
| `mission-control-card-size` · `mission-control-settled-order` | Mission Control crew card (settled and needs-you): the `+N −M · K files` diff size in its ledger foot (only once measured) · the Settled band's Oldest first / Smallest first toggle | `MissionControl.tsx` |
| `mission-control-ask-toggle` · `mission-control-ask-accept` | Mission Control `?` card (an `ask_director` block): the questions disclosure · "Accept recommended" | `MissionControl.tsx` |
| `mission-control-waiting` · `mission-control-waiting-card` | Mission Control: the "Waiting to begin" band · a card in it (a brief waiting in Talk, or a run staged in Direct; only while an outside agent's hand-off waits) | `MissionControl.tsx` |
| `mission-control-epiku-card` · `mission-control-epiku-open` · `mission-control-epiku-project` | Mission Control, "Waiting to begin": a hand-off through Epiku waiting to be opened (only while one waits and a project receives it) · its **Open** · its "Open in" project choice (only when two or more projects read its Epiku project) | `MissionControl.tsx` |

A target only counts as found when it is visible; the tour waits up to 2s for it after
opening the step's surface, then skips the step.

## 3. Named surfaces (`open:`)

`open` takes a name from the surface registry in `src/lib/tour/surfaces.ts` (e.g.
`settings/account`, `settings/privacy`, `mode/run`, `mode/direct`, `mode/review`,
`palette`, `file-finder`, `talk/switcher` (Talk's ⌘⌥K conversation switcher), `run/open-beside`: Run's pairing switcher, only when Open beside would pair — it never leaves an empty seat). Each entry is a function that navigates the real app there. The tour runner and
the clip recorder both call it, so a demo never depends on clicking through menus.

## 4. Scenarios

A scenario is a named fixture of app state for demos: projects, workspaces, a finished
Direct run, a signed-in Pro account, etc. Scenarios live in `scripts/clips/scenarios/` and
are served through Tauri's IPC mocks when the recorder runs the frontend in a browser. The
tour itself always runs on the user's real data and skips steps whose target isn't on
screen.

**Recording clips.** `npm run clips:record -- <version|unreleased> [--slug <s>] [--force]
[--verbose]` records `<slug>.webm` for each `area: app` changeset with `steps` and no clip
yet (`--force` re-records). It serves the real frontend from `clips.html` (a harness
entry that is never part of the app bundle) on a Vite dev server, mocks IPC from the
changeset's scenario via `@tauri-apps/api/mocks`, and drives headless Chromium with
Playwright at 1280×800: through the app's tour runner (`window.__octoTour.play(steps,
{ mode: "record" })`) when present, otherwise with its own token-styled caption and
spotlight. With ffmpeg it trims the blank lead-in and re-encodes to VP9 under 1.5 MB,
lowering fps then bitrate; a clip that can't fit is skipped with a warning. It never
commits. `--verbose` lists every command the app invoked that the scenario doesn't
cover.

| Scenario | State |
|---|---|
| `default` | Signed-in Pro user, one project with two workspaces, a finished Direct run with stages and costs, a short Talk thread, three providers. |
| `empty` | Fresh install: no projects, signed out, free plan. |
| `rail-groups` | `default` with eight missions, two mission groups in the rail and a loose mission after them. |
| `rail-project-groups` | `default` with seven projects in the rail: a pinned one, two project groups and a loose project after them. |
| `rail-groups-everywhere` | `default` with a project group ("Client work": `acme-api`, `acme-web`), a mission group ("Fixes") in `acme-api`, a crew at work in one of its missions (Mission Control reads `Fixes · fix-json-parser`) and an archived mission of the group. Moves and new groups last until the page reloads. |
| `direct-running` | `default` with a crew at work in the active workspace: its Implement stage runs on Claude Code (the CLI substrate) with a context reading of 142k / 200k (`ctx 71%`), and no effort, escalation or ran-on note, so the run card shows the reading. |
| `direct-running-1m` | `direct-running` with the live stage on a 1M-context model (`claude-opus-5-5`) at 330k / 1M, which Claude Code may compact near 400k (likely: Claude Code's own setting), so the stage's context meter warns against that point and names it ("may compact near 400k"). |
| `direct-gate` | `default` with a crew parked at Implement's gate in the active workspace: Plan is done, Implement waits with its hand-off and diff, and its evidence line reads `ran tests ✓ 41s · lint — claimed, not run` (its hand-off says lint is clean; it ran no lint), in the focus pane and under the decision bar's row. |
| `talk-work` | `default` with a longer Talk thread in the active workspace: an ask, narration and two rounds of tool calls (the second, six calls, folds into one summary row), a long answer with code and a list, then a short follow-up and its answer. Turn times are minutes before the page loads. |
| `talk-mcp` | `default` with three MCP servers in the Companion's "can use" row: `docs-server` connected with 12 tools, `example-remote` failed to start, `issue-tracker` not started yet and off in the open conversation. Toggles last until the page reloads. |
| `talk-mention-chats` | `default` with an older conversation in the active workspace ("Auth refactor": one ask and its answer, with a digest for `@chat:`) and a `parseToken` definition in `src/lib/tokens.ts` that a whole-word search finds, so Talk's `@` popover shows its Conversations and Definitions groups. |
| `review-images` | `default` with images in the active workspace's working tree: a chart that changed, a new logo on a transparent ground, and an archive that grew. |
| `run-grid-solo` | `default` with five sessions in the active workspace, four of them already in Run's 2×2 grid (top-left focused), so a click on the fifth shows it on its own over the grid. |

Setup, flags and how to add a scenario: [`scripts/clips/README.md`](../scripts/clips/README.md).

## 5. At release time

`node scripts/whats-new.mjs collect <version>` (run by the release routine):

1. moves `whats-new/unreleased/*` into `whats-new/<version>/`;
2. writes `whats-new/<version>/notes.md` — grouped **Features / Improvements / Fixes**, then
   a **Maintenance** line listing merged PRs without a changeset; with `--carry <X.Y.Z>,…`
   (versions tagged after the last published release whose build failed) their changesets are
   in the notes too, under a line saying they were never published (docs/RELEASING.md);
3. the clip recorder then records `<slug>.webm` for every app changeset with `steps`.

The app bundles the released `whats-new/X.Y.Z/` directories at build time (`unreleased/` is
never shipped; dev builds can preview it from the palette). After an update, the What's new
modal shows the `highlight` tips of every version in (last seen, installed]; a fresh install
only records the version. Implementation: `src/lib/whatsNew.ts` (model),
`src/lib/whatsNewLaunch.ts` (launch rule), `src/components/WhatsNewModal.tsx`.

The clip recorder drives the tour through `window.__octoTour` (dev builds, or the page loaded
with `?octo-record=1`):

```ts
window.__octoTour.play(steps, { mode: "interactive" | "record", stepMs?: number }): Promise<void>
```

In `record` mode each step shows its caption, performs its `action` at `stepMs / 2`
(`click` → `element.click()`; `hover` → pointerover/pointerenter/mouseover/mouseenter;
`type` → sets the value of the target, or the first input/textarea inside it, and fires
`input`), and advances at `stepMs` (default 2200). The promise resolves when the tour ends.

## 6. Update channels

| Channel | Manifest | Who |
|---|---|---|
| Stable | `https://octopush.sh/update/latest.json` → GitHub `releases/latest/download/latest.json` | everyone (default) |
| Beta | `https://octopush.sh/update/beta.json` → GitHub `releases/download/beta-channel/latest.json` | Settings › About › Update channel: Beta |

Every tagged release `vX.Y.Z` is first published as a GitHub **prerelease** (beta) and its
`latest.json` is also uploaded to the moving `beta-channel` release. **Promoting** a version
(`.github/workflows/promote.yml`, owner-only) marks it as the latest full release, which makes
it the stable manifest. Stable users skip unpromoted versions.
