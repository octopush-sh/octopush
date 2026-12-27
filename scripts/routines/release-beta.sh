#!/usr/bin/env bash
# Nightly beta release — the fire condition and the deterministic release cut
# for the routine described in docs/ROUTINES.md. Releases go beta first
# (VISION.md §8, docs/RELEASING.md): the tag this pushes makes release.yml
# publish a GitHub prerelease on the beta channel; the owner promotes later.
#
#   check   exit 0 when origin/main has commits since the latest v* tag that are
#           not only a release bump, CI is green on main's head, and no
#           `release` workflow run is in progress; else 1; errors: 2; 3 when it
#           waited for that CI (Actions only) and no result came: there is
#           something to release, and nobody can say yet whether it is green.
#           Its reason is on stdout. A check that hangs is cut soon after the
#           wait's limit, and is an error (2), like one that ends with no reason
#   run     check again, and leave (exit 0) if there is nothing to cut any more;
#           else cut the next patch version: temp worktree of origin/main → branch
#           release/v<next> → collect changesets → (record clips) → bump →
#           commit → PR (label `release`) → wait for CI → merge → tag v<next>.
#           The tag only ever lands on a tree CI tested (#1063): the PR merges
#           only if its head still contains main (if main moved while CI ran,
#           the release is cut again from the new main, up to
#           OCTOPUSH_RELEASE_RECUTS times, and CI runs again), and the merge
#           commit must have the head's exact tree. Notes carry the changes of
#           versions tagged since the last published release whose build failed.
#           Safe to re-run: reuses an open PR, and if the bump already landed on
#           main untagged, only tags it — once CI passed on that tree; else CI
#           runs on that exact commit (branch release-check/v<version>), and a
#           red result abandons the version (tag abandoned/v<version>, never
#           v*): the next release takes the number after it and carries its
#           notes. On failure: no tag is left behind and the PR gets a comment
#           and is closed.
#           With a merge queue on main (docs/ROUTINES.md "The merge queue") the
#           PR merges through it instead: the queue tests it on top of main and
#           merges exactly the commit it tested, so the merge's tree check goes.
#           The "main moved → cut again" check stays, after the queue has
#           emptied: whatever lands below the release is in its notes. Once CI
#           is green on a head that contains main, `run` puts the PR in the
#           queue (only while its head still contains main) and lands it — or,
#           with OCTOPUSH_RELEASE_HANDOFF set (nightly-release.yml), writes
#           "<pr> <head> <version>" there and stops: the workflow enqueues with
#           the App's token (a GITHUB_TOKEN enqueue starts no merge_group run),
#           then runs `land`.
#   land <pr> <head> <version>
#           wait for the queue to merge the release PR at <head>, then tag the
#           commit it landed as once CI passed on it: its merge group's run, or
#           else CI on that commit (as above). If the PR leaves the queue
#           unmerged: no tag, the PR is commented and closed. With
#           OCTOPUSH_RELEASE_LAND_BUDGET (seconds) it never runs longer: what
#           can't be verified in time is left merged and untagged, and the next
#           run's resume verifies and tags it.
set -euo pipefail
. "$(dirname "$0")/lib.sh"

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
REPO="${OCTOPUSH_ROUTINE_REPO:-$(cd "$ROOT" && this_repo)}"
OWNER="${REPO%%/*}"
CI_TIMEOUT="${OCTOPUSH_RELEASE_CI_TIMEOUT:-2700}"   # seconds (45 min)
CI_POLL="${OCTOPUSH_RELEASE_CI_POLL:-30}"           # seconds
# Re-runs a wait asks for itself when a CI only lost its runner. rerun-starved.yml
# asks too: whichever is first, the run stops at STARVED_MAX_ATTEMPTS in all (lib.sh).
CI_STARVED_RETRIES="${OCTOPUSH_RELEASE_CI_STARVED_RETRIES:-$((STARVED_MAX_ATTEMPTS - 1))}"
# Times the release is cut again because main moved while CI ran on it (then it stops).
# Direct merges only: through a merge queue nothing is cut again.
RECUTS="${OCTOPUSH_RELEASE_RECUTS:-1}"
# How long `land` waits for the merge queue to merge the release PR (80 min).
QUEUE_TIMEOUT="${OCTOPUSH_RELEASE_QUEUE_TIMEOUT:-4800}"
# How long `run` waits for main's merge queue to empty before it checks main (30 min).
QUEUE_DRAIN="${OCTOPUSH_RELEASE_QUEUE_DRAIN:-1800}"
# `land`'s whole budget in seconds, 0 for none (nightly-release.yml sets it under its step limit).
LAND_BUDGET="${OCTOPUSH_RELEASE_LAND_BUDGET:-0}"
# A deadline (in $SECONDS) verify_merge gives up at, with no verdict; 0 for none.
VERIFY_DEADLINE=0
# Tags walked back looking for the last published release (failed builds in between are carried).
CARRY_MAX=5
# How long the check waits for main's CI to settle (default the smaller of the
# CI timeout and 30 min): a merge minutes before the release window must not
# cost the day's beta. One deadline covers the waiting and any re-runs.
# Only in Actions: as a Mac Routine fire condition the check must stay quick.
if [[ "${GITHUB_ACTIONS:-}" == true ]]; then main_wait_default=$(( CI_TIMEOUT < 1800 ? CI_TIMEOUT : 1800 )); else main_wait_default=0; fi
MAIN_CI_WAIT="${OCTOPUSH_RELEASE_MAIN_CI_WAIT:-$main_wait_default}"
# Seconds after that wait's limit at which the whole check is cut (bounded_check).
CHECK_GRACE="${OCTOPUSH_RELEASE_CHECK_GRACE:-120}"
# In GitHub Actions (nightly-release.yml) pushes made with GITHUB_TOKEN start no
# workflows: OCTOPUSH_DISPATCH=1 dispatches CI on the release branch and the
# release build on the new tag explicitly.
DISPATCH="${OCTOPUSH_DISPATCH:-0}"

