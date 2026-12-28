# Maintenance routines

Octopush maintains itself in two places:

- **The nightly cycle runs in GitHub Actions** — builder, review and auto-merge, the beta release,
  the ideas digest and its answers (the PM's, or yours), and the same builder → review → audit
  loop for the website (octopush-web), which the PM or you merge with one word. Nothing runs on
  your Mac and it can be off. Claude works with your Claude subscription (the
  `CLAUDE_CODE_OAUTH_TOKEN` secret).
- **A few optional, low-impact routines run as Octopush Routines on your Mac** (§1–§3 below) —
  they read, comment or open a PR for you to review, never merge; kept there to dogfood Octopush.

All of it follows [`VISION.md`](../VISION.md) §8: agents write code, reviews and ideas; fixed,
tested scripts in `scripts/routines/` do every merge, release and GitHub write the routines make,
after re-checking the rules; human-only areas stay `proposal` issues. Outside the routines, the PM
(Claude in your PM conversation) may also merge any PR once CI is green and an independent review
has approved its exact head (VISION.md §8), and you still can; with the merge queue on, the PM
merges through `pm-merge.yml` ([The merge queue](#the-merge-queue)). Production deploys of the website
and API are separate routines in those repos (`scripts/deploy-if-ready.sh`, see their READMEs).

---

## The cycle (GitHub Actions)

The PM approves ideas at its check-ins, and you may too; everything else runs continuously (VISION.md §8–§9): the builder and the reviewer alternate every hour, betas go out twice a day. GitHub's scheduler can delay crons by hours, and skip them (on 2026-12-08 and 09 the website and Epiku crons fired about twice a day instead of every two hours), so every lane also chains itself and the crons are the fallback. On 2026-12-09 both of `nightly-build`'s cron runs found nothing to do; the issues it could take became `ready` after 20:00 UTC, and then its cron didn't fire for five hours. Each lane's builder and review end with a `chain` job that starts the builder again while it has work and the review while a PR is ready for it, guarded and capped ([Chaining the lanes](#chaining-the-lanes)). A chain only keeps a lane going while it runs: it can't wake an idle one. A lane that has stopped starts again only from a cron, from ci.yml (an agent branch's green CI starts the review, `review-next`; a red CI on `main` starts the builder, `main-red`), or from a manual run. Times are Bogotá (UTC−5).

| Time | Workflow | What happens |
|---|---|---|
| 00:29 | [`visual-audit.yml`](../.github/workflows/visual-audit.yml) | renders every surface in **WebKit** (the macOS engine) with real-world data at three window sizes and runs layout checks (text escaping its box, text over text, sideways scroll, unlabeled controls); new defects become `visual` issues, the first two `ready` for the builder; then a Claude design reviewer reads the screenshots against the design system and files at most 3 findings as `proposal` ([scripts/visual-audit/](../scripts/visual-audit/README.md)) |
| 00:49 | [`web-audit.yml`](../.github/workflows/web-audit.yml) | builds octopush-web's `main`, renders every page in **Chromium** at 1440×900, 1024×700 and 390×844 and runs the layout checks plus website ones (content past the window edge on mobile, placeholder copy, retired glyphs, italics, missing title/description/social tags, broken internal links and anchors); new defects become `visual` issues **in octopush-web**, the first two `ready` for the web builder, never on legal/pricing pages ([scripts/web-audit/](../scripts/web-audit/README.md)) |
| every 2 h (odd hours, :07) | [`nightly-build.yml`](../.github/workflows/nightly-build.yml) | each run takes one job — the cycle's "main is red" issue while main's CI fails, else a PR the review sent back, whose CI is red or that conflicts with main, else the oldest `ready` issue, a `priority:high` one before the rest — and a Claude agent builds it (first, CI runs whose jobs never got a macOS runner are re-run — `rerun-starved.sh`, also before each review — so they don't read as red, and so is the newest `release.yml` build, so a starved beta still ships; a PR job first gets main merged in, with any conflicts left for the agent to resolve, and the failed CI jobs' log excerpt — see [Fix rounds](#fix-rounds)); the workflow opens or updates the PR (label `agent`) and starts CI; its green CI starts the review (ci.yml `review-next`). After a job its `chain` job starts this builder again if there is more work (`jobs.mjs check`: what the next run's `next` would take, its pauses included) ([Chaining](#chaining-the-lanes)) |
| every 2 h (odd hours, :37) | [`web-build.yml`](../.github/workflows/web-build.yml) | the website's builder: one job per run — a web PR the web review sent back or whose CI is red, else the oldest `ready` octopush-web issue, else the oldest app-repo issue labelled `area:web` + `ready` (not `area:app`: that is app work) — built by a Claude agent in a checkout of octopush-web (its CLAUDE.md, checks via `octo-check build\|check\|consistency`, the app's stable `FEATURES.md` as the truth reference); the workflow opens or updates the PR in octopush-web (label `agent`) and, for an app-repo issue, comments the link there. After a job its `chain` job waits for that PR's CI, then starts the web review if a PR is ready for it and this builder again if there is more work ([Chaining](#chaining-the-lanes)) |
| every 2 h (even hours, :47) | [`nightly-review.yml`](../.github/workflows/nightly-review.yml) | an independent Claude reviewer judges each green agent PR (up to 3) and says whether users will notice it (`user_visible`); `automerge.mjs` re-checks every rule on that exact commit and merges the approved ones (in a separate job; with a merge queue on `main`, puts them in it at that commit — [The merge queue](#the-merge-queue)) (retrying earlier approvals whose merge was skipped for a transient reason or a pause — main red, a release PR open), or parks them as `needs-owner`. Its `chain` job then starts the builder if it has work (a PR sent back, with red CI or a conflict, a PR that left the merge queue twice, an unclaimed `ready` issue) and the review again if a PR is ready that this run didn't look at ([Chaining](#chaining-the-lanes)) |
| every 2 h (even hours, :07) | [`web-review.yml`](../.github/workflows/web-review.yml) | an independent Claude reviewer judges each green web PR (up to 3) against octopush-web's CLAUDE.md, the truth rule (the app's `FEATURES.md` at its latest **stable** release), the design rules and the human-only areas, and posts the verdict. It never merges: approved web PRs are listed in the digest, for the PM to merge or for your `merge web#N`. Its `chain` job then starts the web builder if it has work (a PR sent back or with red CI, a `ready` issue) and the review again if a PR is ready that this run didn't look at ([Chaining](#chaining-the-lanes)) |
| 05:13, 17:13 | [`nightly-release.yml`](../.github/workflows/nightly-release.yml) | if `main` has unreleased changes and its CI is green (it waits up to 30 min for that, following `main` if it moves; no result by then is a failed run that says so, not a quiet day — [What the release waits for](#runs-that-never-got-a-runner)): notes, What's new tips, clips, version bump, release PR, CI, merge (through `main`'s merge queue once it is on), tag → `release.yml` publishes a **beta** |
| 06:37 | [`ideas.yml`](../.github/workflows/ideas.yml) | a Claude agent researches; at least 5 ranked ideas across app, API and site are filed — app and API ones here (label `area:app\|api`), website ones in octopush-web — and one digest issue here lists them all, then **Needs you** (only what stays yours: the stable promotion and `owner-decision` issues, or "Nothing needs you today.") and **The PM decides** (parked `needs-owner` issues and PRs, website and API PRs to merge, macOS CI that nothing will re-run) ([Answering the digest](#answering-the-digest)) |
| 06:47 | [`social.yml`](../.github/workflows/social.yml) | the community routines for octopush-web's `marketing/` work, two jobs (see [Community routines](#community-routines)): `intel` — a Claude agent researches the market and competitors → issue **Market report YYYY-MM-DD**; then `drafts` (also when `intel` failed) — a Claude agent reads that report and the Reddit threads → issue **Social drafts YYYY-MM-DD** with comment drafts. Both issues land in **octopush-web**, label `social`, filed by the App's bot, which closes its earlier open issue of the same kind when it files the new one. Nothing is posted anywhere: you approve each draft in your PM chat |
| Mon 06:30 · after each promotion | [`social-owned.yml`](../.github/workflows/social-owned.yml) | posts for Octopush's own X, Bluesky and LinkedIn page accounts (see [Owned posts](#owned-posts)): a Claude agent writes 3–5 posts (1–2 after a promotion) → issue "Owned posts YYYY-MM-DD" in octopush-web and one **draft** per post and channel in Buffer; nothing is published until you tap Add to Queue in Buffer |
| any time | [`answers.yml`](../.github/workflows/answers.yml) | the moment the digest gets an answer (the PM's at its check-in, or yours), it is applied and confirmed in a reply |
| any time (a CI or release run ends) | [`rerun-starved.yml`](../.github/workflows/rerun-starved.yml) | re-runs the jobs GitHub never gave a macOS runner, up to 8 attempts per run; no agent ([Runs that never got a runner](#runs-that-never-got-a-runner)) |
| any time (the PM) | [`pm-merge.yml`](../.github/workflows/pm-merge.yml) | puts one PR in `main`'s merge queue at exactly the reviewed commit and waits for the merge; started by your account only ([The merge queue](#the-merge-queue)) |
| odd hours, :22 | [`epiku-build.yml`](../.github/workflows/epiku-build.yml) | the builder for **Epiku** (`octopush-sh/epiku`, private): one job per run — an Epiku PR its review sent back or whose CI is red, else the oldest Epiku issue labelled `ready` — built by a Claude agent in a checkout of Epiku (its CLAUDE.md, checks via `octo-check typecheck\|test\|test-py\|agents`, run without network; Epiku's CI builds the PR); the workflow opens or updates the PR there (branch `agent/issue-<n>`, label `agent`). After a job its `chain` job waits for that PR's CI, then starts the Epiku review if a PR is ready for it and this builder again if there is more work ([Chaining](#chaining-the-lanes)). See [The Epiku lane](#the-epiku-lane) |
| even hours, :22 | [`epiku-review.yml`](../.github/workflows/epiku-review.yml) | an independent, **adversarial** Claude reviewer judges each green Epiku PR (up to 3) against Epiku's data-safety and tenant-isolation rules and classifies it `none` / `additive` / `breaking`; then, in a separate job on a fresh runner, `automerge.mjs --repo octopush-sh/epiku merge` re-checks every rule on that exact commit and merges it, or parks it as `needs-owner`. A dry run unless the repository variable `EPIKU_AUTOMERGE` is `true`. Its `chain` job then starts the Epiku builder if it has work and the review again if a PR is ready that this run didn't look at, such as one the merge job brought up to date with `main` ([Chaining](#chaining-the-lanes)) |

Every workflow also has **Run workflow** (Actions tab) for a manual run. Schedules sit off the hour on purpose: GitHub delays (and sometimes drops) scheduled runs at :00 under load.

### Chaining the lanes

All six lane workflows (`nightly-build`, `nightly-review`, `web-build`, `web-review`,
`epiku-build`, `epiku-review`) end with a `chain` job
([`chain.mjs`](../scripts/routines/chain.mjs)), on a fresh runner where no agent ran and none of
the lane's code is fetched. It runs `main`'s scripts and prints numbers only.

- **After a builder run that did a job** (opened a PR, pushed a fix round, or parked the job
  because the agent stopped: `publish-build.mjs` exited 0). A run with nothing to build, whose
  publishing failed or refused the agent's output (a park that exits 1), or that the
  [usage limit](#when-the-usage-limit-is-used-up) cut off, starts nothing:
  - **the app**: it starts the builder again at once if it has work. It doesn't start the review:
    the PR's CI does that the moment it is green (ci.yml `review-next`), and a red one is a fix
    round the next build takes;
  - **the website and Epiku**: it waits, at most 30 minutes (`CI_WAIT_MINUTES`), for the CI of the
    PR it opened or pushed (`chain.mjs wait-ci <pr>`). Then it starts the lane's review if a PR is
    ready for it — green CI and no verdict on its head (`chain.mjs review-left`) — and the builder
    again if it has work. A red CI on the PR it just pushed is such work: a fix round.

  "Has work" is `jobs.mjs check`: the job the next run's `jobs.mjs next` would take, read-only — a
  PR the review sent back or whose CI is red (in the app also one that conflicts with `main` or
  left the merge queue twice), the "main is red" issue, the oldest unclaimed `ready` issue, and for
  the website an app-repo `area:web` one. Where `next` writes (it opens the "main is red" issue,
  parks a PR out of fix rounds), `check` only reads, and skips the parked one.
- **After a review run** (any run that wasn't cancelled, or cut off by the usage limit): the
  website and Epiku wait, at most 30 minutes, while a builder PR's CI is still running (a branch
  Epiku's merge job just brought up to date with `main`, say); the app doesn't, since an agent
  branch's green CI starts the review itself. Then it starts the builder if it has work, and the review again if a PR is ready that
  this run didn't look at, at its current head (more than `MAX_PRS` were waiting, or one turned
  green meanwhile). A review run that failed doesn't start another review.
- **The cycle's pauses** (the app lane). A chain job starts nothing the rules would hold back, and
  never a run only to retry a paused merge:
  - *Main is red* ([When main is red](#when-main-is-red)): `check` applies `next`'s rules. While
    main's head is red, its issue comes first (before it exists, that is work too: the next build
    opens it), red-CI fix rounds wait except on the PR that closes it, and that PR gets a round if
    it fell behind `main`. Review rounds, conflicts and `ready` issues go on, as they do on the
    cron. **Main's fix goes past the daily cap**, never past the busy check:
    - its first round needs no chain: ci.yml `main-red` starts the builder directly, with no busy
      check and no cap;
    - every later one is started by a chain job past the cap: the "main is red" issue itself, and
      while `main` is red (its head, or inherited) a round on the PR that closes that issue (the
      review sent it back, its CI is red, it conflicts, it fell behind `main`). Those rounds come
      before every other fix round, in `check` and `next` alike. `jobs.mjs check` exits 3
      (`CHECK_MAIN_RED`) for such a job, and the chain job runs `chain.mjs dispatch
      nightly-build.yml --main-red`, which skips the cap and keeps the busy check. The flag is
      refused for every other workflow. It is bounded by the one issue and `MAX_FIX_ROUNDS` (3);
    - an issue you parked (`needs-owner`) is not main's fix here: its PR's rounds are capped like
      any other.
  - *A release PR open, main red, the merge queue paused* (no queue token, a ruleset that doesn't
    require the four checks, rules that can't be read): these pause merges only
    (`automerge.mjs`), not builds or reviews. An approved PR waiting on one is work for neither
    side — not sent back and green, so not the builder's; a verdict on its head, so not the
    review's — so a pause starts no chained run. The next review run, whatever starts it (a chain
    for other work, `review-next`, the cron), retries the merge. A PR that left the queue twice is
    sent to a fix round, which is builder work.
- **Guards.** `chain.mjs dispatch` is the only way a chain job starts a workflow:
  - each workflow has its own concurrency group (`cancel-in-progress: false`), so two runs of it
    never overlap: a second one waits. GitHub keeps one waiting run per group: a newer one replaces
    the one already waiting, which is cancelled;
  - nothing is started while a run of the target workflow is queued, waiting or in progress. The
    run deciding is the one exception, so a builder can queue its own next run, which then waits
    for it to finish;
  - **a daily cap per workflow**: at most **20** chained runs of `nightly-build` and **12** of every
    other lane workflow per UTC day (`CHAIN_DAILY_CAPS`, `CHAIN_DAILY_CAP`; see [Costs](#costs)).
    The count is that workflow's own runs created today that `github-actions[bot]` started (the
    run's `actor`, not whoever re-ran it, so a chained run someone re-runs still counts) through
    `workflow_dispatch`. Crons and your manual runs don't count. In the app lane ci.yml's
    `review-next` and `main-red` start runs with the same token, so theirs count toward
    `nightly-review`'s and `nightly-build`'s caps too, though the cap doesn't stop them; neither
    does it stop main's fix (above). A run whose date or actor can't be read counts, and if the
    runs can't be read at all nothing is started;
  - only the lane's own builder and review, on `main` (the app builder's chain starts only the
    builder);
  - `chain.mjs dispatch` never fails the run: whatever it doesn't start, the cron starts later.
    The chain job itself can fail, which starts nothing: a token that can't be minted (website,
    Epiku) or its time limit (45 minutes there, 10 for the app).
- **No review twice** (the app). Three things start `nightly-review`: `review-next`, directly and
  unguarded, on every green agent CI; the review's chain job; the cron. Two reviews never run at
  once (the concurrency group), and a run takes only PRs with no verdict on their head, so no PR is
  reviewed twice at one head. While a run `review-next` started is queued or waiting, the chain job
  starts none (the busy check). The other order (the chain job starts one, then `review-next`)
  leaves one run waiting, the newer.
- **Tokens.**
  - *The app*: the chain job holds this repo's `GITHUB_TOKEN` and nothing else (no App token, no
    secret). Its permissions are set on the job: `contents`, `issues` and `pull-requests` read,
    and `actions: write` to start the workflow. The workflow-wide permissions of the jobs that run
    the agents, publish and merge are unchanged, but for `checks: read` on the two that run the
    agents ([Runs that never got a runner](#runs-that-never-got-a-runner)).
  - *The website and Epiku*: the step that reads the lane's repo holds that lane's read-only token
    (`OCTOPUSH_WEB_TOKEN` or `OCTOPUSH_EPIKU_TOKEN`: issues, pull requests and actions, read,
    nothing else), which is revoked before the last step. The website's step also holds this
    repo's token, to read the app repo's `area:web` issues; Epiku's holds nothing else. The last
    step holds only this repo's `GITHUB_TOKEN`, which in the `chain` job has `actions: write`
    (with `contents: read`, and `issues: read` for the website). `actions/checkout` also receives
    that token, by default; with `persist-credentials: false` it isn't left in the checkout.
  - No step holds the website's token and Epiku's together, and the jobs that run agents keep the
    permissions they had. `chain.test.mjs` pins every chain job's permissions and the read
    tokens' exactly, and `persist-credentials: false` on their checkout.
- **What it costs.** A website or Epiku builder's next run waits (the concurrency group) while its
  chain job waits for CI. Two dispatches that land at about the same moment (two chain jobs, or a
  chain job and `review-next`) can both start a workflow. If the first is still waiting, the
  second replaces it: the first is cancelled, and both count toward the cap. If the first has
  started, the second waits for it and finds little to do.

### CI

[`ci.yml`](../.github/workflows/ci.yml) runs on pull requests, on merge groups (`merge_group`, for a
merge queue on `main`), on every push to `main` and on **Run workflow**. Its jobs: `frontend`
(typecheck and Vitest, Linux), `backend` (`cargo build --bins`, `cargo test`, `cargo clippy` on a
macOS runner: about 15 minutes, plus the wait for one), `repo-rules` (the `AGENTS.md` mirror,
changesets and the scripts' `node --test` suites) and `sandbox-end`; on a pull request or the
builder's branch `macos-turn` before `backend` ([Whose turn it is on macOS](#whose-turn-it-is-on-macos)); on
`main` also `main-red`, on an agent branch `review-next`, and when a job found no runner
`rerun-starved` ([Runs that never got a runner](#runs-that-never-got-a-runner)).

**When the backend runs.** A first job, `changes` (Linux, a few seconds), decides:

- **Push to `main` and Run workflow: always.** Every merge is built and tested in full on `main`, so
  a wrong skip earlier still turns `main` red ([When main is red](#when-main-is-red)). The nightly
  builder starts CI on its `agent/…` branches with Run workflow (its pushes start nothing), so the
  PRs it builds always run the backend. An `agent/…` branch that someone else pushes (the PM, say)
  gets `pull_request` runs, which follow the next rule.
- **Pull request into `main`, and merge group: only when a changed path is one the Rust build or
  its tests read.** `scripts/ci-changes.mjs` holds the list: all of `src-tauri/`; any
  `Cargo.toml`, `Cargo.lock`, `rust-toolchain*`, `clippy.toml`, `.clippy.toml`, `rustfmt.toml`,
  `.rustfmt.toml`, `.gitattributes` (an `eol` or encoding rule rewrites what Rust reads) or
  `.cargo/` anywhere; `ci.yml` and the classifier itself; and the files outside `src-tauri/` that
  Rust includes or reads (`src/styles.css`, a few `src/lib/` JSON and TS files,
  `scripts/record-claude-fixtures.sh`). Paths are compared as the macOS runner's file system
  compares them (case, Unicode normalization, full case folding: `ß` is `ss`). A pull request is
  diffed from its merge base with `main` (`base...head`); a merge group as a whole, from its merge
  base with `main` (`origin/main...head_sha`), not only its last entry, so the queue's grouping
  doesn't matter.
- **The list is checked against the crate.** `scripts/ci-changes.test.mjs` scans every `.rs` file
  of `src-tauri/`:
  - an `include_str!` / `include_bytes!` (raw strings too) or a
    `Path::new(env!("CARGO_MANIFEST_DIR")).join("…")` that reaches outside `src-tauri/` fails CI
    until its file is listed;
  - any other use of `CARGO_MANIFEST_DIR` fails unless its whole statement is on the test's
    allowlist, with its reason, and appears exactly once in its file, so a second use or an edited
    one fails. build.rs binds the crate's root itself (`manifest_dir`), so each of its uses is
    pinned the same way;
  - a string that is or holds a `..` path (`..`, `../x`, `src/../x`) is counted per file against
    the test's list, since cargo test runs in `src-tauri/`: a new one fails until it is classified.

  Its limits, stated plainly: it reads how `CARGO_MANIFEST_DIR` and `..` are spelled, not where
  values flow, so a value bound by an allowed or resolved statement and reused later
  (`script.parent()`) isn't followed (build.rs's `manifest_dir` aside), nor is a path built at run
  time (`std::env::current_dir()?.parent()`); and a per-file count can be traded, one string
  removed and another added, which takes intent and shows in the diff the review reads.
- **Pull request or merge group into any other branch (a stacked PR): always.** Push CI certifies
  only `main`, that branch's classifier belongs to another PR, and retargeting a PR to `main` later
  is an `edited` event, which starts no new run.
- **Any doubt runs it.** The backend is skipped only when `changes` succeeded and answered exactly
  `false`; a git error, a missing sha or ref, an odd answer or a failed `changes` job runs it. A
  skipped job counts as passed for a required check, which is why every doubt goes that way.
- **What a PR can and can't change.** The classifier that runs is the base's copy (the PR's base
  commit; for a merge group, the head of its branch, `origin/main`, since its `base_sha` is only the
  entry ahead in the queue), never the PR's, so a PR can't change how its own paths are classified. But on `pull_request` and
  `merge_group` GitHub runs the PR's own `ci.yml`, so a PR that edits `ci.yml` could change the job
  itself: that is why `ci.yml` is on the list (its own run then includes the backend), why
  `.github/` is a human-only area agents can't touch, and why such a PR is reviewed before it
  merges. The push to `main` that follows the merge runs `main`'s `ci.yml` in full.

A run that skipped the backend says nothing about Rust. The run shows `backend` as skipped, and its
summary says why, with the path that decided: backend runs: `src-tauri/src/lib.rs (src-tauri/)`.

### Whose turn it is on macOS

GitHub gives this repo one macOS runner most of the time, sometimes two or three, and each `backend`
holds it for about 15 minutes. So that `main` and the releases get it first, a pull request's
`backend` doesn't join that line at once. The job before it, `macos-turn`, waits for its turn on
Linux, where runners are plentiful ([`scripts/macos-turn.mjs`](../scripts/macos-turn.mjs)).

**Who waits.** Pull requests, a fork's too, and the CI the nightly builder starts on its `agent/…`
branches (as `github-actions[bot]`), and only when the backend is going to run. Nothing else does: on
`main`, `release/v…`, `release-check/v…`, a tag, a merge group, and any branch where a person presses
**Run workflow**, `macos-turn` is skipped and `backend` starts at once. A `pull_request` run of this
repo's release branch passes straight through.

**To put a pull request first** (the fix for a red `main`, say): press **Run workflow** on CI for its
branch. That run doesn't wait. On an `agent/…` branch it also replaces the builder's run that does.

**What it waits for.** It looks every other minute and waits while either is true:

- The macOS job of `main`'s CI, a release branch's, a merge group's or `release.yml`'s is queued,
  running or still to come. One that GitHub cancelled for want of a runner keeps its place for two
  more minutes: its re-run starts within them.
- An older pull request has a macOS job queued or still to come (it waits in its own `macos-turn`).
  "Older" is by when the run was created, so the oldest never waits for another one, no two wait for
  each other, and when `main`'s build ends one goes on, not all.

It goes on once two looks in a row find neither. So a pull request's `backend` starts two minutes
later even when nothing is ahead.

**It always ends.** It lets the job through within 45 minutes, and at once when GitHub doesn't answer.
Each look prints one line that says which run it waits for. When the head is behind `main` it says so
and goes on as usual: such a pull request can still merge, so its CI is of use. A new push or a cancel
ends the wait with its run.

**Read the run's conclusion, never the list of checks: during the wait `backend` isn't there yet.**
GitHub lists a job only once those before it have ended, so while a run waits its other checks can
all be green, and nothing there says that `backend` is still to come. The run itself is in progress,
and that is what the merge scripts read.

**It says when the backend runs, never whether.** `backend`'s condition doesn't read `macos-turn`'s
result:

- `macos-turn` passed, failed or was skipped: `backend` runs, with its own 45 minutes.
- The run was cancelled: `backend` ends `cancelled`, which no check takes for a pass.
- GitHub lost the job itself (no Linux runner for it, say): the run can't end green, whatever
  `backend` did, because the job, unlike its steps, has no `continue-on-error`. The scripts take
  such a run for a starved one: nothing merges on it, it starts no fix round, and it is re-run.
  A re-run repeats the jobs that depend on the lost one too, so `backend` runs again, passed or not.

**What it doesn't do.** Once a job is in GitHub's line, nothing here orders it, and that line isn't
first come, first served. A `backend` that starves and is re-run joins it without waiting again:
GitHub re-runs the jobs that didn't pass and those that depend on them, and `macos-turn` had passed.
The macOS jobs of `visual-audit.yml`, `homebrew-cask.yml` and `promote.yml` neither wait nor count.
A look costs one API call while the same run is in the way: all the workflows of the repo share 1,000
an hour.

### Runs that never got a runner

When GitHub is short of macOS runners, a job waits about 15 minutes and is cancelled without
running a step. The run then reads as red, though nothing failed.
[`rerun-starved.yml`](../.github/workflows/rerun-starved.yml) re-runs its failed jobs, and the ones
that depend on them, as soon as it ends (`rerun-starved.sh run <run-id> <attempt>`, a Linux job of a
few seconds), for `ci.yml` and `release.yml`.

**What counts.** GitHub leaves the same job behind in three cases (cancelled, no step, no runner),
so the job alone doesn't tell them apart. The run's conclusion and the job's annotation do:

| What happened | The run ends | The job's annotation (level `failure`) |
|---|---|---|
| no runner | `failure` | "The job was not acquired by Runner of type hosted even after multiple attempts" |
| a newer run in the same concurrency group | `cancelled` | "Canceling since a higher priority waiting request for ci-refs/… exists" |
| cancelled by hand | `cancelled` | "The run was canceled by @…" |
| the job's own timeout (it ran steps) | `cancelled` | "The job has exceeded the maximum execution time of …" |

It re-runs only when the run ended `failure`, every job that didn't pass or skip was cancelled with
no step run, and the first message is the only reason given for each. One job that really failed, or
ran a step, and the run is left alone. `macos-turn` and `rerun-starved` don't count: they test
nothing, so neither is ever the failure, and a run that lost nothing else is re-run whatever ended
them. A job list that is empty, or has a job without a conclusion yet, says nothing: look again.

A run that something replaced is left alone too: the commit must still be `main`'s head or an open
PR's, and the run that commit's newest CI (for `release.yml`, the newest release run). A push that
lands just as the re-run is asked for keeps its CI: in `ci.yml` only a run's first attempt cancels
the one in progress on its ref, a re-run waits for it. A merge group's commit is neither, so the
queue's own second try covers it ([The merge queue](#the-merge-queue)).

The step before each build and review (`rerun-starved.sh`, on `main`'s head, the open PRs' and the
newest release run) reads the same message, with `checks: read` on its job.

GitHub may change those words one day, or leave them out. When the jobs look starved in every other
way (cancelled after about 15 minutes with no step run) but the message is another,
`rerun-starved.yml` leaves the run alone, with a warning on its own run that names it, and the step
before the next build or review re-runs it, within the same cap. So a pull request isn't left neither
red nor green, nor a release build unbuilt, because of a message.

When they don't look it either (cancelled much sooner or later than that), both leave the run for a
person. The step says so with a warning on its own run at each look.

**The cap is 8 attempts per run, in all** (`STARVED_MAX_ATTEMPTS` in `lib.sh`), about two hours.
Past it the run stays as it is, with a warning on the `rerun-starved` run: re-run its failed jobs by
hand when GitHub has runners again. The next digest lists it under **The PM decides**, with its
link: on an open PR, `main`'s head or the newest release run, a run without a verdict that spent its
8 attempts, or that starved and nobody touched for over 3 hours (one left for a person, say). A run
that is still to be re-run, or whose commit has a verdict from another run, isn't listed, and what
GitHub didn't answer is named (`ideas.mjs` `stuckCi`, with `actions: read`).

GitHub counts attempts on the run itself, so everything that re-runs one stops at the same number:
this workflow, the step before each build and review, and `release-beta.sh`'s waits. GitHub also refuses a second re-run while the first is queued or running,
and all three take that refusal as done.

**What the release waits for.** `release-beta.sh` waits for the release PR's CI and, when a release's
merge needs one, for the CI on that merge. Both give each attempt the full CI timeout (45 min),
whoever asked for it: the count starts again when the run's attempt goes up. What can end them sooner
is their step's own limit (`nightly-release.yml`; `land` stops itself within its budget). The wait for
`main`'s CI before a release is one limit of 30 min for everything, re-runs and merges included: a
merge cancels the older commit's run (`ci.yml`), so the check reads `main` again before every look and
waits for the CI of the newest commit, however often it moves, but never for longer. If the limit
passes with no result (a run that hasn't ended, a cancelled one, none at all, or one that spent its
attempts), the `nightly-release` run fails, and its summary says there was something to release and
which commit gave no answer. The limit is looked at between two calls, so a `git` or a `gh` that hangs
could outlast it: the script cuts the whole check 2 minutes after it, and the step has its own limit
of 34. Both fail the run too, as does a check that ends without saying why. A day with nothing to
release, or with a red `main`, stays green and says that instead. The next scheduled run tries again.
The cut starts with the same check, which the script cuts at the same point: if a release made by hand
landed meanwhile and left nothing to cut, it leaves without a release, and the run stays green.

All three waits judge one attempt of one run at a time, so a re-run that lands while they look is never
read as a failure.
CI on a merge is only the run started for it: an earlier night's on the same `release-check/…`
branch, which GitHub still lists first for a few seconds, is ignored. When the earlier runs can't be
read, after three tries, the release goes on without that: it is still tagged only on a green run of
that exact commit, an earlier red one gives the version up, as a red run of that commit always does,
and an earlier one that spent its attempts only means no verdict that night.
When GitHub can't be read, or its list of jobs doesn't say yet why the run failed, they look again,
and stop without a release if that is still so at the end.

**How it hears of a run.** GitHub emits no `workflow_run` for the runs `GITHUB_TOKEN` starts (the
builder's PRs, the release PR, the release build), and nothing here counts on one for the runs it
re-runs. So the last job of `ci.yml` and `release.yml`, also named `rerun-starved`, dispatches the
workflow for its own run. It starts when a job before it reads `abandoned`, the `needs` result
GitHub gives a job without a runner. That value is undocumented (the documented ones are `success`,
`failure`, `cancelled` and `skipped`), so it only decides who asks, not what is re-run. The
`workflow_run` trigger is there for runs whose token can't ask: a fork's or Dependabot's PR. Such a
run may be re-run only once this way; the step before each build and review picks up the rest. When
both triggers fire, one re-run comes of it.

**Why it is safe.**

- `workflow_run` holds this repo's token whoever started the run, so the job checks out `main`'s
  scripts only, and takes two values from the event, the run's id and attempt, refused unless they
  are numbers. No branch name, title or commit message is read. Its token can re-run workflows and
  read; it can't push, merge or comment.
- A re-run gives a fork's PR nothing it didn't have: the same commit, the same read-only token, no
  secrets, and only for a run that was already allowed to start.
- Re-running `release.yml` is safe because a starved build ran no step: nothing was built, uploaded
  or tagged. The new attempt runs every guard again (the commit is on `main`, a published stable is
  never overwritten, the beta manifest never goes back), one release at a time. A build that ran any
  step is never re-run.

### Fix rounds

The cycle parks a PR (`needs-owner`) only for what it can't fix itself. These send a builder PR
back to the builder instead (`jobs.mjs`), and together they get `MAX_FIX_ROUNDS` (3) rounds
before the PR is parked:

- **The review asked for changes.**
- **CI is red.** A run whose jobs never got a runner (every job that didn't pass cancelled before
  any step ran, as `lib.sh` `ci_starved_run_for` tests it) is not red: `ciStatus` skips it and
  `rerun-starved.sh` re-runs it ([Runs that never got a runner](#runs-that-never-got-a-runner)). A fixed step of `nightly-build.yml`, holding the workflow's token,
  reads the failed jobs' logs through the Actions API (`ci-failures.mjs`; the agent never fetches
  anything) and puts an excerpt in the prompt: the failing step, the first error lines of the
  tools (rustc's whole diagnostic, tsc, Vitest, node:test, panics, `##[error]`), the failing test
  names, and, when none of those matched, the last lines before the step failed. Every line is
  cleaned of control and invisible characters, cut to 4,000 characters, redacted (every pattern
  is bounded, so a megabyte of hex redacts in milliseconds), then capped to 300. Redacted: known
  secret values (plain and base64), the credential shapes of `social.mjs`, `sk_live_`/`sk_test_`/
  `whsec_` keys, an `Authorization:` value, basic/bearer credentials, `token <hex>`, a URL's
  user:password, the value after `=` of any name that says secret/token/password/credential or
  ends in key (`STRIPE_KEY=`, `?api_key=`), a quoted value of such a name (`secretKey: '…'`), an
  opaque value after such a name, and runs of 40+ mixed-case characters with digits. The excerpt
  is bounded to 12,000 characters and fenced as untrusted data.
- **The PR conflicts with main** (app PRs; GitHub reports it not mergeable). The workflow merges
  main into the branch (`merge-main.sh`). If every conflicted file got Git's markers (zdiff3), the
  merge is committed with them and resolving them is the round's work; `publish-build.mjs` pushes
  nothing while a conflicted file still has a marker (it parks the PR instead), and a conflict in
  a path agents may not touch is refused as any such change is. A conflict Git can't mark — a
  binary file, a file deleted on one side, a symlink — would be settled silently, so the merge is
  aborted and the PR is parked whatever the agent writes. The new head is reviewed again. A
  conflicted PR is not reviewed until then; `automerge.mjs` treats conflicts as "not yet", never
  as a park.
- **The PR left main's merge queue twice at the same head** (`queue-red`, [The merge queue](#the-merge-queue)).
  The round merges main into the branch, so the PR's own CI runs on what the queue tested. A head
  that already contains main gets no round (it would have nothing to merge): it is parked.
- **Main moved past the fix for a red main.** See below.

What the publish step (`publish-build.mjs`, the same in the three lanes) keeps out of a branch:

- **The builder's leftovers**: caches, test reports and any file whose name starts with
  `.agent-tmp`. They are never committed, and one an earlier round committed is taken out, if `main`
  doesn't have it.
- **Files the builder asks to delete.** It has no tool to delete one, so its result may carry
  `"delete": ["path"]`: only files that are new in its branch, by their path as git writes it. They leave
  the commit, not the disk. A name that would leave something behind (one of `main`'s files, a folder,
  `./x`) stops the publish, with a comment as below.
- **A very large new file**: over 200,000 bytes (`VERY_LARGE`), unless it is of a kind the repo keeps
  (images, fonts, media, test fixtures, lockfiles). Nothing is published. The first time, a comment on
  the issue or PR says which file and why, and the next round reads it; the second time it is parked.

A missing changeset parks a PR only when the reviewer says users will notice the change: its
verdict file carries `user_visible: true|false` and a one-line `user_visible_reason`, which the
posting step shows in the comment and signs next to the verdict, for that commit
(`<!-- octopush-visible:<sha>:<bool> -->`; agent text can't carry it). Without a usable answer
(missing, not a boolean, no reason) the old path heuristic decides — non-test code under `src/` or
`src-tauri/src/` — so a malformed verdict can only make the rule stricter.

### What the reviewer reads

The three review lanes share [`review.mjs`](../scripts/routines/review.mjs) (#2106: a stray 2.4 MB report
made one PR's prompt too long for the model, on every run, and nobody was told).

- **A budget.** The prompt (the brief, the PR, its issues and the diff) stays under 400,000 bytes
  (`PROMPT_BUDGET`). Images, fonts, media and the builder's leftovers, and any file whose own diff is
  over 200,000 bytes (minified code or a lockfile too: only for its size), go in as a line, never their
  content: name, size, how it
  changed and why it is out, under **Files left out of the diff**, above the diff. If the rest is still
  over the budget, the largest go in that way too, until it fits. The section says how many of the PR's
  files are out, and the briefs tell the reviewer to open each in its copy of the PR before deciding
  (one its copy doesn't have is marked so). Names are quoted, so one can't add a line. For Epiku the
  section is outside the diff's fence. If not even the names fit, or git can't make the diff, no agent
  runs and the review counts as failed.
- **Two tries.** A reviewer that leaves no verdict that can be read is tried again in the same run: at
  once, or after a minute when the API had no room or broke down (429, 5xx). When both fail, the PR gets
  **one comment for that commit**, whatever later runs do, with the kind of error alone
  ("Commit abc1234 has no review: the reviewer failed twice, the last time because the API answered with
  an error (400)."; the codes are `automerge.mjs` `REVIEW_FAILURES`, signed `<!-- octopush-review-failed:<sha>:<code>:<later failed runs> -->`), never a
  word of the transcript. The run's log has a warning with the PR's number, the commit and the code. A verdict that held a secret value isn't posted,
  and is said the same way. A [used-up usage limit](#when-the-usage-limit-is-used-up) is no failure of
  the PR: nothing is said.
- **Behind the others.** A PR whose head has that comment goes last in the review's queue, and only once
  12 hours have passed since the last failure (`failedReviewWait`), so three that fail can't take the
  three places of every run. That is at most two runs a day, so **at most four tries a day** on one
  commit. When the failure says nothing of the commit (the API answered 401, 403, 429 or 5xx, or the
  reviewer didn't start) the wait is **one hour**, so the next run, two hours later, takes it: 48 tries a
  day at most, if a run started every hour. A later failure edits the comment (which notifies nobody) with the last kind of error, how many
  later runs failed and when. A new commit starts over; so does deleting the comment, to have it reviewed
  by the next run.
- **In the digest.** App and website PRs with such a comment on their head, and no verdict since, are
  listed under **The PM decides** ("No review yet: …"). Epiku's aren't: the digest is public and has no
  token for Epiku, so there it is the comment and the log's warning.

### When main is red

When CI fails on `main` (a merge of two PRs that were each green, say), no beta goes out (the
release waits for a green main), and every PR that merges main goes red too **if its CI runs the
failing job**. A pull request or merge group that changes nothing Rust reads skips the backend
([CI](#ci)), so it can be green while `main`'s Rust is red: its green says nothing about the
failure. So:

- **"Red"** is the newest verdict on main's first-parent line within 5 commits: a head whose CI is
  still running or never ran (a release merge) inherits its parent's, so red lasts until a newer
  commit is green; a running CI whose job already failed counts as red at once. That inherited red
  is used only to pause merges; the issue and the queue below react only when CI failed on main's
  **head** itself, so a fix whose CI is still running doesn't open a second issue.
- **One issue, at the top of the queue.** While main's head is red, `jobs.mjs next`
  (main-health.mjs) opens a `ready` issue titled "main is red: <failing job>", by the workflow's
  bot, ending in `<!-- octopush-main-red -->`, with the red commit and the same redacted, fenced
  log excerpt; it updates that one issue (title and body, never its labels) while the head stays
  red, and offers it before every other job. If you park it (`needs-owner`), it stays parked. Once
  main is green again the cycle comments and closes it (the fix PR's `Closes #n` usually does
  first).
- **Red-CI fix rounds wait** while main's head is red (main is the likelier cause), except on the
  PR that closes the main-red issue. Review and conflict rounds go on.
- **Auto-merge pauses** while main is red, except for a PR whose head already contains main's head
  — its green CI then proves the fix, and merging it is how main turns green. That proof holds for
  the builder's PRs, whose CI is dispatched and always runs the backend. A `pull_request` run that
  skipped the backend proves nothing about a red backend: before merging such a PR by hand while
  `main`'s backend is red, run CI on its branch (**Run workflow**, which always runs the backend).
  A lookup that fails (main's CI, the compare) counts as paused.
- **No deadlock.** If something lands on main meanwhile, the fix PR no longer contains main's head
  and would wait forever: while main is red, the PR that closes the main-red issue gets a
  "behind-main" round when it is behind main (the workflow merges main in; a round that is only
  that merge is pushed as is), under the same round limit.
- **Right away, not at the next cron:** `ci.yml`'s `main-red` job starts the builder when a job of
  main's CI fails (push or dispatch on `main`, never a PR run). The builder's and the review's
  chain jobs keep it going under the same rules: they start a build only for a job `next` would
  take, and main's fix (its issue, its PR's rounds) past their daily cap
  ([Chaining the lanes](#chaining-the-lanes)).

### The merge queue

GitHub's merge queue on `main` (#1399). Without one, every merge forces every other open PR to
take `main` again and re-run CI before it may merge, one at a time. A queue tests each PR on top
of `main` and of the PRs ahead of it, in a **merge group** (`ci.yml` runs on `merge_group`; its
`changes` job diffs the whole group against `main`, from their merge base, and skips the macOS
backend only when nothing in it is read by Rust), and moves `main` to that tested commit. Every merge stays **pinned to the reviewed head**:
nothing enters the queue except at the exact commit CI and the review approved.

**How each path merges.** Every merge into this repo's `main`, and what changes with the queue.
The scripts read `main`'s rules (`GET /repos/…/rules/branches/main`) on each run
(`merge-queue.mjs mode`): with a `merge_queue` rule **and** a required-status-checks rule naming
`frontend`, `backend`, `repo-rules` and `sandbox-end` they enqueue; without a queue they merge
directly as before; with a queue that doesn't require those four, or rules they can't read, they
pause and say why (a queue waits only for required checks, so it would merge untested). The queue
can be turned on and off without touching the code. **Use a ruleset only, never classic branch
protection:** a merge queue required through Settings → Branches doesn't show in that endpoint,
so the scripts would take `main` for unqueued and try direct merges that the queue refuses.

| Path | Actor and token | Method | Without a queue | With the queue |
|---|---|---|---|---|
| Agent PRs: `automerge.mjs merge`, in `nightly-review.yml`'s `merge` job | `github-actions[bot]` (`GITHUB_TOKEN`) | merge | `PUT …/pulls/N/merge` with `sha` = the approved head | every rule re-checked on that head, then `enqueuePullRequest` with `expectedHeadOid` = that head, with the App's token; reads, labels, comments and a dequeue stay `GITHUB_TOKEN`'s (below: tries, parking) |
| The release PR: `release-beta.sh`, in `nightly-release.yml` | `github-actions[bot]` (`GITHUB_TOKEN`) | merge | `PUT …/merge` once CI is green and the head contains `main`; else cut again | once CI is green, the queue has emptied and the head still contains `main` (else cut again), enqueued at that head with the App's token; `land` waits for the merge and tags the landed commit (docs/RELEASING.md) |
| The PM | your account, REST only | merge (squash at times) | `PUT …/pulls/N/merge -f sha=<head>` | `pm-merge.yml`, dispatched with `pr` and `sha`; it waits while a release PR is open (below) |
| You, on GitHub | your account | any | the merge button | **Merge when ready** |
| `npm run release` (local, `scripts/release.mjs`) | your git credentials | pushes the bump to `main` | direct push | refused: land the bump through a PR and push only the tag, or disable the ruleset for it (docs/RELEASING.md) |

Unchanged, because they don't merge into this repo's `main`: `merge web#N` / `merge api#N`
(`answers.mjs`, other repos), Epiku's auto-merge (`automerge.mjs --repo octopush-sh/epiku`, which
keeps its "head contains `main`" rule), `promote.yml` (edits the release, opens a PR in
octopush-web, pushes the Homebrew tap, starts the release's posts), the release's `v*`,
`abandoned/v*` tags and `release-check/v*` branches (the ruleset covers `main` only), and the
builder's `merge-main.sh` (merges `main` into an agent branch).

**Enqueue, not auto-merge.** Every path uses GraphQL `enqueuePullRequest` with
`expectedHeadOid` (`scripts/routines/merge-queue.mjs`), never `enablePullRequestAutoMerge`:
- an enqueue happens now or fails now with GitHub's reason; auto-merge waits, armed, and stays
  armed when someone with write access pushes again, so a head nobody reviewed could merge;
- the head is pinned twice: `merge-queue.mjs` refuses unless the PR's head is that commit, and
  GitHub refuses the mutation if it moved in between;
- it needs no "Allow auto-merge" in the repo settings (off today).

Every caller already waits for CI to be green on the head first, which the queue requires anyway.

**The App's token enqueues.** An enqueue made with a workflow's `GITHUB_TOKEN` starts no
`merge_group` run (GitHub starts no workflow runs for that token's events), so the entry would wait
for its checks until the queue timed it out. The "Octopush Cycle" App's installation token, scoped
to this repo with Contents and Pull requests write, is minted only for the enqueue and revoked
right after: in `nightly-review.yml`'s `merge` job (a fresh runner, after the reviewer agent, and
only when `main` has a queue and an approved PR waits to go in it), in `nightly-release.yml`
between the cut and the landing, and in `pm-merge.yml`. The action that mints it is pinned to a
commit, as in the Epiku lane. `merge-queue.mjs enqueue` refuses to run in Actions without it. The queue's own
merge is then pushed by GitHub's merge-queue bot, which starts `ci.yml` on `main` (the full
backend) like any push; the review workflow dispatches CI on `main` only after a direct merge.

**The release keeps "head contains `main`"; only the merge's tree check goes.** The queue tests
the PR on top of `main` and lands that tested commit, so the release no longer checks the merge's
tree against its head. It still cuts again when `main` moved while its CI ran, or anything that
landed below it would be in the tag without being in its notes (its changeset left in
`unreleased/`, a PR without one never listed). So, in order: CI green on the head; wait (≤ 30
min, `OCTOPUSH_RELEASE_QUEUE_DRAIN`) for the queue to empty, letting what was queued before the
release PR opened land; fetch `main`; cut again if it moved (once, as before); then enqueue with
`--contains-main`, which refuses if `main` moved since. While the release PR is open, auto-merge
and `pm-merge.yml` both wait (the same pause). Epiku keeps its own rule. Agent auto-merge never
required the head to contain `main`, except while `main` is red (a PR whose head contains `main`
may merge as the fix), and that pause is the same with the queue.

**A PR that leaves the queue unmerged** (its merge group failed or didn't report in time, a
conflict, a removal): each try by `automerge.mjs` is said in a comment on the PR ending in
`<!-- octopush-queued:<sha> -->` ("Putting this in main's merge queue at …, try 1 of 2"),
posted **before** the enqueue, so a try counts even if nothing can be posted after it. If that
comment can't be posted, the PR isn't queued (a pause, retried next run). What follows a failed
enqueue depends on whether GitHub refused it. First, after any failure that isn't a refusal,
`automerge.mjs` looks at the PR once: a timeout or a 5xx can come back after GitHub queued it,
and a PR in the queue at that head is reported queued (the try counts, nothing is taken back).
- **GitHub refused it**: it answered the mutation with GraphQL errors about the PR, a
  `FORBIDDEN` one included (the App's access: a missing permission, the repo not selected, an
  IP allow list; it won't heal on its own). The reason, from gh's `gh: …` message, is quoted in
  the comment. A second comment ending in `<!-- octopush-queue-failed:<sha> -->` takes the try
  back. **3** refusals in a row at the same head (counted back from the last try; a try that
  went in starts the count again, a pause neither counts nor ends it) park the PR.
- **GitHub didn't answer it**: an HTTP error (5xx, 429, a 403 rate limit), a rate limit in the
  answer, GitHub's own timeout, the network, or an answer without a queue entry. A comment
  ending in `<!-- octopush-queue-paused:<sha> -->` takes the try back, and it is not a refusal,
  so an incident can't park every approved PR at once. But one that doesn't heal still ends.
  Pauses in a row at the same head make a streak (a refusal or a try that went in starts it
  again), and either of two rules parks the PR, both timed from the streak's first pause:
  - **6** pauses, the 6th at least **4 h** after the first. Agent-CI dispatches and chained
    reviews can run automerge minutes apart on top of the 2-hourly cron, so six pauses within
    one short incident don't park it; on the cron alone, six pauses already span 10 h.
  - At least **3** pauses, the latest at least **24 h** after the first. Tries at one head can
    stop for days (a release PR open, main red), so a second pause long after the first can be
    a separate incident: two pauses never park on age alone.

Parking here is `needs-owner` and one comment, posted instead of that run's refusal or pause
comment: it says how many times and since when, names GitHub's last reason, and still takes the
try back. Removing `needs-owner` buys one more try (parked again if it fails again). If the
comment or the label can't be posted, the run's log says so instead of "parked".

If the second comment can't be posted, the try still counts (one fix round too early at worst,
never an endless loop). Found again open, approved at that head and out of the queue, the PR is
queued once more, and the comment says it left before. After **2** tries at the same head it
isn't queued again, and `automerge.mjs` asks GitHub how far the head is behind `main`:
- **Behind `main`:** the `queue-red` label and a comment ending in
  `<!-- octopush-queue-red:<sha> -->`, which sends it to a **fix round** ([Fix rounds](#fix-rounds)):
  the builder merges `main` into the branch, so the PR's own CI now tests what the queue tested,
  and a real failure reaches the builder as red CI with its log.
- **Already contains `main`:** a fix round would have nothing to merge and would change no file,
  so the PR is **parked** (`needs-owner` and `queue-red`), with a comment saying so: read its
  merge groups' failed runs (or the reason the queue gave) and decide.
- **Can't tell** (the compare failed): a pause, asked again next run.

Two tries, because one failure can be a flake, a starved macOS runner or another entry's fault,
while a second at the same head on a newer `main` is the PR itself; a third would spend another
full CI run and hold up the PRs behind it. A new head starts the count again and drops the label.
Every marker counts only when it ends a comment of the reviewer account (`github-actions[bot]` in
Actions): agent text is sanitized and can't carry one, and a quoted marker or someone else's
comment counts for nothing.

**Parking takes a PR out of the queue, only when `automerge.mjs` put it there.** The `merge` job
also rechecks the builder's PRs that are in the queue (`automerge.mjs queued`), parked ones
included. An entry is automerge's only when **both** hold:
- GitHub's entry was enqueued by a bot (the App), not by a person: the owner's or anyone's
  *Merge when ready* never is;
- the last queue marker at that head on the PR is automerge's own `octopush-queued` one, not a
  later `octopush-queue-failed`, `octopush-queue-paused` or `octopush-pm-queued` (below).

Such an entry that now meets a hard refusal (`needs-owner` added while it waited, say) is removed
with `dequeuePullRequest`, with the workflow's token, as it is parked, and the comment says so; if
that fails, the comment says it is still queued. **Every other entry is left alone**: the PM's,
the owner's, anyone's by hand and the release's get no dequeue, no label and no comment, whatever
the rules would say (the run prints `left #N alone`); whoever queued it removes it. An entry
automerge put there needs no queue token to be found again ("already queued"), so a run without
one doesn't pause it. By hand: **Remove from queue** on the PR, or close it.

**The PM's merges: `pm-merge.yml`.** The PM's session reaches GitHub through REST only, so it
dispatches a workflow:

```
gh api repos/octopush-sh/octopush/actions/workflows/pm-merge.yml/dispatches \
  -f ref=main -f 'inputs[pr]=<number>' -f 'inputs[sha]=<the reviewed head, 40 hex>'
```

It runs only from `main` (from any other ref its first step fails, so the run is red, never a
green run with a skipped job) and only when your account started it (the PM uses it; a workflow's
token is refused). It refuses unless the PR is open, into `main`, not a draft, its head is exactly
`sha`, CI is green on that commit, `main`'s queue requires CI's four checks, and no release PR is
open (unless it is that release PR). Then, before the token exists, it posts a comment on the PR
ending in `<!-- octopush-pm-queued:<sha> -->`, as the workflow's bot (the job's one write
permission, `pull-requests: write`: a workflow token can be refused a comment on a PR with
`issues: write` alone), which tells `automerge.mjs` the entry is the PM's. Then it enqueues at `sha`
with the App's token, revokes the token, and waits up to 85 min: the run passes when the PR merged at that head and fails when it
left the queue unmerged. The review rule is unchanged: an independent review must have approved
that exact commit first (VISION.md §8).

**Merge method: merge commits.** A queue has one merge method for every PR. Use **Merge**: the
bots already merge that way; the release depends on it (a merge-queue merge is found by its second
parent, the release commit; `merge_tested` compares a merge with that parent; squashing would also
drop the reviewed commit from `main`'s history); and with merge commits the very commit the review
approved is an ancestor of `main`, so every verdict marker points at history. The PM's occasional
squash merges become merge commits.

**The ruleset** (Settings → Rules → Rulesets, on `main`). Its JSON, for **Import a ruleset** or
`gh api -X POST repos/octopush-sh/octopush/rulesets --input main-merge-queue.json`:

```json
{
  "name": "main: merge queue",
  "target": "branch",
  "enforcement": "active",
  "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
  "bypass_actors": [],
  "rules": [
    { "type": "deletion" },
    { "type": "non_fast_forward" },
    {
      "type": "merge_queue",
      "parameters": {
        "merge_method": "MERGE",
        "grouping_strategy": "ALLGREEN",
        "max_entries_to_build": 3,
        "min_entries_to_merge": 1,
        "max_entries_to_merge": 5,
        "min_entries_to_merge_wait_minutes": 5,
        "check_response_timeout_minutes": 60
      }
    },
    {
      "type": "required_status_checks",
      "parameters": {
        "strict_required_status_checks_policy": false,
        "do_not_enforce_on_create": false,
        "required_status_checks": [
          { "context": "frontend", "integration_id": 15368 },
          { "context": "backend", "integration_id": 15368 },
          { "context": "repo-rules", "integration_id": 15368 },
          { "context": "sandbox-end", "integration_id": 15368 }
        ]
      }
    }
  ]
}
```

Why these values:
- **`ALLGREEN`**: every entry's own merge group must pass, so every commit the queue lands on
  `main` had a green CI run of its own; the release tags one of them. (`HEADGREEN` would land an
  entry whose own group failed when a later group passed.)
- **Build concurrency 3**: at most three merge groups build at once, so at most three macOS
  backend jobs (fewer, since a group that touches no Rust skips it), leaving macOS runners for
  `release.yml` and the visual audit.
- **Group size 1–5, no waiting**: a lone PR merges as soon as its group is green; up to five green
  groups merge together. The 5-minute wait only applies with a minimum above 1, so it does nothing
  here.
- **Check timeout 60 min**: the backend's 45-minute limit plus a wait for a macOS runner. A group
  whose checks don't report by then fails and its PR leaves the queue: auto-merge puts it back
  once, then sends it to a fix round (above), and the release's `land` (which waits up to 80 min)
  closes its PR for the next run.
- **Required checks**: the four jobs that run on every pull request and merge group, from GitHub
  Actions (`integration_id` 15368, so a commit status of the same name from elsewhere doesn't
  count). The scripts treat the queue as on only when all four are required. A skipped `backend`
  passes, which is what lets a group that touches no Rust skip it; `changes` diffs the group
  against `main`, so that holds whatever the grouping. `changes` isn't required: when it fails,
  `backend` runs. Not "up to date before merging": the queue is what tests a PR on top of `main`.
- **No bypass actors.** Your role would also cover the PM, which works with your account, so a
  bypass would quietly reopen the direct merge the queue replaces; the workflows' tokens and the
  App never get one. In an emergency (the queue stuck, a required check renamed), set the ruleset
  to **Disabled**, do the one thing, and set it back to **Active**. Every script falls back to a
  direct, pinned merge while it is disabled.
- **Block force pushes and deletions** of `main` come with every new ruleset; nothing here needs
  either.

**Turning it on.** Keep the queue off until #1399's two PRs are on `main` (the `merge_group`
trigger and the backend skip in `ci.yml`, then the enqueue paths): before that, the queue's checks
would never run and nothing could merge. Then:

1. **The App on this repo.** Organization settings → GitHub Apps → *Octopush Cycle* →
   **Configure** → *Repository access*: make sure `octopush` is included ("All repositories", or
   add it under "Only select repositories"). Its permissions already include Contents and Pull
   requests read and write (Setup step 4). No new secret: `OCTOPUSH_APP_ID` and
   `OCTOPUSH_APP_PRIVATE_KEY` are already here.
2. **Merge commits allowed.** Settings → General → *Pull Requests*: **Allow merge commits** stays
   checked (it is today).
3. **The ruleset.** Settings → Rules → Rulesets → **New ruleset** → **Import a ruleset**, and
   choose the JSON above saved as a file. Or **New branch ruleset** by hand:
   - *Ruleset name*: `main: merge queue`; *Enforcement status*: **Active**; *Bypass list*: empty.
   - *Target branches*: **Add target** → **Include default branch**.
   - *Rules*: **Restrict deletions** and **Block force pushes** (checked by default).
   - **Require merge queue**: *Merge method* **Merge**; *Build concurrency* **3**; *Minimum group
     size* **1**; *Maximum group size* **5**; *Wait time to meet minimum group size* **5**;
     **Require all queue entries to pass required checks** checked; *Status check timeout* **60**.
   - **Require status checks to pass**: leave *Require branches to be up to date before merging*
     unchecked; **Add checks** → `frontend`, `backend`, `repo-rules`, `sandbox-end`, each with the
     source **GitHub Actions**.
   - **Create**.
4. **Watch the first merges, and check what the design assumes.** Have the PM merge one small,
   approved PR through `pm-merge.yml`, and confirm each of these. If one doesn't hold, set the
   ruleset to **Disabled** and tell the PM which.
   - A `CI` run with the event `merge_group` starts on the group, the PR merges at its head, and a
     `CI` run with the event `push` follows on `main` (the full-backend backstop).
   - The commit on `main` is the merge group's commit (the same sha as that `merge_group` run).
   - **Its subject reads `Merge pull request #N from <owner>/<branch>`, with the PR title in the
     body.** The release notes' maintenance list (`whats-new.mjs`, `mergedPrs` and its changeset
     check) and `release-beta.sh`'s release-bump filter read merges by that subject; with another
     one, PRs would drop out of the notes.
   - **An agent PR whose CI ran only by `workflow_dispatch`** (the builder's, on its `agent/…`
     branch) can be enqueued: those check runs on its head satisfy the required checks. Watch the
     next `nightly-review` `merge` job print `queued #N in main's merge queue`.
   - **A push to a queued PR takes it out of the queue.** On a throwaway PR: enqueue it, push a
     commit to its branch, and see it leave the queue.
   - **An enqueue with a workflow's `GITHUB_TOKEN` starts no `merge_group` run** (why the App's
     token enqueues): nothing to do unless a `merge_group` run ever shows up for an entry no App or
     person enqueued.
   - **`dequeuePullRequest` with the workflow's `GITHUB_TOKEN` works.** Parking takes automerge's
     entries out with that token, not the App's. On a throwaway agent PR that automerge queued
     (its comment says "Putting this in main's merge queue"), add `needs-owner` while it waits,
     and see the next `nightly-review` `merge` job's comment say *Taken out of main's merge
     queue* and the PR leave the queue. If the comment says *Still in main's merge queue*
     instead, remove it by hand and tell the PM: the dequeue then needs the App's token.
   - **An entry the App made reads back as a bot.** automerge treats an entry a person enqueued
     as theirs and never touches it, and tells them apart by `mergeQueueEntry.enqueuer`'s type.
     pm-merge's *Put the PR in main's merge queue* step reads it back after the enqueue (up to
     three looks, best effort: it never changes the outcome) and prints
     `enqueuer: Bot <the App's login>` right after `queued #N …`; `enqueuer: not reported` means
     GitHub hadn't listed the entry yet, so check the next one. If it prints a `::warning` saying GitHub reports the entry as
     enqueued by a `User`, automerge will treat its own entries as someone else's: still safe
     (it never dequeues, labels or comments on them), but parking no longer takes them out of
     the queue. The queue can stay on; until it is fixed, whoever adds `needs-owner` to a PR in
     the queue also clicks **Remove from queue** on it. Tell the PM, so automerge recognises the
     App by its login instead.
   - Then the next `nightly-release`: its *Put the release PR in main's merge queue* and *Wait for
     the merge queue, then tag* steps, and the tag on the commit the queue landed.
5. **To turn it off:** set the ruleset to **Disabled**. The scripts see no queue and merge
   directly, pinned to the head, as before.

### Answering the digest

**Who answers** (VISION.md §8, owner, 2026-12-22): the PM, at each of its check-ins, and you
whenever you like. The digest (`ideas.mjs`, `digestBody` / `waitingItems`) ends in two sections:

- **Needs you** — only what stays yours: the newest beta not yet on stable (`promote <version>`),
  and every open issue or PR labelled `owner-decision` (the four decisions a label can mark: a new
  price or Free/Pro boundary, legal terms, a new place user data goes, a VISION principle), in
  this repo, octopush-api and octopush-web, each with its link. With none, it reads "Nothing needs
  you today."
- **The PM decides** — the rest: issues and PRs parked as `needs-owner` (a builder PR, or an issue,
  here or in octopush-web), PRs whose review failed twice
  ([What the reviewer reads](#what-the-reviewer-reads)), website PRs the web review approved
  (`merge web#N`), API PRs to merge, and CI runs to re-run by hand
  ([Runs that never got a runner](#runs-that-never-got-a-runner)).
  An item that also carries `owner-decision` is listed under **Needs you** only, and an
  `owner-decision` idea is never numbered in the digest (not among the new ideas, not under
  "Still waiting from earlier digests", never resurfaced), so no `N yes` can answer it.

One instruction per line (or several on one line), Spanish or English, accents optional:

- `1 sí` · `2 no` · `3 aún no` (`yes`, `later`, `luego`…; `1, 4 y 6 sí — a note` too) → the idea
  becomes `ready` (the builders take it), is closed, or is parked as `later` (it may come back in a
  month).
- `promote 0.4.91` → starts `promote.yml` for that beta; GitHub asks you to approve it (the
  `stable` environment), then it ships to every user.
- `idea: …` → files an idea (labels `proposal`, `idea`, `digest-idea`); the next digest estimates
  it.
- `merge web#12` → merges a website PR the web review approved (merging publishes it at the next
  deploy window). Approved ones are listed under **The PM decides**. The script first re-checks,
  on the PR's current head: opened by the web builder from a branch of octopush-web into `main`,
  labelled `agent`, CI green, the web review's approval on that exact commit, no human-only path,
  no conflicts — otherwise it replies with the reasons and merges nothing. API PRs: merge them on
  GitHub; `merge api#5` replies with the link and the checks.

Only comments from your account (yours, or the PM's under VISION.md §8) are answers, and the
reply echoes what was applied — including the notes — so a misread shows at once. `answers.mjs`
can't tell the PM's comments from yours, so its notes on the issues name neither ("Approved in
<digest>", "Declined in …", "Parked as later in …", "merged from the digest"), and the PM never
writes `promote <version>`, never approves the `stable` environment's deployment and never
answers an `owner-decision` line: that rule and the `stable` environment's required reviewer are
the guards.

### Community routines

[`social.yml`](../.github/workflows/social.yml) runs two jobs a day around [`scripts/routines/social.mjs`](../scripts/routines/social.mjs):
`intel`, then `drafts`. **Run workflow** takes `kind` (`both`, `intel` or `drafts`); a manual run
on a day whose issue exists adds a comment to it instead of a second issue. The rulebook is
octopush-web's `marketing/` folder (`README.md`, `strategy.md`, `competitors.md`,
`drafts/TEMPLATE.md`), read **from `main` only**: while any of it is missing there, `check` exits 3
and the job files nothing, with a warning. `check` exits 0 to go, 1 when today's issue is filed;
anything else fails the job.

- **The agents** (role `social` in `agent.mjs`, briefs `briefs/social-intel.md` and
  `briefs/social-drafts.md`) have web search, the checkout read-only and one output file —
  `.agent-out/social-intel.json` or `.agent-out/social-drafts.json`. No GitHub access, no shell.
  Their context (`social.mjs context`) is the rulebook, `free-vs-pro.md`, the app's stable
  release (tag and notes), VISION §2, §3 and §5 and, for drafts, today's market report (the
  bot's) and a **structured** list of the last 7 days' drafts — issue, D-number, kind, subreddit,
  thread id, mention yes/no and whether your `Posted Dn (fingerprint …)` comment records it. No
  free text from issues or comments reaches the agent. All of it is fenced as untrusted data, and
  read with a read-only App token that is revoked before the agent starts.
- **`social.mjs post`** validates the file and files it with a fresh issues-write App token, so
  the issue is the App's bot's, never your account's. It refuses the whole file if it carries a
  secret value or a credential shape, and leaves out (listing the reason in the issue) any draft
  that:
  - breaks the strict schema or the length caps, isn't English, or carries HTML or an `@`;
  - has a thread link other than a bare `reddit.com/r/<sub>/comments/<id>/<slug>/` permalink;
  - records the subreddit's AI-content rule as anything but exactly `no rule` or
    `allowed: "<quoted rule>"` whose quote restricts nothing (fail closed: any ban, removal,
    disclosure or flair requirement drops the draft);
  - mentions Octopush, or "my app/tool/product/IDE", "I'm building", "we built", "DM me" or
    "PM me", without "I build Octopush";
  - links a shortener, the raw GitHub releases page, or any octopush.sh URL other than
    `https://octopush.sh/`, `https://octopush.sh/docs/…` and
    `https://octopush.sh/download?src=reddit` (every link, masked or bare, is extracted and listed
    in the draft's metadata; hostnames are compared with trailing dots stripped, and
    `octopush.sh.` itself is never allowed; a bare `octopush.sh?…` or `octopush.sh#…` is checked
    with its query), shows a URL or domain as a masked link's text that differs from its target
    (the text is read as a reader sees it: NFKC, without emphasis marks, brackets or zero-width
    characters), or uses a reference-style link (`[text][1]` with `[1]: url`);
  - carries an encoding that could hide a link (fail closed): an HTML entity, a backslash escape
    outside code, a bidi control or any invisible formatting character (soft hyphen, zero-width…);
    or mentions `octopush.sh` in any form (checked on a canonical copy: entities decoded, NFKC,
    invisible characters dropped, look-alike dots and slashes as ASCII, `%2e`/`%2f` decoded,
    backslashes dropped, lowercased) that isn't one of the three allowed links, byte for byte, or a
    bare `octopush.sh` with no `/`, `?` or `#` after it;
  - presents Direct or pipeline runs in parallel or in the background without
    "one run at a time";
  - repeats an earlier draft's text, or its thread (subreddit + post id);
  - breaks the cadence: at most 4 comments a day; in every phase at most 1 in 10 drafts of the
    last 7 days (today and the 6 days before) mentions Octopush; phase 1 (from `strategy.md`,
    unknown counts as 1) has no posts; later phases at most 1 post a day and 3 in 7 days.

  Drafts with plan, price, sign-in or privacy wording next to a mention are flagged
  `plan-boundary`. The issue body is capped at 60,000 characters. The public Actions log shows
  only fixed messages, counts and each filed draft's `D<n> <fp>`, an anchor the PM checks the
  issue against; nothing the agent wrote is printed (`agent.mjs` reports denied tools by name and
  count only).
- **The fingerprint.** `fp` is computed by the script, never taken from the agent: sha256 of the
  draft's UTF-8 text (CRLF made LF, the end of the whole text trimmed; nothing else changed),
  first 8 hex characters. To check one from the rendered issue, take the draft's quote block, strip
  the leading `> ` from each line (a bare `>` is an empty line), and hash the result:
  `printf '%s' "$text" | sha256sum | cut -c1-8`.
- **Approvals happen only in your PM chat** (`marketing/README.md`). Every drafts issue says so
  in its footer: a GitHub comment, `ok` included, is never an approval, and no routine posts to
  Reddit.
- **Accepted residual risk** (the same as the ideas routine): the agents read arbitrary web pages
  with WebFetch, and a hostile page could steer what they write. They hold no credentials, can only
  write their output file, and every draft passes the deterministic rules above and your approval
  before anything is posted, so the worst case is a bad draft or a misleading report in a private
  issue.

### Owned posts

[`social-owned.yml`](../.github/workflows/social-owned.yml) writes the posts for Octopush's own
accounts (X, Bluesky, the LinkedIn company page) around
[`scripts/routines/owned.mjs`](../scripts/routines/owned.mjs). It runs Mondays at 06:30 Bogotá (a
backup schedule at 11:10 skips a week already filed), and once after each promotion (kind
`release`, about the release just promoted). `promote.yml` starts that one itself: its
`release-posts` job, the only one there with `actions: write`, dispatches this workflow with the
version, once `releases/latest` is that version. No event would do it: a promotion that the digest
starts runs on `GITHUB_TOKEN`, and GitHub emits neither `release` nor `workflow_run` for what that
token does; a dispatch is the exception. If the dispatch fails, or GitHub doesn't answer within a
minute, the promotion stands and its run stays green, with a warning and, in the summary, the
command that starts the posts: `gh workflow run social-owned.yml -f version=X.Y.Z`. A run with a
`version` checks again that it is the latest stable release, and files nothing if that release
already has its posts, so a second start is harmless. Two cases need a start by hand with
`-f kind=release` and no `version`:
- The issue was filed but Buffer failed: that run writes new posts, adds them to the same issue and
  saves their drafts.
- The release's run was waiting behind another one when a third arrived: runs go one at a time, and
  GitHub keeps only the newest waiting one, so the release's is dropped (it shows as cancelled).

**Run workflow** takes `mode` (`agent`; `seed` to file the hand-written first batch
[`owned-seed.json`](../scripts/routines/owned-seed.json) with no agent; or `clips` to record
every clip of the catalog as a workflow artifact, filing nothing) and `kind`. A run you start
without a `version` still adds to the issue when that week or release has one.

- **The agent** (role `social`, brief `briefs/social-owned.md`) has web search, the checkout
  read-only and one output file, `.agent-out/social-owned.json`. No GitHub, no Buffer, no shell.
  Its context (`owned.mjs context`) is the `marketing/` rulebook, `free-vs-pro.md`, the last four
  stable releases, the blog's slugs, the last six owned issues and VISION §2, §3 and §5, fenced as
  untrusted data and read with an App token revoked before the agent starts.
- **Inert until allowed:** while octopush-web's `marketing/README.md` on `main` has no
  `## Owned accounts` section, `check` exits 3 and `post` files and drafts nothing.
- **`owned.mjs post`** validates the file (NFKC; invisible and look-alike characters refused) and
  leaves out, with the reason in the issue, any post that: is over X's 280 (a link counts 23),
  Bluesky's 300 graphemes (a link counted whole) or LinkedIn's 3,000; isn't English; has hype
  words, emoji, an `@mention`, more than two hashtags, HTML, a competitor's name or a bare domain;
  links anything but `https://octopush.sh/`, `/blog|docs|guides|vs|alternatives/…` with no query,
  or `/download?src=<that text's channel>`; talks about plans, prices, accounts or privacy (the
  `social.mjs` rule, plus any currency) without the `plan-boundary` flag; has a claim whose source
  isn't a release, a file at a release tag, or an octopush.sh page; repeats the X text of an owned
  post (issue or bot comment) from the last 12 weeks; or goes past the link budget (one kept post
  in three, a link on any channel counting). A secret value anywhere in the file stops the run.
- It files the issue "Owned posts YYYY-MM-DD" (or "… · vX.Y.Z") with a fresh issues-write App
  token **first**, then, when the `BUFFER_API_KEY` secret is set, saves each unflagged post as a
  **Buffer draft** on each channel (`saveToDraft: true`, fixed in `DRAFT_INPUT`; the script
  defines no other Buffer mutation), and comments the result on the issue. A post with a flag
  (`plan-boundary`, `verify`) stays in the issue only, since flags don't show in Buffer; the seed's
  `plan-boundary` posts are the exception, reviewed in their PR. X and Bluesky use the one channel
  of that service, or the id pinned in the repo variable `BUFFER_CHANNEL_X` /
  `BUFFER_CHANNEL_BLUESKY`; **LinkedIn is used only when `BUFFER_CHANNEL_LINKEDIN` is pinned**,
  because Buffer can't tell the company page from a personal profile. With several Buffer
  organizations, set `BUFFER_ORGANIZATION_ID`. The key reaches only that last step, after the
  agent has exited, and is checked against the file and the issue like the other secrets. A
  refused draft fails the run. The public log gets post ids, fingerprints and counts, never texts.
- **Media:** each post names one `media` value from a fixed list
  ([`owned-media.json`](../scripts/routines/owned-media.json), read by
  [`owned-media.mjs`](../scripts/routines/owned-media.mjs)): `clip:<key>` (a released What's
  new changeset with steps), `change:<slug>` (release runs: one of that release's changesets with
  steps), `shot:<key>` (a `docs/screenshots/` file), `blog` (the cover image of the octopush.sh
  blog post the text links to) or `none`. A first job, `record`, records every clip a post may
  name (the whole catalog, and on a release run that release's changes) before the agent writes
  anything. It checks out `main`, gets no secret (only the read-only `GITHUB_TOKEN`, to find a release, before any
  dependency is installed), no write permission and nothing from the agent,
  because it runs `npm ci` and a browser: the What's new recorder
  ([`scripts/clips`](../scripts/clips/README.md): the real frontend on mocked data, headless
  Chromium, `--max-mb 8`) and a conversion to H.264 MP4 for X. It hands the clips on as an
  artifact, so they are public for three days (fourteen after a `clips` run); the posts never leave the job that writes them,
  because this repo's artifacts are public. The clips are downloaded before the agent's context
  is written, and the agent is offered only the clips that recorded this run (with none, only
  screenshots, the blog cover or text). The agent picks a key; it never chooses what is
  recorded. After the agent exits, `post` uploads each post's file once to Buffer's media store
  (`uploads.buffer.com`, one tus request; a video is polled until Buffer has processed it; every
  request has a timeout, and all the run's media share eight minutes) and attaches it to the
  post's drafts. The posts are filed even when recording failed. A clip that fails to record or
  upload, or a draft Buffer refuses with its media, leaves that post as text (a picture over
  Bluesky's size limit goes there as text), and the issue's Buffer line names it. Assets no
  draft uses are deleted by Buffer after seven days.
- **Approval is in Buffer:** open Drafts, edit if you like, tap **Add to Queue**, or delete the
  draft. Comments on the issue are not approvals (octopush-web `marketing/README.md`, "Owned
  accounts"). Without the secret the posts are in the issue only.

Setup: create the X, Bluesky and LinkedIn page accounts, connect them in Buffer (the free plan
takes three channels), create a key at publish.buffer.com → Settings → API and save it as the
repo secret `BUFFER_API_KEY` (it needs the `assets:write` and `assets:read` scopes for media;
without them every post is drafted as text); set `BUFFER_CHANNEL_LINKEDIN` to the company page's channel id
(it is in the channel's URL in Buffer). Then **Run workflow** with `mode: seed` once.

### What keeps it safe

The repos are public: anyone can write an issue, a comment or a PR, and an agent reading that text
could be steered by it. So no agent ever holds a GitHub credential, and nothing an agent writes is
trusted:

- **Agents run with nothing but the Claude token** (`scripts/routines/agent.mjs`): their environment
  is rebuilt from scratch and every tool call that isn't explicitly allowed is denied
  (`--permission-mode dontAsk`). File tools are allowed only inside the working directory (so not
  the runner's action code or tool cache, which run later with a token), and the process table,
  system and credential paths, the runner's temp dir and git config are denied on top. The
  reviewer, the design reviewer (`visual-audit.yml`), the ideas agent and the social agents can only write their output file; only the ideas and social agents can use the
  web. Transcripts stay on the runner — public Actions logs show only the exit code.
- **The builder runs code only through `octo-check`** (typecheck, tests, changeset check) — a
  root-owned copy of `scripts/routines/agent-check.sh` that runs the checks as a separate user with
  an empty environment, so code the agent writes can't reach the token.
- **Nothing the sandbox can write runs as the runner.** In the three builders (`nightly-build`,
  `web-build`, `epiku-build`), Node and the Claude Code CLI are a root-owned, read-only copy made
  by `scripts/routines/frozen-node.sh freeze` before the agent's branch or repo arrives (the
  CLI is installed into it there, with no token in the step), and everything on `PATH`, the
  runner, the actions' code and `~/.config` is closed to other users. Code runs as `octo-sandbox`
  only through `octo-sandbox-exec` (`scripts/routines/sandbox-exec.sh`, installed root-owned by
  `agent-sandbox-setup.sh`), which puts it in one cgroup v2 per job that nothing in it can leave,
  with no way to gain privileges; without cgroup v2 the setup refuses. After the agent,
  `frozen-node.sh end` writes the cgroup's `cgroup.kill` first, which ends every member at once,
  forks in flight included. It fails the step unless the cgroup is empty and no process of the
  user runs anywhere, then locks the account. Only then does it close the checkout's top
  directory and remove any `.git` there. `publish-build.mjs` reads the agent's files only as
  regular files, without following links (`readRegular`), and refuses FIFOs and devices. CI's
  `sandbox-end` job proves `end` on the runner image against a process that keeps forking. Every later step, and the last
  one before the actions' post steps, starts with `frozen-node.sh guard` (`end`, then the checks): the frozen
  copy is unchanged, nothing the runner executes is writable by or belongs to that user, the moved
  `.git` has no hook or command-running config, and the step's environment sets no `GIT_*`,
  `NODE_OPTIONS`, `BASH_ENV` or loader variable; otherwise the step fails and nothing is
  published. Those steps run on `/usr/bin/bash`, not a shell found through `PATH`. A `.git` the
  sandbox made in the checkout (whose own `.git` was moved out) means the build is not published;
  the last step runs `end` again, so `actions/checkout`'s post step (`persist-credentials: false`)
  finds no `.git` to run git in.
- **Agents only write files.** Fixed steps then validate them, scan everything for the token, and
  do the GitHub writes with the workflow's token — from a copy of `scripts/routines` taken from
  `main` before any agent branch is checked out, with the checkout's `.git` moved out of the
  agent's reach (no planted hooks), dependencies installed without lifecycle scripts, and the
  sandbox's processes killed and the checkout frozen before publishing. A change may not touch any
  human-only path or add a symlink. Agent text is sanitized so it can't carry a routine marker (a
  forged review verdict), closing keywords in it are defused, and a verdict counts only as the
  last thing in a reviewer comment.
- **The reviewer sees the PR without its tricks:** no symlinks, no `CLAUDE.md`/`AGENTS.md`/`.claude`
  from the PR anywhere in the tree (main's are used), and a diff with no textconv or external
  diff drivers. What the diff leaves out for its size is named above it
  ([What the reviewer reads](#what-the-reviewer-reads)).
- **The nightly release runs no agent code:** no credentials persisted in the checkout,
  dependencies installed without scripts, and no clip recording in Actions (it would run the
  frontend next to the token). **It tags only a tree its CI tested:** the release PR merges only
  while its head contains the current `main` (else it is cut again from the new `main` and
  re-tested, once, then it stops), and the merge commit must have that head's exact tree — or CI
  runs on the merge itself (branch `release-check/v<version>`), and a red one is abandoned
  (`abandoned/v<version>`, never a `v*` tag). With the merge queue on, the release is still cut
  again when `main` moved, then the queue tests it on top of `main` and lands that tested commit,
  which is tagged once its merge group's run (or CI on it) passed ([The merge queue](#the-merge-queue)). A version whose build failed, or that was abandoned,
  is carried into the next release's notes (docs/RELEASING.md).
- **Agents read GitHub only through `read.mjs`**, which shows text by you and the routines and
  never anyone else's — an outsider can edit their issue after you approve it, so when you mark an
  outsider's issue `ready`, restate the work in a comment of yours.
- **Merges re-check every rule** on the PR's head commit (`automerge.mjs`): opened by the
  workflow from a branch of this repo into `main`, labelled `agent`, CI green, an approving review
  on that exact commit, no human-only paths (renames too), ≤ 800 changed lines, a changeset for
  user-visible changes (as the review judges it, else by path — [Fix rounds](#fix-rounds)), no
  conflicts, and the beta channel live. They also **pause**, without parking anything, while
  main's CI is red ([When main is red](#when-main-is-red)) and while a release PR is open (so the
  release merges the main its CI tested, docs/RELEASING.md; one untouched for 6 hours was left by
  a killed run and pauses nothing). With the merge queue on, "merge" means putting the PR in the
  queue at that commit, with the App's token ([The merge queue](#the-merge-queue)). Merges reach
  the **beta** channel only; stable needs your approval.
- **The PM reviews some PRs itself.** Agents may change the ship-nothing barrier, the sandbox, the
  secret guard, the Talk guard, credentials, repo hooks and the stored schema, but the lane never
  merges such a PR, whatever its review said: `automerge.mjs` labels it `needs-owner`, with the
  reason "the PM reviews this one" and the area, and the PM merges it. The paths are `PM_REVIEW`,
  next to `HUMAN_ONLY`. Three files change too often to hold whole, so only some of their lines
  count (`PM_REVIEW_LINES`):
  - `db.rs`: `migrate` and the functions it calls, the ones that open the database or say where it
    is, and any SQL that makes, alters or drops a table, a column or an index;
  - `chat_engine.rs`: Talk's command check, from `dangerous_command` to the end of `danger_regexes`;
  - `cli_runner.rs`: what a stage does with Claude Code's own sandbox (`turn_off_inner_sandbox`,
    `inner_sandbox_on`, `open_workspace_ports`).

  A test fails when a listed path is gone or one of those functions is renamed, and a PR whose head
  lacks one is held. When one of the three files can't be read, the merge waits for the next run.
- **Identities:** your account (`OCTOPUSH_OWNER_LOGIN`) is the only one whose answers count; the
  workflows act as `github-actions[bot]` (this repo) and the "Octopush Cycle" App's bot
  (octopush-web) and can never act as you. In this repo the App's token does one thing: put a PR
  in `main`'s merge queue at a given commit ([The merge queue](#the-merge-queue)), minted for this
  repo alone with Contents and Pull requests write, never in a job where an agent ran before it,
  and revoked right after.
- **The website lane uses a GitHub App, not a stored token.** octopush-web is private, so a
  workflow's own token can't reach it. The "Octopush Cycle" App (secrets `OCTOPUSH_APP_ID`,
  `OCTOPUSH_APP_PRIVATE_KEY`) is used only by `actions/create-github-app-token` to mint an
  installation token **scoped to octopush-web alone**, with the fewest permissions the step needs,
  valid for an hour at most and revoked at the end of the job. It goes only to fixed steps of
  `web-build`, `web-review`, `web-audit`, `ideas`, `answers` and `social` (as `OCTOPUSH_WEB_TOKEN`), never to
  an agent step or an environment an agent inherits: a token used before an agent runs (to pick a
  job, read PRs, build context, check out) is **revoked before the agent starts**, and a fresh one
  is minted afterwards to publish. **No job that runs the website's own code ever holds the App's
  private key** where that code could reach it (a job's secrets are on its runner, and the runner
  user has sudo). In both `web-build` and `web-audit` the website's code (`npm ci`, the build,
  `astro check`, the consistency gate) runs only through `octo-check` as `octo-sandbox` — another
  user, without sudo, with an empty environment, that can't read the runner's processes — and the
  key is used only before the sandbox exists and after a step has killed every sandbox process and
  checked that none survived. The release PR is split the same way: `promote.yml`'s `web-gate`
  job runs the website's `build-crew-pricing.mjs`, `npm ci` and consistency gate as
  `octo-sandbox` (inline, on a copy of the checkout without its `.git`) only after its one token
  (contents read, minted in its first step) has cloned the site, left nothing in the clone and been
  revoked, and hands only a patch and a result file (pass or fail, the failing checks' names) to
  `web-version`. That job, on a fresh runner, runs
  no code from either repo, checks the patch, applies it with git and opens the PR. Jobs that
  run code as `octo-sandbox` (`web-gate`, `web-audit`'s `audit`) take Node from
  `scripts/routines/frozen-node.sh`, a root-owned, read-only copy, instead of `setup-node`, and
  run `frozen-node.sh verify` after the sandbox, before the runner executes anything else. The web audit's read token is revoked (`if: always()`) and proved dead
  before the build; the audit itself — whose Chromium runs the built site's JavaScript — also runs
  as `octo-sandbox`, from scripts and a browser installed root-owned in `/opt/pw` before the
  checkout, and only regular, size-capped `findings.json` and screenshots come back out of the
  sandbox; a separate job on a fresh runner mints an issues-only token and files the findings. Publishing to
  octopush-web refuses its human-only paths (legal pages in any format, `src/legal-config.ts`,
  `src/data/release.ts`, `free-vs-pro`, analytics and `astro.config.mjs`, `src/content.config.ts`,
  `scripts/`, `vercel.json`, `.vercel/`, `api/`, `.github/`, agent docs, manifests, any page or
  static file at `/download`, `/api` or `/update`, which Vercel would serve before the rewrites, and
  root dynamic routes (`src/pages/[…].astro`), which could generate one — `WEB_HUMAN_ONLY` in
  `automerge.mjs`; `octo-check build` also fails if the built `dist/` has `download*`, `api` or
  `update`, and the web audit files that as an issue for you) and scans for the push token as well as the Claude token;
  the push token reaches git through the environment, never its command line. Pushes made with an
  installation token start octopush-web's CI on their own (only `GITHUB_TOKEN` pushes don't), so
  nothing is dispatched there. Website PRs never auto-merge: the PM merges them (VISION.md §8), or
  you do with `merge web#N`; after the merge the app-repo `area:web` issue it was built for is
  closed with a link (the App can't close another repo's issue through a closing keyword). This
  repo is public: website PR titles, file names in refusals, and the web audit's findings and
  screenshots (kept 3 days, never of the legal pages) show up here.

### The Epiku lane

Epiku (`octopush-sh/epiku`) is a separate product in a **private** repo, with one production
instance that holds real projects. Its lane lives here for the same reason the website's does
(free runner minutes, one set of hardened scripts), and it follows **Epiku's** rules — its
`VISION.md` §2, `CLAUDE.md` and `docs/DATA-SAFETY.md` — not this repo's.

**Before the first `epiku-build` run** (not only before auto-merge): the builder pushes a branch
`agent/issue-<n>` of unreviewed, agent-written code. If Epiku's Vercel project builds previews
from Git, that push would build and run that code with whatever variables the Preview environment
has. So first either turn preview deployments off for `agent/*` branches (an *Ignored Build Step*,
or Git → preview branch settings), or remove `KV_REST_API_URL`, `KV_REST_API_TOKEN` and
`API_TOKEN` from the Preview environment (Production only, or a separate store for Preview).

- **Same machinery as the website lane.** The "Octopush Cycle" App mints installation tokens
  **scoped to `epiku` alone** (`OCTOPUSH_EPIKU_TOKEN`, its own variable: a step never holds the
  website's token and Epiku's together, and the scripts refuse to fall back to another token).
  The token that picks the job or reads the PRs is revoked before any agent starts; a fresh one
  publishes afterwards. The App's key is used only before the sandbox exists and after it is
  proved gone. The workflows' own `GITHUB_TOKEN` is read-only and is given to no step, except in
  each `chain` job: there, on a runner where no agent ran, its last step, with no Epiku token in
  it, may also start this repo's `epiku-build` and `epiku-review` (`actions: write`,
  [Chaining](#chaining-the-lanes)), and `actions/checkout` receives that same token by default
  (`persist-credentials: false`: it isn't left in the checkout). The three
  actions the two workflows use are pinned by commit, and the Claude CLI (an exact version; its
  postinstall script has to run, it puts the binary in place) is installed in a step that holds
  no token.
- **Epiku's code runs with no network.** The checks (type check, Vitest, the Python tests, the
  `AGENTS.md` mirror) run only through `octo-check` (profile `epiku`) as `octo-sandbox`, with an
  empty environment — no store, no token — and `agent-sandbox-setup.sh`
  (`OCTO_SANDBOX_NETWORK=none`) removes that user's network before the agent starts: packet rules
  by uid for IPv4 and IPv6, loopback kept except DNS, the resolver's and the system bus's sockets
  closed to it, and a proof (a TCP connection and a name lookup must fail) that stops the job if
  anything is still open. Code an agent wrote can read the checkout but has nowhere to send it.
  The price: no `next build` in the sandbox (it downloads fonts); Epiku's own CI builds the PR,
  and a red build comes back to the builder as a fix round. `octo-check test` accepts only
  existing files or folders of the checkout as arguments, so the agent's shell can't hand a value
  from its own environment (the Claude token) to the code under test.
- **The real plans (`data/`).** Epiku's code imports them, so they can't be removed from the
  builder's checkout without breaking its own checks. Instead the agent's file tools are denied
  the folder (`OCTOPUSH_AGENT_DENY=data`), the sandbox that can read it has no network, publishing
  refuses any change under `data/`, and the reviewer's copy has the folder removed. What remains:
  the checks do read those files, and their output goes back to the model as tool results. The
  clean fix is in Epiku (move the real plans out of the repo, a synthetic bundled default) — an
  owner decision there.
- **Nothing private is printed here.** This repo's logs, comments and digests are public. The
  Epiku steps print issue/PR numbers, commit ids and fixed reason codes only:
  - Epiku is fetched **by hand**, one named ref at a time (`main`, the job's `agent/issue-<n>`,
    `pull/<n>/head`), with git's output discarded. `actions/checkout` is not used for it: it prints
    the refs it fetches, and with history it lists every branch and tag name.
  - The job picker and the review queue emit no title or URL; the builder's branch is
    `agent/issue-<n>`; publishing prints `epiku#<n>`; a refused merge prints codes (`human-only`,
    `breaking`, …) while the reasons, with file names, go into a comment **on the Epiku PR**.
  - No command's own words reach the log. Publishing runs git with its output captured (its
    warnings name files) and reports only the step that failed (`failed at push (exit 128)`);
    with `OCTOPUSH_QUIET_ERRORS` every script reports a failure as an HTTP or exit status, never
    a command line, a stderr or the snippet a JSON error quotes; the dependency install and the
    sandbox setup log stay on the runner.
  - From the agents: the exit code, denied tool calls by tool name (only names from a fixed
    list, since the model chooses the name), and when a used-up usage limit resets. Prompts,
    diffs, reviews and transcripts stay in the runner's temp dir; nothing is uploaded as an artifact or written to the run summary.
  - Epiku is not in `ALL_REPOS`: the digest, the answers, the weekly report and the audits never
    read it. Parked Epiku PRs reach you through GitHub's notifications for that repo
    (`needs-owner`), not through the digest.
- **The review is adversarial** ([`briefs/epiku-reviewer.md`](../scripts/routines/briefs/epiku-reviewer.md)):
  the reviewer is told its approval merges with no human reading, and to look for the way the PR
  damages stored data, leaks across projects or breaks an API client. It reads `main`'s
  `CLAUDE.md`, `AGENTS.md` and `VISION.md`, never the PR's. The diff is handed to it between two
  lines carrying a random value generated for that run, not in a code fence a line of the diff
  could close. Besides the verdict it must classify the change — `data_change`: `none`,
  `additive` or `breaking`; a verdict file without it is not posted. The posting step signs the
  class next to the verdict, for that commit (`<!-- octopush-data:<sha>:<class> -->`; agent text
  can't carry it), and parks an approved-but-`breaking` PR at once.
- **The merge is a different job on a fresh runner**, where no agent ran and Epiku's code is
  never fetched. It is handed nothing by the review job: it lists the PRs approved on their
  current head and re-reads everything from GitHub, and every lookup that fails counts as "no".
  `epikuRefusals` (`automerge.mjs`) refuses unless **all** hold on the head commit:
  - *the PR*: opened by the App's bot from a branch `agent/issue-<n>` of Epiku into `main`,
    labelled `agent`, not a draft, not `needs-owner`; ≤ 800 changed lines; the complete file list;
    no conflicts; `CI` green;
  - *nobody forged it*: the approval is a comment by the App's bot **account id** (not just its
    login) that was **never edited** (`updated_at` = `created_at`), on that exact commit; every
    commit on the branch is authored and committed by the bot (GitHub's own signed merge of
    `main` into the branch excepted); the head is the latest push to the branch and the bot made
    it; the PR's first line closes an open issue whose `ready` label was last applied **by you**
    (`OCTOPUSH_OWNER_LOGIN`, from the issue's events);
  - *the paths*: no human-only path (`EPIKU_HUMAN_ONLY`: `lib/identidad.ts`, `lib/auth.ts`,
    `lib/api.ts`, `lib/person-tokens.ts`, `lib/unknown-route.ts`, `lib/github-app.ts`,
    `lib/github-app-*.ts`, `app/api/personas/tokens/`, `app/api/[...path]/`,
    `lib/github-user-access.ts`, `lib/github-webhook.ts`, `lib/link-authorization.ts`,
    `lib/link-return.ts`, `lib/link-creation.ts`, `lib/link-changes.ts`, `lib/link-request.ts`,
    `lib/link-reconcile.ts`, `lib/oauth/`, `components/Consent.tsx`, `app/api/oauth/`,
    `app/oauth/authorize/`, `app/api/github/`, `app/github/callback/`,
    `app/api/proyectos/[id]/links/`,
    `scripts/tokens.py`, `data/`, `.github/`, `next.config.*`, `vercel.json`,
    `.vercel/`, `.npmrc`, `.env*`, `package.json` and lockfiles, `tsconfig*.json`,
    `vitest.config.*`, `postcss.config.*`, a root `proxy.ts` / `middleware.ts` /
    `instrumentation*.ts`, `.gitmodules`, `.gitattributes`, `CLAUDE.md`, `AGENTS.md`, `VISION.md`,
    `.claude/`, `.agents/`; renames count); neither guard test (`tests/rutas.test.ts`,
    `tests/backup-roundtrip.test.ts`); no removed or moved route file under `app/api/`;
  - *the content a script can test*: no added line that could read an environment variable
    (`process.` in any spelling, an alias of `process` or `globalThis`, `import.meta.env`, a quoted
    `"env"` key, Python's `environ`); no non-doc file GitHub returned **without a diff** (binary,
    a NUL byte, a pure rename, too large — whatever its line counts say); no hunk of `lib/store.ts`
    that mentions the token, `localStorage`, `sessionStorage` or cookies;
  - *the data class*: not `breaking`; an `additive` one also changes a test,
    `docs/DATA-SAFETY.md` and `docs/FEATURES.md`;
  - *up to date*: the head already contains `main`. If that is the only thing missing, the script
    merges `main` into the branch instead — a new commit, so CI and the review run again on it —
    so two PRs that are each green can't break `main` together.
  
  A hard refusal labels the PR `needs-owner` and comments the reasons there; "not yet" (CI
  running, mergeability not computed, behind `main`) is retried next run. Dependabot's PRs never
  qualify (wrong author).
- **Open decision — `lib/almacen.ts` and `app/api/**`** stay auto-mergeable (under the review, the
  data class and the rules above). To have every PR that touches them parked instead, list them in
  the one-line constant `EPIKU_PARK_PATHS` in `automerge.mjs`.
- **Two switches, both off when this lane was merged.** The workflows have no schedule (manual
  runs only), and the merge job mints a **read-only** token and does a dry run — it prints what it
  would merge or refuse and writes nothing — unless the repository variable `EPIKU_AUTOMERGE` is
  exactly the string `true` (decided by a shell comparison, and checked twice; `TRUE` or `true `
  is a dry run). The schedule was turned on on 2026-11-26; auto-merge is still off.
- **Accepted risks.**
  - *The publish token on the builder's runner* (as in the website lane). The agent runs as the
    runner's user, confined by Claude Code's permission rules rather than by the operating
    system, and the publish token (epiku: contents, issues, pull requests) is minted on that
    runner after it exits. Publishing from a fresh runner would mean passing the work tree
    between jobs, and artifacts of a public repo are downloadable. The merge token is never on
    such a runner.
  - *The network cut is unproved on a real runner* until the first dry run; it fails closed. A
    name lookup through a local service the proof doesn't know would be a slow way out.
  - *The model reads the private repo*, and what it writes (a PR, a review) is posted to the
    private repo only.
  - *What a script can't see* stays with the reviewer: whether a change that looks additive
    really keeps old records readable; an environment read hidden behind a string built at run
    time. `package.json` and the build configuration are refused whole, which is stricter than
    Epiku's `VISION.md`: a job that needs them stops for you.
  - *Not automated at all*: PRs for `agent-ok` issues (human-only areas), UX design PRs without
    an issue, an ideas routine or a visual audit for Epiku, and deploying it.

**Residual risk:** an agent steered by a hostile issue or web page could still write bad code into
its PR or a misleading review — which is why merges need the independent review *and* every
deterministic rule, and reach only your beta. A website PR goes live when you merge it, so read
what the web review flags; the path guard can't see a pricing sentence edited inside
`src/pages/index.astro` (the reviewer and the web builder's brief treat it as human-only). The Claude token is a repository secret: GitHub
withholds secrets from fork PRs, and the scan above stops it appearing in anything published.
Revoke it any time with `claude setup-token` → new token, or by deleting the secret.

### Setup (once)

1. **Claude token.** In a terminal on your Mac: `claude setup-token`, then in the repo
   Settings → Secrets and variables → Actions → *New repository secret* `CLAUDE_CODE_OAUTH_TOKEN`
   with the value. (Never paste it in a chat.)
2. **Let workflows open PRs.** Settings → Actions → General → *Workflow permissions*: check
   **Allow GitHub Actions to create and approve pull requests**.
3. **Owner and stable approval** (done): repository variable `OCTOPUSH_OWNER_LOGIN`, environment
   `stable` with you as required reviewer (docs/RELEASING.md).
4. **The website lane** (done): the GitHub App "Octopush Cycle" installed on the org's repos with
   Contents, Issues, Pull requests and Actions read & write; secrets `OCTOPUSH_APP_ID` and
   `OCTOPUSH_APP_PRIVATE_KEY` in this repo (the workflows live here) and in octopush-web, plus
   `CLAUDE_CODE_OAUTH_TOKEN` in octopush-web. Rotate the key in the App's settings → *Private keys*
   and update both secrets; uninstalling the App stops the website lane and nothing else.
5. **First runs:** Actions → `ideas` → *Run workflow* to get the first digest; answer it; then run
   `nightly-build` by hand to watch one build end to end (`web-build` for the website).
6. **The Epiku lane.** In this order:
   1. *Vercel, before the first build*: previews off for `agent/*` branches, or no store/token
      variables in the Preview environment (see [The Epiku lane](#the-epiku-lane)).
   2. The App installed on `epiku` (and only where intended), with Contents, Issues and Pull
      requests read & write and Actions read — nothing wider. No new secret: the lane uses
      `OCTOPUSH_APP_ID`, `OCTOPUSH_APP_PRIVATE_KEY`, `CLAUDE_CODE_OAUTH_TOKEN` and
      `OCTOPUSH_OWNER_LOGIN` from this repo; Epiku itself needs none.
   3. In Epiku, the labels `agent`, `in-progress`, `needs-owner` and `later`, next to `ready` /
      `proposal` / `agent-ok` / `idea`. Label issues `ready` **yourself**: the merge checks who did.
   4. Dry runs: label one small issue `ready`, run `epiku-build` by hand, read the whole public
      log and the PR it opens, then run `epiku-review` by hand — its merge job prints
      `dry run: epiku#N at <sha> would be merged` or the refusal codes and changes nothing.
      Repeat a few times.
   5. To go live: the repository variable `EPIKU_AUTOMERGE` = `true` — only once you know what a
      merge to Epiku's `main` deploys and how to roll it back, Epiku's `main` has a ruleset
      (required up-to-date CI, few people with write access) and there is a recent, tested backup
      (Epiku `docs/DATA-SAFETY.md`). The `schedule` lines in both workflows were turned on on 2026-11-26, with auto-merge still off; the PM merges approved Epiku PRs (VISION §8).

Scheduled workflows in a public repo pause after 60 days without repository activity; the nightly
cycle itself keeps the repo active.

### Costs

Claude usage comes from your subscription's limits (no API billing). Runner minutes are free on
public repositories — the website lane runs here for that reason, even though it works on the
private octopush-web. Per run: one build, up to three reviews per lane (one that fails is tried again once); one ideas run and one social run (two agents) a day.

The chaining caps are deliberate budget limits on that shared Claude subscription, not only a
guard against a loop: at most **20** chained app builds (`nightly-build`) and **12** chained runs of
each other lane workflow (`nightly-review`, `web-build`, `web-review`, `epiku-build`,
`epiku-review`) per UTC day, plus the crons. The only runs past them are those ci.yml starts
(`review-next`, `main-red`) and main's fix ([Chaining the lanes](#chaining-the-lanes)). The
builder's cap is 20 because on 2026-12-03 the old unguarded loop started it 20 times.

### When the usage limit is used up

Every agent runs on that one subscription. When its limit is used up, Claude Code says so in the
result it prints (`"api_error": "usage_limit_reached"`), and only that counts (`agent.mjs`
`usageLimit`): a crash, a sign-in that expired, an overloaded API or a passing 429 is a failed
agent, and a failed builder's job is parked, as before. In every lane the run then ends with one
warning on its summary, which says when the limit resets, and nothing is parked:

- **The builds** (app, website, Epiku): the issue or PR keeps its labels, gets no comment, and the
  claim is released. If the agent had already written its result, that is published as usual. Either
  way the run is red, so its `chain` job starts nothing.
- **The reviews**: the PR in hand gets no verdict, the ones behind it aren't tried, and the `chain`
  job starts nothing. PRs approved before still merge: that takes no agent.
- **The ideas digest, the social routines and the design review**: nothing is filed, and the run is
  red. **Run workflow** once the limit has reset.

The crons try again by themselves. The recorded results are in
`scripts/routines/agent-results.fixtures.json`; when `CLAUDE_CODE_VERSION` changes, check that the
new version still prints that field, or used-up limits park issues again.

---

## Routines on your Mac (optional, low-impact)

Octopush Routines (Settings → Routines) run on your Mac while Octopush is open. Each has a **fire
condition** — a deterministic script in `scripts/routines/` that decides whether there is work
(exit 0 ⇒ fire; non-zero ⇒ skip the window with no run and zero tokens) — and a **brief** for the
crew. They only read, comment or open a PR for you to review — never merge — so they run as you.

**Requirements:** this repo cloned and up to date, `gh` authenticated, Node via nvm or Homebrew.
The scripts add `~/.local/bin`, Homebrew and nvm to `PATH` themselves, because Octopush runs fire
conditions with the minimal GUI `PATH` (#247). State lives in `~/.local/state/octopush-routines/`.

**Exit codes:** 0 fires, 1 means nothing to do, 2 means the check itself failed. Octopush currently
shows 1 and 2 alike as "condition not met" (#247): if a routine never fires, run its condition by
hand: `env -i HOME="$HOME" PATH=/usr/bin:/bin bash scripts/routines/<script>.sh check; echo $?`.

## 1. Claude Code release watch — daily

Claude Code changes fast and Octopush parses its formats (VISION.md §6). This routine reads each
new release before it reaches users' machines.

| Field | Value |
|---|---|
| Project · workspace | `octopush` · **Fresh** (its own worktree, so a fix PR never touches your checkout) |
| Schedule | Custom → Every day → Once at **09:40** |
| Fire only if… | `bash scripts/routines/claude-code-release.sh check` |
| Pipeline | one stage, Sonnet, CLI substrate (needs shell + `gh`) |
| Budget | $1 |

Brief:

```text
Claude Code release watch. Read VISION.md §6 and §8 first.
1. Run `bash scripts/routines/claude-code-release.sh show`. VERSION = its "latest on npm" value.
   If it prints "NO CHANGELOG SECTION", stop now without acking (it retries tomorrow).
2. For every changelog entry, decide whether it can affect a fragile surface in VISION.md §6
   (stream-json events, transcript JSONL, --resume, `claude mcp add`, skills/agents frontmatter,
   the `Total cost:` line, CLI flags Octopush passes). Open the source files to check — don't guess.
   If an entry fixes a sandbox or permission escape, add a (VERSION, one-line reason) row to
   `CLAUDE_SECURITY_FIXES` in src-tauri/src/agent_adapter.rs in the fix PR.
3. If scripts/record-claude-fixtures.sh exists, OCTOPUSH_FIXTURE_ANTHROPIC_KEY is set and
   `claude --version` is VERSION, run `bash scripts/record-claude-fixtures.sh`, then
   `cd src-tauri && cargo test claude_code_contract`, and record the results. Otherwise say in the
   issue that fixtures were not re-recorded. Never read or write ~/.claude yourself.
4. Open ONE issue labelled `claude-code-update`, titled
   "Claude Code VERSION: impact none | review | breaking", with the relevant changelog lines, a
   verdict per surface (with file paths), the test results and a proposed fix. If a fix is needed
   and small, commit it on this workspace's branch and open a PR whose body starts with
   "Closes #<issue>". Never merge.
5. Only after the issue exists, run `bash scripts/routines/claude-code-release.sh ack VERSION`.
```

## 2. Dependency triage — weekly

Dependabot opens update PRs every Monday in all three repos. This routine tells the owner which
ones are safe and fixes the small breakages.

| Field | Value |
|---|---|
| Project · workspace | `octopush` · **Fixed** → the main workspace (comment-only: it never switches branches) |
| Schedule | Custom → Weekdays → Once at **15:20** (fires only when a PR has finished CI and isn't triaged yet) |
| Fire only if… | `bash scripts/routines/deps.sh check` |
| Pipeline | one stage, Sonnet, CLI substrate |
| Budget | $2 |

Brief:

```text
Dependency triage. Read VISION.md §8 first. You only comment: never check out, switch or push
branches, never merge or close PRs (a push to a Dependabot branch would stop Dependabot from
rebasing it).
1. Run `bash scripts/routines/deps.sh list`: the Dependabot PRs in octopush, octopush-api and
   octopush-web whose CI has finished and that haven't been triaged on their current commit.
2. For each, comment once on the PR, ending the comment with `<!-- octopush-triage:<head-sha> -->`
   (the sha is the third column; the marker is how the routine knows it's done):
   - CI success: read the release notes for the bumped range (linked in the PR body) and say
     "Safe to merge: <one line why>" or "Needs owner review: <why>" (majors, breaking changes,
     anything touching Tauri, the updater, signing, auth or payments).
   - CI failure: read the failing check's annotations
     (`gh api repos/<owner>/<repo>/check-runs/<id>/annotations`) and explain the cause and the
     smallest code change that would fix it.
3. Finish with a one-line summary per PR.
```

## 3. Weekly report — Fridays

The owner's weekly loop (VISION.md §9) starts from this issue.

| Field | Value |
|---|---|
| Project · workspace | `octopush` · **Fixed** → the main workspace |
| Schedule | Custom → Days of week: Fri → Once at **16:40** |
| Fire only if… | *(empty — always runs)* |
| Pipeline | one stage, Haiku, CLI substrate |
| Budget | $0.50 |

Brief:

```text
Weekly report.
1. Run `bash scripts/routines/weekly-report.sh collect`: the facts for the last 7 days in all
   three repos.
2. Open one issue in octopush-sh/octopush labelled `report`, titled
   "Weekly report — <ISO year-week, e.g. 2026-W44>", with:
   - **Needs you** first: PRs with green CI waiting for review (link each), red CI on main or on a
     PR, production behind main, waiting `proposal` issues, open `claude-code-update` issues.
   - **Shipped**: merged PRs per repo, one line each.
   - **Risks**: anything stuck (draft PRs older than a week, failing CI, deploy record missing or
     behind).
   Use only the facts from step 1 (confirm with `gh` if needed). Never invent; keep it scannable.
3. Change nothing else.
```
