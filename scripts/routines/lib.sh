# Shared helpers for the routine scripts in scripts/routines/.
# Sourced, not executed. Bash 3.2-compatible (macOS /bin/bash): no mapfile,
# associative arrays or ${var,,}. All GitHub calls use the REST API via `gh api`.

# Octopush (like any macOS GUI app / launchd job) runs fire conditions with a
# minimal PATH (/usr/bin:/bin:/usr/sbin:/sbin): add gh/claude (~/.local/bin,
# Homebrew) and nvm's node/npm — same fix as octopush-web#10.
# (OCTOPUSH_ROUTINES_KEEP_PATH=1 skips this — used by tests with stubbed tools.)
if [[ "${OCTOPUSH_ROUTINES_KEEP_PATH:-0}" != 1 ]]; then
  NVM_BIN="$(ls -d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | sort -V | tail -n 1 || true)"
  export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin${NVM_BIN:+:$NVM_BIN}:$PATH"
fi

ROUTINES_STATE_DIR="${OCTOPUSH_ROUTINES_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/octopush-routines}"
DEPLOY_STATE_DIR="${OCTOPUSH_DEPLOY_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/octopush-deploy}"
OCTOPUSH_REPOS="${OCTOPUSH_REPOS:-octopush-sh/octopush octopush-sh/octopush-api octopush-sh/octopush-web}"

die() { echo "${0##*/}: $*" >&2; exit 2; }

# The GitHub slug of the repo this script runs in (owner/repo).
this_repo() {
  local url
  url="$(git remote get-url origin 2>/dev/null)" || die "not in a git repo with an origin"
  url="${url%.git}"
  echo "$url" | sed -E 's#^.*[:/]([^/:]+/[^/]+)$#\1#'
}

# ISO-8601 UTC timestamp N days ago (node is required by the app anyway; BSD and
# GNU `date` disagree on relative dates).
days_ago_iso() { node -e "console.log(new Date(Date.now()-$1*864e5).toISOString().replace(/\.\d+Z$/,'Z'))"; }