# In Actions the checkout keeps no credentials (persist-credentials: false):
# pushes authenticate per command with GH_TOKEN.
PUSH_AUTH=()
if [[ "$DISPATCH" == 1 && -n "${GH_TOKEN:-}" ]]; then
  PUSH_AUTH=(-c "http.https://github.com/.extraheader=AUTHORIZATION: basic $(printf 'x-access-token:%s' "$GH_TOKEN" | base64 | tr -d '\n')")
fi

dispatch() { # <workflow file> <ref>
  [[ "$DISPATCH" == 1 ]] || return 0
  gh api -X POST "repos/$REPO/actions/workflows/$1/dispatches" -f ref="$2" >/dev/null \
    && echo "dispatched $1 on $2"
}
# Optional commit trailers (e.g. attribution), one per line; none by default.
TRAILERS="${OCTOPUSH_RELEASE_TRAILERS:-}"

g() { git -C "$ROOT" "$@"; }

fetch() { g fetch --quiet --tags --force origin main || die "git fetch origin failed"; }

latest_tag() {
  g tag --list 'v*' --sort=-v:refname | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | head -n 1 || true
}

# Subjects since $1 that are not a release bump (its commit or its PR merge).
real_changes() {
  g log --format=%s "$1..origin/main" | grep -vE '^chore: release v[0-9]|^Merge pull request #[0-9]+ from [^ ]+/release/v[0-9]' || true
}

count() { echo "$1" | wc -l | tr -d ' '; }   # lines of a non-empty text

# on | off | incomplete (a queue that doesn't require CI's checks): merge-queue.mjs
# decides, the one place that knows which checks those are. Non-zero when unreadable.
queue_mode() {
  local m
  m="$(node "$ROOT/scripts/routines/merge-queue.mjs" --repo "$REPO" mode)" || return 1
  case "$m" in on|off|incomplete) echo "$m" ;; *) return 1 ;; esac
}

# Did the merge queue's own CI (a completed, green merge_group run) test this
# exact commit? The queue moves main to the commit its group tested, and the
# push that follows starts a new run on the same commit, so the newest run on
# it may still be running while the group's has passed.
merge_group_green() {
  local ok
  ok="$(gh api "repos/$REPO/actions/runs?event=merge_group&head_sha=$1&per_page=50" \
    --jq 'any(.workflow_runs[]; .name == "CI" and .status == "completed" and .conclusion == "success")')" || return 1
  [[ "$ok" == true ]]
}

release_in_progress() {
  gh api "repos/$REPO/actions/workflows/release.yml/runs?per_page=20" \
    --jq '[.workflow_runs[] | select(.status != "completed")] | length'
}

# CI on main's head once it settles: waits while it runs, or can't be read (up
# to MAIN_CI_WAIT in all, re-runs and new heads included), and re-runs a run that
# only lost its macOS runner. It reads main again before each look: a merge
# during the wait cancels the older commit's run (ci.yml), so that one's result
# never comes and the new head's is the one to wait for (#2128). Prints
# "<state> <sha>", the state success | failure | pending | none (no run, or a
# cancelled one) | starved (no more re-runs); returns non-zero only when GitHub
# still can't be read at the end.
main_ci_settled() {
  local sha="" head verdict ci id attempt rc retries=0 start=$SECONDS
  while :; do
    head="$(g rev-parse origin/main)"
    if [[ "$head" != "$sha" ]]; then
      [[ -z "$sha" ]] || echo "main moved to $head during the wait — waiting for its CI instead" >&2
      sha="$head"; retries=0
    fi
    verdict="$(ci_verdict_for "$REPO" "$sha")" || verdict=unreadable
    read -r ci id attempt <<< "$verdict"
    case "$ci" in
      success|failure) echo "$ci $sha"; return 0 ;;
      starved)
        if [[ "$retries" -ge "$CI_STARVED_RETRIES" ]]; then echo "starved $sha"; return 0; fi
        echo "main's CI run $id only lost its runner — re-running it ($((retries + 1)))" >&2
        rerun_starved_run "$REPO" "$id" "$attempt" && rc=0 || rc=$?
        case "$rc" in
          0) retries=$((retries + 1)); ci=pending ;;
          1) echo "starved $sha"; return 0 ;;
        esac ;;
    esac
    if (( SECONDS - start >= MAIN_CI_WAIT )); then
      [[ "$ci" != unreadable ]] || return 1
      echo "$ci $sha"; return 0
    fi
    sleep "$CI_POLL"
    g fetch --quiet --tags --force origin main || echo "git fetch origin failed — looking at the same commit again" >&2
  done
}

