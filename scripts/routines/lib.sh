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

# One run as a line, "<state> <run id> <attempt> <conclusion>", or "none" when
# there is no run. State: success | pending | failure. The four come from one
# answer of GitHub's, so they always belong together.
RUN_LINE_JQ='if . == null then "none" else
    (if .status != "completed" then "pending" elif .conclusion == "success" then "success" else "failure" end)
    + " \(.id) \(.run_attempt) \(.conclusion // "none")" end'

# The "CI" run that speaks for a commit, as such a line: the newest one that is
# not parked for approval, superseded or skipped. The only place that picks it,
# so a status, a wait and a re-run are never about two different runs: the
# release PR's head, for one, has a newer run parked as "action_required".
# With a branch, only the runs on it count; with a run id, only the runs after
# it (GitHub's ids only go up).
ci_run_for() { # <repo> <sha> [branch] [after run id]
  local on=""
  [[ -z "${3:-}" ]] || on=' and .head_branch == "'"$3"'"'
  [[ -z "${4:-}" ]] || on="$on and .id > $4"
  gh api "repos/$1/actions/runs?head_sha=$2&per_page=50" --jq '
    [.workflow_runs[] | select(.name == "CI"'"$on"')
      | select(.status != "waiting")
      | select((.status == "completed" and ((.conclusion // "") | IN("action_required", "cancelled", "skipped", "stale", "neutral"))) | not)]
    | sort_by(.created_at) | last | '"$RUN_LINE_JQ" </dev/null
}

# success | pending | failure | none — latest "CI" workflow run for a commit.
ci_status_for() { # <repo> <sha>
  local run
  run="$(ci_run_for "$1" "$2")" || return 1
  echo "${run%% *}"
}

# Jobs that test nothing (a jq test on their name): macos-turn waits for a macOS
# runner to be free, rerun-starved asks for a re-run. However one ended, it is
# never why a run failed (gh.mjs HELPER_JOBS is the same list).
HELPER_JOB='IN("macos-turn", "rerun-starved")'

# What a failed attempt of a run was. "starved": every job that didn't succeed
# or skip was cancelled before any step ran (GitHub's "job was not acquired by
# Runner" when macOS capacity runs out). "failure": one of them has a result. A
# job that hit its timeout is also "cancelled", but it ran steps, so it has one.
# A run that lost only helper jobs is "starved" too: not red, and not green
# either (gh.mjs starvedRun has the same rule).
# It reads that attempt's own jobs, which a re-run landing meanwhile doesn't
# change (the run's latest jobs would then be the new attempt's, still queued).
# Non-zero, with nothing printed, when that can't be read or doesn't say yet why
# the run failed (an empty list, a job that hasn't settled): that means "look
# again", never "failure".
failed_attempt() { # <repo> <run id> <attempt>
  local was
  was="$(gh api "repos/$1/actions/runs/$2/attempts/$3/jobs?per_page=100" --jq '
    [.jobs[] | select((.conclusion // "") | IN("success", "skipped") | not)] as $bad
    | if any($bad[]; (.name | '"$HELPER_JOB"' | not) and .conclusion != null and (.conclusion != "cancelled" or ((.steps // []) | length) > 0)) then "failure"
      elif ($bad | length) > 0 and all($bad[]; .conclusion != null) then "starved"
      else "look again" end' </dev/null)" || return 1
  [[ "$was" == starved || "$was" == failure ]] || return 1
  echo "$was"
}

# CI's verdict on a commit, "<state> <run id> <attempt>" (or "none"): ci_run_for's
# line, with one more state, "starved", for a failure that is only lost runners.
# Everything is about the one run and attempt it names, so act on those two.
# Non-zero when GitHub can't be read: look again.
ci_verdict_for() { # <repo> <sha> [branch] [after run id]
  local run
  run="$(ci_run_for "$@")" || return 1
  run_verdict "$1" "$run"
}

# The same for the newest release.yml run.
release_verdict() { # <repo>
  local run
  run="$(gh api "repos/$1/actions/workflows/release.yml/runs?per_page=1" --jq '.workflow_runs[0] | '"$RUN_LINE_JQ" </dev/null)" || return 1
  run_verdict "$1" "$run"
}

run_verdict() { # <repo> <run line>
  local state id attempt conclusion
  read -r state id attempt conclusion <<< "$2"
  if [[ "$state" == failure && "$conclusion" == failure ]]; then
    state="$(failed_attempt "$1" "$id" "$attempt")" || return 1
  fi
  echo "$state${id:+ $id $attempt}"
}

# "<run id> <attempt>" of a commit's CI run, or of the newest release.yml run,
# when it is starved; nothing otherwise.
ci_starved_run_for() { # <repo> <sha>
  local verdict
  verdict="$(ci_verdict_for "$1" "$2")" || return 1
  [[ "$verdict" != "starved "* ]] || echo "${verdict#starved }"
}
release_starved_run() { # <repo>
  local verdict
  verdict="$(release_verdict "$1")" || return 1
  [[ "$verdict" != "starved "* ]] || echo "${verdict#starved }"
}

# Attempts a run that only lost its runners gets in all. GitHub counts them on
# the run itself (run_attempt), so everything that re-runs one (rerun-starved.yml,
# the nightly steps, release-beta.sh's waits) stops at the same number, however
# their re-runs interleave.
STARVED_MAX_ATTEMPTS="${OCTOPUSH_STARVED_MAX_ATTEMPTS:-8}"

# Did GitHub itself say it found no runner for every job a starved attempt lost?
# 0 yes, 1 no, 2 unreadable, 3 no, though each of those jobs ran no step and was
# cancelled after about the 15 minutes GitHub looks for a runner: its words may
# have changed. Helper jobs don't count, and an attempt that lost nothing else is
# a yes: nothing that tests anything failed. The job's check run says why it was
# cancelled, as an annotation of level "failure" (recorded in
# scripts/rerun-starved.fixtures.json):
#   no runner          The job was not acquired by Runner of type hosted even after multiple attempts
#   a newer run        Canceling since a higher priority waiting request for ci-refs/… exists
#   cancelled by hand  The run was canceled by @…
#   its timeout        The job has exceeded the maximum execution time of …
run_lost_its_runners() { # <repo> <run id> <attempt>
  local jobs job helper waited said other=0 alike=1
  jobs="$(gh api "repos/$1/actions/runs/$2/attempts/$3/jobs?per_page=100" --jq '
    [.jobs[] | select((.conclusion // "") | IN("success", "skipped") | not)]
    | ([.[] | select(.name | '"$HELPER_JOB"' | not)] | select(length > 0)) // . | .[]
    | (try ((.completed_at | fromdateiso8601) - (.created_at | fromdateiso8601)) catch 0) as $s
    | "\(.id) \(.name | '"$HELPER_JOB"') \(((.steps // []) | length) == 0 and $s >= 600 and $s <= 1200)"' </dev/null)" || return 2
  while read -r job helper waited; do
    [[ "$job" =~ ^[0-9]+$ ]] || return 2   # an empty list too
    [[ "$helper" != true ]] || return 0    # listed only when nothing else was lost
    said="$(gh api "repos/$1/check-runs/$job/annotations" --jq '
      [.[] | select(.annotation_level == "failure") | .message // ""]
      | length > 0 and all(.[]; startswith("The job was not acquired by Runner"))' </dev/null)" || return 2
    [[ "$said" == true ]] || other=1
    [[ "$waited" == true ]] || alike=0
  done <<< "$jobs"
  if [[ "$other" == 0 ]]; then return 0; fi
  if [[ "$alike" == 1 ]]; then return 3; fi
  return 1
}

# Re-run the jobs a starved attempt of a run lost. 0: a new attempt is under
# way, this one or one somebody else asked for first (GitHub refuses a second
# re-run while the run is queued or running, so two at once start one attempt).
# 1: no more, it had its STARVED_MAX_ATTEMPTS. 2: GitHub couldn't be read or
# refused; asking again later may work. stderr says why. Prints nothing on stdout.
rerun_starved_run() { # <repo> <run id> <attempt that starved>
  local status attempt err
  read -r status attempt <<< "$(gh api "repos/$1/actions/runs/$2" --jq '"\(.status) \(.run_attempt)"' </dev/null)"
  [[ "$attempt" =~ ^[0-9]+$ && "$attempt" -ge "$3" ]] || { echo "could not read run $2" >&2; return 2; }
  # On a later attempt, however that one is going: the starved one has had its re-run.
  if [[ "$status" != completed || "$attempt" -gt "$3" ]]; then echo "run $2 is already being re-run (attempt $attempt)" >&2; return 0; fi
  if [[ "$attempt" -ge "$STARVED_MAX_ATTEMPTS" ]]; then
    echo "run $2 starved $attempt times — leaving it for a person" >&2; return 1
  fi
  if err="$(gh api -X POST "repos/$1/actions/runs/$2/rerun-failed-jobs" 2>&1 >/dev/null </dev/null)"; then return 0; fi
  read -r status attempt <<< "$(gh api "repos/$1/actions/runs/$2" --jq '"\(.status) \(.run_attempt)"' 2>/dev/null </dev/null)"
  if [[ "$attempt" =~ ^[0-9]+$ ]] && [[ "$status" != completed || "$attempt" -gt "$3" ]]; then
    echo "run $2 is already being re-run: someone else asked first" >&2; return 0
  fi
  echo "could not re-run run $2: $err" >&2
  return 2
}
