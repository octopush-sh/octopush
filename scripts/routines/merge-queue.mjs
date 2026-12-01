#!/usr/bin/env node
// Main's merge queue (docs/ROUTINES.md "The merge queue"): is it on, put a PR
// in it pinned to one head commit, and wait for that PR to merge. The app
// lane's auto-merge (automerge.mjs), the nightly release (release-beta.sh,
// nightly-release.yml) and the PM's merges (pm-merge.yml) all go through it.
//
//   merge-queue.mjs [--repo o/r] mode               on | off; exit 2 when the rules can't be read
//   merge-queue.mjs [--repo o/r] check <pr> <sha>   would an enqueue at <sha> be accepted? (reads only)
//   merge-queue.mjs [--repo o/r] enqueue <pr> <sha> put the PR in main's queue at exactly <sha>
//   merge-queue.mjs [--repo o/r] wait <pr> <sha> [--timeout-sec N] [--poll-sec N]
//                                                   until it merges: prints the commit it landed as;
//                                                   exit 1 when it left the queue unmerged, was
//                                                   closed, its head moved, or time ran out
//
// Reads use GH_TOKEN (or the default `gh` login). The enqueue itself uses
// OCTOPUSH_QUEUE_TOKEN, the "Octopush Cycle" App's installation token for this
// repo: an enqueue made with a workflow's GITHUB_TOKEN starts no merge_group
// run (GitHub starts no workflow runs for that token's events), so the entry
// would wait for its checks until the queue timed it out. In GitHub Actions,
// `enqueue` refuses without that token; elsewhere (a person's own `gh` login)
// the default login enqueues.
//
// The queue is reached through GraphQL (REST has no enqueue). Every enqueue is
// pinned twice: the PR's head must equal <sha> when it is read, and the
// mutation carries expectedHeadOid=<sha>, so GitHub refuses it if the head
// moved in between.
import { pathToFileURL } from "node:url";
import { makeGh, ghRunAs, APP_REPO, ciStatus, reportFatal } from "./gh.mjs";

const SHA = /^[0-9a-f]{40}$/;
const short = (s) => String(s ?? "?").slice(0, 7);

/**
 * The merge queue's settings among `branch`'s active rules (REST, readable with
 * any token), `{}` when the rule carries none, or null when the branch has no
 * merge queue. Throws when the rules can't be read: callers decide what
 * "can't tell" means (the merge paths pause).
 */
export function queueRule(gh, repo = APP_REPO, branch = "main") {
  const rules = gh.get(`repos/${repo}/rules/branches/${encodeURIComponent(branch)}`);
  if (!Array.isArray(rules)) throw new Error(`could not read the rules of ${repo}@${branch}`);
  const rule = rules.find((r) => r?.type === "merge_queue");
  return rule ? rule.parameters ?? {} : null;
}

export const ENQUEUE = `mutation($id: ID!, $sha: GitObjectID!) {
  enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $sha }) {
    mergeQueueEntry { state position }
  }
}`;

export const PR_STATE = `query($owner: String!, $name: String!, $n: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $n) {
      state merged headRefOid
      mergeCommit { oid }
      mergeQueueEntry { state position }
    }
  }
}`;

/** Why the PR (REST shape) must not be put in the queue at `sha` (pure). */
export function enqueueRefusals(pr, sha) {
  const r = [];
  if (!SHA.test(sha ?? "")) r.push(`not a full commit id: ${sha}`);
  if (!pr) return [...r, "the PR can't be read"];
  if (pr.state !== "open") r.push("the PR is not open");
  if (pr.draft) r.push("the PR is a draft");
  if (pr.base?.ref !== "main") r.push(`the PR targets ${pr.base?.ref}, not main`);
  if (pr.head?.sha !== sha) r.push(`the PR's head is ${short(pr.head?.sha)}, not ${short(sha)}: review that head, or pass it`);
  if (!pr.node_id) r.push("the PR has no node id");
  return r;
}

