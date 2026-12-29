# Missions without permissions: a purpose is a preset

Design for #2155, 2026-12-28, read against `main` at `980b72f8`.

**Status.** Built: slice 1, the half of slice 2 that a person meets every day, and slice 3. "What is built" below says what that covers and where it differs from the design. Slices 4 to 6, and the rest of slice 2, are not built.

## The problem

A person made a mission with the wizard's **Test a ticket**, opened Claude Code in its terminal and asked it to test the ticket by the instructions posted on it. Nothing was tested:

- Reading the ticket over the tracker's MCP server was refused. In a terminal's Claude Code session the guard refuses every MCP tool (`ship_guard::refusal`, `MCP_REFUSED`); in Talk it refuses any tool the server doesn't mark read-only (`permissions::decide`, `SHIP_NOTHING_NET`). This server marks none.
- Looking up the pull request was refused because the command used a variable. A ship-nothing mission runs "plain commands only": no `$` anywhere (`permissions::plain_command`, `plain_shape`).
- Posting the verdict on the ticket, which is part of testing it, would have been refused the same way.

The refusal told the agent to use a Build or Fix mission. So the mission made for testing a ticket can't read the ticket, and a mission made for something else can.

This is not a bug in a list. The rule is an allowlist: what it can't classify, it refuses. A tester's work is mostly reaching elsewhere (read the ticket, find the PR, call a staging service, post the result), so most of it can't be classified. Each exception we add ("allow read-only MCP", "allow variables") leaves the next one.

## What the code did before

