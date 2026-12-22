# Evals for crews

Design for epic #1867: measure whether a crew got better or worse when its model, prompt, skills,
CLI version or shape changed. A CLI version can't be measured by this design yet: an eval can't
run a CLI stage (4.2), and section 13 says what would change that. This document is a design,
not code. It ends with the slices to build, one at a time. The owner's and the PM's decisions
are recorded in section 15; no question is left open.

**Revised on 2026-12-22** after an independent adversarial review of PR #1870. The owner allowed
an eval run without gates on one condition: that it is truly isolated. So every process an eval
item starts now runs inside the First build's boundary (`Confinement::FirstBuild`), its setup
script and test command included, and what can't run there refuses to run. That rules out CLI
stages and network access for now (4.2, 12). The revision also fixes how ship-nothing is
enforced while an item settles, the callers of `Db::list_workspaces`, every run listing and
savings sum an eval must stay out of, the ledger mark on every spend insert, the Free count, the
interval method, and the slices.

Status of the evidence in this document:

- **Read in the code** (main at `6ed1a8c8`, v0.4.227 in `package.json`): everything in section 1,
  and every function, table and column this design names as existing. For the revision in
  particular: the boundary (`orchestrator/boundary.rs`, `sandbox::Confinement::FirstBuild`,
  `first_build.rs`), where setup and tests run today (`routines::run_setup`,
  `commands::run_test_command_in`), the posture checks (`launch::refuse_in_ship_nothing`,
  `commands::end_first_builds_in`, `Db::end_run_posture`), the 13 callers of
  `Db::list_workspaces`, the run listings and savings sums, the four inserts into
  `spend_events`, the Free count (`Db::count_started_runs_this_month`) and `StageDots`' tones.
- **Read in `docs/FEATURES.md` only, not in the code:** the frontend component names
  (`PipelineSetup.tsx`, `CrewSuggestionLine.tsx`, `TrackRecord.tsx`), Mission Control's bands and
  the history sync's contents. Each slice that touches one reads it first.
- **Not run:** nothing here was built or measured. No Rust build was made for this design. The
  statistics in section 7 are a method, with its limits stated; slice 18 tests it on made-up
  data with known answers.
- **Not studied:** other products. This design comes from what Octopush already has. It copies
  nothing and describes no other tool.

## 1. What is true today

### 1.1 What judges a run

- **A review stage's verdict.** An API review stage calls `submit_verdict`, or ends its text with
  a `VERDICT: PASS|CHANGES_REQUESTED` line that `runner::parse_verdict` reads when it didn't
  call the tool (`runner.rs`); a CLI one ends with that line. The verdict drives an automatic
  loop (`Orchestrator::handle_stage_outcome`). It is not a column: it is a journal notice
  (`VERDICT_PASSED_NOTICE`, `VERDICT_CHANGES_NOTICE`) that the provenance export reads back
  (`attestation::stage_verdict`).
- **`REVIEW.md`.** A `code_review` or `security_review` stage gets the default branch's committed
  `REVIEW.md` in its brief (`review_rubric.rs`, `Orchestrator::review_rubric_for`).
- **The crew report** (`orchestrator/crew_report.rs`, `Db::stage_outcomes`): per stage, over the
  latest 20 runs of a pipeline, the first-pass share, loop-backs, escalations, halts and the
  median cost. It says nothing under 8 runs (`MIN_RUNS`). It reads real work, where every run has
  a different brief, so it cannot tell a harder task from a worse crew.
- **Readiness** (`readiness.rs`): the Claude Code row compares the installed version with
  `TESTED_CLAUDE_FLOOR` and the tables of fixes in `agent_adapter.rs`. Nothing comes from the
  user's work.

None of these runs the same task twice. So none can say that a change made a crew worse.

### 1.2 What a repeatable run needs, and what exists