/** The PR's queue state through GraphQL: { state, merged, headRefOid, mergeCommit, mergeQueueEntry }. */
export function prState(gh, repo, n) {
  const [owner, name] = repo.split("/");
  const res = gh.graphql(PR_STATE, { owner, name, n: Number(n) });
  const pr = res?.data?.repository?.pullRequest;
  if (!pr) throw new Error(`#${n} can't be read`);
  return pr;
}

/**
 * Put PR `n` in main's queue at exactly `sha`. `gh` reads; `queueGh` (the
 * App's token) sends the mutation. Already queued at that head counts as
 * queued (a retry must not fail on it). Returns { queued, state, position,
 * already } or { queued: false, why }. Throws when GitHub refuses the
 * mutation (its message says why).
 */
export function enqueue(gh, queueGh, repo, n, sha) {
  const pr = gh.get(`repos/${repo}/pulls/${n}`);
  const why = enqueueRefusals(pr, sha);
  if (why.length) return { queued: false, why };
  const now = prState(gh, repo, n);
  if (now.mergeQueueEntry && now.headRefOid === sha) return { queued: true, already: true, state: now.mergeQueueEntry.state, position: now.mergeQueueEntry.position };
  const res = queueGh.graphql(ENQUEUE, { id: pr.node_id, sha });
  const entry = res?.data?.enqueuePullRequest?.mergeQueueEntry;
  if (!entry) throw new Error(`GitHub returned no queue entry for #${n}`);
  return { queued: true, already: false, state: entry.state, position: entry.position };
}

/**
 * One look at a PR put in the queue at `sha` (GraphQL shape, pure):
 * { done: "merged", sha } once it merged at that head; { done: "left", why }
 * once it can no longer merge as queued; null while it waits. A missing queue
 * entry counts as "left" only after `missing` consecutive looks: GitHub may
 * not list the entry the moment the mutation returns.
 */
export const MISSING_LOOKS = 3;
export function queueOutcome(pr, sha, missing = MISSING_LOOKS) {
  if (pr.merged) {
    if (pr.headRefOid !== sha) return { done: "left", why: `it merged at head ${short(pr.headRefOid)}, not the queued ${short(sha)}` };
    if (!SHA.test(pr.mergeCommit?.oid ?? "")) return null; // merged, the commit not reported yet
    return { done: "merged", sha: pr.mergeCommit.oid };
  }
  if (pr.state !== "OPEN") return { done: "left", why: "the PR was closed" };
  if (pr.headRefOid !== sha) return { done: "left", why: `its head moved to ${short(pr.headRefOid)}` };
  if (!pr.mergeQueueEntry && missing >= MISSING_LOOKS) return { done: "left", why: "it left the merge queue without merging (a failed or late check, a conflict, or a removal)" };
  return null;
}

const sleepSec = (s) => { if (s > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, s * 1000); };

/** Poll until the PR merges or leaves the queue. Returns { merged, sha } or { merged: false, why }. */
export function waitForMerge(gh, repo, n, sha, { timeoutSec = 5400, pollSec = 30, sleep = sleepSec, now = () => Date.now() } = {}) {
  const deadline = now() + timeoutSec * 1000;
  let missing = 0;
  for (;;) {
    let pr = null;
    try { pr = prState(gh, repo, n); } catch { pr = null; } // a failed read is retried until the deadline
    if (pr) {
      missing = !pr.merged && pr.state === "OPEN" && !pr.mergeQueueEntry ? missing + 1 : 0;
      const out = queueOutcome(pr, sha, missing);
      if (out?.done === "merged") return { merged: true, sha: out.sha };
      if (out?.done === "left") return { merged: false, why: out.why };
    }
    if (now() >= deadline) return { merged: false, why: `not merged within ${Math.round(timeoutSec / 60)} min` };
    sleep(pollSec);
  }
}

