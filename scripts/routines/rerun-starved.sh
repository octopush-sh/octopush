#!/bin/bash
# Re-run CI runs that failed only because GitHub never gave a job a runner
# (macOS capacity: every non-successful job "cancelled", no step ran). Such a
# run is not a test result: left alone it reads as red CI, so the builder
# spends a fix round on code that is fine and the reviewer never sees the PR.
#
#   rerun-starved.sh            open PRs' heads and main's head, this repo,
#                               and the newest release.yml run (a beta whose
#                               build never got a runner is otherwise lost).
#                               The nightly builder and review run this.
#   rerun-starved.sh run <run-id> <attempt>
#                               that attempt of one ci.yml or release.yml run,
#                               as soon as it ends (rerun-starved.yml), when
#                               nothing has replaced it: its commit is still
#                               main's head or an open PR's, and it is that
#                               commit's newest CI run (for release.yml, the
#                               newest release run).
#
# Both when GitHub's own annotation says no runner took its jobs. When they only
# look it (no step, about 15 minutes), `run` warns and the sweep re-runs them.
# At most STARVED_MAX_ATTEMPTS attempts per run in all (lib.sh); after that it
# is left for a person. Exit 0 always unless gh itself fails (2).
set -euo pipefail
. "$(dirname "$0")/lib.sh"
REPO="${OCTOPUSH_ROUTINE_REPO:-$(this_repo)}"

# The commits whose CI still matters: open PRs' heads and main's head.
live_shas() {
  gh api --paginate "repos/$REPO/pulls?state=open&per_page=100" --jq '.[].head.sha' </dev/null || { echo "could not list PRs" >&2; return 1; }
  gh api "repos/$REPO/commits/main" --jq .sha </dev/null || { echo "could not read main" >&2; return 1; }
}

# Re-run one starved run the sweep found, and say what came of it. 0: re-ran it.
sweep_one() { # <what to call it> <run id> <attempt>
  local rc said
  run_lost_its_runners "$REPO" "$2" "$3" && rc=0 || rc=$?
  case "$rc" in
    # 3 too: the sweep is the net for the day GitHub changes its words.
    0|3) said="$(rerun_starved_run "$REPO" "$2" "$3" 2>&1)" || true ;;
    2) said="could not read why its jobs were cancelled, the next sweep looks again" ;;
    # Neither red nor green to the other scripts, so nobody else would say so.
    *) echo "::warning::$1: its jobs ran no step, but they don't look like GitHub found no runner for them. Left for a person: https://github.com/$REPO/actions/runs/$2/attempts/$3"; return 1 ;;
  esac
  echo "$1: ${said:-re-ran it, its jobs never got a runner}"
  [[ -z "$said" ]]
}

sweep() {
  local shas sha starved id attempt n=0
  shas="$(live_shas)" || die "could not list the commits to look at"
  while read -r sha; do
    [[ -n "$sha" ]] || continue
    starved="$(ci_starved_run_for "$REPO" "$sha")" || continue
    [[ -n "$starved" ]] || continue
    read -r id attempt <<< "$starved"
    if sweep_one "CI run $id (${sha:0:7})" "$id" "$attempt"; then n=$((n + 1)); fi
  done <<< "$shas"
  # The newest release build: release-beta.sh dispatches it and exits, so
  # nothing else notices when it starves.
  if starved="$(release_starved_run "$REPO")" && [[ -n "$starved" ]]; then
    read -r id attempt <<< "$starved"
    if sweep_one "release run $id" "$id" "$attempt"; then n=$((n + 1)); fi
  fi
  echo "$n starved run(s) re-run"
}