main_pkg_version() { g show origin/main:package.json | sed -nE 's/^  "version": *"([^"]+)".*/\1/p' | head -n 1; }
next_after() { local x y z; IFS=. read -r x y z <<< "$1"; echo "$x.$y.$((z + 1))"; }
abandoned() { [[ -n "$(g tag --list "abandoned/v$1")" ]]; }
# The version main carries when its release merged but was never tagged (and
# not abandoned), or nothing.
pending_version() {
  local prev="${1#v}" mv
  mv="$(main_pkg_version)"
  if [[ "$mv" == "$(next_after "$prev")" ]] && ! abandoned "$mv"; then echo "$mv"; fi
}

# Prints a one-line reason; returns 0 (fire) / 1 (nothing to do) / 3 (it waited
# for main's CI and no result came). Errors exit 2.
should_release() {
  local prev changes settled sha ci busy
  prev="$(latest_tag)"
  [[ -n "$prev" ]] || die "no v* tag found — cut the first release by hand"
  changes="$(real_changes "$prev")"
  if [[ -z "$changes" ]]; then echo "nothing to release since $prev"; return 1; fi
  # A release merged but never tagged is verified on its own merge commit by
  # `run`, whatever main's head says: waiting for a green head could wait forever.
  local pending
  pending="$(pending_version "$prev")"
  if [[ -n "$pending" ]]; then
    busy="$(release_in_progress)" || die "could not list release workflow runs"
    if [[ "$busy" != "0" ]]; then echo "a release workflow run is in progress"; return 1; fi
    echo "v$pending is merged on main but not tagged — verifying it"
    return 0
  fi
  settled="$(main_ci_settled)" || die "could not read CI status for main ($(g rev-parse origin/main))"
  read -r ci sha <<< "$settled"
  # Main may have moved during the wait, and a release made by hand may have landed.
  prev="$(latest_tag)"
  changes="$(real_changes "$prev")"
  if [[ -z "$changes" ]]; then echo "nothing to release since $prev, which landed during the wait"; return 1; fi
  if [[ "$ci" != success && "$ci" != failure ]] && (( MAIN_CI_WAIT > 0 )); then
    echo "CI on main ($sha) is $ci, and the wait for it is over (at most $((MAIN_CI_WAIT / 60)) min): gave up with $(count "$changes") change(s) since $prev unreleased"
    return 3
  fi
  if [[ "$ci" != "success" ]]; then echo "CI on main ($sha) is $ci — waiting"; return 1; fi
  busy="$(release_in_progress)" || die "could not list release workflow runs"
  if [[ "$busy" != "0" ]]; then echo "a release workflow run is in progress"; return 1; fi
  echo "$(count "$changes") change(s) on main since $prev, CI green"
  return 0
}

# should_release on a fresh fetch, in a process of its own so that it can be cut:
# a git or a gh that hangs would otherwise hold it past the wait's limit, which
# is only looked at between two calls. Prints and returns what should_release
# does; a check that was cut, or that ended without saying why, is an error (2).
# It is cut only where it waits (Actions, whose Linux has GNU timeout).
bounded_check() {
  local reason rc limit=$((MAIN_CI_WAIT + CHECK_GRACE))
  local cut=()
  if (( MAIN_CI_WAIT > 0 )); then cut=(timeout --kill-after=10 "$limit"); fi
  reason="$(${cut[@]+"${cut[@]}"} bash "$ROOT/scripts/routines/release-beta.sh" look)" && rc=0 || rc=$?
  if [[ "$rc" == 124 || "$rc" == 137 ]]; then reason="git or GitHub didn't answer, and the check was cut after $((limit / 60)) min"; rc=2; fi
  if [[ -z "$reason" ]]; then echo "release-beta: the check ended (exit $rc) without a reason" >&2; return 2; fi
  echo "$reason"
  return "$rc"
}

# ── run ────────────────────────────────────────────────────────────

PR=""; TAG_CREATED=""; TAG_PUSHED=""; WT=""; BRANCH=""

cleanup() {
  if [[ -n "$TAG_CREATED" && -z "$TAG_PUSHED" ]]; then g tag -d "$TAG_CREATED" >/dev/null 2>&1 || true; fi
  if [[ -n "$WT" ]]; then
    g worktree remove --force "$WT" >/dev/null 2>&1 || rm -rf "$WT"
    g worktree prune >/dev/null 2>&1 || true
  fi
  if [[ -n "$BRANCH" ]]; then g branch -D "$BRANCH" >/dev/null 2>&1 || true; fi
}