/** The reads `check` makes before a token is minted: the PR, CI on that head, and main's queue. */
export function checkRefusals(gh, repo, n, sha) {
  const why = enqueueRefusals(gh.get(`repos/${repo}/pulls/${n}`), sha);
  if (!why.length) {
    const ci = ciStatus(gh, repo, sha);
    if (ci !== "success") why.push(`CI is ${ci} on ${short(sha)}`);
  }
  let rule;
  try { rule = queueRule(gh, repo); } catch { rule = undefined; }
  if (rule === undefined) why.push("can't tell whether main has a merge queue");
  else if (rule === null) why.push("main has no merge queue: merge it directly (PUT …/pulls/<n>/merge with sha=<head>)");
  return why;
}

function parseArgs(argv) {
  const opts = { repo: process.env.OCTOPUSH_ROUTINE_REPO || APP_REPO, timeoutSec: 5400, pollSec: 30 };
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repo") opts.repo = argv[++i];
    else if (a === "--timeout-sec") opts.timeoutSec = Number(argv[++i]);
    else if (a === "--poll-sec") opts.pollSec = Number(argv[++i]);
    else pos.push(a);
  }
  if (!/^[\w.-]+\/[\w.-]+$/.test(opts.repo ?? "")) throw new Error("--repo is owner/name");
  if (!Number.isFinite(opts.timeoutSec) || opts.timeoutSec < 0 || !Number.isFinite(opts.pollSec) || opts.pollSec < 0) throw new Error("--timeout-sec and --poll-sec are seconds");
  return { opts, pos };
}

function main(argv, env = process.env) {
  const { opts, pos } = parseArgs(argv);
  const [cmd, n, sha] = pos;
  const gh = makeGh();
  if (cmd === "mode") {
    try {
      console.log(queueRule(gh, opts.repo) ? "on" : "off");
      return 0;
    } catch (e) {
      console.error(`merge-queue: can't tell whether main has a merge queue: ${String(e?.message ?? e).split("\n")[0]}`);
      return 2;
    }
  }
  if (!["check", "enqueue", "wait"].includes(cmd) || !/^[1-9]\d{0,6}$/.test(n ?? "") || !SHA.test(sha ?? "")) {
    console.error("usage: merge-queue.mjs [--repo o/r] mode | check <pr> <sha> | enqueue <pr> <sha> | wait <pr> <sha> [--timeout-sec N] [--poll-sec N]");
    return 64;
  }
  if (cmd === "check") {
    const why = checkRefusals(gh, opts.repo, n, sha);
    if (why.length) { console.log(`not queued #${n}:\n${why.map((w) => `  - ${w}`).join("\n")}`); return 1; }
    console.log(`#${n} at ${short(sha)} can go in main's merge queue`);
    return 0;
  }
  if (cmd === "enqueue") {
    const token = env.OCTOPUSH_QUEUE_TOKEN;
    if (!token && env.GITHUB_ACTIONS === "true") {
      console.log(`not queued #${n}: OCTOPUSH_QUEUE_TOKEN is not set (the Octopush Cycle App's token; an enqueue with GITHUB_TOKEN would start no merge_group run)`);
      return 1;
    }
    const r = enqueue(gh, token ? makeGh(ghRunAs(token)) : gh, opts.repo, n, sha);
    if (!r.queued) { console.log(`not queued #${n}:\n${r.why.map((w) => `  - ${w}`).join("\n")}`); return 1; }
    console.log(`queued #${n} at ${short(sha)} in main's merge queue (${r.already ? "already there, " : ""}${r.state}, position ${r.position})`);
    return 0;
  }
  const r = waitForMerge(gh, opts.repo, n, sha, { timeoutSec: opts.timeoutSec, pollSec: opts.pollSec });
  if (!r.merged) { console.error(`#${n} did not merge: ${r.why}`); return 1; }
  console.log(r.sha);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exit(main(process.argv.slice(2))); } catch (e) { reportFatal("merge-queue", e); process.exit(2); }
}