run_one() {
  local id="$1" attempt="$2" status now conclusion kind sha verdict was newest rc shas waited=0
  local settle="${OCTOPUSH_STARVED_SETTLE:-180}" poll="${OCTOPUSH_STARVED_POLL:-5}"
  # Both come from an event: numbers, or nothing happens.
  [[ "$id" =~ ^[1-9][0-9]{0,18}$ && "$attempt" =~ ^[1-9][0-9]{0,3}$ ]] || die "usage: rerun-starved.sh run <run-id> <attempt>"
  while :; do
    # Only words and numbers of ours leave jq, never a branch name or a title.
    read -r status now conclusion kind sha <<< "$(gh api "repos/$REPO/actions/runs/$id" --jq '
      [ .status, .run_attempt, (.conclusion // "none"),
        (if .path == ".github/workflows/ci.yml" then "ci" elif .path == ".github/workflows/release.yml" then "release" else "other" end),
        .head_sha ] | map(tostring) | join(" ")' </dev/null)"
    [[ "$now" =~ ^[0-9]+$ && "$sha" =~ ^[0-9a-f]{40}$ ]] || die "could not read run $id"
    [[ "$kind" != other ]] || { echo "run $id is neither ci.yml's nor release.yml's: left alone"; return 0; }
    [[ "$now" == "$attempt" ]] || { echo "run $id is on attempt $now, not $attempt: already re-run"; return 0; }
    [[ "$status" != completed ]] || break
    # The job that asked is the run's own last one: the run ends seconds after it.
    if [[ "$waited" -ge "$settle" ]]; then echo "run $id is still $status after ${waited}s: left alone"; return 0; fi
    sleep "$poll"; waited=$((waited + poll))
  done
  # A run cancelled by hand, or by the concurrency group for a newer one, ends
  # "cancelled"; a starved one ends "failure".
  [[ "$conclusion" == failure ]] || { echo "run $id ended \"$conclusion\": not starved"; return 0; }
  if [[ "$kind" == ci ]]; then verdict="$(ci_verdict_for "$REPO" "$sha")"; else verdict="$(release_verdict "$REPO")"; fi \
    || die "could not read run $id's jobs"
  read -r was newest now <<< "$verdict"
  if [[ "$newest" == "$id" && "$now" != "$attempt" ]]; then echo "run $id is on attempt $now, not $attempt: already re-run"; return 0; fi
  [[ "$was $newest" == "starved $id" ]] || { echo "run $id really failed, or a newer run replaced it: left alone"; return 0; }
  run_lost_its_runners "$REPO" "$id" "$attempt" && rc=0 || rc=$?
  case "$rc" in
    0) ;;
    1) echo "GitHub doesn't say run $id's jobs found no runner: left alone"; return 0 ;;
    # Everything but the words: were they to change, no run would be re-run at once any more, and nobody would hear of it.
    3) echo "::warning::GitHub doesn't say run $id's jobs found no runner, but they look it: cancelled after about 15 minutes, with no step run. Left to the sweep before the next nightly build or review. Read why on https://github.com/$REPO/actions/runs/$id/attempts/$attempt: if GitHub words it differently now, update run_lost_its_runners (scripts/routines/lib.sh)"; return 0 ;;
    *) die "could not read why run $id's jobs were cancelled" ;;
  esac
  # Last, right before the re-run: an older commit's CI is of no use, and would
  # take the runner. A push that lands after this look keeps its CI: the re-run
  # waits for it (ci.yml's concurrency).
  if [[ "$kind" == ci ]]; then
    shas="$(live_shas)" || die "could not list the commits whose CI matters"
    grep -qxF -- "$sha" <<< "$shas" || { echo "run $id's commit ${sha:0:7} is no longer main's head or an open PR's: left alone"; return 0; }
  fi
  if rerun_starved_run "$REPO" "$id" "$attempt"; then
    echo "run $id (${sha:0:7}, attempt $attempt): its jobs never got a runner, a new attempt is under way"
  elif [[ "$attempt" -ge "$STARVED_MAX_ATTEMPTS" ]]; then
    echo "::warning::run $id never got a runner in $attempt attempts. It is left as it is: re-run its failed jobs by hand when GitHub has runners again"
  else
    exit 2
  fi
}

case "${1:-}" in
  "") sweep ;;
  run) run_one "${2:-}" "${3:-}" ;;
  *) die "usage: rerun-starved.sh [run <run-id> <attempt>]" ;;
esac
