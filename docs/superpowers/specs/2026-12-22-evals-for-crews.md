# Evals for crews

Design for epic #1867: measure whether a crew got better or worse when its model, prompt, skills,
CLI version or shape changed. This document is a design, not code. It ends with the slices to
build, one at a time, and with three questions only the owner can answer.

Status of the evidence in this document:

- **Read in the code** (main at `6ed1a8c8`, v0.4.226 in `package.json`): everything in section 1,
  and every function, table and column this design names as existing.
- **Read in `docs/FEATURES.md` only, not in the code:** the frontend component names
  (`PipelineSetup.tsx`, `CrewSuggestionLine.tsx`, `TrackRecord.tsx`, `LogbookRoom.tsx`,
  `OverlayRoom`), Mission Control's bands, the Readiness card's rows and the history sync's
  contents. Each slice that touches one reads it first.
- **Not run:** nothing here was built or measured. No Rust build was made for this design. The
  statistics in section 7 are a method, with its limits stated; slice 12 tests it on made-up
  data with known answers.
- **Not studied:** other products. This design comes from what Octopush already has. It copies
  nothing and describes no other tool.

## 1. What is true today

### 1.1 What judges a run

- **A review stage's verdict.** An API review stage calls `submit_verdict`; a CLI one ends with
  a `VERDICT: PASS|CHANGES_REQUESTED` line (`runner::parse_verdict`). The verdict drives an
  automatic loop (`Orchestrator::handle_stage_outcome`). It is not a column: it is a journal
  notice (`VERDICT_PASSED_NOTICE`, `VERDICT_CHANGES_NOTICE`) that the provenance export reads
  back (`attestation::stage_verdict`).
- **`REVIEW.md`.** A `code_review` or `security_review` stage gets the default branch's committed
  `REVIEW.md` in its brief (`review_rubric.rs`, `Orchestrator::review_rubric_for`).
- **The crew report** (`orchestrator/crew_report.rs`, `Db::stage_outcomes`): per stage, over the
  latest 20 runs of a pipeline, the first-pass share, loop-backs, escalations, halts and the
  median cost. It says nothing under 8 runs (`MIN_RUNS`). It reads real work, where every run has
  a different brief, so it cannot tell a harder task from a worse crew.
- **Readiness** (`readiness.rs`): the Claude Code row compares the installed version with
  `TESTED_CLAUDE_FLOOR` and the tables of fixes in `agent_adapter.rs`. Those tables are what
  Octopush's own tests and release notes say. Nothing comes from the user's work.

None of these runs the same task twice. So none can say that a change made a crew worse.

### 1.2 What a repeatable run needs, and what exists