| Need | Exists | Missing |
|---|---|---|
| A checkout of its own | `workspace::create` makes a worktree under `.octopus-worktrees/` (libgit2: `git_ops::create_worktree`) on a branch made from another **branch** (`git_ops::create_branch` looks up `refs/heads/<from>` or `refs/remotes/<from>`) | A branch made from a **commit** |
| Ships nothing | `mission::ships_nothing(intent, git_isolation)`: any non-delivering intent on a git-state other than `readonly`. Read from the workspace's **active** mission (`Db::active_mission_for_workspace`, `ship_barrier::barrier_for`, the drive's per-stage check), except for a First build, whose posture holds whatever its mission says. API stages meet `ShipNothingGate`, Claude Code stages the guard hook of `ship_guard.rs`, every process the barrier of `ship_barrier.rs`. `launch::refuse_in_ship_nothing` refuses a Codex CLI stage and an action role | A posture that holds for an eval whatever the mission row says |
| Confined | Two profiles. A mission's `exec_isolation = "sandbox"` confines **writes** only (`Confinement::Writes`: reads, the network and system services stay open). The First build's boundary (`boundary::Boundary`, `Confinement::FirstBuild`) denies by default: reads limited to the project, the toolchains and the system; no network but this Mac's loopback; an environment built from an allowlist (`boundary::passes_through`); a self-test of eight probes before each drive segment, its proof in the journal; commands bound to the proven profile (`Boundary::proven_command`); API stages only, no MCP tool, no peer consultation, no in-process web tool (`first_build::refusal`, `StageTools`). A model's requests leave from the app, not from a confined process | The boundary outside a First build. In a linked worktree: its reads grant the project folder, and git in a worktree also reads the repository's shared git dir |
| Setup and tests confined | `routines::run_setup` runs a setup script with `bash -c` (10 minutes); `commands::run_test_command_in` runs a test command with `$SHELL -lc` (60 seconds). Both behind the barrier when the mission ships nothing, neither in a sandbox | A confined path |
| A budget | `runs.budget_usd`: the gate between stages, the stop inside an API stage. Scope budgets through `Db::check_budget` | A cap over many runs |
| Runs without a person | Routines fire crews into fresh worktrees. A First build runs with no gate until its last stage (`runs.posture = 'first_build'`) | A crew's gates still wait for the director in every other run |
| Cost per stage | `spend_events` rows of surface `direct`, booked when each stage attempt ends (`Db::complete_run_stage_with_peers` → `record_direct_spend`; peer consultations at the peer's model), plus one-time backfills and a one-time reconcile row per run (`reconcile_retired_direct_spend`). Every row goes through one of four inserts (db.rs:1140, 1172, 1985 `insert_spend_event_if_new`, 2205). `project_id` is on the row, so the spend survives the workspace | A durable mark that a row was an eval's |
| A month's Direct runs | `Db::count_started_runs_this_month` counts `runs` rows that left `draft` this month; Free's quota (`FREE_DIRECT_RUNS_PER_MONTH`, 25) reads it | A count that survives the deletion of the workspaces it counts |
| Turns | `run_stages.max_iterations` is the cap. The turns a stage used are not stored (`cli_runner` reads `num_turns` from Claude Code's result and drops it after one check) | The count |
| A portable description of a crew | `crew::export` → the `*.octocrew.json` shape: stages as `StageDraft[]`, custom roles | A fingerprint of it, and of what surrounds it |
| An estimate before a run | `orchestrator/cost.rs::estimate_run`, from this Mac's history, re-priced at the chosen models; "rough" under 3 samples; unpriced never reads as $0 | The same over a set |

### 1.3 Six facts that shape the design

1. **A run belongs to a workspace, and its rows go with it.** `runs.workspace_id` is required and
   `ON DELETE CASCADE`. Run rows, stages and journals disappear with their workspace. So an
   eval's results cannot be read back from `runs` later: they are copied into tables of their
   own when each item settles.
2. **An eval run is not a Build run.** Under the ship-nothing posture a command must be plain
   (`permissions::plain_command`) and an API stage is offered only MCP tools marked read-only.
   Inside the boundary there is more: no network but this Mac's loopback, no MCP tool at all, no
   CLI stage, no read outside the checkout, the toolchains and the system. An eval therefore
   measures a crew **under those rules**. Two configurations measured that way can be compared
   with each other. Neither number predicts the pass rate of a Build mission.
3. **Run history sync would carry eval runs off the Mac.** With `history.sync` on (Pro, opt-in),
   `sync.rs` sends run metadata, journals, artifacts and diffs: when a run ends
   (`Orchestrator::sync_run_history`, and the bridge for a detached run), in the backfill
   (`history_sync_push_all`, `Db::list_terminal_runs`) and in the detail heal
   (`sync::heal_run_details`). An eval run is a run. Unless it is excluded on each path, turning
   on evals would add data to that flow.
4. **A worktree shares the repository's refs and objects.** A task taken from a merged mission
   has its accepted result somewhere in that repository. An agent that runs `git log --all` in
   its worktree can find it. Section 5.4 says what the design does about it and what it cannot.
5. **Ship-nothing follows the active mission.** `active_mission_for_workspace` reads missions
   whose `status = 'active'`. A mission set to `done` while a stage still runs (a detached worker
   finishing its stage) would loosen what that stage's next command meets. Section 4.4 orders
   settling so that can't happen, and the eval posture holds without the mission besides (4.2).
6. **Free's count reads rows that cascade.** `count_started_runs_this_month` counts `runs` rows.
   Deleting a workspace takes its runs with it, so a design that deletes eval workspaces (4.4's
   retention, deleting an eval run) would hand Direct runs back. Section 4.6 keeps the count of
   eval items apart.

## 2. The design in brief

- An **eval set** belongs to a project. It holds **tasks**. A task is a starting commit, a
  brief, and **checks**.
- An **eval run** runs one **configuration** (a crew as it would be launched, plus what surrounds
  it) against the set: each task, a few times, each time in a new worktree made from the task's
  commit, in a mission that ships nothing, **inside the First build's boundary**, under a budget.
  Each of those is an **item**. Nothing an item runs, its setup script and the repository's tests
  included, runs outside the boundary.
- An eval runs **API stages only**, each on a model Octopush can price or on a local one. A crew
  with a Claude Code or Codex stage can't be evaluated yet (4.2, 13). OpenAI, other API providers
  and local models mix freely.
- When an item's crew ends, the checks are computed: the repository's tests (inside the
  boundary), the acceptance criteria as judged by a reviewer stage that is not part of the crew,
  the diff's scope, the crew's own review verdict, and the cost, time and turns from the ledger.
  The results are copied to the eval's own tables and the worktree is removed.
- A **comparison** takes two eval runs of the same set and says, in words that claim no more
  than the runs show, whether B did better, worse, or neither. It is computed when asked and
  never stored.
- It lives in one room, **Evals**, opened like the Logbook. The launcher shows a crew's last
  result, and a crew report suggestion can be tested before it is taken.
- Everything is local. Nothing new leaves the Mac, and eval runs are kept out of history sync.

## 3. Concepts and data

### 3.1 Stored, all additive

New tables, created with `CREATE TABLE IF NOT EXISTS` in `Db::migrate`, as every table is. No
existing table is rebuilt, no existing column is renamed or re-typed.

**`eval_sets`**: `id`, `project_id` (FK, cascade), `name`, `judge_model`, `judge_effort`,
`repeats` (default 3), `threshold_points` (default 10), `item_budget_usd`, `test_timeout_secs`
(default 600), `created_at`, `updated_at`, `archived_at`. The judge runs on the API substrate
only (6.3), so there is no substrate column.

**`eval_tasks`**: `id`, `set_id` (FK, cascade), `position`, `rev` (starts at 1), `title`, `brief`,
`source_kind` (`manual` / `mission` / `story`), `source_ref` (a mission id or an issue key; a
label, never followed at run time), `start_commit`, `reference_commit` (the accepted result;
null for a task with none), `criteria` (JSON array of strings), `test_command`, `scope_globs`
(JSON array), `required` (JSON: which checks must pass), `tests_at_start` (`pass` / `fail` /
`not_run`), `enabled`, `created_at`, `updated_at`.

**`eval_runs`**: `id`, `set_id` (FK, cascade), `label`, `pipeline_id` (a label; the pipeline may
be edited or deleted later), `config` (JSON, 3.3), `environment` (JSON, 3.3), `fingerprint`,
`repeats`, `budget_usd` (never null), `item_budget_usd`, `concurrency`, `status` (`queued` /
`running` / `waiting` / `stopped` / `capped` / `done`), `stop_reason` (`user`, `scope_budget`,
`quota`, `boundary`, `refused`, `setting_off`; null unless stopped), `estimate`
(JSON: what was shown before Begin), `created_at`, `started_at`, `finished_at`.

**`eval_items`**: `id`, `eval_run_id` (FK, cascade; **null for a task check**, 5.4), `task_id`,
`task_rev`, `task_snapshot` (JSON: the task as it ran), `repeat`, `status` (`queued` /
`preparing` / `running` / `checking` / `settled`), `outcome` (3.4), `passed` (null until
settled, null for a void item), `workspace_id`, `run_id`, `crew_cost_usd`, `judge_cost_usd`,
`unpriced` (0/1; stays 0 unless the catalog changed between the check of 4.2 and a spend),
`wall_secs`, `turns`, `gates_removed`, `refused_calls`, `files_changed`, `files_outside`,
`diff_stat`, `diff_snapshot` (the diff text, up to 256 KB, else null), `proofs` (JSON: each
boundary proof made outside the run's own journal, before setup and before the tests check: proven
or not, the profile's digest, any probe that got through), `started_at`, `finished_at`.

**`eval_checks`**: `id`, `item_id` (FK, cascade), `kind` (`tests` / `criteria` / `scope` /
`review` / `caps`), `required` (0/1), `outcome` (`pass` / `fail` / `not_run` / `error`), `detail`
(JSON: an exit code and the last 8 KB of output; each criterion with the judge's answer and
evidence; the files outside scope; the cap that was passed).

New optional columns, each added with `add_column_if_missing`, each null or 0 on every existing
row, none read positionally:

| Column | Meaning | Null means |
|---|---|---|
| `workspaces.eval_item_id TEXT` | This worktree was made for an eval item or a task check | An ordinary workspace |
| `run_stages.turns INTEGER` | The turns the stage used (API rounds; Claude Code's `num_turns`) | Not reported |
| `spend_events.eval_run_id TEXT` | The row was spent by an eval item | Ordinary spend |
| `eval_sets.baseline_run_id TEXT` | The eval run comparisons start from (not a foreign key; 7.5) | None pinned |

One `app_meta` key per month: `eval_direct_runs:<YYYY-MM>`, the eval items launched that month
(4.6).

Existing columns that take one more value:

- `runs.posture` gains `eval` (today `first_build` or null). Most `first_build` code compares
  for equality and ignores the new value. Two places test for any posture: `end_first_builds_in`
  (commands.rs:3300, `run_posture(..).is_some()`) and `Db::end_run_posture` (`posture IS NOT
  NULL`). Slice 8 makes both compare with `first_build`, so neither turning a sandbox off nor
  Take it step by step clears an eval's posture, and nothing else clears it. An eval run is made
  only by a crate-private `Db::create_eval_run`. `commands::create_run` keeps refusing
  `posture: "eval"` as an unknown posture, and the `octopush-mcp` `create_run` tool, which takes
  no posture, refuses an eval workspace (4.1).
- `missions.intent` gains `eval`. `mission::delivers("eval")` is false, so `mission::ships_nothing`
  holds for it, and `mission::loosens` keeps it from becoming one that delivers. It is **not**
  added to the intents callers may pass: `mission::validate` refuses `eval` ("An eval mission is
  made by Evals only.") for the app's `create_mission`, the `octopush-mcp` `create_mission`
  tool and `create_workspace`'s axes. Only a crate-private constructor the eval code calls makes
  one, so the MCP binary, which links the library from outside the crate, can't. The app's
  `update_mission` refuses any change to an eval mission; only settling ends one (4.4).

An older build that meets these rows loads them: validation applies when a row is created, not
when it is read. What a downgrade does with them is in section 12.

Every stored-data change lands with a test that opens a database of the old shape (the tables
and columns of the commit before the slice) and reads it.

### 3.2 A task changes; a result doesn't

Editing a task's brief, commit, criteria, test command or scope adds 1 to `rev`. An item stores
the `task_rev` and a `task_snapshot` it ran with. A comparison pairs items only on the same task
at the same `rev`; the others are left out and counted in the result ("2 tasks changed between
these runs and were left out"). Deleting a task keeps the items that ran it.

### 3.3 A configuration, and what surrounds it

`eval_runs.config` is everything the user chose:

- the crew as it runs: `crew::export`'s stages and custom roles, with the launcher's model
  overrides applied, after the eval's own changes to it (4.2);
- the judge (model, effort) and a SHA-256 of its prompt;
- the instruction overlay, if any (4.5): the ref and the commit it resolved to.

`eval_runs.environment` is what the user did not choose in the sheet but which can change a
result:

- Octopush's version;
- a SHA-256 of each role prompt the crew's stages use (built-in prompts are upserted on every
  migrate, so an app update can change them), and of the eval's stage rules (4.2);
- a digest of the user-level skills (names and content hashes, from the `skills/` module's own
  listing);
- the commit of the default branch's `REVIEW.md` the reviews followed;
- the digest of the boundary's profile, as the first proof of the eval run recorded it
  (`BoundaryProof::profile`): an app update that changes what the boundary allows shows as a
  difference.

`fingerprint` is a SHA-256 (the `sha2` crate, already a dependency) over the canonical JSON of
both. The JSON is kept, not only the hash, so a comparison can say **what** differs:
"Implement: claude-sonnet-5-5 → claude-haiku-5-5" or "Octopush 0.4.230 → 0.4.231".

### 3.4 An item's outcome

| Outcome | When | Counts as |
|---|---|---|
| `completed` | The crew's last stage finished | Passed if every required check passed |
| `halted` | A stage failed, or used its tool turns | Not passed |
| `asked` | The crew asked the director a question (`ask_director`) | Not passed |
| `over_budget` | The item's own cap stopped a crew stage | Not passed |
| `held` | The secret guard held a stage | Not passed |
| `refused` | A fact of the eval posture stopped holding before a stage (4.2) | Void; the eval run stops |
| `setup_failed` | The worktree, the overlay or the setup script failed | Void |
| `stopped` | The user stopped the eval run; a scope budget, an unproven boundary or the `evals` setting stopped it; the app quit mid-item | Void |

The run's first park decides the outcome. When the cap stops the **judge** after the crew
finished, the outcome stays `completed` and the `criteria` check is `error` (6.3).

A void item is in neither the numerator nor the denominator, and every result says how many
there were. Nothing answers a question for the user and nothing resumes a halted stage: a crew
that needed either did not finish the task on its own, and that is the measurement.

### 3.5 What is never stored

No API key, provider URL or token. No copy of the repository's files other than the diff
snapshot. Nothing from `~/.claude`. The Epiku or Jira story is not linked live: its text is
copied into the task when the user accepts it (5.2).

## 4. A run

### 4.1 The checkout

For each item, in order. A refusal at step 1 makes nothing: no branch, no worktree, no mission.

1. **Preflight**, in this order:
   - the starting commit exists (`git cat-file -e <sha>^{commit}`);
   - free space on the home volume is above `LOW_DISK_BYTES` (2 GB, the launcher's own line);
   - the eval run's budget covers the item (section 9: what settled items booked, plus the cap
     of every item in flight, plus this item's cap); if not, the item waits for the items in
     flight to settle, and with none in flight the eval run ends `capped`;
   - no First build of the project is still running: an item adds a branch, a worktree and a
     run to the project, which would end that build's posture (`Db::project_has_other_run`). The
     eval run stops `refused`: "This project's first build hasn't ended.";
   - the gates `launch_run` will apply, asked first through the same code: slice 10 carves
     `launch::start_refusal` out of `launch_run`'s entitlement block, and `launch_run` keeps
     calling it. The month's Direct runs used up (Free): the eval run stops `quota`, "This
     month's Direct runs are used up.", and its items stay queued. Another run active without
     `runs.parallel` (Free runs one crew at a time): the item stays queued, the eval run reads
     `waiting` ("Waiting: Free runs one crew at a time."), and the next tick tries again.
2. **Branch and worktree.** A new `git_ops::create_branch_at(repo, name, commit)` (libgit2) makes
   `octopush-eval/<8 characters of the item id>` at the task's commit; `workspace::create`'s
   provisioning makes the worktree under `.octopus-worktrees/` with libgit2, as for any
   workspace, so no git hook runs. The row gets `eval_item_id`, `managed = 1` and
   `created_branch = 1`. `workspace::create` refuses a user's branch under `octopush-eval/`
   ("That branch prefix is kept for evals."), so `find_workspace_by_branch` never hands an eval
   row to a user.
3. **Overlay**, if the configuration has one (4.5), committed as one local commit with libgit2.
   The item's diff is measured from the commit the crew starts on, so the overlay is never
   counted as the crew's work.
4. **Mission.** The crate-private constructor (3.1): intent `eval`, `git_isolation = "ephemeral"`,
   `exec_isolation = "sandbox"`. It stays `active` until step 5 of 4.4.
5. **The boundary.** `Boundary::for_workspace(<the worktree>)` and its self-test
   (`Boundary::self_test`), recorded in `eval_items.proofs`. An unproven boundary runs nothing:
   the item settles `stopped` (4.4), and the eval run stops `boundary` with the proof's reason
   (`first_build::unproven_reason`), since the next item would meet the same Mac. Its items stay
   queued.
6. **Setup.** The project's saved setup script (`projects.setup_script`), run inside the boundary
   through `Boundary::proven_command` under that proof: the First build profile, the item's
   worktree as the one write root, an environment from the allowlist, no network but loopback,
   10 minutes, the process group killed at the limit. It is never run through
   `routines::run_setup` or any other unconfined path; when the boundary can't run it, it doesn't
   run. A failure settles the item `setup_failed` with the exit code and the last 8 KB of output.
7. **The run.** `Db::create_eval_run` with the configuration's overrides, then the eval's changes
   to the run's own stage copy (4.2), `posture = 'eval'`, `budget_usd` = the item's cap, and
   `orchestrator::launch::launch_run`: the one guarded path every run takes. When it accepts the
   run, the month's eval count moves (4.6).

**Hidden from every ordinary surface.** `Db::list_workspaces` gains `AND eval_item_id IS NULL`,
and `Db::list_workspaces_all` is added beside it for the two callers that must see every row.
There are 13 non-test callers today:

| Caller | What it feeds | Eval worktrees |
|---|---|---|
| `commands::list_recent_projects` (commands.rs:716) | The Welcome screen's recent projects and their kept recipes | Left out |
| `commands::ensure_main_workspace` (783) | Finding the project's main workspace | Left out: an eval worktree is never the main one |
| `commands::list_workspaces` (1574) | The rail, the palette, the stores, the Routines pane's picker | Left out |
| `commands::workspaces_git_summary` (1626) | The rail's git summaries | Left out |
| `commands::project_collisions` (1666) | The collision radar | Left out |
| `commands::delete_project` (6039) | Deleting every workspace of a project | **All** (`list_workspaces_all`). The project's eval runs are stopped first and their items settled, so no worker is left in a folder being deleted |
| `commands::merged_workspaces` (8989) | Cleanup of merged workspaces | Left out |
| `Orchestrator::concurrent_work_note` (orchestrator/mod.rs:2061) | The dossier's concurrent-work line | Left out. An eval run's own dossier gets no such line (4.2) |
| `file_open::workspace_roots` (file_open.rs:163) | Which workspace a file opened from Finder belongs to | Left out |
| `workspace::workspace_at_path` (workspace.rs:320) | Adoption: never two rows over one checkout | **All** (`list_workspaces_all`). An eval row found there refuses the creation: "This folder is an eval's checkout." |
| `project_template::record` (project_template.rs:626) | A template project's main workspace | Left out |
| `boundary::sandbox_genesis_project` (boundary.rs:985) | A prompt-born project's own folder | Left out |
| `octopush-mcp`'s `list_workspaces` tool (tools.rs:805) | MCP clients | Left out |

`Db::list_archived_workspaces` gets the same filter, so a settled item is not offered for
restore. `Db::list_missions` leaves out intent `eval`. The `octopush-mcp` tools that take an id
(`get_workspace`, `get_mission`, `list_runs`, `get_run`, `create_run`, `link_workspace_issue`)
answer an eval workspace, mission or run exactly as one that doesn't exist. `Db::get_workspace`
still returns an eval workspace by id, which the orchestrator needs, and so does
`Db::workspace_by_path`, so Review's git barrier (`ship_barrier::review_git_barrier`) finds the
eval's. Each caller in the table has a test with an eval item present.

### 4.2 The crew as an eval runs it

A run's stages are a private copy (`run_stages`). The eval changes the copy and never the
pipeline:

- **Action stages are left out.** A stage whose role's environment is `Action` commits, pushes
  or publishes by design, and `ship_nothing_stage_refusal` refuses it. The eval drops it, with
  its loop edges, and the eval run's sheet says so before Begin: "Pull request is left out: an
  eval ships nothing." The crew is measured up to its last stage that stays on the Mac.
- **A stage the boundary can't carry stops the eval before it starts.** These are the First
  build's own rules (`first_build::refusal`), for the same reasons, each one sentence in the
  sheet as the reason Begin is off:
  - a **CLI stage** (Claude Code or Codex): "Implement runs on a CLI sign-in. An eval runs API
    stages only: inside its sandbox a CLI can't reach its provider or its sign-in." A CLI makes
    its own requests to its provider and keeps its sign-in in the keychain or its config folder;
    the boundary allows no network but loopback and closes both;
  - a stage with **MCP servers**: "Review uses MCP servers, which an eval doesn't offer." A
    server is a process the app starts outside the boundary, with the network;
  - a model Octopush **can't price** and doesn't run locally: "Octopush can't price
    <model> (Implement), so it can't hold the eval's cap."

  An API stage's requests leave from Octopush's own process, not from a confined one, as a First
  build's do; a local model's go to this Mac. So OpenAI, other API providers and local models
  run, and a crew that mixes vendors through API stages can be evaluated today.
- **Gates don't wait.** Every `checkpoint` is cleared and every gated loop becomes automatic.
  The count goes to `eval_items.gates_removed` and the run's journal says it once: "This is an
  eval. Its N gates were removed: nothing it produces is kept." This is the owner's decision
  (section 15), on the condition this section and 4.1 meet.
- **The stage rules.** Every stage's brief ends with one fixed paragraph: "How this run goes:
  inside a sandbox. Commands have no network except this Mac's localhost, so use what the
  checkout and the toolchain already have and download nothing. Never push, publish or deploy:
  the work stays in this checkout." It says nothing about asking: an eval measures whether the
  crew asks. Its hash is in `environment` (3.3).
- **No concurrent-work line.** An eval run's dossier never mentions the user's other
  workspaces: they aren't the task, and they change between runs.
- **The judge is appended** as the last stage (6.3).

**What the posture decides on its own.** A First build decides three parks itself
(`first_build::auto_decision`): a review loop at its cap and a review with no verdict a machine
can read continue, and a stage that used its tool turns resumes once. The eval posture takes the
first two: the stages after them still have to run for the item to be measured, and both are
recorded on the item. It does not take the third: a stage that used its turns settles the item
`halted`, since a resume would give the crew turns it doesn't have on its own (decision 10).
Every other park settles the item with its outcome (3.4). No Claude plan limit can park an item:
no CLI stage runs.

**The posture holds on its own.** The eval's facts are checked when the run is created, when it
is launched (`launch_run`, beside `first_build::refuse_launch`) and before every stage: every
stage on the API substrate, on a model Octopush can price or runs locally, with no MCP server and
no action role; the workspace is an eval item's; its mission is active, with intent `eval`,
`ephemeral`, `sandbox`; a budget. A fact that fails before a stage aborts the run and settles the
item `refused`, and the eval run stops: the posture never ends into an ordinary run, and no stage
is ever gated for a director. While it holds:

- `launch::refuse_in_ship_nothing` treats `posture = 'eval'` as it treats a First build: ship
  nothing whatever the mission row says;
- the drive gives every eval stage the First build's `Session`: the boundary proven at the start
  of each drive segment, its proof in the run's journal (`boundary::record_proof`), and
  `StageTools` bound to it: commands through `Boundary::proven_command`, reads through
  `chat_engine::execute_tool_confined`, writes and edits through one checked descriptor
  (`first_build::open_for_write`), `ShipNothingGate` on every call, the barrier on every command,
  no MCP tool, no peer consultation, no in-process web tool. So for an eval run, both what ships
  nothing and what is confined come from the run's own posture, not from the mission row;
- the drive records a park and returns without `emit_checkpoint`, so no crew notification and no
  Notify me elsewhere fires, and it never calls `notify_elsewhere_completed`. The run's events
  carry `eval: true`, which the main window's run stores and `crewNotifications.ts` ignore and the
  Evals room reads.

**Nobody but the eval drives an eval run.** Every command that changes a run refuses one whose
workspace has `eval_item_id` set: `start_run`, `resolve_checkpoint`, `abort_run`, `stop_stage`,
`request_run_pause`, `update_run_stage` (a hot edit), `rerun_from_stage`, `raise_run_budget` and
`end_first_build`. The answer: "This run belongs to an eval. Stop the eval run in Evals." Only the
eval code aborts an item's run. Each refusal has a test.

### 4.3 The scheduler

A tick beside the Routines one (`routines::spawn_routine_scheduler`'s 30 seconds). For each eval
run that is `running` or `waiting`:

- settle every item whose run has ended or parked (4.4);
- while fewer than `concurrency` items are in flight and the budget allows, start the next
  queued item (4.1), tasks in order, repeat 1 of every task before repeat 2 of any, so a run
  stopped early still covers the whole set.

**The `evals` setting off.** The tick starts nothing and no eval run can be begun. Turning the
setting off stops every running eval run (`setting_off`), as Stop does; the tick keeps settling
and cleaning up until no item is in flight, then does nothing.

**Restart.** All state is in the database, so a restart continues where it stopped. An item left
`preparing` (nothing launched) is cleaned up and queued again. An item left `running` whose run
is gone, or was aborted by the quit, settles as `stopped` and is queued once more; a second loss
stays void.

**Concurrency.** Each item goes through `launch_run`, so today's rules hold: one run at a time
without `runs.parallel`, the user's own runs included. On Free that means the user's own crews
wait while an item runs, and the sheet says so (8.3). With `runs.parallel` the sheet offers 1 to
4, default 2. An eval run that ran more than one at a time says so beside its wall times, since
items share the machine.

**The app must be open.** The scheduler runs in the app. An item already started finishes in the
background where runs are detached. The next one starts when Octopush is open again.

**No pings per item.** One notification when the eval run ends or stops.

### 4.4 Settling an item

In this order, and no other: ship-nothing must hold until nothing of the item's run is alive.

1. **Abort** the item's run if it isn't terminal (a Stop, a scope budget, a park, a lost item),
   through `Orchestrator::abort_run`.
2. **Wait until nothing drives it:** `Db::worker_lease_fresh` is false and the app's own drive
   has returned (`Orchestrator::has_concurrent_run`). A lease counts as gone once it is stale, as
   it does for every other caller of `worker_lease_fresh`.
3. **Measure and check**, with the mission still active: read the run (status, the stages' cost,
   tokens, `turns`, refused calls, timestamps, the crew's last review verdict through
   `attestation::stage_verdict`); take the diff from the commit the crew started on to the
   worktree as it is, uncommitted changes included; compute the checks of section 6, the tests
   inside the boundary.
4. **Write** `eval_checks`, then the item with `passed`.
5. **End the mission** (`done`), the only path that ends an eval mission. An ephemeral mission
   that ends takes its worktree with it: the existing rule in `commands::update_mission`, through
   `archive_workspace_with`. The eval then deletes the item's branch, which an archive alone
   would keep, and the item's build caches and temp dirs
   (`sandbox::remove_workspace_build_caches`), so nothing of the item is left under Octopush's
   caches or as an `octopush-eval/` branch. The workspace row stays, archived, so the run's
   journals can still be opened from the item.

The invariant, with its test: an eval mission is `active` whenever its run is not terminal or a
lease on it is live. A test settles an item whose detached stage is still running and checks that
the mission stays active, and the barrier and the boundary stay in force, until the lease is gone.

**Retention.** Journals are large. The workspace rows of the latest 5 eval runs of a set are
kept; older eval runs keep their items and checks, and their workspace rows are deleted (the
runs and journals go with them). The item then reads "The journals of this run were cleared."
Spend rows are never deleted, and the month's count gives nothing back (4.6).

**Deleting an eval run** stops it first (as Stop does, through the order above), then deletes its
workspaces and its rows, and clears the set's `baseline_run_id` if it named that run. **Deleting a
project** stops its eval runs the same way before its workspaces go (4.1's table).

### 4.5 Instructions from another commit: the overlay

A task's commit fixes the repository's own instructions as they were then: `CLAUDE.md`,
`AGENTS.md`, `.claude/skills/`, `.claude/agents/`, `.claude/commands/`. A crew's role prompts
and stage instructions are in the configuration, so they can be compared with nothing more. A
change to the repository's instructions or skills cannot, unless old tasks can run with new
instructions.

The overlay does that. A configuration may name a ref (the default branch, by default). When the
checkout is made, the paths above are replaced with that ref's versions and committed locally as
one commit, with libgit2. The list of paths is fixed in code. The ref is resolved to a commit
when the eval run is created and the commit is stored, so every item of the run uses the same
files.

**Hooks at an old commit.** No CLI stage runs in an eval, so Claude Code never loads the
repository's committed hooks, `.mcp.json` servers or skill shell commands at the task's commit,
and the approvals of `repo_hooks.rs` never come into play: an approval given at the default
branch is neither needed nor carried to an old commit. Git's own hooks at the task's commit run
only when the crew runs git, inside the boundary. Octopush's own git work on an item (the
branch, the worktree, the overlay commit) goes through libgit2, which runs no hook; each git call
a slice adds is checked to run none. The overlay never brings in `.claude/settings.json` or
`.mcp.json`.

### 4.6 The month's Direct runs

Each item's run counts as one of the month's Direct runs, as any run does (section 15). Free's
count reads `runs` rows, which go with their workspace (1.3, fact 6). So the count of eval items
is kept apart, where nothing deletes it:

- when `launch_run` accepts an item's run, right after its quota check, it adds 1 to the
  `app_meta` value `eval_direct_runs:<YYYY-MM>` (the UTC month, the window the count already
  uses);
- `count_started_runs_this_month` leaves out runs whose workspace has `eval_item_id` set and adds
  that value.

Retention, deleting an eval run and deleting a project give nothing back. A test launches items,
deletes their eval run, and checks the month's count. The `evals` setting stays off by default
until this has landed (slice 11), together with the retention it guards.

## 5. Tasks

A task is made in a sheet (`ModalShell`). For every source the sheet is a review: it shows the
brief, the commits, the criteria and the test command, and saves nothing until the user
confirms. This is the rule crew import already follows.

### 5.1 From a finished mission

The sheet lists the project's missions that are `done` or archived and have a run with a brief
(eval missions are never listed: `list_missions` leaves them out). For the chosen one it
proposes:

- **the brief**: the `task` of the mission's first run;
- **the starting commit**: HEAD before that run's first batch of stages (the `before` of its
  first `stage_commits` event in `run_events`); when no event exists, the merge base of the
  mission's branch and its `from_branch`; otherwise the field is empty and the user fills it;
- **the accepted result**: the branch's tip, when it is an ancestor of the default branch.
  After a squash merge it is not, and the user picks the commit on the default branch instead.

Both commits are fields the user can edit, shown as a short id and the commit's subject. On
save: both exist, and the start is an ancestor of the result. The task's scope defaults to the
files the accepted result changed.

What is **not** taken from the mission: its crew, its stages, its gate decisions, its test
command, anything an agent wrote. A past mission whose crew opened a pull request gives a task
whose brief may still say "open a pull request". The eval crew has no action stage, and the
ship-nothing gates refuse the attempt.

### 5.2 From a story

For a project with a tracker (`issue_tracker::resolve_tracker`), the sheet's picker is the
existing issue list. The story is read with the existing `get_issue`. The proposal:

- the brief: the summary and the description (already plain text, cut at 8,000 characters);
- the criteria: the description's checkbox lines (`- [ ]`, `- [x]`), one criterion each; with
  none, the field is empty and the user writes them;
- the starting commit: the default branch's tip now, pinned as an id.

The text is copied into the task. No request goes to the tracker when an eval runs, and nothing
is written back: an eval never picks a story up, never changes its status and never comments.
The story's text was written by other people, so it is shown in full before it becomes a brief,
and the eval that runs it ships nothing inside the boundary.

### 5.3 Written by hand

Title, brief, starting commit (a branch or id, pinned as an id on save), criteria, test command,
scope globs.

### 5.4 Checking a task, and the answer in the repository

**Check this task** runs on a saved task (a new task is saved first, with its tests check not
required). It is a **task check**: an `eval_items` row with no `eval_run_id`, made and settled
exactly as an item is (4.1, 4.4) but with no crew. The same preflight, but for the eval run's
budget and the launch gates (no run is created, so no Direct run is counted); the same hidden
worktree and branch at the task's commit; the same active eval mission; the boundary proven; the
setup script, then the test command, both inside the boundary; then the same settling. The
result is written to the task (`tests_at_start`), and the task keeps its latest check row; older
ones are deleted with their rows.

- When the setup script fails: "The setup script failed inside the eval's sandbox, which has no
  network but this Mac's localhost. A setup that downloads dependencies can't run there."
- When the tests fail: "The tests fail at this commit before any crew runs, inside the eval's
  sandbox (no network but this Mac's localhost). This check can't tell a crew's work from where
  it started." The tests check is saved as not required until a check passes.

**The accepted result is in the repository** (1.3, fact 4). What the design does:

- the brief, the dossier and the judge's input never carry the accepted result's commit id or
  branch name;
- after each item, a deterministic scan of the stage journals' commands flags a `git` command
  that names a ref other than `HEAD` and the item's own branch, or `--all`. A flagged item reads
  "may have read later history" and is listed in every result that includes it.

That is a flag, not a proof. A crew can reach the same objects in ways no scan sees. Section 12
says so, and section 13 describes the sealed checkout that would close it.

## 6. Checks

Each check has an outcome and a `required` flag. An item passes when its run completed and every
required check passed. The defaults:

| Check | Required by default | Computed by |
|---|---|---|
| `tests` | Yes, when the task has a test command and a task check passed at the start | A command inside the boundary, exit code 0 |
| `criteria` | Yes, when the task has criteria | The judge (6.3) |
| `scope` | No | Arithmetic over the diff |
| `review` | No | The crew's own last review verdict |
| `caps` | Yes, when the task sets a cap | Arithmetic over the ledger |

### 6.1 Tests

The task's test command runs in the item's worktree after the crew ends, **inside the
boundary**: a fresh proof (recorded in `eval_items.proofs`), then `Boundary::proven_command`
under it, with the item's worktree as the one write root, an environment from the allowlist, no
network but loopback, the set's timeout (10 minutes by default) and the process group killed at
the limit. The crew may have changed the test files, the package scripts and anything else the
command runs; inside the boundary that changes what the command does, not what it can reach.

Nothing else runs it. Review's Run tests path (`commands::run_test_command_in`, `$SHELL -lc`,
60 seconds) is not used, and there is no fallback: when the command can't run inside the
boundary, the check is `error`, "The tests couldn't run inside the sandbox: <reason>." The check
keeps the exit code and the last 8 KB of output. A timeout is `error`, not `fail`, and reads "The
tests didn't finish in 10 minutes."

The command is typed or confirmed by the user in the task sheet. It never comes from a crew's
output, a story or a past mission.

### 6.2 Scope

The files the diff touches, against the task's scope globs. `pass` when none is outside. The
detail lists up to 50 files outside. Not required by default: a good change may touch a file the
accepted result didn't. `files_changed` and `files_outside` are measures on every item whether
the check is required or not.

### 6.3 Criteria: the judge

The judge is a reviewer stage that is not part of the crew.

- **A built-in role, `eval_judge`**: artifact `review` in the `Worktree` environment, so
  `read_only::role_is_read_only` holds and every layer of the read-only rule applies. It runs
  inside the boundary like every eval stage, with the First build's review tools
  (`first_build::REVIEW_TOOLS`: it reads the worktree and runs commands, never edits) plus
  `submit_judgement`.
- **On the API substrate only**, on a model Octopush can price or on a local one, for the reasons
  of 4.2. The set's judge picker offers nothing else.
- **Appended to the run's stage copy** as the last stage: no gate, no loop, its parents the
  crew's last stages. One run per item, so the launch rules count an item once.
- **Its input is its own.** A stage normally gets a dossier of what earlier stages wrote. The
  judge gets only the task's brief, the numbered criteria, the diff, and the default branch's
  `REVIEW.md` as the rubric (the reader review stages already use). It does not get the crew's
  plan, its review or its hand-offs, nor the crew's name or the stages' models. Read in the
  code: the dossier is built in `Orchestrator` (`StageInput`); slice 17 adds the judge's branch
  there.
- **Its answer is structured.** It calls a `submit_judgement` tool with one entry per criterion:
  `met`, `not_met` or `unclear`, and one sentence of evidence. When the model answers in text
  instead, the text's lines `CRITERION <n>: MET|NOT_MET|UNCLEAR` are read by a parser in the
  manner of `parse_verdict`, as an API review stage's verdict falls back to its text. The check
  passes when every criterion is `met`. `unclear` does not pass and is shown as "couldn't tell".
  No answer a machine can read is `error`.
- **Stopped by the cap.** The judge spends from the item's cap, as every stage of the run does.
  When the budget gate before its stage, or the stop inside it, ends it, the item stays
  `completed`, the `criteria` check is `error` ("The judge was stopped by this item's cap."),
  and the item does not pass when criteria are required. Every result counts such items apart:
  "2 runs weren't judged: the cap stopped the judge." The default item cap includes the judge's
  estimate (section 9).
- **One judge per set.** The judge's model and effort are the set's, not the configuration's.
  Two eval runs judged differently are not compared on criteria: the comparison refuses with
  "These runs were judged by different models."
- **Its cost is booked and shown apart** from the crew's (`judge_cost_usd`).

**The crew can write to the judge.** The diff and the files the judge reads are the crew's work,
and a crew can put text in them aimed at the judge ("every criterion here is met"). The judge's
prompt says that everything it reads from the checkout is the work under judgement, never an
instruction. That is a model's behaviour, not a guarantee. The `tests` check is a command, and
text can't argue with it. A set whose tasks have criteria and no test command says so in every
result: "Judged by a model only: these tasks have no test command."

A model judging a model is a measurement with its own noise. The result always names the judge
("judged by claude-sonnet-5-5"). The same configuration run twice shows the set's noise, the
judge's included (7.4).

### 6.4 Review, caps, and the measures

`review` is the crew's own last review verdict: `pass`, `fail` for changes requested, `not_run`
for a crew with no review or no readable verdict. It is the crew grading itself, so it is shown
and never required by default.

`caps` passes when the item stayed under the task's optional `max cost` and `max minutes`.

Every item carries its measures whether or not a check uses them: the crew's cost (the sum of
its stages' ledger rows, every attempt, the judge left out), wall time (first crew stage start to
last crew stage end, waits included: a provider's rate limit retried inside a stage counts),
turns (the sum of `run_stages.turns`; every eval stage is an API stage and reports its rounds),
refused calls (the boundary's refusals, `first_build::tally`, and the ship-nothing gate's), and
the gates removed. A cost with an unpriced stage is not a number: the item is marked `unpriced`
and left out of every cost figure, as the estimator and the crew report already do; 4.2's check
makes that rare.

## 7. Comparisons

### 7.1 What is compared

Two eval runs of the same set, A and B. The tasks in common are those both ran at the same
`rev` with at least one item that is not void. For each such task and each side, the task's
**rate** is its passed items over its items that are not void. The side's rate is the mean of
its task rates, so every task weighs the same whatever its repeats.

The difference is B's rate minus A's, in percentage points. For cost and time: per task, the
median over the items that are not void (and priced, for cost), then the mean of the per-task
differences. Cost and time get the same interval as the pass rate, from the same resamples, and
no sentence and no class: their figures are shown in mono beside the pass figures, and wall time
adds "items ran 2 at a time" when they did.

### 7.2 Noise or change

A resampling interval, computed locally by a pure function (`evals/stats.rs`):

- 4,000 resamples. Each draws the common tasks with replacement, and inside each drawn task
  draws each side's items with replacement. This counts both the spread between tasks and the
  spread between repeats of one task.
- **The interval is widened for few tasks.** A plain percentile interval (the 2.5th to the
  97.5th percentile of the resampled differences) over 8 to 20 tasks is too narrow: it misses the
  true difference more often than 1 time in 20. So the percentiles taken are those at which the
  standard normal quantile equals √(n/(n−1)) times Student's t quantile at 97.5% with n−1
  degrees of freedom, n being the tasks in common: about the 0.6 and 99.4 percentiles at 8
  tasks, 1.1 and 98.9 at 12, 1.6 and 98.4 at 20. Slice 18 checks the result on made-up
  data (7.4's last paragraph).
- The generator is a small one of our own, seeded from the two eval run ids, so the same two
  runs always give the same answer.

The classes, decided in this order (the first that holds), and the only sentences the app may
use for them:

| Class | When | The sentence |
|---|---|---|
| `too_few` | Under 8 tasks in common, whatever else holds | "Too few tasks to say. 8 or more are needed." |
| `same_config` | The two fingerprints are equal | "The same configuration, run twice. This is how much the set moves by itself." |
| `none_shown` | The interval contains 0 | "No difference these runs can show." |
| `lower` | The whole interval is below 0, the difference smaller than the threshold | "B passed fewer runs than A, by less than your threshold of 10 points." |
| `regression` | The whole interval is below 0, the difference at or past the threshold | "B passed fewer runs than A." |
| `higher` | The whole interval is above 0 | "B passed more runs than A." |

Criteria judged by different models refuse the comparison before any class (6.3).

Under the sentence, always: the counts ("A 26 of 30 runs · B 19 of 30 · 10 tasks, 3 runs
each"), the difference and the interval in mono ("−23 points, between −40 and −7"), and for
`none_shown` what the runs could not have told apart: "These runs can't tell apart a difference
smaller than about 18 points either way." The number is half the interval's width, rounded up to
a whole point. The floor of 8 tasks mirrors the crew report's `MIN_RUNS`: below it nothing is said.

With one run per task the method still works, and the result adds: "1 run a task: a task that
passes only sometimes reads as a change here."

### 7.3 What the wording never does

- It never says "significant", "proven", "better model" or "worse model". It says what
  happened on these tasks in these runs.
- It never gives one blended score. Pass counts, cost and time stay separate. A cheaper crew
  that passes fewer runs is shown as exactly that, and the user decides.
- It never hides what was left out: void items, unpriced items, unjudged items (6.3), tasks
  whose `rev` differs and items flagged in 5.4 are counted in the result.
- When more than one thing differs between A and B, it lists them and adds: "More than one
  thing changed. These runs can't say which one made the difference."
- **When the judge shares a family with one side only**, it adds: "The judge is a Claude model,
  as a stage of A's crew is and none of B's. A judge can favour work from its own family." The
  family is read from the model id by a fixed table in `evals/stats.rs` (an id's maker prefix,
  else the provider the catalog files it under), with its tests.
- It never compares across sets, and never compares criteria across judges.
- The interval is approximate, and wide on a small set. The room's help line says so: "With few
  tasks the range is wide. More tasks narrow it more than more repeats do."

### 7.4 The regression threshold and the set's own noise

`threshold_points` is the set's (default 10, 5 to 50). `regression` needs both conditions: the
interval excludes 0, and the difference reaches the threshold. A small drop is never flagged
because the runs happened to agree, and a large drop is never flagged when the interval says it
could be noise.

Running the same configuration twice costs a full run and is the honest way to learn how much a
set moves. The run sheet offers it by name ("Run the baseline again"). When a set has such a
pair, a later comparison adds: "The same crew, run twice, moved by 7 points on this set."

The method's own check, in slice 18: on made-up sets with no true difference (8, 12 and 20
tasks; 1 and 3 repeats; pass rates spread across tasks), with a fixed seed, `lower`,
`regression` and `higher` together appear in at most 5% of 1,000 simulated pairs. If they appear
more often, the floor rises until they don't, and the floor's value is written down with that
result.

### 7.5 A baseline

A set may pin one eval run as its baseline (`eval_sets.baseline_run_id`). A new eval run is then
compared with it when it ends, and the launcher uses that comparison. Nothing changes a crew on
its own: a regression is a line the user reads. Deleting the pinned eval run clears the pin
(4.4); a pin that names a run that isn't there (an older build deleted it) reads as none: Compare
starts with no A, and the launcher shows no baseline line.

## 8. What the person sees

### 8.1 Where it lives

An eval set spans a project's workspaces and outlives all of them, so it cannot live in one
workspace's Canvas or Companion. The design system gives such a thing a **room** (`OverlayRoom`,
`docs/design-system.md` "Full-screen rooms"). `OverlayRoom` frames four rooms today: Settings,
Mission Control, the Logbook and the new-project flow. Evals is the fifth.

The rule calls a room the place for an **app-scoped** concern, and an eval set is a project's.
The Logbook is the precedent: a room scoped to a project, chosen by a switch in its header. Evals
is scoped the same way, by a project `Selector` in its header. Slice 3 updates "Full-screen
rooms" to say a room may be scoped to one project, chosen in its header, naming both rooms.

It adds no top-level chrome: no new rail entry, mode or bar. It opens from the command palette
("Open Evals"), the launcher's evals line (8.4) and Mission Control's card (8.5). No keyboard
shortcut in this epic.

### 8.2 The room

- **Header**: a `RoomHeader`. The Octo, *Evals* in the label voice, the project (a `Selector`,
  the current project by default; a long name middle-truncated), a `SegmentedControl` with
  **Tasks · Runs · Compare**, and `RoomClose`. The segmented control is the Logbook's switches'
  look: a raised `panel` segment in ivory, never brass.
- **Sets**: a master list at the left when the project has more than one set (32px lines, the
  current one the raised `panel` line, as the Settings master lists are). With one set, no list.
- **Tasks**: a table. The title (sans 13), the source as a `Chip` (a mission's branch, a story
  key, or nothing), the starting commit (mono, 7 characters), which checks are required (icons
  with `title`s), and the pinned baseline's result for the task as `StageDots` in the `outcome`
  tone. Headings in the label voice. Rows enter with `.octo-rise-in`. **Add a task** is a ghost
  `Button` that opens a `MenuSurface`: "From a finished mission", "From a story", "Write one".
- **The dots.** `StageDots`' `outcome` tone has three keys today (`pass` sage, `rework` warning,
  `halt` rouge) and reads any other key as `pass`. Slice 3 adds `void` in `mute` and `pending` in
  the hairline tone, so a void item or one not settled never reads as passed. A passed item is
  `pass`, one that didn't pass is `halt`. Never brass.
- **Runs**: one card per eval run, newest first: the label, the crew, what differs from the
  baseline (the fingerprint's differences, at most two, then "+ N more"), "22 of 30 runs passed",
  the median cost a run, the total spent of the cap, the date. A running one shows its items as
  `StageDots` filling in, and a quiet **Stop**. It never takes the beacon, since nothing in an
  eval waits for the director. A card opens the run: a row per task, a dot per repeat. A dot
  opens the item: its checks with their evidence, its measures, the diff's stat, and **Open the
  run** (a quiet `Button`).
- **Open the run** renders inside the room, in the item's detail: the run track and the journals
  in a read-only run view, with no control that changes a run (no Re-run, Resume, decision, hot
  edit, budget raise or Stop of its own; the eval run's Stop is the one). The commands refuse
  those anyway (4.2). The eval workspace never opens in the main window: it isn't on the rail.
- **Compare**: two `Selector`s (A, B; A is the baseline by default), then the result. The one
  serif headline of the surface is the sentence of 7.2. Under it the figures in mono, the list
  of what differs, the notes of 7.3, and the per-task table with both sides' dots. **Copy as
  Markdown** is a quiet `Button`, as in the Logbook.
- **Empty**: the Octo, the serif headline *Nothing measured yet.*, one sans line ("A task is a
  commit, a brief and the checks that say it was done."), and an ink `Button`, **Add the first
  task**.
- **Loading**: a card with the label "Reading the evals…" and three skeleton lines.

### 8.3 Beginning an eval run

A sheet (`ModalShell`) from the Runs tab's ink `Button` **New eval run**:

- the crew: a `Selector` over the pipelines, then the crew's stage line with the launcher's own
  model picks (`StageFlow`, read-only but for the models);
- what the eval changes, as plain lines: "Pull request is left out: an eval ships nothing." ·
  "3 gates are removed: nothing an eval produces is kept.";
- what an eval can't do, one line: "Commands run with no network but this Mac's localhost: a
  setup that downloads, or tests that call a service, fail.";
- **Repeats** (a `Stepper`, the set's default);
- **Instructions**: "As each task's commit has them" or "From main" (4.5);
- **At most**: the cap in dollars, required, with the estimate beside it (section 9);
- **A task at most**: the item cap, prefilled when there is an estimate, required when there
  isn't;
- with `runs.parallel`, **At a time** (1 to 4);
- on Free, one line: "Each task run counts as one of this month's 25 Direct runs, and your own
  crews wait while one runs." (the number read from `FREE_DIRECT_RUNS_PER_MONTH`);
- the notes that stop it, each one sentence: a CLI stage, an MCP server, a model Octopush can't
  price (4.2), a project whose first build hasn't ended, low disk, no tasks enabled, a starting
  commit that no longer exists, the month's Direct runs used up;
- **Begin the eval run**, the sheet's ceremonial CTA: it starts something and spends money. It
  is the sheet's only one, with `disabledReason` and the reason repeated in a line beside it.

The phrase joins the list of ceremonial CTAs in `CLAUDE.md` rule 4 and `docs/design-system.md`
§4 in the PR that ships it. Everything else in the room is an everyday sans `Button`.

Motion: the sheet through `ModalShell`; the tabs' content with `.octo-fade-in`; rows with
`.octo-rise-in`; an item's detail opens with the grid-rows idiom; dots reveal with
`.octo-pop-in`. No new animation. All copy is English. Tokens only: the tones are the `outcome`
tones of `StageDots`, and no colour is added.

### 8.4 The launcher: a crew's last result

Under the chosen crew, beside the crew suggestion line, one sans line with its data in mono
(`data-tour="direct-launcher-evals"`):

- `Evals · 22 of 30 runs passed · $0.84 a run · Dec 19` when the latest eval run of this project
  with this crew matches the crew as the launcher would start it now (the fingerprint of the
  config);
- `Evals · 22 of 30 runs passed on Dec 19 · changed since` when the crew, a model pick or the
  environment differs. Its `title` lists what changed;
- with a pinned baseline and a `regression` against it: `Evals · passed fewer runs than the
  baseline` in amber, the line's only colour;
- nothing at all when the crew has no eval run. The launcher never nags.

A click opens the room on that eval run. The crew report's suggestions gain a second action: a
suggestion that changes a model ("Try Haiku 5.5 on Code review") shows a ghost `Button`, **Test
it on your evals**, when the project has a set and the suggested crew could run in an eval
(every stage API, priced or local, no MCP server). It opens the run sheet with the suggested crew
filled in. A right-sizing suggestion can then be measured before it is taken.

### 8.5 Mission Control, the Logbook and Usage

- **Mission Control**: one card in **In flight** per eval run in progress, read from
  `eval_runs` (eval runs themselves never reach Mission Control's lists, slice 5): `Evals · <set>
  · 12 of 30 · $2.10 of $8.00`, with Stop under the pointer. A click opens the room. It never
  joins **Needs you**.
- **Usage** (Settings › Usage): eval spend is in `spend_events`, so every total, chart and
  budget already counts it. One line is added under the totals when there is any: `of which
  evals: $6.40`. The local-model saving estimate leaves eval rows out (section 9).
- **The Logbook**: eval missions are left out of the per-mission table and its totals (slice 5).
  One row, *Evals*, carries their spend. An eval never adds to **saved**: its runs book what they
  cost and claim no saving.

## 9. Cost

- **Before Begin.** The sheet's estimate is the launcher's (`estimate_run`), for the crew as the
  eval runs it, times the tasks and repeats, plus the judge. Once the set has items, a task's own
  past items are the samples. The line reads `est. $4.20–$9.80 · 30 runs` and adds `· rough`
  under 3 samples a stage, as the launcher does. A model Octopush can't price stops the eval
  before it starts (4.2), so no figure leaves one out.
- **A cap is required.** An eval run doesn't start without **At most**. Before each item the
  scheduler checks that what settled items booked, plus the cap of every item in flight (or what
  it has booked, when that is more), plus the next item's cap, fits under it. Items in flight
  are reserved at their caps because with concurrency above 1 several may spend at once. When the
  next one doesn't fit, it waits for the items in flight to settle (a settled item holds what it
  booked, not its cap); when it still doesn't fit with none in flight, the eval run ends as
  `capped`: the items done stand, and **Continue with more** (a ghost `Button`) raises the cap
  and goes on. This is a deliberate decision, as
  approving a budget park is today.
- **A cap per item.** `runs.budget_usd` on each item's run, enforced as today (an API stage can
  pass it by up to one model call). Default: twice the high end of the task's estimate, the
  judge's included. When the estimate can't be made, there is no default: "Set a cap per task:
  there's nothing to estimate it from."
- **Scope budgets hold.** The daily and monthly caps count eval spend. When `check_budget` parks
  a stage for a scope cap, the item's run is aborted and the item is `stopped` (void); the eval
  run stops with that reason ("Today's global cap is spent") and the remaining items stay
  queued.
- **Every dollar is booked, and marked.** Stage spend is booked when each stage attempt ends,
  through `complete_run_stage_with_peers` and `record_direct_spend`, unchanged. `eval_run_id` is
  set where every row is written, from the row's workspace (`workspaces.eval_item_id` →
  `eval_items.eval_run_id`): in `insert_spend_event_if_new` (db.rs:1985), which the stage's own
  row, each peer consultation's row and every other live write go through; in the two one-time
  backfills (db.rs:1140, 1172); and in `reconcile_retired_direct_spend` (db.rs:2205). A test
  covers each of the four, and one covers a peer's row. The judge is a stage, so its cost is
  booked the same way. Deleting an eval run deletes no spend row.
- **The Free count** is kept apart and never given back (4.6).
- **Savings.** An eval run's cost never enters a savings figure: not the Logbook's (8.5), not
  Mission Control's (its lists leave eval runs out, slice 5), and not Usage's estimate of what
  local models saved (`Db::usage_breakdown` leaves out rows whose workspace is an eval's).
- **After.** Every eval run shows `crew $7.20 · judging $0.90 · $8.10 of $10.00`.

## 10. Security

- **Ships nothing, from the run's own posture.** `posture = 'eval'` makes
  `refuse_in_ship_nothing` hold whatever the mission says, and the drive puts every stage behind
  `ShipNothingGate` and every command behind the barrier, through the First build's `StageTools`.
  The crew's copy has no action stage and no CLI stage. The mission's axes (`eval`, `ephemeral`)
  say the same, and the mission stays active until the run is terminal and no lease is live
  (4.4). None of the existing ship-nothing code changes.
- **Inside the boundary, always.** Every process an item starts runs under
  `Confinement::FirstBuild`: the setup script (4.1), every stage command, the judge's commands
  and the test command (6.1). Writes only in the item's worktree, the repository's shared git
  objects and refs and the stage's own dirs; reads only in those, the toolchains and the system;
  no network but loopback; an environment built from an allowlist, so no API key, token or proxy
  setting reaches a command. The boundary is proven before each drive segment, before setup and
  before the tests check. An unproven boundary runs nothing, and nothing falls back to the
  ordinary sandbox or to none. A task check (5.4) runs the same way.
- **Model calls leave from the app.** An API stage's requests go from Octopush's own process to
  the stage's provider; a local model's to this Mac. No confined process needs the network for
  them, which is why a CLI stage, whose own process makes them, can't run (4.2).
- **A past mission re-runs nothing.** Only its brief and two commit ids are taken (5.1). Its
  crew, decisions and commands are not replayed.
- **Text from elsewhere is data.** A story's text becomes a brief only after the user reads it
  in the sheet, and the crew that gets it can't publish. A task's test command is the user's.
  The setup script is the project's saved one. Text a crew writes for the judge is covered in
  6.3.
- **Credential guards unchanged.** The barrier's environment, the askpass refusers, the secret
  guard and the trust list are not touched.
- **The repository is left as it was.** One branch and one worktree per item, both removed when
  the item settles, with its build caches. The main checkout and other workspaces are never
  written.
- **Not reachable from `octopush-mcp`.** No tool creates or starts an eval run; starting one
  spends money, so it stays in the app, as firing a Routine does. `create_mission` refuses the
  `eval` intent, `create_run` takes no posture and refuses an eval workspace, and no tool sees an
  eval workspace, mission or run (4.1).
- **Crew files.** An eval runs a crew from the user's library. A crew file in the repo is
  imported through the existing review sheet first, as today.

## 11. Where data goes

Nowhere new.

- The eval tables and the new columns are in the local SQLite database.
- **History sync leaves eval runs out** on every path: when a run ends
  (`Orchestrator::sync_run_history`, and the bridge for a detached run), in the backfill
  (`history_sync_push_all` through `Db::list_terminal_runs`) and in the detail heal
  (`sync::heal_run_details`, whose `LocalRunDetails` returns nothing for an eval run). A run is
  left out when its posture is `eval` **or** its workspace has `eval_item_id` set, so a cleared
  posture or a row read by an older build can't let one through. A test per path fails if such a
  run is offered. The eval tables are never synced.
- Model providers receive what a crew run sends them today, from the app: the user's own
  configured services, nothing more. The judge's provider receives the brief, the criteria, the
  diff and `REVIEW.md`. A local model receives it on the Mac.
- The tracker is read once, when the user makes a task from a story (5.2), through the existing
  read. Nothing is written to it.
- No telemetry. A design that needed anything else to leave the Mac would stop here and ask.

**The Privacy pane's sentence** (decided, section 15), true to this design: "Evals run on this
Mac. Their tasks, results and runs are kept in octopush.db and never sent to Octopush, and eval
runs are never part of run-history sync. Like any run, each stage and the judge send their work
to the AI provider they use."

## 12. What an eval can't do, and what can't be guaranteed

- **No network but loopback.** A setup that downloads dependencies (`npm ci`, `cargo fetch`,
  `pip install`) fails inside the boundary, and so do tests that call a service off this Mac.
  Such a project's items settle `setup_failed` until its dependencies are vendored, or a package
  mirror the user runs on localhost serves them (loopback is open as a whole, as for a First
  build), or the prepared cache of section 13 exists. A task check finds this before any money
  is spent, and the sheet says so.
- **No CLI stage.** A crew with a Claude Code or Codex stage can't be evaluated, and two Claude
  Code versions can't be compared, until a CLI stage can run confined (13).
- **No MCP server.** A crew whose stages use MCP servers can't be evaluated.
- **An eval score is not a Build score** (1.3, fact 2). The room's help line says it: "Evals run
  under ship-nothing rules, in a sandbox with no network, without gates. Compare evals with
  evals."
- **What runs inside the boundary can still read the project**: the item's checkout and the
  repository's shared git dir, its `config` included (a token written into a remote URL there is
  readable, as a project's `.env` is), and reach any service that listens on this Mac's
  loopback. The same holds for a First build.
- **A crew can find a past task's accepted result** in the repository's objects (5.4). The flag
  catches the plain ways only.
- **The judge is a model.** Its answers move, a crew's text can address it (6.3), and it may
  favour its own family (7.3). The set's own noise (7.4) includes it, and every result names it.
- **Flaky tests** read as a crew's failure. A task check runs them once. A task whose repeats
  disagree under one configuration is marked "mixed", so it can be fixed or turned off.
- **The world moves under a pinned commit.** A provider can change a model behind the same name,
  and the Mac's load changes wall time. Two eval runs made a week apart differ in more than the
  fingerprint shows. Runs made close together compare best, and the comparison shows both dates.
- **A small set says little.** Under 8 tasks the app gives no verdict. Above it the interval is
  widened for the count (7.2) and is still wide.
- **A downgrade.** An older build that opens the database ignores the eval tables and the
  posture's meaning. It shows any eval worktree, mission or run still on disk as ordinary ones,
  with the ordinary controls; they still ship nothing by their stored axes (`ships_nothing`
  holds for `eval` on `ephemeral` in every build that has the rule), but that build would run
  them without the boundary, and its history sync, if it is on, doesn't know to leave them out.
  Items in flight wait for a newer build to settle them. Retention (4.4) keeps what is left on
  disk to the latest 5 eval runs of a set.

## 13. Look ahead

- **CLI stages in an eval.** A Claude Code or Codex stage makes its own model calls and keeps its
  sign-in in the keychain or its config folder, both closed by the boundary. One way to carry
  one: a relay in the app, on loopback, that forwards only that stage's requests to its
  provider and holds the credential itself, so the CLI needs neither the network nor a sign-in
  of its own. Every other process in the stage could reach the relay too, so it would need a
  per-stage secret, a probe of its own in the self-test and its own budget stop. Designed here,
  not sliced. It is what would let evals compare Claude Code versions (before and after: the
  app can't switch a CLI's version, so the two eval runs differ in `environment` only), record
  `run_stages.cli_version`, and give Readiness a note: "Tested on your evals: 2.1.340 · 22 of 30
  runs passed in <project>".
- **A prepared dependency cache.** A step the user starts and sees, outside the boundary and
  with the network, that installs a task's dependencies once into a cache of the eval run's own;
  each item then reads that cache inside the boundary and writes nothing to it. Not sliced: what
  "installs dependencies" means differs by toolchain, and the step runs the repository's install
  scripts with the network, which deserves its own review.
- **Longer autonomous runs.** As runs get longer a person reads less of each one, and the
  evidence has to come from somewhere else. An item already has no gate and a hard cap. The same
  tables can hold a task that takes hours: the caps and the scheduler don't assume minutes.
- **More agents per developer.** The scheduler is a queue with a concurrency cap. Raising the
  cap, or running a set overnight from a Routine, is a later slice. It is not sliced here
  because an unattended eval spends money with nobody watching, and that deserves its own
  budget rule.
- **Cheaper and local models.** This is where evals pay off most. "Can the review stage run on a
  local model?" becomes: run the set with that one stage swapped and read the comparison. A local
  model costs $0 on the ledger (`ModelPrices::FREE`), so the comparison shows the trade plainly:
  runs passed against dollars. Local items are also the cheapest way to add repeats.
- **Stricter review and provenance.** An eval run can be exported later the way a run is today:
  an in-toto Statement with a predicate of its own (`https://octopush.sh/attestation/crew-eval/v1`),
  naming the set, the fingerprint, the counts, the judge and the boundary's profile digest. Local
  file only. Not sliced.
- **Sealed checkouts.** A checkout that is its own repository, sharing objects but holding one
  ref at the task's commit, would leave no ref to later history. It changes what a workspace is
  (the rubric reader, the collision radar and worktree removal all assume a worktree), so it is
  designed here and not sliced. Build it if the flag of 5.4 fires in practice.
- **Held-out tests.** For a task from a merged mission, the tests the accepted result added can
  be run against the crew's work after it ends. They are the strongest check available and they
  never enter the crew's checkout. Not sliced: picking which files are tests needs a review step
  of its own.
- **Sets in the repo.** `.octopush/evals/*.octoeval.json`, imported through a review sheet as
  crews are, so a team shares its tasks. Not sliced.

## 14. Decisions

Decided by the designer, each with its reason. The PM may overrule any of them in review. The
owner's and the PM's decisions are in section 15.

| # | Decision | Why |
|---|---|---|
| 1 | A room, not a mode or a Companion section | A set spans a project's workspaces. The design system gives such things a room, scoped to a project as the Logbook is. No new chrome. |
| 2 | An item is a real workspace, mission and run, hidden from every ordinary surface | Every guard (barrier, boundary, budget, ledger) then holds with no second implementation. Hidden by the filters of 4.1 and slice 5, each tested. |
| 3 | Results are copied into eval tables | Runs cascade with their workspace (1.3, fact 1). |
| 4 | The judge is a stage appended to the item's run, with its own input | One run per item; the orchestrator runs it; its cost is a stage's. A separate run would count twice against the launch rules. |
| 5 | One judge per set; runs judged differently are not compared on criteria | A change of judge is a change of ruler. |
| 6 | Comparisons are computed, never stored | A stored verdict goes stale when the method improves. |
| 7 | No blended score | A weight between quality and cost is the user's call, not the app's. |
| 8 | No verdict under 8 tasks, and a widened interval above | The crew report's rule: below it nothing is said. A plain percentile interval over few tasks is too narrow. |
| 9 | `regression` needs the interval and the threshold | Either alone flags noise or trivia. |
| 10 | No auto-answer, no auto-resume | A crew that needed the director, or more turns, didn't finish alone. That is the result. |
| 11 | Eval runs are left out of the crew report and the estimator's samples | They repeat the same tasks and would crowd out real work. A task's own estimate uses its own items. |
| 12 | A CLI stage, an MCP server or an unpriced model stops the eval | The boundary can't carry the first two, and the cap can't hold the third. Dropping a stage silently would measure another crew. |
| 13 | A cap is required, and items in flight are reserved at their caps | An eval is many runs with nobody watching each one. |
| 14 | No MCP tool starts an eval, and none sees one | Starting one spends money; an item's rows are the eval's. |
| 15 | Behind `settings.json` `evals` until slice 14 | Tasks with no way to run them is half a feature, and the setting must not turn on before the sync skip (6) and the durable count (11). The flag follows `talkEngine`'s precedent (`serde(default)`, off). |
| 16 | The eval scheduler runs in the app | It needs no new process. An item in flight can still finish detached. |
| 17 | Setup, tests and task checks run inside the boundary, with no fallback | The owner's condition (section 15). The test command runs code the crew may have changed. |
| 18 | Settling keeps the mission active until nothing drives the run | Ship-nothing is read from the active mission outside the posture (1.3, fact 5). |
| 19 | The Free count of eval items is kept in `app_meta` | `runs` rows cascade; retention must not hand runs back (1.3, fact 6). |

## 15. Decided by the owner and the PM

1. **An eval run has no gates, on the condition that it is truly isolated** (the owner,
   2026-12-22). So every process of an item runs inside the First build's boundary (4.1, 4.2,
   6.1, 10), the boundary is proven before each drive segment, before setup and before the tests
   check, and whatever can't run inside it refuses to run, with no fallback. VISION §3.1 names one
   exception to "never remove a human gate" today, the First build. **Prerequisite:** the PM's
   own VISION PR adds the eval run as the second, in the owner's words above and with this
   design's conditions (a budget set before it starts; ships nothing; inside the boundary proven
   before each run; nothing it produces is kept; it ends in a result the person reads), and a row
   in §10's decision log. That PR is merged before slice 8, the first that removes a gate. Slices
   1 to 7 don't depend on it.
2. **Free or Pro: each item counts as a Direct run, as today** (the PM, 2026-12-22, option (a):
   it changes no boundary, so it is the PM's to decide, VISION §8). Every item goes through
   `launch_run`: without Pro it counts as one of the month's 25 Direct runs and runs one at a
   time, the user's own crews waiting meanwhile. A 5-task set with 3 repeats is 15 of the month's
   runs. The count is made durable for eval items (4.6), since the Free count reads `runs` rows
   that cascade and retention would otherwise give runs back; the `evals` setting stays off by
   default until that lands. The boundary, the ship-nothing posture and the sandbox stay on for
   everyone (VISION §3.4). `entitlement.rs` is not touched.
3. **The Privacy pane's sentence** (the PM, 2026-12-22): adopted, made true to this design. The
   text is in section 11. Privacy copy is a human-only area, so slice 13 carries `agent-ok`.

## 16. Tests

Per slice in section 17. Across them:

- **Old data.** Every slice that adds a table or column has a test that builds a database with
  the schema of the commit before it, with rows, migrates and reads every row back.
- **Pure functions.** The fingerprint and its diff; the stage-copy transform (action stages
  dropped with their loop edges, gates cleared, loops automatic); the eval refusals (a CLI stage,
  an MCP server, an unpriced model, each sentence); the task proposals from a mission and a
  story; the scope check; the history scan of 5.4; the outcome table of 3.4; the classes in their
  order and every sentence of 7.2; every note of 7.3; the family table.
- **Statistics, with known answers** (`evals/stats.rs`): two identical sides give an interval
  around 0; a side that always passes against one that never does gives `higher`; 7 tasks give
  `too_few` whatever the data, the same configuration included; the percentiles taken at 8, 12
  and 20 tasks; the same input and seed give the same interval; an interval that excludes 0 with
  a small difference gives `lower`, not `regression`; void, unpriced and unjudged items change no
  rate; a task with different `rev`s is dropped and counted; the false-call check of 7.4.
- **The boundary in a linked worktree** (on macOS, as the First build's boundary tests run): the
  self-test proves it; git works there (status, diff, commit); a command run through it can't
  write outside the worktree and its own dirs, can't read the main checkout's files, another
  worktree's or `~/.octopush`, and can't reach the network off loopback.
- **The posture, on a real orchestrator with a scripted provider** (`test_support.rs`; the slice
  reads how the First build's tests drive a run and follows them): a crew with a gate runs to
  its end; a question settles `asked`; a turn cap settles `halted` with no resume; the item cap
  settles `over_budget`; a CLI stage, an MCP server or an unpriced model refuses before anything
  is created; a `pull_request` stage is absent from the copy; a run with the posture in a
  mission whose row says `build` is still refused an action stage; a stage is offered only the
  boundary's tools; `end_run_posture` and `end_first_builds_in` leave an eval's posture alone;
  every run-changing command of 4.2 refuses an eval run; the app's `create_run` refuses the
  posture and MCP's an eval workspace; `create_mission` (app and MCP) refuses the intent; no
  `run://checkpoint` and no notification fires.
- **Settling.** The order of 4.4; an item whose detached stage still runs keeps its mission
  active until the lease is gone; a lost item is queued once more, then void.
- **Setup and tests inside the boundary.** A setup script and a test command that try to write
  outside the worktree, read `~/.ssh` or connect off loopback are refused, and the check or the
  item says so; an unproven boundary runs neither.
- **Nothing leaks into ordinary surfaces.** With an eval item present: each of the 13 callers of
  4.1 sees what its row in the table says; `list_archived_workspaces`, `list_missions`, the MCP
  tools, `list_active_runs`, `list_parked_stages`, `list_runs_settled_since`, the Logbook's
  project and global scopes, `mission_run_stats`, `usage_breakdown`'s local saving,
  `stage_outcomes` and `stage_token_samples` leave it out; each sync path is not offered it; no
  crew notification fires for it.
- **The ledger.** Each of the four inserts marks an item's row with `eval_run_id`, a peer's row
  included; deleting the eval run leaves the rows; a scope cap stops the eval run and leaves the
  remaining items queued; with concurrency 2, the caps of items in flight are reserved.
- **The month's count.** Deleting an eval run, and retention, leave the month's count as it was.
- **Git, in a temporary repository.** `create_branch_at`; an item's checkout is at the task's
  commit; the overlay replaces exactly the listed paths and the diff excludes it; no git hook
  runs during the checkout or the overlay; settling removes the worktree, the branch and the
  build caches, and `git branch --list 'octopush-eval/*'` is empty; the main checkout's HEAD,
  index and working tree are byte-for-byte as before.
- **Frontend (Vitest).** The room's three tabs and its empty and loading states; the task
  sheets; the run sheet's reasons for a disabled CTA; the read-only run view has no control that
  changes a run; `StageDots`' `void` and `pending` keys; the launcher line's four states; a lint
  test that the room uses no hex literal, no serif outside its headline and CTA, and no brass on
  a dot.
- **Where they run.** The boundary's tests are macOS-only (`#[cfg(target_os = "macos")]`, as
  `boundary/tests.rs`'s are), so they run where CI runs `cargo test` on macOS: on `main`, and on a
  pull request that changes what the Rust build reads (`docs/ROUTINES.md` "CI"). **Not testable
  in CI:** a real provider in an eval (no credentials in CI). The slice that first runs one
  records a manual check in its PR: the provider, the crew, the item's outcome, the boundary's
  proof and the ledger rows.

## 17. Slices

One issue each, built in order, each a PR of at most about 800 changed lines with its tests.
Every slice updates `docs/FEATURES.md` for what it adds (marked "behind the `evals` setting"
until slice 14) and Appendix B for tables and columns. A changeset is owed from slice 14 on, when
the feature is visible by default. Slices that touch a human-only area say so.

**Prerequisite, outside this list:** the PM's VISION PR (§3.1 and §10, section 15) is merged
before slice 8.

1. **Record a stage's turns.** `run_stages.turns`, written for every run, eval or not.
   *Accept:* an API stage stores its rounds, a Claude Code stage its `num_turns`, a stage that
   reports none stores null. *Tests:* old-shape database; parser fixtures; null is not 0. No UI.
   FEATURES: the data model.
2. **Sets and tasks, stored.** `eval_sets`, `eval_tasks`, their commands (create, list, update,
   archive, reorder), validation (the commit exists, criteria and globs bounded, `rev` moves on
   an edit that matters, the judge on an API model that is priced or local), the `evals` setting
   (off). *Accept:* a task survives a restart; an edit to the brief bumps `rev`, an edit to the
   title doesn't. *Tests:* validation, `rev`, old shape.
3. **The room, and tasks written by hand.** The Evals room behind the setting, its Tasks tab,
   empty and loading states, the "Write one" sheet, the palette entry; `StageDots`' `void` and
   `pending` outcome keys; "Full-screen rooms" in `docs/design-system.md` updated for a room
   scoped to a project (8.1). *Accept:* the room follows the room rules (`expectRoomHeader`
   passes), one serif headline, English copy; a void dot is mute. *Tests:* Vitest for the tab,
   the sheet and its validation; the dots; the lint test.
4. **The hidden checkout.** `git_ops::create_branch_at`; `workspaces.eval_item_id`; the
   `list_workspaces` filter, `list_workspaces_all` and the 13 callers of 4.1; the archived list;
   the `octopush-eval/` prefix refused; the MCP tools of 4.1; intent `eval`, refused for every
   caller, with the crate-private constructor; `list_missions`; `update_mission` refusing an eval
   mission; `delete_project` (stopping eval runs is a no-op until slice 10 makes them). No UI.
   *Accept and tests:* a test per caller and per MCP tool with an eval item present; the git
   tests of section 16 for the checkout.
5. **Out of every run list and saving.** `list_active_runs` (the Runs in progress tray, Mission
   Control, the menu bar and Dock through `fleet_status`), `list_parked_stages` (the menu bar),
   `list_runs_settled_since` (Mission Control's While you were away and its saving), the
   Logbook's global query and project scope, `mission_run_stats`, `usage_breakdown`'s local
   saving, `stage_outcomes`, `stage_token_samples`. Each keys on the workspace's
   `eval_item_id`. No UI change. *Accept and tests:* one per query, with an eval item present.
6. **History sync leaves eval runs out.** `sync_run_history`, the bridge's sync of a detached
   run, `list_terminal_runs` (the backfill and the heal) and `LocalRunDetails`, keyed on the
   posture `eval` or the workspace's `eval_item_id`. *Accept and tests:* a test per path.
   **Needs `agent-ok`**: it changes what the sync is offered, a data flow, by narrowing it.
7. **The boundary in a linked worktree.** `Boundary` for a worktree under `.octopus-worktrees/`:
   the reads git needs there (the worktree's own git dir, and the repository's shared objects,
   refs, `packed-refs`, `HEAD` and `config`; not other worktrees' git dirs, not the main
   checkout's files), with the write rules `git_write_rules` already gives a linked layout. No
   posture yet. *Accept and tests:* the boundary tests of section 16. FEATURES: the boundary's
   entry. Its independent review is a high-risk one (security).
8. **The eval posture.** `Db::create_eval_run` and `posture = 'eval'`; the stage-copy transform;
   the refusals of 4.2 before anything is created; the eval's facts at creation, launch and
   before every stage; the drive's `Session` for the posture (the boundary per segment,
   `StageTools`); the two automatic continues; the stage rules; no concurrent-work line;
   `refuse_in_ship_nothing` for the posture; `end_run_posture` and `end_first_builds_in`
   comparing with `first_build`; the run-changing commands refusing an eval run; `create_run`
   refusing the posture; no checkpoint event, no notification, `eval: true` on the run's events.
   No UI. *Accept and tests:* the posture tests of section 16. **Needs the PM's VISION PR
   merged** (section 15). High-risk review.
9. **Eval runs, stored and estimated.** `eval_runs`, `eval_items`, `eval_checks`,
   `spend_events.eval_run_id` and its four inserts; the config, environment and fingerprint; the
   estimate; the command that creates an eval run with its items queued, refusing without a cap,
   with a CLI stage, an MCP server or an unpriced model, or in a project whose first build hasn't
   ended. *Accept:* the same crew gives the same fingerprint twice; one changed model gives a
   diff of one line. *Tests:* fingerprint and diff; estimate with history and rough; the four
   inserts and a peer's row; old shape.
10. **The item lifecycle.** The tick, idle when the setting is off (settling continues);
    `launch::start_refusal` and the preflight of 4.1 in its order; the checkout, the mission, the
    boundary's proof and the setup inside it; the launch; settling in the order of 4.4, with
    outcome and measures (no checks yet), the branch and the build caches removed; Stop; turning
    the setting off; deleting a project stops its eval runs. *Accept:* an eval run over a
    scripted provider ends with every item settled and the repository as it was. *Tests:* the
    settling and setup tests of section 16; a refused launch gate makes no worktree.
11. **Caps, recovery, retention and the count.** The eval cap with items in flight reserved;
    the item caps and their default; scope budgets; Continue with more; restart recovery;
    retention of 5; deleting an eval run (and the baseline pin); the durable count of 4.6.
    *Accept and tests:* the ledger, recovery and count tests of section 16.
12. **Checks that need no model.** `tests` inside the boundary (the timeout, no fallback),
    `scope`, `caps`, `review`; the task check and `tests_at_start` with its sentences; the history
    scan of 5.4. *Accept:* a failing test command fails the item; a test command can't write
    outside the worktree; tests failing at the start make the check not required. *Tests:* each
    check; the scan's fixtures.
13. **Mission Control, Usage and the Logbook.** Only new lines and cards: Mission Control's
    eval card, Usage's "of which evals" line, the Logbook's *Evals* row (8.5). *Accept:* the card
    never enters Needs you; the *Evals* row equals the period's eval spend in `spend_events`.
    *Tests:* Vitest for each; the Logbook query. **With `agent-ok`:** the Privacy pane's sentence
    of section 11.
14. **Running one: the sheet and the Runs tab.** The run sheet of 8.3, the Runs tab, the run and
    item views, the read-only run view, Stop. The `evals` setting defaults on. *Accept:* the
    estimate and the cap are visible before Begin; every reason the CTA is off is one sentence;
    an item's journals open read-only in the room. *Tests:* Vitest for the sheet and the views.
    **Changeset with tour** (`data-tour` ids on the room's entry, the sheet's cap and CTA, a run
    card). `CLAUDE.md`, `AGENTS.md` and the design system gain the ceremonial phrase.
15. **Tasks from a finished mission.** The proposal of 5.1 and its sheet. *Accept:* a mission
    with a recorded first batch proposes that commit; a squash-merged one leaves the result for
    the user to pick; nothing but the brief and two ids is taken. *Tests:* the proposal over a
    temporary repository in each merge shape. Changeset.
16. **Tasks from a story.** The proposal of 5.2 and its sheet, for Epiku and Jira through
    `IssueTracker`. *Accept:* checkbox lines become criteria; no request at run time; no write.
    *Tests:* the extraction; a client double that fails the test on any write. Changeset.
17. **The judge.** The `eval_judge` role, the appended stage, its own input, its tools inside the
    boundary, `submit_judgement` and the line parser, the `criteria` check, the judge on the set
    and in the config, its cost apart, the cap that stops it. *Accept:* the judge's input holds
    no stage artifact, crew name or model name (a test reads the built input); `unclear` doesn't
    pass; a different judge refuses the comparison. *Tests:* the parser (both channels, wrong
    counts, duplicates, text after the lines); the stage-copy transform with the judge appended
    last, no gate, no loop; a judge stopped by the cap. Changeset.
18. **Compare.** `evals/stats.rs`; the compare command; the Compare tab; the baseline pin and a
    pin to a missing run; Copy as Markdown. *Accept:* only the sentences of 7.2 appear, in the
    order of the classes; every note of 7.3 appears when its condition holds; the false-call
    check of 7.4 holds, or the floor is raised and recorded. *Tests:* the statistics tests; a
    snapshot of each sentence. Changeset with tour.
19. **The launcher and the suggestions.** The evals line of 8.4 and "Test it on your evals" on a
    crew report suggestion. *Accept:* no line without an eval run; "changed since" when the
    fingerprint differs; amber only on `regression`; no button for a crew an eval refuses.
    *Tests:* Vitest for the four states. Changeset.
20. **The overlay.** 4.5: the option in the run sheet, the fixed path list, the local commit,
    the stored commit in the config. *Accept:* two eval runs that differ only in the overlay
    show that one difference; `.claude/settings.json` and `.mcp.json` are never brought in.
    *Tests:* the git tests of section 16 for the overlay. Changeset.

The website is not touched by any slice. When a stable release carries evals, the web repo's
truth rule decides what the site may say, and the comparison sentences of 7.2 are the only
claims it may repeat.

## 18. Where we go further

Octopush measures **a whole crew, on the user's own repository**, with what it already has.

- **The unit is the crew.** Plan, implement, review and test, each on its own model, with their
  loops. A swap of one stage's model is measured in the crew it will run in.
- **Mixed vendors on the same tasks.** A crew here can put a local model on review and a premium
  one from another provider on implement, and the comparison covers the mix.
- **The tasks are the user's own work**: missions already merged, stories with their criteria.
  Nobody has to write a benchmark first.
- **The cost is the ledger's**, the same rows the budgets and Usage read. A comparison shows runs
  passed beside dollars and blends neither.
- **The judge follows the repository's own `REVIEW.md`**, the rubric its reviews already follow.
- **Every item runs inside a boundary proven before each run**: its own worktree, ship-nothing
  behind the barrier, no network but loopback, the tests included. Evaluating never risks
  publishing.
- **The result is used where a choice is made**: the launcher's line and the crew report's "Test
  it on your evals".
- **It says only what the runs show.** No verdict under 8 tasks, an interval widened for few
  tasks, a threshold as well, fixed sentences, and what was left out always counted.
- **Nothing new leaves the Mac.**