fail() {
  echo "release-beta: FAILED — $*" >&2
  if [[ -n "$TAG_CREATED" && -z "$TAG_PUSHED" ]]; then
    g tag -d "$TAG_CREATED" >/dev/null 2>&1 || true
    TAG_CREATED=""
  fi
  if [[ -n "$PR" ]]; then
    gh api "repos/$REPO/issues/$PR/comments" -f body="Nightly beta release stopped: $*

No tag was pushed. Closing this PR; the next run starts over (\`bash scripts/routines/release-beta.sh run\`)." >/dev/null 2>&1 || true
    gh api -X PATCH "repos/$REPO/pulls/$PR" -f state=closed >/dev/null 2>&1 || true
  fi
  exit 2
}

# Wait for CI on a commit; with a branch, only its runs there count, and with a
# run id, only the runs after it. Returns 0 green, 1 red, 2 no verdict: time ran
# out, or GitHub had no runner for it (CI_WHY says which). Every look is at one
# attempt of one run (lib.sh ci_verdict_for), so a re-run landing meanwhile is
# never read as a failure, and what can't be read is looked at again, until time
# runs out. Each attempt gets the full CI_TIMEOUT, whoever asked for it: this
# wait, or somebody else between two looks (rerun-starved.yml), which shows as
# the run's attempt going up.
CI_WHY=""
await_ci() { # <sha> [branch] [after run id]
  local sha="$1" branch="${2:-}" after="${3:-}" verdict ci id attempt rc seen="" last=0 waited=0 retries=0
  while :; do
    verdict="$(ci_verdict_for "$REPO" "$sha" "$branch" "$after")" || verdict=unreadable
    read -r ci id attempt <<< "$verdict"
    if [[ -n "$id" ]]; then
      if [[ "$id" == "$seen" && "$attempt" -gt "$last" ]]; then waited=0; fi
      seen="$id"; last="$attempt"
    fi
    case "$ci" in
      success) return 0 ;;
      failure) return 1 ;;
      starved)
        # A job GitHub never gave a runner (macOS capacity) is not a test
        # failure: re-run it instead of giving up the release.
        if [[ "$retries" -ge "$CI_STARVED_RETRIES" ]]; then
          CI_WHY="CI run $id only lost its runner, and $retries re-run(s) didn't find one"; return 2
        fi
        echo "CI run $id only lost its runner — re-running it ($((retries + 1)))"
        rerun_starved_run "$REPO" "$id" "$attempt" && rc=0 || rc=$?
        case "$rc" in
          0) retries=$((retries + 1)); waited=0; sleep "$CI_POLL"; continue ;;
          1) CI_WHY="CI run $id never got a runner in $attempt attempts"; return 2 ;;
        esac ;;
    esac
    if [[ "$waited" -ge "$CI_TIMEOUT" ]]; then CI_WHY="CI did not finish within $((CI_TIMEOUT / 60)) min (last: $ci)"; return 2; fi
    # `land`'s budget: no verdict rather than a step killed mid-way (the next run verifies it).
    if (( VERIFY_DEADLINE > 0 && SECONDS >= VERIFY_DEADLINE )); then CI_WHY="out of time waiting for CI on ${branch:-$sha}"; return 2; fi
    sleep "$CI_POLL"; waited=$((waited + CI_POLL))
  done
}

wait_for_ci() { # <release PR's head>
  local rc
  await_ci "$1" && rc=0 || rc=$?
  case "$rc" in
    0) echo "CI green on $1" ;;
    1) fail "CI failed on the release PR (head $1)" ;;
    *) fail "$CI_WHY" ;;
  esac
}

tag_and_push() {
  local version="$1" sha="$2"
  if [[ -n "$(g ls-remote --tags origin "refs/tags/v$version")" ]]; then fail "tag v$version already exists on origin"; fi
  g fetch --quiet origin main || fail "git fetch origin failed"
  g merge-base --is-ancestor "$sha" origin/main || fail "$sha is not on origin/main"
  g tag -d "v$version" >/dev/null 2>&1 || true
  g tag -a "v$version" "$sha" -m "Octopush v$version" || fail "could not create tag v$version"
  TAG_CREATED="v$version"
  g "${PUSH_AUTH[@]}" push origin "refs/tags/v$version" || fail "could not push tag v$version"
  TAG_PUSHED=1
  dispatch release.yml "v$version" || fail "could not start release.yml on v$version"
  echo "tagged $sha as v$version and pushed — release.yml now publishes the beta"
  echo "release: https://github.com/$REPO/releases/tag/v$version"
  echo "build:   https://github.com/$REPO/actions/workflows/release.yml"
}

print_notes() {
  echo "---- whats-new/$1/notes.md ----"
  g show "origin/main:whats-new/$1/notes.md" 2>/dev/null || echo "(no notes.md)"
}

do_run() {
  trap cleanup EXIT
  local reason rc prev next main_version merge head tested
  reason="$(bounded_check)" && rc=0 || rc=$?
  echo "$reason"
  if [[ "$rc" != 0 ]]; then
    # `check` said yes a moment ago, so something changed since: the summary says what.
    [[ -z "${GITHUB_STEP_SUMMARY:-}" ]] || echo "**No beta after all**: ${reason:-the check failed, see the log}" >> "$GITHUB_STEP_SUMMARY"
    # 1 = nothing to cut any more, which is no failure; 2 = the check itself failed, 3 = no result from main's CI.
    [[ "$rc" != 1 ]] || exit 0
    exit "$rc"
  fi
  prev="$(latest_tag)"; prev="${prev#v}"
  next="$(next_after "$prev")"
  main_version="$(main_pkg_version)"

  if [[ "$main_version" == "$next" ]] && abandoned "$next"; then
    # Its merge failed CI: that number is spent. The release after it carries its notes.
    echo "v$next was abandoned (CI failed on its merge) — releasing v$(next_after "$next") from main"
    prev="$next"; next="$(next_after "$next")"
  elif [[ "$main_version" == "$next" ]]; then
    # Resume: the bump for <next> already merged but the tag never got pushed.
    merge="$(release_merge "$next" "v$prev" || true)"
    [[ -n "$merge" ]] || die "main is already at $next but has no release/v$next merge — tag it by hand"
    if tested="$(merge_tested "$merge")"; then
      echo "v$next already merged ($merge; $tested) — tagging only"
    else
      echo "v$next is merged ($merge) but untested: $tested — running CI on that commit"
      verify_merge "$next" "$merge" && rc=0 || rc=$?
      case "$rc" in
        0) echo "CI green on v$next's merge — tagging it" ;;
        1) abandon "$next" "$merge"
           die "v$next abandoned: CI failed on its merge $merge. The next run releases v$(next_after "$next") from main once main is green" ;;
        *) die "CI on v$next's merge $merge did not give a verdict (timeout or no runner) — the next run checks it again" ;;
      esac
    fi
    tag_and_push "$next" "$merge"
    print_notes "$next"
    return 0
  fi
  [[ "$main_version" == "$prev" ]] || die "main's package.json is $main_version but the latest tag is v$prev — reconcile by hand"
  local queue
  queue="$(queue_mode)" || die "can't tell whether main has a merge queue"
  echo "main's merge queue: $queue"
  [[ "$queue" != incomplete ]] || die "main's merge queue doesn't require CI's checks (frontend, backend, repo-rules, sandbox-end): fix the ruleset (docs/ROUTINES.md \"The merge queue\")"

  BRANCH="release/v$next"
  WT="$(mktemp -d "${TMPDIR:-/tmp}/octopush-release.XXXXXX")"
  rmdir "$WT"
  g worktree add --quiet --detach "$WT" origin/main || fail "could not create a worktree of origin/main"
  git -C "$WT" checkout --quiet -B "$BRANCH" || fail "could not create branch $BRANCH"
  install_deps

  local base cuts=0 main_now
  base="$(git -C "$WT" rev-parse HEAD)"
  while :; do
    cut_release "$next" "$prev"
    head="$HEAD_SHA"
    echo "waiting for CI on $head (≤ $((CI_TIMEOUT / 60)) min)"
    wait_for_ci "$head"
    if [[ "$queue" == on ]]; then
      # PRs queued before the release PR opened (auto-merge and pm-merge wait
      # while it is open) land first: let them, then check main, so whatever
      # sits below the release is in its notes.
      node "$ROOT/scripts/routines/merge-queue.mjs" --repo "$REPO" wait-empty --timeout-sec "$QUEUE_DRAIN" --poll-sec "$CI_POLL" \
        || fail "main's merge queue didn't empty within $((QUEUE_DRAIN / 60)) min — the next run starts over"
    fi
    # Without a queue the PR merges with a merge commit: unless its head still
    # contains main, that commit — the one tagged — is a tree CI never built
    # (#1063). With one, the queue tests the commit that lands, but a release
    # cut from an older main would ship changes its notes don't list.
    g fetch --quiet origin main || fail "git fetch origin failed"
    main_now="$(g rev-parse origin/main)"
    if g merge-base --is-ancestor "$main_now" "$head"; then break; fi
    cuts=$((cuts + 1))
    if [[ "$cuts" -gt "$RECUTS" ]]; then
      fail "main moved to $main_now while CI ran on the release (cut $cuts times) — stopping so nothing untested is tagged; the next run starts over"
    fi
    echo "main moved to $main_now while CI ran on $head — cutting v$next again from it ($cuts of $RECUTS)"
    git -C "$WT" checkout --quiet --force -B "$BRANCH" origin/main || fail "could not reset $BRANCH to origin/main"
    git -C "$WT" clean -fdq -- whats-new >/dev/null 2>&1 || true
    if ! git -C "$WT" diff --quiet "$base" HEAD -- package-lock.json; then install_deps; fi
    base="$(git -C "$WT" rev-parse HEAD)"
  done

  if [[ "$queue" == on ]]; then
    to_queue "$PR" "$head" "$next"
    return 0
  fi

  merge="$(gh api -X PUT "repos/$REPO/pulls/$PR/merge" -f merge_method=merge -f sha="$head" --jq .sha)" \
    || fail "could not merge PR #$PR"
  [[ -n "$merge" ]] || fail "merge of PR #$PR returned no sha"
  echo "merged PR #$PR as $merge"
  local merged_pr="$PR"; PR=""   # from here on a failure must not close a merged PR

  # Main can still move between the check above and the merge: tag only a tree CI tested.
  g fetch --quiet origin main || fail "git fetch origin failed"
  if [[ "$(g rev-parse "$merge^{tree}")" != "$(g rev-parse "$head^{tree}")" ]]; then
    echo "main moved during the merge: $merge is not the tree CI tested on $head — running CI on the merge itself"
    verify_merge "$next" "$merge" && rc=0 || rc=$?
    case "$rc" in
      0) echo "CI green on the merge $merge" ;;
      1) abandon "$next" "$merge"
         fail "v$next abandoned: CI failed on its merge $merge (main moved during the merge). The next run releases v$(next_after "$next") from main once main is green" ;;
      *) fail "CI on the merge $merge did not give a verdict (timeout or no runner): not tagged — the next run checks it again" ;;
    esac
  fi

  tag_and_push "$next" "$merge"
  gh api -X DELETE "repos/$REPO/git/refs/heads/$BRANCH" >/dev/null 2>&1 || true
  echo "PR:      https://github.com/$REPO/pull/$merged_pr"
  echo "---- whats-new/$next/notes.md ----"
  cat "$WT/whats-new/$next/notes.md" 2>/dev/null || echo "(no notes.md)"
}

# The release PR goes in main's merge queue at <head>, CI being green on it.
to_queue() { # <pr> <head> <version>
  local pr="$1" head="$2" version="$3"
  if [[ -n "${OCTOPUSH_RELEASE_HANDOFF:-}" ]]; then
    printf '%s %s %s\n' "$pr" "$head" "$version" > "$OCTOPUSH_RELEASE_HANDOFF" || fail "could not write $OCTOPUSH_RELEASE_HANDOFF"
    echo "CI green on $head: PR #$pr is ready for main's merge queue (handed to the next steps: enqueue, then \`land\`)"
    PR=""   # stays open for those steps; a later failure there closes it
    return 0
  fi
  node "$ROOT/scripts/routines/merge-queue.mjs" --repo "$REPO" enqueue "$pr" "$head" --contains-main || fail "could not put PR #$pr in main's merge queue"
  do_land "$pr" "$head" "$version"
}

# Wait for the queue to merge the release PR at <head>, then tag what landed.
do_land() { # <pr> <head> <version>
  local pr="$1" head="$2" version="$3" merge tested rc wait_for="$QUEUE_TIMEOUT"
  [[ "$pr" =~ ^[0-9]+$ && "$head" =~ ^[0-9a-f]{40}$ && "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] \
    || die "usage: release-beta.sh land <pr> <head-sha> <version>"
  if (( LAND_BUDGET > 0 )); then
    VERIFY_DEADLINE=$((SECONDS + LAND_BUDGET))
    (( wait_for <= LAND_BUDGET )) || wait_for="$LAND_BUDGET"
  fi
  PR="$pr"
  echo "waiting for main's merge queue to merge PR #$pr at $head (≤ $((wait_for / 60)) min)"
  merge="$(node "$ROOT/scripts/routines/merge-queue.mjs" --repo "$REPO" wait "$pr" "$head" --timeout-sec "$wait_for" --poll-sec "$CI_POLL")" \
    || fail "PR #$pr did not merge through main's merge queue"
  [[ "$merge" =~ ^[0-9a-f]{40}$ ]] || fail "the merge queue reported no commit for PR #$pr"
  echo "merged PR #$pr as $merge (main's merge queue)"
  PR=""   # from here on a failure must not close a merged PR
  g fetch --quiet --tags --force origin main || fail "git fetch origin failed"
  # The queue moves main to the very commit its merge_group CI tested; checked
  # like every other merge before it is tagged.
  if tested="$(merge_tested "$merge")"; then
    echo "$tested"
  else
    echo "$tested — running CI on that commit"
    verify_merge "$version" "$merge" && rc=0 || rc=$?
    case "$rc" in
      0) echo "CI green on the merge $merge" ;;
      1) abandon "$version" "$merge"
         fail "v$version abandoned: CI failed on its merge $merge. The next run releases v$(next_after "$version") from main once main is green" ;;
      *) fail "CI on the merge $merge did not give a verdict (timeout or no runner): not tagged — the next run checks it again" ;;
    esac
  fi
  tag_and_push "$version" "$merge"
  gh api -X DELETE "repos/$REPO/git/refs/heads/release/v$version" >/dev/null 2>&1 || true
  echo "PR:      https://github.com/$REPO/pull/$pr"
  print_notes "$version"
}

# The merge on main of release/v<next> since <since>, whatever its message (a
# direct merge's or the merge queue's): the merge on main's first-parent line
# whose second parent is the release commit.
release_merge() { # <next> <since>
  local m p2
  while read -r m p2; do
    [[ -n "$p2" ]] || continue
    if [[ "$(g log -1 --format=%s "$p2")" == "chore: release v$1" ]]; then echo "$m"; return 0; fi
  done <<< "$(g log --first-parent --merges --format='%H %P' "$2..origin/main" | awk '{ print $1, $3 }')"
  return 1
}

# CI on one exact commit, the release PR's merge: pushed as its own branch
# (release-check/v<version>, so no other dispatch on main can cancel it) and
# waited for. Only the run started here counts, not an earlier night's on that
# branch, which GitHub still lists first for a few seconds. Returns 0 green,
# 1 red, 2 no verdict (timeout, or only lost runners after the re-runs: "retry",
# not red).
verify_merge() {
  local version="$1" merge="$2" ref="release-check/v$1" earlier try rc
  # If GitHub doesn't answer it goes on without the note: every run on this ref
  # and commit tested what gets tagged, so an earlier green one is a yes, a red
  # one gives the version up, and a spent one still gives no verdict.
  for try in 1 2 3; do
    earlier="$(ci_run_for "$REPO" "$merge" "$ref")" && break
    earlier=""   # gh prints an error's body
    echo "could not read the runs on $ref (try $try of 3)" >&2
    sleep "$CI_POLL"
  done
  read -r _ earlier _ <<< "$earlier"
  g "${PUSH_AUTH[@]}" push --quiet --force origin "$merge:refs/heads/$ref" || { echo "could not push $ref" >&2; return 2; }
  gh api -X POST "repos/$REPO/actions/workflows/ci.yml/dispatches" -f ref="$ref" >/dev/null || { echo "could not start CI on $ref" >&2; return 2; }
  echo "CI started on $ref ($merge)"
  await_ci "$merge" "$ref" "$earlier" && rc=0 || rc=$?
  [[ "$rc" != 2 ]] || echo "$CI_WHY" >&2
  g "${PUSH_AUTH[@]}" push --quiet origin ":refs/heads/$ref" >/dev/null 2>&1 || true
  return "$rc"
}

# Give up a version whose merge failed CI: tag abandoned/v<version> on it (no
# v* tag, so no release build and no "latest tag"); its number is spent.
abandon() {
  local version="$1" merge="$2"
  g tag -a -f "abandoned/v$version" "$merge" -m "Octopush v$version abandoned: CI failed on its merge" || return 1
  g "${PUSH_AUTH[@]}" push --quiet --force origin "refs/tags/abandoned/v$version" || { echo "could not push abandoned/v$version" >&2; return 1; }
  echo "abandoned v$version (tag abandoned/v$version on $merge)"
}

# Was `merge` (the release PR's merge commit) tested? Yes when CI passed on it,
# or when it has exactly the tree of its second parent (the PR head) and CI
# passed on that head. Prints the CI status that decided; returns 1 if untested.
merge_tested() {
  local merge="$1" head ci
  if merge_group_green "$merge"; then echo "the merge queue's CI passed on $merge"; return 0; fi
  ci="$(ci_status_for "$REPO" "$merge" || echo error)"
  if [[ "$ci" == success ]]; then echo "CI green on the merge $merge"; return 0; fi
  head="$(g rev-parse --verify --quiet "$merge^2" || true)"
  if [[ -n "$head" && "$(g rev-parse "$merge^{tree}")" == "$(g rev-parse "$head^{tree}")" ]]; then
    ci="$(ci_status_for "$REPO" "$head" || echo error)"
    if [[ "$ci" == success ]]; then echo "the merge $merge has the tree CI passed on ($head)"; return 0; fi
  fi
  echo "CI is $ci on the merge $merge and its tree is not one CI passed on"
  return 1
}

# The versions to carry into this release's notes, and where its changes start.
# --since is the newest v* tag with a published GitHub release. Carried: every
# collected version on main (whats-new/X.Y.Z/) after it that was never
# published — its tagged build failed, or its merge failed CI and was
# abandoned — at most CARRY_MAX. Prints "<since-tag> <comma-separated
# versions>"; falls back to "<newest v* tag> " (carry nothing) when the
# releases can't be read or no published one is within reach.
carry_plan() {
  local wt="$2" next="$3" published tag since="" carry="" n=0 d v fallback
  # The fallback --since is the newest real v* tag: after an abandon, the
  # release before this one ($1) has no tag of its own.
  fallback="$(latest_tag)"
  if ! published="$(gh api "repos/$REPO/releases?per_page=100" --jq '.[] | select(.draft | not) | .tag_name')"; then
    echo "could not list the published releases — carrying no failed build's notes" >&2
    echo "$fallback "; return 0
  fi
  while read -r tag; do
    [[ -n "$tag" ]] || continue
    if grep -qxF -- "$tag" <<< "$published"; then since="$tag"; break; fi
    n=$((n + 1)); [[ "$n" -le "$CARRY_MAX" ]] || break
  done <<< "$(g tag --list 'v*' --sort=-v:refname | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' || true)"
  if [[ -z "$since" ]]; then echo "$fallback "; return 0; fi
  while read -r v; do
    [[ -n "$v" && "$v" != "$next" && "$v" != "${since#v}" ]] || continue
    [[ "$(printf '%s\n%s\n' "${since#v}" "$v" | sort -V | tail -n 1)" == "$v" ]] || continue   # newer than since
    grep -qxF -- "v$v" <<< "$published" && continue
    carry="${carry:+$carry,}$v"
  done <<< "$(for d in "$wt"/whats-new/*/; do d="${d%/}"; d="${d##*/}"; [[ "$d" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] && echo "$d"; done | sort -V | tail -n "$CARRY_MAX")"
  echo "$since $carry"
}

# Cut (or cut again) release/v<next> in the worktree from origin/main: collect,
# clips, bump, commit, push, CI, PR. Sets HEAD_SHA.
HEAD_SHA=""
cut_release() {
  local next="$1" prev="$2" plan since carry body
  plan="$(carry_plan "v$prev" "$WT" "$next")"
  since="${plan%% *}"; carry="${plan#* }"
  echo "collecting changesets for $next (since $since${carry:+; carrying $carry, never published})"
  (cd "$WT" && node scripts/whats-new.mjs collect "$next" --since "$since" ${carry:+--carry "$carry"}) || fail "whats-new collect failed"
  git -C "$WT" add -A whats-new || fail "git add whats-new failed"

  # Recording clips runs the app's frontend (agent work) — never next to the
  # GitHub token, so not in Actions. Clips are optional.
  if [[ "${OCTOPUSH_SKIP_CLIPS:-0}" == 1 ]]; then
    echo "OCTOPUSH_SKIP_CLIPS=1 — releasing without new clips"
  elif grep -q '"clips:record"' "$WT/package.json"; then
    echo "recording clips"
    if (cd "$WT" && npm run clips:record -- "$next"); then
      git -C "$WT" add -A whats-new || fail "git add whats-new failed"
    else
      echo "clips:record failed — releasing without new clips (they are optional)" >&2
      git -C "$WT" checkout -- whats-new >/dev/null 2>&1 || true
      git -C "$WT" clean -fdq -- whats-new >/dev/null 2>&1 || true
    fi
  else
    echo "no clips:record script — skipping clips"
  fi

  echo "bumping versions to $next"
  node "$WT/scripts/release-lib.mjs" bump "$next" "$WT" || fail "version bump failed"
  git -C "$WT" add package.json src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/tauri.conf.json whats-new \
    || fail "git add failed"
  git -C "$WT" commit --quiet -m "chore: release v$next

$TRAILERS" || fail "git commit failed"
  HEAD_SHA="$(git -C "$WT" rev-parse HEAD)"
  git -C "$WT" "${PUSH_AUTH[@]}" push --quiet --force origin "HEAD:refs/heads/$BRANCH" || fail "could not push $BRANCH"
  dispatch ci.yml "$BRANCH" || fail "could not start CI on $BRANCH"

  body="Nightly beta release of **v$next** (\`scripts/routines/release-beta.sh\`, docs/ROUTINES.md).

Merging this and tagging \`v$next\` publishes a **beta** (GitHub prerelease). Promote it to stable with \`promote.yml\` (docs/RELEASING.md).

$(cat "$WT/whats-new/$next/notes.md" 2>/dev/null || true)"
  if [[ -z "$PR" ]]; then
    PR="$(gh api "repos/$REPO/pulls?state=open&head=$OWNER:$BRANCH&per_page=1" --jq '.[0].number // empty')" \
      || { PR=""; fail "could not look up an existing PR for $BRANCH"; }   # gh prints an error's body
    if [[ -z "$PR" ]]; then
      PR="$(gh api "repos/$REPO/pulls" -f title="chore: release v$next" -f head="$BRANCH" -f base=main -f body="$body" --jq .number)" \
        || { PR=""; fail "could not open the release PR"; }
      echo "opened PR #$PR"
    else
      echo "reusing open PR #$PR"
    fi
    gh api "repos/$REPO/issues/$PR/labels" -f "labels[]=release" >/dev/null || fail "could not label PR #$PR"
  else
    # Cut again: same PR, new head; its description follows the new notes.
    gh api -X PATCH "repos/$REPO/pulls/$PR" -f body="$body" >/dev/null || echo "could not update PR #$PR's description" >&2
  fi
}

install_deps() {
  echo "installing dependencies"
  # In Actions, no install scripts: main's src/ is agent work and must not run where the token is.
  if [[ "$DISPATCH" == 1 ]]; then
    (cd "$WT" && npm ci --no-audit --no-fund --ignore-scripts) || fail "npm ci failed"
  else
    (cd "$WT" && npm ci --no-audit --no-fund) || fail "npm ci failed"
  fi
}

case "${1:-}" in
  check) bounded_check ;;
  look) fetch; should_release ;;   # bounded_check's own
  run) do_run ;;
  land) trap cleanup EXIT; do_land "${2:-}" "${3:-}" "${4:-}" ;;
  *) echo "usage: $0 check|run|land <pr> <head-sha> <version>" >&2; exit 64 ;;
esac