| Need | Exists | Missing |
|---|---|---|
| A checkout of its own | `workspace::create` makes a worktree under `.octopus-worktrees/` on a branch made from another **branch** (`git_ops::create_branch` looks up `refs/heads/<from>` or `refs/remotes/<from>`) | A branch made from a **commit** |
| Ships nothing | `mission::ships_nothing(intent, git_isolation)`: any non-delivering intent on a git-state other than `readonly`. API stages meet `ShipNothingGate`, Claude Code stages the guard hook of `ship_guard.rs`, every process the barrier of `ship_barrier.rs`. `launch::refuse_in_ship_nothing` refuses a Codex CLI stage and an action role (`pull_request`, `merge`, `release`) | Nothing |
| Writes confined | A mission's `exec_isolation = "sandbox"` | Nothing |
| A budget | `runs.budget_usd`: the gate between stages, the stop inside an API stage, `--max-budget-usd` for Claude Code. Scope budgets through `Db::check_budget` | A cap over many runs |
| Runs without a person | Routines fire crews into fresh worktrees and run the project's setup script headless (`routines::run_setup`, 10 minutes). A First build runs with no gate until its last stage (`runs.posture = 'first_build'`) | A crew's gates still wait for the director in every other run |
| Cost per stage | `spend_events` rows of surface `direct`, keyed to the stage (`source_id`), written by `Db::record_direct_spend`; `project_id` is on the row, so the spend survives the workspace | A durable mark that a row was an eval |
| Turns | `run_stages.max_iterations` is the cap. The turns a stage used are not stored (`cli_runner` reads `num_turns` from Claude Code's result and drops it after one check) | The count |
| CLI version | Probed and cached (`agent_adapter`'s version cache), shown by Readiness. Not stored with a stage; the provenance entry in FEATURES lists it under "Not yet" | The record |
| A portable description of a crew | `crew::export` → the `*.octocrew.json` shape: stages as `StageDraft[]`, custom roles | A fingerprint of it, and of what surrounds it |
| An estimate before a run | `orchestrator/cost.rs::estimate_run`, from this Mac's history, re-priced at the chosen models; "rough" under 3 samples; unpriced never reads as $0 | The same over a set |

### 1.3 Four facts that shape the design

1. **A run belongs to a workspace, and its rows go with it.** `runs.workspace_id` is required and
   `ON DELETE CASCADE`. Run rows, stages and journals disappear with their workspace. So an
   eval's results cannot be read back from `runs` later: they are copied into tables of their
   own when each run ends.
2. **A ship-nothing run is not a Build run.** Under the posture a command must be plain
   (`permissions::plain_command`), a Claude Code stage loses `WebFetch`, `WebSearch`, MCP tools
   and skill shell commands, and an API stage is offered only MCP tools marked read-only. An
   eval therefore measures a crew **under ship-nothing rules**. Two configurations measured that
   way can be compared with each other. Neither number predicts the pass rate of a Build
   mission.
3. **Run history sync would carry eval runs off the Mac.** With `history.sync` on (Pro, opt-in),
   `sync.rs` sends run metadata, journals, artifacts and diffs. An eval run is a run. Unless it
   is excluded, turning on evals would add data to that flow.
4. **A worktree shares the repository's refs and objects.** A task taken from a merged mission
   has its accepted result somewhere in that repository. An agent that runs `git log --all` in
   its worktree can find it. Section 5.4 says what the design does about it and what it cannot.

## 2. The design in brief

- An **eval set** belongs to a project. It holds **tasks**. A task is a starting commit, a
  brief, and **checks**.
- An **eval run** runs one **configuration** (a crew as it would be launched, plus what surrounds
  it) against the set: each task, a few times, each time in a new worktree made from the task's
  commit, in a mission that ships nothing, sandboxed, under a budget. Each of those is an
  **item**.
- When an item's crew ends, the checks are computed: the repository's tests, the acceptance
  criteria as judged by a reviewer stage that is not part of the crew, the diff's scope, the
  crew's own review verdict, and the cost, time and turns from the ledger. The results are
  copied to the eval's own tables and the worktree is removed.
- A **comparison** takes two eval runs of the same set and says, in words that claim no more
  than the runs show, whether B did better, worse, or neither. It is computed when asked and
  never stored.
- It lives in one room, **Evals**, opened like the Logbook. The launcher shows a crew's last
  result, Readiness says which Claude Code version the user's evals last ran on, and a crew
  report suggestion can be tested before it is taken.
- Everything is local. Nothing new leaves the Mac, and eval runs are kept out of history sync.

## 3. Concepts and data

### 3.1 Stored, all additive

New tables, created with `CREATE TABLE IF NOT EXISTS` in `Db::migrate`, as every table is. No
existing table is rebuilt, no existing column is renamed or re-typed.

**`eval_sets`**: `id`, `project_id` (FK, cascade), `name`, `judge_model`, `judge_substrate`
(`api`/`cli`), `judge_effort`, `repeats` (default 3), `threshold_points` (default 10),
`item_budget_usd`, `test_timeout_secs` (default 600), `created_at`, `updated_at`, `archived_at`.

**`eval_tasks`**: `id`, `set_id` (FK, cascade), `position`, `rev` (starts at 1), `title`, `brief`,
`source_kind` (`manual` / `mission` / `story`), `source_ref` (a mission id or an issue key; a
label, never followed at run time), `start_commit`, `reference_commit` (the accepted result;
null for a task with none), `criteria` (JSON array of strings), `test_command`, `scope_globs`
(JSON array), `required` (JSON: which checks must pass), `tests_at_start` (`pass` / `fail` /
`not_run`), `enabled`, `created_at`, `updated_at`.

**`eval_runs`**: `id`, `set_id` (FK, cascade), `label`, `pipeline_id` (a label; the pipeline may
be edited or deleted later), `config` (JSON, 3.3), `environment` (JSON, 3.3), `fingerprint`,
`repeats`, `budget_usd` (never null), `item_budget_usd`, `concurrency`, `status` (`queued` /
`running` / `waiting` / `stopped` / `capped` / `done`), `stop_reason`, `estimate` (JSON: what
was shown before Begin), `created_at`, `started_at`, `finished_at`.

**`eval_items`**: `id`, `eval_run_id` (FK, cascade), `task_id`, `task_rev`, `task_snapshot` (JSON:
the task as it ran), `repeat`, `status` (`queued` / `preparing` / `running` / `checking` /
`settled`), `outcome` (3.4), `passed` (null until settled, null for a void item), `workspace_id`,
`run_id`, `crew_cost_usd`, `judge_cost_usd`, `unpriced` (0/1), `wall_secs`, `turns` (null when a
stage didn't report them), `gates_removed`, `refused_calls`, `files_changed`, `files_outside`,
`diff_stat`, `diff_snapshot` (the diff text, up to 256 KB, else null), `started_at`,
`finished_at`.

**`eval_checks`**: `id`, `item_id` (FK, cascade), `kind` (`tests` / `criteria` / `scope` /
`review` / `caps`), `required` (0/1), `outcome` (`pass` / `fail` / `not_run` / `error`), `detail`
(JSON: an exit code and the last 8 KB of output; each criterion with the judge's answer and
evidence; the files outside scope; the cap that was passed).

New optional columns, each added with `add_column_if_missing`, each null or 0 on every existing
row, none read positionally:

| Column | Meaning | Null means |
|---|---|---|
| `workspaces.eval_item_id TEXT` | This worktree was made for an eval item | An ordinary workspace |
| `run_stages.turns INTEGER` | The turns the stage used (API rounds; Claude Code's `num_turns`) | Not reported |
| `run_stages.cli_version TEXT` | The CLI version the stage ran on | Not recorded, or an API stage |
| `spend_events.eval_run_id TEXT` | The row was spent by an eval | Ordinary spend |
| `eval_sets.baseline_run_id TEXT` | The eval run comparisons start from | None pinned |

Existing columns that take one more value: `runs.posture` gains `eval` (today `first_build` or
null; `first_build` code compares for equality, so it ignores the new value), and
`missions.intent` gains `eval` (`mission::INTENTS`). `mission::delivers("eval")` is false, so
`mission::ships_nothing` holds for it with no new code path: the posture is derived from the
stored axes, as it is today. An older build that meets these rows loads them: validation applies
when a row is created, not when it is read.

Every stored-data change lands with a test that opens a database of the old shape (the tables
and columns of the commit before the slice) and reads it.

### 3.2 A task changes; a result doesn't

Editing a task's brief, commit, criteria, test command or scope adds 1 to `rev`. An item stores
the `task_rev` and a `task_snapshot` it ran with. A comparison pairs items only on the same task
at the same `rev`; the others are left out and counted in the result ("2 tasks changed between
these runs and were left out"). Deleting a task keeps the items that ran it.

### 3.3 A configuration, and what surrounds it

`eval_runs.config` is everything the user chose:

- the crew as it runs: `crew::export`'s stages and custom roles, with the launcher's model and
  substrate overrides applied, after the eval's own changes to it (4.2);
- the judge (model, substrate, effort) and a SHA-256 of its prompt;
- the instruction overlay, if any (4.5): the ref and the commit it resolved to.

`eval_runs.environment` is what the user did not choose in the sheet but which can change a
result:

- Octopush's version;
- the Claude Code and Codex versions, when the crew has a stage on them;
- a SHA-256 of each role prompt the crew's stages use (built-in prompts are upserted on every
  migrate, so an app update can change them);
- a digest of the user-level skills (names and content hashes, from the `skills/` module's own
  listing);
- the commit of the default branch's `REVIEW.md` the reviews followed.

`fingerprint` is a SHA-256 (the `sha2` crate, already a dependency) over the canonical JSON of
both. The JSON is kept, not only the hash, so a comparison can say **what** differs: "Implement:
claude-sonnet-5-5 → claude-haiku-5-5" or "Claude Code 2.1.330 → 2.1.340".

A CLI version is not something the app can switch. Comparing two versions is before and after:
run the set, update the CLI, run the same configuration again. The two eval runs then differ in
`environment` only, and the comparison says so.

### 3.4 An item's outcome

| Outcome | When | Counts as |
|---|---|---|
| `completed` | The crew's last stage finished | Passed if every required check passed |
| `halted` | A stage failed, or used its turns | Not passed |
| `asked` | The crew asked the director a question (`ask_director`) | Not passed |
| `over_budget` | The item's own cap stopped it | Not passed |
| `held` | The secret guard held a stage | Not passed |
| `refused` | A stage can't run in a mission that ships nothing | Void: the eval run doesn't start (4.2) |
| `setup_failed` | The worktree or the setup script failed | Void |
| `stopped` | The user stopped the eval run, a scope budget was reached, or the app quit mid-item | Void |

A void item is in neither the numerator nor the denominator, and every result says how many
there were. Nothing answers a question for the user and nothing resumes a halted stage: a crew
that needed either did not finish the task on its own, and that is the measurement.

### 3.5 What is never stored

No API key, provider URL or token. No copy of the repository's files other than the diff
snapshot. Nothing from `~/.claude`. The Epiku or Jira story is not linked live: its text is
copied into the task when the user accepts it (5.2).

## 4. A run

### 4.1 The checkout

For each item, in order:

1. **Preflight.** The starting commit exists (`git cat-file -e <sha>^{commit}`). Free space on
   the home volume is above `LOW_DISK_BYTES` (2 GB, the launcher's own line). The eval run's
   remaining budget covers the item's cap.
2. **Branch and worktree.** A new `git_ops::create_branch_at(repo, name, commit)` makes
   `octopush-eval/<8 characters of the item id>` at the task's commit; `workspace::create`'s
   provisioning makes the worktree under `.octopus-worktrees/`, as for any workspace. The row
   gets `eval_item_id`, `managed = 1` and `created_branch = 1`. Settling the item removes the
   worktree and the branch (4.4), which leaves the repository as it was.
3. **Overlay**, if the configuration has one (4.5), committed as one local commit. The item's
   diff is measured from the commit the crew starts on, so the overlay is never counted as the
   crew's work.
4. **Mission.** `mission::create` with intent `eval`, `git_isolation = "ephemeral"` and
   `exec_isolation = "sandbox"`. The sandbox is not a choice in the sheet.
5. **Setup.** The project's saved setup script (`projects.setup_script`), run headless as a
   Routine's is (`routines::run_setup`, 10 minutes), with the barrier's environment
   (`ship_barrier::test_command_env`). A failure settles the item as `setup_failed`.
6. **The run.** `Db::create_run_on` with the configuration's overrides, then the eval's changes
   to the run's own stage copy (4.2), `posture = 'eval'`, `budget_usd` = the item's cap, and
   `orchestrator::launch::launch_run`: the one guarded path every run takes.

`Db::list_workspaces` gains `AND eval_item_id IS NULL`. That one function feeds the rail, the
palette, the collision radar, the `octopush-mcp` tools and the template code (28 callers today),
so none of them sees an eval worktree. `Db::list_archived_workspaces` gets the same filter, so a
settled item is not offered for restore. `Db::get_workspace` still returns it by id, which the
orchestrator needs. `Db::list_missions` leaves out intent `eval` the same way. A test lists all
three with an eval item present.

### 4.2 The crew as an eval runs it

A run's stages are a private copy (`run_stages`). The eval changes the copy and never the
pipeline:

- **Action stages are left out.** A stage whose role's environment is `Action` commits, pushes
  or publishes by design, and `ship_nothing_stage_refusal` refuses it. The eval drops it, with
  its loop edges, and the eval run's sheet says so before Begin: "Pull request is left out: an
  eval ships nothing." The crew is measured up to its last stage that stays on the Mac.
- **A Codex CLI stage stops the eval before it starts**, with the launch's own sentence
  ("…Octopush can't check what its commands send"). The sheet shows it as the reason Begin is
  off. OpenAI and local models on the **API** substrate run, so a crew that mixes vendors
  through API stages can be evaluated today. Evaluating a Codex CLI stage waits for the barrier
  to cover Codex. That is outside this epic.
- **Gates don't wait.** Every `checkpoint` is cleared and every gated loop becomes automatic.
  The count goes to `eval_items.gates_removed` and the run's journal says it once: "This is an
  eval. Its N gates were removed: nothing it produces is kept." This is the one behaviour that
  needs the owner's word (question 2).
- **The judge is appended** as the last stage (6.3).

The `eval` posture decides two parks on its own, the two a First build also decides
(`first_build::auto_decision`): a review loop at its cap, and a review with no verdict a machine
can read, both continue. The stages after them still have to run for the item to be measured,
and both are recorded on the item. Every other park settles the item with the outcome of 3.4.
One park is not the crew's doing: a Claude plan limit. The item waits for the window as any run
does (`plan_wait.rs`), and the eval run's status reads `waiting`.

`launch::refuse_in_ship_nothing` treats `posture = 'eval'` as it treats a First build: ship
nothing whatever the mission row says. So a mission row that was changed or can't be read never
loosens an eval.

### 4.3 The scheduler

A tick beside the Routines one (`routines::spawn_routine_scheduler`'s 30 seconds). For each eval
run that is `running`:

- settle every item whose run has ended (4.4);
- while fewer than `concurrency` items are in flight and the budget allows, start the next
  queued item (4.1), tasks in order, repeat 1 of every task before repeat 2 of any, so a run
  stopped early still covers the whole set.

All state is in the database, so a restart continues where it stopped. An item left `preparing`
or `running` whose run is gone or was aborted by the quit settles as `stopped` and is queued
once more; a second loss stays void.

**Concurrency.** Each item goes through `launch_run`, so today's rules hold with no new code:
one run at a time without `runs.parallel`, the user's own runs included. With it, the sheet
offers 1 to 4, default 2. An eval run that ran more than one at a time says so beside its wall
times, since items share the machine.

**The app must be open.** The scheduler runs in the app. An item already started finishes in the
background where runs are detached. The next one starts when Octopush is open again.

**No pings per item.** Crew notifications are off for a run with the posture. One notification
when the eval run ends or stops.

### 4.4 Settling an item

1. Read the run: status, the stages' cost, tokens, `turns`, `refused_calls`, timestamps, the
   crew's last review verdict (`attestation::stage_verdict`). The crew's cost and wall time
   leave the judge stage out; the judge's cost is its own column.
2. Take the diff from the commit the crew started on to the worktree as it is, uncommitted
   changes included.
3. Compute the checks (section 6) and write `eval_checks`.
4. Write the item, with `passed`.
5. Set the mission to `done`. An ephemeral mission that ends takes its worktree with it: the
   existing rule in `commands::update_mission`, through `archive_workspace_with`. The eval then
   deletes the item's branch, which an archive alone would keep, so no `octopush-eval/` branch
   outlives its item. The workspace row stays, archived, so the run's journals can still be
   opened from the item.

**Retention.** Journals are large. The workspace rows of the latest 5 eval runs of a set are
kept; older eval runs keep their items and checks, and their workspace rows are deleted (the
runs and journals go with them). The item then reads "The journals of this run were cleared."
Deleting an eval run deletes its workspaces at once. Spend rows are never deleted.

### 4.5 Instructions from another commit: the overlay

A task's commit fixes the repository's own instructions as they were then: `CLAUDE.md`,
`AGENTS.md`, `.claude/skills/`, `.claude/agents/`, `.claude/commands/`. A crew's role prompts
and stage instructions are in the configuration, so they can be compared with nothing more. A
change to the repository's instructions or skills cannot, unless old tasks can run with new
instructions.

The overlay does that. A configuration may name a ref (the default branch, by default). When the
checkout is made, the paths above are replaced with that ref's versions and committed locally as
one commit. The list of paths is fixed in code. The ref is resolved to a commit when the eval
run is created and the commit is stored, so every item of the run uses the same files.

Repository hooks and MCP servers at the task's commit (`repo_hooks.rs`) follow their existing
approval rules. The overlay never brings in `.claude/settings.json` or `.mcp.json`.

## 5. Tasks

A task is made in a sheet (`ModalShell`). For every source the sheet is a review: it shows the
brief, the commits, the criteria and the test command, and saves nothing until the user
confirms. This is the rule crew import already follows.

### 5.1 From a finished mission

The sheet lists the project's missions that are `done` or archived and have a run with a brief.
For the chosen one it proposes:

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
and the eval that runs it ships nothing in a sandbox.

### 5.3 Written by hand

Title, brief, starting commit (a branch or id, pinned as an id on save), criteria, test command,
scope globs.

### 5.4 Checking a task, and the answer in the repository

**Check this task** runs the test command at the starting commit, in a checkout made the way an
item's is, with no crew. The result is stored (`tests_at_start`). When the tests already fail
there, the sheet says: "The tests fail at this commit before any crew runs. This check can't
tell a crew's work from where it started." The tests check is saved as not required until they
pass at the start.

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
| `tests` | Yes, when the task has a test command and the tests pass at the start | A command, exit code 0 |
| `criteria` | Yes, when the task has criteria | The judge (6.3) |
| `scope` | No | Arithmetic over the diff |
| `review` | No | The crew's own last review verdict |
| `caps` | Yes, when the task sets a cap | Arithmetic over the ledger |

### 6.1 Tests

The task's test command, run in the item's worktree after the crew ends, through the path
Review's Run tests uses in a ship-nothing mission (`ship_barrier::test_command_env`,
`test_command_script`), with the set's timeout (10 minutes by default; Review's own is 60
seconds). The check keeps the exit code and the last 8 KB of output. A timeout is `error`, not
`fail`, and reads "The tests didn't finish in 10 minutes."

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
  `read_only::role_is_read_only` holds and every layer of the read-only rule applies. It may
  read the worktree and run commands. It never edits.
- **Appended to the run's stage copy** as the last stage: no gate, no loop, its parents the
  crew's last stages. One run per item, so the launch rules count an item once.
- **Its input is its own.** A stage normally gets a dossier of what earlier stages wrote. The
  judge gets only the task's brief, the numbered criteria, the diff, and the default branch's
  `REVIEW.md` as the rubric (the reader review stages already use). It does not get the crew's
  plan, its review or its hand-offs, nor the crew's name or the stages' models. Read in the
  code: the dossier is built in `Orchestrator` (`StageInput`); slice 11 adds the judge's branch
  there.
- **Its answer is structured.** On the API substrate it calls a `submit_judgement` tool with one
  entry per criterion: `met`, `not_met` or `unclear`, and one sentence of evidence. On the CLI
  substrate, where there is no such tool, it ends with one line per criterion,
  `CRITERION <n>: MET|NOT_MET|UNCLEAR`, read by a parser in the manner of `parse_verdict`. The
  check passes when every criterion is `met`. `unclear` does not pass and is shown as "couldn't
  tell". No answer a machine can read is `error`.
- **One judge per set.** The judge's model, substrate and effort are the set's, not the
  configuration's. Two eval runs judged differently are not compared on criteria: the comparison
  refuses with "These runs were judged by different models."
- **Its cost is booked and shown apart** from the crew's (`judge_cost_usd`).

A model judging a model is a measurement with its own noise. The result always names the judge
("judged by claude-sonnet-5-5"). The same configuration run twice shows the set's noise, the
judge's included (7.4).

### 6.4 Review, caps, and the measures

`review` is the crew's own last review verdict: `pass`, `fail` for changes requested, `not_run`
for a crew with no review or no readable verdict. It is the crew grading itself, so it is shown
and never required by default.

`caps` passes when the item stayed under the task's optional `max cost` and `max minutes`.

Every item carries its measures whether or not a check uses them: the crew's cost (the sum of
its stages' ledger rows, every attempt), wall time (first stage start to last crew stage end),
turns (the sum of `run_stages.turns`; null when any stage didn't report), refused calls, and the
gates removed. A cost with an unpriced stage is not a number: the item is marked `unpriced` and
left out of every cost figure, as the estimator and the crew report already do.

## 7. Comparisons

### 7.1 What is compared

Two eval runs of the same set, A and B. The tasks in common are those both ran at the same
`rev` with at least one item that is not void. For each such task and each side, the task's
**rate** is its passed items over its items that are not void. The side's rate is the mean of
its task rates, so every task weighs the same whatever its repeats.

The difference is B's rate minus A's, in percentage points. For cost and time: per task, the
median over the items that are not void (and priced, for cost), then the mean of the per-task
differences.

### 7.2 Noise or change

A resampling interval, computed locally by a pure function (`evals/stats.rs`):

- 4,000 resamples. Each draws the common tasks with replacement, and inside each drawn task
  draws each side's items with replacement. This counts both the spread between tasks and the
  spread between repeats of one task.
- The interval is the 2.5th to the 97.5th percentile of the resampled differences.
- The generator is a small one of our own, seeded from the two eval run ids, so the same two
  runs always give the same answer.

The classes, and the only sentences the app may use for them:

| Class | When | The sentence |
|---|---|---|
| `too_few` | Under 8 tasks in common | "Too few tasks to say. 8 or more are needed." |
| `same_config` | The two fingerprints are equal | "The same configuration, run twice. This is how much the set moves by itself." |
| `none_shown` | The interval contains 0 | "No difference these runs can show." |
| `lower` | The whole interval is below 0, the difference smaller than the threshold | "B passed fewer runs than A, by less than your threshold of 10 points." |
| `regression` | The whole interval is below 0, the difference at or past the threshold | "B passed fewer runs than A." |
| `higher` | The whole interval is above 0 | "B passed more runs than A." |

Under the sentence, always: the counts ("A 26 of 30 runs · B 19 of 30 · 10 tasks, 3 runs each"),
the difference and the interval in mono ("−23 points, between −40 and −7"), and for `none_shown`
what the runs could have shown ("These runs could show a difference of about 18 points or
more"). The floor of 8 tasks mirrors the crew report's `MIN_RUNS`: below it nothing is said.

With one run per task the method still works, and the result adds: "1 run a task: a task that
passes only sometimes reads as a change here."

### 7.3 What the wording never does

- It never says "significant", "proven", "better model" or "worse model". It says what
  happened on these tasks in these runs.
- It never gives one blended score. Pass counts, cost and time stay separate. A cheaper crew
  that passes fewer runs is shown as exactly that, and the user decides.
- It never hides what was left out: void items, unpriced items, tasks whose `rev` differs and
  items flagged in 5.4 are counted in the result.
- When more than one thing differs between A and B, it lists them and adds: "More than one
  thing changed. These runs can't say which one made the difference."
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

### 7.5 A baseline

A set may pin one eval run as its baseline (`eval_sets.baseline_run_id`). A new eval run is then
compared with it when it ends, and the launcher and Readiness use that comparison. Nothing
changes a crew on its own: a regression is a line the user reads.

## 8. What the person sees

### 8.1 Where it lives

An eval set spans a project's workspaces and outlives all of them, so it cannot live in one
workspace's Canvas or Companion. The design system gives that kind of thing a **room**
(`OverlayRoom`, `docs/design-system.md` "Full-screen rooms"), as it does for Mission Control and
the Logbook. Evals is a third room. It adds no top-level chrome: no new rail entry, mode or bar.
It opens from the command palette ("Open Evals"), the launcher's evals line (8.4), the Readiness
note (8.5) and Mission Control's card (8.6). No keyboard shortcut in this epic.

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
  tone (sage passed, rouge not passed, mute void; never brass). Headings in the label voice.
  Rows enter with `.octo-rise-in`. **Add a task** is a ghost `Button` that opens a `MenuSurface`:
  "From a finished mission", "From a story", "Write one".
- **Runs**: one card per eval run, newest first: the label, the crew, what differs from the
  baseline (the fingerprint's differences, at most two, then "+ N more"), "22 of 30 runs passed",
  the median cost a run, the total spent of the cap, the date. A running one shows its items as
  `StageDots` filling in, and a quiet **Stop**. It never takes the beacon, since nothing in an
  eval waits for the director. A card opens the run: a row per task, a dot per repeat. A dot
  opens the item: its checks with their evidence, its measures, the diff's stat, and **Open the
  run** (a quiet `Button`) for the journals.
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
- **Repeats** (a `Stepper`, the set's default);
- **Instructions**: "As each task's commit has them" or "From main" (4.5);
- **At most**: the cap in dollars, required, with the estimate beside it (section 9);
- **A task at most**: the item cap, prefilled;
- with `runs.parallel`, **At a time** (1 to 4);
- the notes that stop it, each one sentence: a Codex CLI stage, low disk, no tasks enabled, a
  starting commit that no longer exists;
- **Begin the eval run**, the sheet's ceremonial CTA: it starts something and spends money. It
  is the sheet's only one, with `disabledReason` and the reason repeated in a line beside it.

The phrase joins the list of ceremonial CTAs in `CLAUDE.md` rule 4 and `docs/design-system.md`
§4 in the PR that ships it. Everything else in the room is an everyday sans `Button`.

Motion: the sheet through `ModalShell`; the tabs' content with `.octo-fade-in`; rows with
`.octo-rise-in`; an item's detail opens with the grid-rows idiom; dots reveal with
`.octo-pop-in`. No new animation. All copy is English. Tokens only: the tones are the `outcome`
tones `StageDots` has, and no colour is added.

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
it on your evals**, when the project has a set. It opens the run sheet with the suggested crew
filled in. A right-sizing suggestion can then be measured before it is taken.

### 8.5 Readiness: tested on your evals

Readiness is about the Mac and an eval set is a project's, so the note names the project. Under
the Claude Code row, a sage note in the place the `recommended` notes take, shown only when a
project has an eval run whose crew had a Claude Code stage:

- `Tested on your evals: 2.1.340 · 22 of 30 runs passed in <project> · Dec 19` when the installed
  version is the one the latest such eval run recorded;
- `Not tested on your evals yet. Your last eval run in <project> used 2.1.330.` with a quiet
  `Button`, **Open Evals**, when it differs.

It is a note. It never changes a row's status, never blocks and never warns a stage. The Codex
row gets the same note once a Codex stage can be evaluated. The tables in `agent_adapter.rs`
stay what they are. The note adds the user's own evidence beside them.

### 8.6 Mission Control, the Logbook and Usage

- **Mission Control**: one card in **In flight** per eval run in progress: `Evals · <set> · 12
  of 30 · $2.10 of $8.00`, with Stop under the pointer. A click opens the room. It never joins
  **Needs you**.
- **Usage** (Settings › Usage): eval spend is in `spend_events`, so every total, chart and
  budget already counts it. One line is added under the totals when there is any: `of which
  evals: $6.40`.
- **The Logbook**: eval missions are left out of the per-mission table. One row, *Evals*,
  carries their spend. An eval never adds to **saved**: its runs book what they cost and claim
  no saving.

## 9. Cost

- **Before Begin.** The sheet's estimate is the launcher's (`estimate_run`), for the crew as the
  eval runs it, times the tasks and repeats, plus the judge. Once the set has items, a task's
  own past items are the samples. The line reads `est. $4.20–$9.80 · 30 runs` and adds
  `· rough` under 3 samples a stage, as the launcher does. An unpriced model is left out and
  named, never counted as $0, and the line says the cap can't be enforced for it.
- **A Claude plan.** For a Claude Code stage on a subscription, the line adds: "Claude Code
  stages run on your Claude plan and count against its window." A plan limit makes the eval run
  wait, not fail.
- **A cap is required.** An eval run doesn't start without **At most**. Before each item the
  scheduler checks that what was spent plus the item's cap fits. When it doesn't, the eval run
  ends as `capped`: the items done stand, and **Continue with more** (a ghost `Button`) raises
  the cap and goes on. This is a deliberate decision, as approving a budget park is today.
- **A cap per item.** `runs.budget_usd` on each item's run, enforced as today. Default: twice
  the high end of the task's estimate.
- **Scope budgets hold.** The daily and monthly caps count eval spend. When `check_budget` parks
  a stage for a scope cap, the eval run stops with that reason ("Today's global cap is spent")
  and the remaining items stay queued, not failed.
- **Every dollar is booked.** Stage spend goes through `record_direct_spend` unchanged, so it is
  in the ledger the moment it is spent, with `eval_run_id` on the row. The judge is a stage, so
  its cost is booked the same way. Deleting an eval run deletes no spend row.
- **Savings.** An eval run's cost never enters a savings figure (8.6).
- **After.** Every eval run shows `crew $7.20 · judging $0.90 · $8.10 of $10.00`.

## 10. Security

- **Ships nothing, three times.** The mission's axes (`eval`, `ephemeral`) make
  `mission::ships_nothing` true. The run's posture makes `refuse_in_ship_nothing` hold whatever
  the mission says. The crew's copy has no action stage. API stages run behind
  `ShipNothingGate`, Claude Code stages behind the guard hook (which fails closed), every
  process behind the barrier, with the tokens the barrier scrubs. None of that code changes.
- **Sandboxed, always.** Writes are confined to the item's worktree. An eval has no "this Mac"
  choice.
- **A past mission re-runs nothing.** Only its brief and two commit ids are taken (5.1). Its
  crew, decisions and commands are not replayed.
- **Text from elsewhere is data.** A story's text becomes a brief only after the user reads it
  in the sheet, and the crew that gets it can't publish. A task's test command is the user's.
  The setup script is the project's saved one.
- **Credential guards unchanged.** The barrier's environment, the askpass refusers, the secret
  guard and the trust list are not touched. Setup and test commands start behind the barrier.
- **The repository is left as it was.** One branch and one worktree per item, both removed when
  the item settles. The main checkout and other workspaces are never written.
- **Not reachable from `octopush-mcp`.** No tool creates or starts an eval run. Starting one
  spends money, so it stays in the app, as firing a Routine does.
- **Crew files.** An eval runs a crew from the user's library. A crew file in the repo is
  imported through the existing review sheet first, as today.

## 11. Where data goes

Nowhere new.

- The eval tables and the new columns are in the local SQLite database.
- **History sync leaves eval runs out.** `sync.rs` skips a run whose posture is `eval`, in the
  slice that adds the posture, with a test that fails if such a run is offered to the sync. The
  eval tables are never synced.
- Model providers receive what a crew run sends them today: the user's own configured services,
  nothing more. A local model receives it on the Mac.
- The tracker is read once, when the user makes a task from a story (5.2), through the existing
  read. Nothing is written to it.
- No telemetry. A design that needed anything else to leave the Mac would stop here and ask.

The Privacy pane's text is the owner's (question 3).

## 12. What can't be guaranteed, after every slice

- **An eval score is not a Build score** (1.3, fact 2). The room's help line says it: "Evals run
  under ship-nothing rules, in a sandbox, without gates. Compare evals with evals."
- **A crew can find a past task's accepted result** in the repository's objects (5.4). The flag
  catches the plain ways only.
- **The judge is a model.** Its answers move. The set's own noise (7.4) includes it, and every
  result names it.
- **Flaky tests** read as a crew's failure. "Check this task" runs them once. A task whose
  repeats disagree under one configuration is marked "mixed", so it can be fixed or turned off.
- **The world moves under a pinned commit.** A dependency install at an old commit can resolve
  differently later, a provider can change a model behind the same name, and the Mac's load
  changes wall time. Two eval runs made a week apart differ in more than the fingerprint shows.
  Runs made close together compare best, and the comparison shows both dates.
- **A CLI version is compared before and after**, never side by side (3.3).
- **Turns are missing** where a CLI doesn't report them. They then read "not reported", never 0.
- **A small set says little.** Under 8 tasks the app gives no verdict. Above it the interval is
  still wide.
- **A setup script and a test command run on the Mac** with the user's permissions inside the
  sandbox and behind the barrier: the same exposure as a Routine's setup today.

## 13. Look ahead

- **Longer autonomous runs.** As runs get longer a person reads less of each one, and the
  evidence has to come from somewhere else. An item already has no gate and a hard cap. The
  same tables can hold a task that takes hours: the caps and the scheduler don't assume
  minutes.
- **More agents per developer.** The scheduler is a queue with a concurrency cap. Raising the
  cap, or running a set overnight from a Routine, is a later slice. It is not sliced here
  because an unattended eval spends money with nobody watching, and that deserves its own
  budget rule.
- **Cheaper and local models.** This is where evals pay off most. "Can the review stage run on a
  local model?" becomes: run the set with that one stage swapped and read the comparison. A
  local model costs $0 on the ledger (`ModelPrices::FREE`), so the comparison shows the trade
  plainly: runs passed against dollars. Local items are also the cheapest way to add repeats.
- **Stricter review and provenance.** An eval run can be exported later the way a run is today:
  an in-toto Statement with a predicate of its own (`https://octopush.sh/attestation/crew-eval/v1`),
  naming the set, the fingerprint, the counts and the judge. Local file only. Not sliced.
- **Sealed checkouts.** A checkout that is its own repository, sharing objects but holding one
  ref at the task's commit, would leave no ref to later history. It changes what a workspace is
  (the rubric reader, the collision radar and worktree removal all assume a worktree), so it is
  designed here and not sliced. Build it if the flag of 5.4 fires in practice.
- **Held-out tests.** For a task from a merged mission, the tests the accepted result added can
  be run against the crew's work after it ends. They are the strongest check available and they
  never enter the crew's checkout. Not sliced: picking which files are tests needs a review
  step of its own.
- **Sets in the repo.** `.octopush/evals/*.octoeval.json`, imported through a review sheet as
  crews are, so a team shares its tasks. Not sliced.

## 14. Decisions

Decided by the designer, each with its reason. The PM may overrule any of them in review.

| # | Decision | Why |
|---|---|---|
| 1 | A room, not a mode or a Companion section | A set spans a project's workspaces. The design system gives app-scoped things a room. No new chrome. |
| 2 | An item is a real workspace, mission and run | Every guard (barrier, guard hook, sandbox, budget, plan wait, ledger) then holds with no second implementation. Hidden by one filter in `list_workspaces`. |
| 3 | Results are copied into eval tables | Runs cascade with their workspace (1.3, fact 1). |
| 4 | The judge is a stage appended to the item's run, with its own input | One run per item; the orchestrator runs it; its cost is a stage's. A separate run would count twice against the launch rules. |
| 5 | One judge per set; runs judged differently are not compared on criteria | A change of judge is a change of ruler. |
| 6 | Comparisons are computed, never stored | A stored verdict goes stale when the method improves. |
| 7 | No blended score | A weight between quality and cost is the user's call, not the app's. |
| 8 | No verdict under 8 tasks | The crew report's rule: below it nothing is said. |
| 9 | `regression` needs the interval and the threshold | Either alone flags noise or trivia. |
| 10 | No auto-answer, no auto-resume | A crew that needed the director didn't finish alone. That is the result. |
| 11 | Eval runs are left out of the crew report and the estimator's samples | They repeat the same tasks and would crowd out real work. A task's own estimate uses its own items. |
| 12 | A Codex CLI stage stops the eval | The barrier can't check it today. Dropping the stage silently would measure another crew. |
| 13 | A cap is required | An eval is many runs with nobody watching each one. |
| 14 | No MCP tool starts an eval | Starting one spends money. |
| 15 | Behind `settings.json` `evals` until slice 8 | Tasks with no way to run them is half a feature. The flag follows `talkEngine`'s precedent (`serde(default)`, off). |
| 16 | The eval scheduler runs in the app | It needs no new process. An item in flight can still finish detached. |

## 15. Questions for the owner

Only what is the owner's to decide (VISION §8). Everything else is decided in section 14.

1. **Free or Pro.** Nothing in the slices changes a boundary: every item goes through
   `launch_run`, so today's rules apply as they are. Without Pro an item counts as one of the
   month's 25 Direct runs and runs one at a time. That makes evals reachable on Free and small
   in practice: a 5-task set with 3 repeats is 15 of the month's runs. The owner chooses among:
   (a) keep that; (b) evals are Pro; (c) Free gets one set with a cap on tasks and repeats and
   items don't count against the 25, while comparisons, baselines and more sets are Pro. Whatever
   the answer, the ship-nothing posture and the sandbox stay on for everyone (VISION §3.4). The
   answer is needed before a version with slice 8 is promoted to stable. `entitlement.rs` is not
   touched until then.
2. **An eval run has no gates.** VISION §3.1 says a human gate is never removed, with one
   exception, the First build. An eval item removes a crew's gates. The case for a second
   exception: the budget is set before it starts, it ships nothing in a sandbox, nothing it
   produces is kept, and it ends in something the person reads. This design does not settle the
   conflict. It needs the owner's yes and an edit to §3.1 by the owner or under `agent-ok`.
   Slices 1 to 3 don't depend on it. Slice 4 onward does. **If the answer is no**, the fallback
   is: gates stay, an item waits at each gate in Mission Control's Needs you, and an eval run of
   30 items asks for a decision 30 times or more. It would work, and few people would use it.
3. **The Privacy pane's sentence.** Nothing new leaves the Mac, and the pane should say so. The
   proposed text, for the owner to approve or change: "Evals run on this Mac. Their tasks,
   results and runs are never sent anywhere, and eval runs are never part of run-history sync."
   Privacy copy is a human-only area, so the slice that adds it needs `agent-ok`.

## 16. Tests

Per slice in section 17. Across them:

- **Old data.** Every slice that adds a table or column has a test that builds a database with
  the schema of the commit before it, with rows, migrates and reads every row back.
- **Pure functions.** The fingerprint and its diff; the stage-copy transform (action stages
  dropped with their loop edges, gates cleared, loops automatic, the judge appended); the task
  proposals from a mission and a story; the criteria parser (both channels, wrong counts,
  duplicates, text after the lines); the scope check; the history scan of 5.4; the outcome
  table of 3.4; every sentence of 7.2 and every note of 7.3.
- **Statistics, with known answers** (`evals/stats.rs`): two identical sides give an interval
  around 0; a side that always passes against one that never does gives `higher`; 7 tasks give
  `too_few` whatever the data; the same input and seed give the same interval; an interval
  that excludes 0 with a small difference gives `lower`, not `regression`; void and unpriced
  items change no rate; a task with different `rev`s is dropped and counted.
- **The posture, on a real orchestrator with a scripted provider** (`test_support.rs`; the slice
  reads how the First build's tests drive a run and follows them): a crew with a gate runs to
  its end; a question settles `asked`; a turn cap settles
  `halted`; the item cap settles `over_budget`; a Codex CLI stage refuses before anything is
  created; a `pull_request` stage is absent from the copy; a run with the posture in a mission
  whose row says `build` is still refused an action stage.
- **Nothing leaks into ordinary surfaces.** With an eval item present: `list_workspaces` and
  `list_archived_workspaces` and `list_missions` don't return it; `stage_outcomes` and
  `stage_token_samples` don't count it;
  the sync is not offered it; no crew notification fires for it; the Logbook's `saved` doesn't
  move.
- **The ledger.** An item's spend rows carry `eval_run_id`; deleting the eval run leaves them;
  a scope cap stops the eval run and leaves the remaining items queued.
- **Git, in a temporary repository.** `create_branch_at`; an item's checkout is at the task's
  commit; the overlay replaces exactly the listed paths and the diff excludes it; settling
  removes the worktree and the branch, and `git branch --list 'octopush-eval/*'` is empty; the
  main checkout's HEAD, index and working tree are
  byte-for-byte as before.
- **Frontend (Vitest).** The room's three tabs and its empty and loading states; the task
  sheets; the run sheet's reasons for a disabled CTA; the launcher line's four states; the
  Readiness note's two; a lint test that the room uses no hex literal, no serif outside its
  headline and CTA, and no brass on a dot.
- **Not testable in CI:** a real Claude Code stage in an eval (no credentials in CI). The slice
  that first runs one records a manual check in its PR: the version, the crew, the item's
  outcome and the ledger rows.

## 17. Slices

One issue each, built in order, each a PR of at most about 800 changed lines with its tests.
Every slice updates `docs/FEATURES.md` for what it adds (marked "behind the `evals` setting"
until slice 8) and Appendix B for tables and columns. A changeset is owed from slice 8 on, when
the feature is visible by default. Slices that touch a human-only area say so.

1. **Record what a stage used.** `run_stages.turns` and `run_stages.cli_version`, written for
   every run, eval or not. *Accept:* an API stage stores its rounds, a Claude Code stage its
   `num_turns`, a stage that reports none stores null; a CLI stage stores the cached version.
   *Tests:* old-shape database; parser fixtures; null is not 0. No UI. FEATURES: the data model.
2. **Sets and tasks, stored.** `eval_sets`, `eval_tasks`, their commands (create, list, update,
   archive, reorder), validation (the commit exists, criteria and globs bounded, `rev` moves on
   an edit that matters), the `evals` setting. *Accept:* a task survives a restart; an edit to
   the brief bumps `rev`, an edit to the title doesn't. *Tests:* validation, `rev`, old shape.
3. **The room, and tasks written by hand.** The Evals room behind the setting, its Tasks tab,
   empty and loading states, the "Write one" sheet, the palette entry. *Accept:* the room
   follows the room rules (`expectRoomHeader` passes), one serif headline, English copy.
   *Tests:* Vitest for the tab, the sheet and its validation; the lint test.
4. **The eval checkout and posture.** `git_ops::create_branch_at`; `workspaces.eval_item_id` and
   the listing filters; intent `eval` and the `list_missions` filter; `posture = 'eval'`
   with the stage-copy transform and its two automatic continues; the ship-nothing refusal for
   the posture; history sync skipping the posture; no crew notification; left out of
   `stage_outcomes` and `stage_token_samples`. No UI. *Accept and tests:* the posture, leak and
   git tests of section 16. **Needs question 2 answered, and `agent-ok`** (it changes what the
   sync is offered, a data flow, by narrowing it).
5. **Eval runs, stored and estimated.** `eval_runs`, `eval_items`, `eval_checks`,
   `spend_events.eval_run_id`; the config, environment and fingerprint; the estimate; the
   command that creates an eval run with its items queued, refusing without a cap or with a
   Codex CLI stage. *Accept:* the same crew gives the same fingerprint twice; one changed model
   gives a diff of one line. *Tests:* fingerprint and diff; estimate with history, rough and
   unpriced; old shape.
6. **The scheduler.** The tick; the item lifecycle of 4.1; concurrency; the eval cap, the item
   cap and scope budgets; the plan wait; restart recovery; settling with outcome and measures
   (no checks yet); cleanup and retention; Stop and Continue with more. *Accept:* an eval run
   over a scripted provider ends with every item settled and the repository as it was.
   *Tests:* the ledger and recovery tests of section 16.
7. **Checks that need no model.** `tests` (the barrier's environment, the timeout), `scope`,
   `caps`, `review`; "Check this task" and `tests_at_start`; the history scan of 5.4.
   *Accept:* a failing test command fails the item; tests failing at the start make the check
   not required, with the sentence of 5.4. *Tests:* each check; the scan's fixtures.
8. **Running one: the sheet and the Runs tab.** The run sheet of 8.3, the Runs tab, the run and
   item views, Stop. The `evals` setting defaults on. *Accept:* the estimate and the cap are
   visible before Begin; every reason the CTA is off is one sentence; an item's journals open.
   *Tests:* Vitest for the sheet and the views. **Changeset with tour** (`data-tour` ids on the
   room's entry, the sheet's cap and CTA, a run card). `CLAUDE.md`, `AGENTS.md` and the design
   system gain the ceremonial phrase. **The answer to question 1 is needed before this version
   is promoted to stable.**
9. **Tasks from a finished mission.** The proposal of 5.1 and its sheet. *Accept:* a mission
   with a recorded first batch proposes that commit; a squash-merged one leaves the result for
   the user to pick; nothing but the brief and two ids is taken. *Tests:* the proposal over a
   temporary repository in each merge shape. Changeset.
10. **Tasks from a story.** The proposal of 5.2 and its sheet, for Epiku and Jira through
    `IssueTracker`. *Accept:* checkbox lines become criteria; no request at run time; no write.
    *Tests:* the extraction; a client double that fails the test on any write. Changeset.
11. **The judge.** The `eval_judge` role, the appended stage, its own input, `submit_judgement`
    and the line parser, the `criteria` check, the judge on the set and in the config, its cost
    apart. *Accept:* the judge's input holds no stage artifact, crew name or model name (a test
    reads the built input); `unclear` doesn't pass; a different judge refuses the comparison.
    *Tests:* section 16's parser and posture tests. Changeset.
12. **Compare.** `evals/stats.rs`; the compare command; the Compare tab; the baseline pin; Copy
    as Markdown. *Accept:* only the sentences of 7.2 appear; every note of 7.3 appears when its
    condition holds. *Tests:* the statistics tests; a snapshot of each sentence. Changeset with
    tour.
13. **The launcher and the suggestions.** The evals line of 8.4 and "Test it on your evals" on a
    crew report suggestion. *Accept:* no line without an eval run; "changed since" when the
    fingerprint differs; amber only on `regression`. *Tests:* Vitest for the four states.
    Changeset.
14. **Readiness, Mission Control and the ledger views.** The note of 8.5, the card of 8.6, the
    Usage line, the Logbook's *Evals* row and the exclusion from `saved`. *Accept:* the note
    never changes a status; the card never enters Needs you. *Tests:* Vitest for each; the
    Logbook query. Changeset. **With `agent-ok` and the owner's answer to question 3:** the
    Privacy pane's sentence.
15. **The overlay.** 4.5: the option in the run sheet, the fixed path list, the local commit,
    the stored commit in the config. *Accept:* two eval runs that differ only in the overlay
    show that one difference; `.claude/settings.json` and `.mcp.json` are never brought in.
    *Tests:* the git tests of section 16 for the overlay. Changeset.

The website is not touched by any slice. When a stable release carries evals, the web repo's
truth rule decides what the site may say, and the comparison sentences of 7.2 are the only
claims it may repeat.

## 18. Where we go further

Eval tools measure a model or a prompt on tasks someone else wrote. Octopush already has what
is needed to measure something else: **a whole crew, on the user's own repository**.

- **The unit is the crew.** Plan, implement, review and test, each on its own model, with their
  loops. A swap of one stage's model is measured in the crew it will run in.
- **Mixed vendors on the same tasks.** One vendor's tooling compares that vendor's models. A
  crew here can put a local model on review and a premium one on implement, and the comparison
  covers the mix.
- **The tasks are the user's own work**: missions already merged, stories with their criteria.
  Nobody has to write a benchmark first.
- **The cost is the ledger's**, the same rows the budgets and Usage read, with unpriced models
  shown as unpriced. A comparison shows runs passed beside dollars and blends neither.
- **The judge follows the repository's own `REVIEW.md`**, the rubric its reviews already follow.
- **Every run is isolated by what already isolates missions**: its own worktree, ship-nothing
  behind the barrier, the sandbox. Evaluating never risks publishing.
- **The result is used where a choice is made**: the launcher's line, the crew report's "Test it
  on your evals", Readiness's "tested on your evals".
- **It says only what the runs show.** No verdict under 8 tasks, a threshold as well as an
  interval, fixed sentences, and what was left out always counted.
- **Nothing leaves the Mac.**