- `mission::ships_nothing(intent, git_isolation)` was true for `review`, `probe`, `perf` and `test` unless the mission is read-only. It was derived, never chosen, and `mission::loosens` made it one-way.
- It reached Talk and its sub-agents (`permissions::mission_ships_nothing` → `PolicyCtx.ships_nothing`), every terminal and the Claude Code started in one (`ship_barrier::barrier_for`, `ship_guard::shim_call`), crew stages (`Orchestrator`'s stage driver, `launch::refuse_in_ship_nothing`, which also refuses Codex stages and action roles), Review's push and PR (`ship_barrier::refuse_publish`), Review's git and the test drawer, Open it, setup scripts, and `submit_findings`. A mission that couldn't be read counted as held.
- A read-only mission forced Talk into Plan only with no switch (`permissions::effective`, `forced`), forced the sandbox on with no write roots (`sandbox::sandbox_write_roots`), and couldn't be left. Read-only was the wizard's default for Review, Spike and Perf, and Plan only refuses the same unmarked MCP tools. So the default Review mission couldn't read the ticket either.
- Nothing else was locked by purpose: the sandbox ("Runs in") is off by default for every purpose.

Runs with nobody watching reached it in different ways:

| Run | How it got the hold | Depended on the mission's intent? |
|---|---|---|
| First build | Its own run posture (`runs.posture = 'first_build'`), checked beside the mission at every site, inside a boundary whose network is loopback only and proven before each run | No |
| Eval runs | Not built yet. The design gives them `runs.posture = 'eval'` and the First build boundary | The design also names the mission; it must not |
| Begin on arrival | Never had it. A hand-off pairs only `build` or `fix` (`handoff.rs`). It rests on Claude Code's own prompts, the caps and the spend limit | No |
| Routines | Only when a fixed workspace's mission happens to be a non-delivering one. A fresh routine workspace is paired with no mission (`create_fresh_routine_workspace`) | Yes |

## Decisions

**1. A purpose is a preset, never a permission.** It chooses a name, an icon, a starting crew, a brief, a default checkout (base and branch name), and whether the mission is offered a findings report at its end. It never decides what an agent may do. The purpose stays, because the preset is real saved work: Test a ticket fills the brief from the ticket and branches `test/<key>` from the ticket's branch.

One protection stays on by default, and it is not a permission: **the default checkout**. A test or review mission works on a branch of its own, so nothing it pushes can move a colleague's branch. That covers the accident that matters most, at no cost.

**2. "Ships nothing" is removed for attended work. No switch replaces it.** A person at the keyboard keeps what every mission already has: Claude Code's own permissions as they set them, Talk's modes (Plan only, Ask first, Edit freely), the secret guard before a push, the optional sandbox, the worktree and checkpoints.

Why no opt-in switch:

- A switch that "stops only real shipping and never what it can't classify" can only judge the commands it reads, so it would promise more than it keeps. The barrier is as large as it is because that promise is only kept by refusing the unknown. A switch that looks like the old guarantee and isn't is worse than none.
- What it could stop reliably (Octopush's own Push and PR buttons) are the person's own clicks.
- Someone who wants an agent held already has the controls: Plan only or Ask first in Talk, Claude Code's prompts in a terminal, read-only roles in a crew, the sandbox. All are theirs and reversible at once.

Why "keep it, but allow read-only MCP" isn't enough: the server doesn't say which tools read, so we would guess from names; and posting the verdict, a command with a variable, a Codex stage and a web search stay refused. The model is wrong, not the list.

**Today's case after the change.** Test a ticket makes a `test/<key>` checkout and seeds the brief. The terminal starts with the person's own environment. `claude` is their Claude Code with their settings. Reading the ticket over MCP, finding the PR, building, running, and posting the verdict each meet Claude Code's own rules: allowed where they allowed it, asked where they didn't. In Talk the mode decides in the same way. Octopush adds no refusal.

**3. Read-only stops being a lock.** The forced Plan only and the one-way rule go. What remains are three things that exist already and belong to the person: Talk's Plan only mode, read-only roles in a crew, and the sandbox. Existing read-only missions become ordinary missions: Talk shows the conversation's own mode with the switch live, and crew stages follow their roles. `VISION.md` §3.4 ("read-only review stays on Free") still holds, since all three are Free; the owner should confirm that reading.

**4. The wizard gets shorter.** Two steps instead of three:

1. **Purpose**: the six cards. Sub-line: "Picks the brief, the crew and the branch. You can change all three." Skipped when opened from a ticket, as today.
2. **Task & branch**: task, branch, base, and Runs in, with its default. (The design also had a Checkout fact, kept or throwaway; it was dropped, see "What is built".) The setup script becomes a fact row here showing the project's last script. **Begin the mission** is on this step.

Gone: the "Read-only / Runs locally, ships nothing" choice, the "Ships nothing" fact and its popover, the Setup step.

**Existing missions need no migration and no click.** The posture was worked out from the intent each time it was asked, so when the function stops reading the intent, every existing mission is free at the next start. One copy was kept and acted on: a sub-agent's saved run holds the sandbox roots it ran with, which were empty in a read-only mission. Continuing it reads them from the mission again.

**5. Unattended runs keep the hold through the run, not the mission.**

- **First build**: unchanged. Its posture and boundary don't read the intent.
- **Eval runs**: built on `runs.posture = 'eval'` alone. The eval design's "in a mission that ships nothing" is reworded; `VISION.md` §3.1 is unchanged.
- **Begin on arrival**: unchanged.
- **Routines**: a run stamped with `routine_id` in a workspace whose mission is a non-delivering one keeps the hold, and keeps read-only. Later the Routine carries this itself (slice 4). The person's own Talk and terminals in that workspace are free.

## Slices

### What is built

Slice 1 as written below, and from slice 2: a read-only mission no longer decides Talk's mode, no longer forces the sandbox on for a person's work, and can be re-paired. Where the code differs from the design:

- **Read-only is freed for a person's crews too**, in the same place the hold is (`launch::run_git_isolation`, read by the stage driver). A Routine's run keeps the read-only sandbox.
- **`mission::loosens` keeps both halves, and applies only where a Routine runs** (`Db::routine_runs_in`). Re-pairing is free anywhere else, and a Routine's hold can't be lifted from under it.
- **A Routine's run in a mission that can't be read counts as held**; so does one whose stamp can't be read while it is watched.
- **The report is offered whatever the checkout** (`mission::reports_findings`), so a `readonly` mission ends in one too. The table that holds a Routine's run is `mission::routines_ship_nothing`, and leaves `readonly` out, since the sandbox confines it.
- **Sessions that outlive the update go on where they are.** No terminal is restarted. The `barrier` helper and the guard's hook answer by who called (`ship_barrier::Caller`): a stage's processes carry the run's mark and are started by the app or the run's worker, and a person's shells are started by the PTY daemon. What can't be read is held, and a terminal is then told to open a new one. Two things stay until the session is opened again: a terminal doesn't get back the tokens its start removed, and a running Claude Code keeps the deny rules it read when it started, which one line says when a call meets them.
- **The wizard has no checkout choice** for Review, Spike, Perf and Test a ticket. The design offered a kept or a throwaway checkout, but nothing in the app marks a mission done, so the two would have been the same thing under two names. All four store `ephemeral` and have a branch and a folder of their own, which the preview under Branch says. (Since slice 3 they store `worktree`, as Build and Fix do.) `create_mission` over MCP still defaults to `readonly` for a review, spike or perf mission, because several on that value may share a workspace.
- **`create_workspace` over MCP keeps the mission it finds** unless an intent is given, so a default nobody asked for can't turn a test into a build and drop its report.
- **Refusals say "this run ships nothing"**, since the run carries the hold.

**Slice 1 (built): the mission is no longer a source.**

- `permissions::mission_ships_nothing` answers no for every read, a failed read included. That frees, with no other edit: Talk turns, the strict shell and background processes (`chat_engine`), sub-agents (`chat_agents::mode_gate`), `ship_barrier::barrier_for` and `sweep_env_for` (terminals, setup), `commands::checkout_ships_nothing`, `launch::refuse_edit_in_ship_nothing`, `Orchestrator::watch_posture`.
- `Db::workspace_folders_held` marks no folder held, and `ship_barrier::held_or_unread` and `live_mission_ships_nothing_at` stop counting an unreadable database as held. That frees `refuse_publish` (`push_branch`, `create_pull_request`), `review_git_barrier`, `terminal_env_for_root` and the test drawer.
- New `launch::run_ships_nothing(db, run)`: the First build posture, or a Routine's run in a non-delivering mission (unreadable counts as held). Used by the stage driver in `orchestrator/mod.rs` and by `launch::refuse_in_ship_nothing`, replacing their direct reads of the mission.
- `mission::ships_nothing` becomes `mission::reports_findings` (same truth table), used only by `findings::offered` and the Routine case. `mission::loosens` keeps only its read-only half.
- Sessions that outlive the update. Terminals survive an update, and a Claude Code session already running calls the guard's hook on each tool call. `octopush-mcp guard --terminal` lets every call through. For shells opened behind the barrier, either the `barrier` helper passes through when called from a terminal, or one sweep restarts those terminals with a line in the pane. Pick whichever can be shown not to touch a run's processes.
- Frontend: `missionIntent.ts` `shipsNothing` / `useShipsNothing` go, with their off-states in `ChangesPanel`, `PrComposer`, `ContextHeader`, `OpenItDialog`, `ResultCard` and `runRecipe`. `MissionCreator`: the default for Review, Spike and Perf becomes the mission's own checkout; "Runs locally, ships nothing" reads "Its own checkout"; the Ships nothing fact and popover go; card copy "Build it, run it, report what you found."
- Tests: the posture tables in `mission.rs`; the fail-closed and source-text assertions in `permissions.rs`; `ship_barrier`'s `held` tests; about fifty mentions in `tests.rs`; `missionIntent.test.ts`, `MissionCreator.test.tsx`. New: a test mission's Talk turn, terminal and push are not held; a failed read holds nothing; a First build run and a Routine's run are still held.
- `docs/FEATURES.md` ("Ship nothing" entries, the wizard), a changeset, and the site's docs when the beta is promoted.

What could go wrong: a site that should read the run reads the workspace and loosens a Routine's run (the repo-hook marks in `routines.rs` and `commands.rs` are the ones to check); a terminal opened before the update keeps the old environment; the breadth of test edits hides a First build regression, so its tests must pass untouched.

**Slice 2 (touches unattended runs; the everyday half is built, see above).** Read-only stops locking: `sandbox_write_roots` and `permissions::forced` no longer read `readonly` for attended work; a Routine's run keeps it. `loosens` is deleted. The wizard choice goes.

**Slice 3 (built).** The two-step wizard. `mission::validate` drops its purpose-to-checkout rules. Where the code differs from the design:

- **One rule stays: a new test mission can't be `readonly`.** A Routine's run is held through its workspace's mission, and `readonly` holds it to less than a test mission does: it confines what the run writes and doesn't refuse a push, a Codex stage or an Action stage. Slice 4 frees it.
- **The step is skipped only when the purpose is known**, which is **Test this ticket**. "As today" was wrong: it was never skipped. **Create workspace** on a ticket still asks.
- **Build and Fix lose "Ephemeral" too**, and the wizard stores `worktree`, or `pr`, for every purpose. Nothing marks a mission done, so nothing archived an ephemeral worktree: the commands that would (`archive_mission`, and `update_mission` with a status) are never called by the app.
- **The first step has no Continue**: a card is its own way on.
- **Begin waits for what the sheet shows.** With one click between the menu and the mission, it could start from the default branch before the ticket's was read, or run a repo's own setup script unseen. Going back or changing anything takes a waiting Begin back, and a repo's script is said, shown and focused, with a second in which Begin does nothing.
- **Testing a ticket again starts from the fix.** `test/<KEY>` carries the ticket's key, so it used to win over the ticket's own branch, and a pull request picked once was never fetched again. The next test is `test/<KEY>-2`, in a folder of its own.

**Slice 4 (not built; touches unattended runs).** A Routine carries its own posture, stamped on `runs.posture`; set once from its fixed workspace's mission when the column is added. After this nothing reads the intent for permission.

**Slice 5 (not built; touches credentials).** Delete what only attended terminals needed: terminal proofs, the bash/sh/dash login wrappers, the terminal sweep and its ledger, the folder lookups behind push, PR, Review's git and the test drawer, the `claude` terminal shim with its settings merge, the strict Talk shell. The private copies of settings files that shim kept can hold credentials: remove them on update. Runs still need the command check (`permissions::decide`'s ship-nothing branch, `plain_command`, `remote_effect_local`), `ShipNothingGate`, the stage guard hook, and the barrier with its token scrub and credential blinds.

**Slice 6 (not built; touches unattended runs, credentials).** Decide whether the rest is needed at all. First build and evals sit behind a network boundary that already makes shipping impossible; Routines would be its last user.

## What we lose

- **An agent in a test or review mission can ship.** It can push its branch, comment on or merge a PR, publish, or deploy, if asked or if it decides to. In a terminal, Claude Code asks first unless the person chose to skip prompts. In Talk, Ask first asks before a command but not before an MCP tool (`permissions::decide`), and Edit freely asks for nothing. In a crew stage nothing asks, exactly as in a Build mission today. Likelihood: low for push and merge, since the brief asks for a verdict and the branch is the mission's own. Higher for comments on a ticket or PR, which is often wanted.
- **A test suite or script that deploys or publishes as a side effect runs.** This was the barrier's best catch. Covered only by the sandbox, if on, and by reading the script. Rare; costly when it happens.
- **The person's own Push from a test mission works.** It goes through the secret guard like any push.
- **Reviews of untrusted code lose a default.** A read-only review of a stranger's PR was confined without asking. Now the person picks Plan only or the sandbox.

Against that: the old default blocked the purpose's own work, and sent people to a Build mission, where none of these protections existed anyway.

**Where we go further:** permissions belong to the person and travel with them across every purpose and vendor; the hard guarantee is kept where nobody is watching, and is carried by the run.