# The newest CI run for a sha whose failure is only runner starvation: it
# failed, and every job that didn't succeed or skip was cancelled (GitHub's
# "job was not acquired by Runner" when macOS capacity runs out). Prints the
# run id, or nothing.
ci_starved_run_for() {
  local id
  # The run ci_status_for reports (same selection), and only if it failed:
  # never an older failed run behind a newer green or running one.
  id="$(gh api "repos/$1/actions/runs?head_sha=$2&per_page=50" --jq '
    [.workflow_runs[] | select(.name == "CI")
      | select(.status != "waiting")
      | select((.status == "completed" and ((.conclusion // "") | IN("action_required", "cancelled", "skipped", "stale", "neutral"))) | not)]
    | sort_by(.created_at) | last
    | if . != null and .status == "completed" and .conclusion == "failure" then .id else empty end')" || return 1
  [[ -n "$id" ]] || return 0
  # Starved = cancelled before any step ran. A job that hit its timeout is also
  # "cancelled", but it ran steps: that is a real result, never re-run.
  gh api "repos/$1/actions/runs/$id/jobs?per_page=100" --jq '
    [.jobs[] | select((.conclusion // "") | IN("success", "skipped") | not)] as $bad
    | if ($bad | length) > 0 and all($bad[]; .conclusion == "cancelled" and ((.steps // []) | length) == 0) then "'"$id"'" else empty end'
}

# The newest release.yml run, if it failed only because no job got a runner
# (the same "cancelled, no step ran" test as above). Empty otherwise.
release_starved_run() {
  local id
  id="$(gh api "repos/$1/actions/workflows/release.yml/runs?per_page=1" --jq '
    .workflow_runs[0] // empty
    | if .status == "completed" and .conclusion == "failure" then .id else empty end')" || return 1
  [[ -n "$id" ]] || return 0
  gh api "repos/$1/actions/runs/$id/jobs?per_page=100" --jq '
    [.jobs[] | select((.conclusion // "") | IN("success", "skipped") | not)] as $bad
    | if ($bad | length) > 0 and all($bad[]; .conclusion == "cancelled" and ((.steps // []) | length) == 0) then "'"$id"'" else empty end'
}

# Attempts a run that only lost its runners gets in all. GitHub counts them on
# the run itself (run_attempt), so everything that re-runs one (rerun-starved.yml,
# the nightly steps, release-beta.sh's waits) stops at the same number, however
# their re-runs interleave.
STARVED_MAX_ATTEMPTS="${OCTOPUSH_STARVED_MAX_ATTEMPTS:-8}"

# Did GitHub itself say it found no runner for every job of a run that didn't
# pass or skip? 0 yes, 1 no, 2 unreadable. The job's check run says why it was
# cancelled, as an annotation of level "failure" (recorded in
# scripts/rerun-starved.fixtures.json):
#   no runner          The job was not acquired by Runner of type hosted even after multiple attempts
#   a newer run        Canceling since a higher priority waiting request for ci-refs/… exists
#   cancelled by hand  The run was canceled by @…
#   its timeout        The job has exceeded the maximum execution time of …
run_lost_its_runners() { # <repo> <run id>
  local jobs job said
  jobs="$(gh api "repos/$1/actions/runs/$2/jobs?per_page=100" --jq '
    .jobs[] | select((.conclusion // "") | IN("success", "skipped") | not) | .id' </dev/null)" || return 2
  [[ -n "$jobs" ]] || return 1
  while read -r job; do
    [[ "$job" =~ ^[0-9]+$ ]] || return 2
    said="$(gh api "repos/$1/check-runs/$job/annotations" --jq '
      [.[] | select(.annotation_level == "failure") | .message // ""]
      | length > 0 and all(.[]; startswith("The job was not acquired by Runner"))' </dev/null)" || return 2
    [[ "$said" == true ]] || return 1
  done <<< "$jobs"
}

# Re-run the jobs a starved run lost. 0: a new attempt is under way, this one or
# one somebody else asked for first (GitHub refuses a second re-run while the
# run is queued or running, so two at once start one attempt). 1: it isn't, and
# stderr says why. Prints nothing on stdout.
rerun_starved_run() { # <repo> <run id>
  local status attempt err
  read -r status attempt <<< "$(gh api "repos/$1/actions/runs/$2" --jq '"\(.status) \(.run_attempt)"' </dev/null)"
  [[ "$attempt" =~ ^[0-9]+$ ]] || { echo "could not read run $2" >&2; return 1; }
  if [[ "$status" != completed ]]; then echo "run $2 is already being re-run (attempt $attempt)" >&2; return 0; fi
  if [[ "$attempt" -ge "$STARVED_MAX_ATTEMPTS" ]]; then
    echo "run $2 starved $attempt times — leaving it for a person" >&2; return 1
  fi
  if err="$(gh api -X POST "repos/$1/actions/runs/$2/rerun-failed-jobs" 2>&1 >/dev/null </dev/null)"; then return 0; fi
  status="$(gh api "repos/$1/actions/runs/$2" --jq .status 2>/dev/null </dev/null)" || status=""
  if [[ -n "$status" && "$status" != completed ]]; then
    echo "run $2 is already being re-run: someone else asked first" >&2; return 0
  fi
  echo "could not re-run run $2: $err" >&2
  return 1
}

# Seconds the newest CI run for a sha has been on its current attempt, when that
# is a re-run still going; nothing otherwise. A wait that saw no re-run of its
# own uses it to give each attempt its full time.
ci_rerun_age() { # <repo> <sha>
  gh api "repos/$1/actions/runs?head_sha=$2&per_page=50" --jq '
    [.workflow_runs[] | select(.name == "CI")] | sort_by(.created_at) | last
    | if . != null and .status != "completed" and .run_attempt > 1
      then (now - (.run_started_at | fromdateiso8601) | floor) else empty end' </dev/null
}

# success | pending | failure | none — latest "CI" workflow run for a commit.
ci_status_for() {
  gh api "repos/$1/actions/runs?head_sha=$2&per_page=50" --jq '
    [.workflow_runs[] | select(.name == "CI")
      | select(.status != "waiting")
      | select((.status == "completed" and ((.conclusion // "") | IN("action_required", "cancelled", "skipped", "stale", "neutral"))) | not)]
    | sort_by(.created_at) | last |
    if . == null then "none"
    elif .status != "completed" then "pending"
    elif .conclusion == "success" then "success"
    else "failure" end'
}
