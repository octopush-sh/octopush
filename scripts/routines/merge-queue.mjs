#!/usr/bin/env node
// Main's merge queue (docs/ROUTINES.md "The merge queue"): is it on, put a PR
// in it pinned to one head commit, and wait for that PR to merge. The app
// lane's auto-merge (automerge.mjs), the nightly release (release-beta.sh,
// nightly-release.yml) and the PM's merges (pm-merge.yml) all go through it.
//
//   merge-queue.mjs [--repo o/r] mode               on | off | incomplete; exit 2 when the rules can't be read
//   merge-queue.mjs [--repo o/r] entries            the PRs in main's queue, one number per line
//   merge-queue.mjs [--repo o/r] wait-empty [--timeout-sec N] [--poll-sec N]
//                                                   until main's queue is empty; exit 1 if it isn't by then
//   merge-queue.mjs [--repo o/r] check <pr> <sha>   would the PM's enqueue at <sha> be accepted? (reads only)
//   merge-queue.mjs [--repo o/r] enqueue <pr> <sha> [--contains-main]
//                                                   put the PR in main's queue at exactly <sha>
//                                                   (--contains-main: only if <sha> contains main)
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
import { makeGh, ghRunAs, APP_REPO, ciStatus, reportFatal, openReleasePr, ghReason, graphqlRefusal } from "./gh.mjs";

const SHA = /^[0-9a-f]{40}$/;
const short = (s) => String(s ?? "?").slice(0, 7);

/**
 * The checks the queue must wait for: ci.yml's jobs that run on every pull
 * request and merge group. A queue that requires fewer would merge a group
 * without them (it waits only for required checks), so it doesn't count as on.
 */
export const REQUIRED_CHECKS = ["frontend", "backend", "repo-rules", "sandbox-end"];

/**
 * Main's merge queue from its active rules (REST, readable with any token):
 * { mode: "on" } with a merge_queue rule and a required_status_checks rule
 * naming every REQUIRED_CHECKS context; { mode: "incomplete", missing } with
 * the queue but not those checks; { mode: "off" } without a queue. Throws when
 * the rules can't be read: callers decide what "can't tell" means (the merge
 * paths pause). A queue required through classic branch protection is not
 * among these rules: docs/ROUTINES.md says to use a ruleset only.
 */
export function queueMode(gh, repo = APP_REPO, branch = "main") {
  const rules = gh.get(`repos/${repo}/rules/branches/${encodeURIComponent(branch)}`);
  if (!Array.isArray(rules)) throw new Error(`could not read the rules of ${repo}@${branch}`);
  if (!rules.some((r) => r?.type === "merge_queue")) return { mode: "off" };
  const required = new Set(rules.filter((r) => r?.type === "required_status_checks")
    .flatMap((r) => r.parameters?.required_status_checks ?? []).map((c) => c?.context));
  const missing = REQUIRED_CHECKS.filter((c) => !required.has(c));
  return missing.length ? { mode: "incomplete", missing } : { mode: "on" };
}
export const incompleteReason = (q) => `main's merge queue doesn't require ${q.missing.join(", ")} (its ruleset must require ${REQUIRED_CHECKS.join(", ")}), so a merge group could merge without them`;

export const ENQUEUE = `mutation($id: ID!, $sha: GitObjectID!) {
  enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $sha }) {
    mergeQueueEntry { state position }
  }
}`;

export const DEQUEUE = `mutation($id: ID!) {
  dequeuePullRequest(input: { id: $id }) { mergeQueueEntry { state } }
}`;

export const PR_STATE = `query($owner: String!, $name: String!, $n: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $n) {
      state merged headRefOid
      mergeCommit { oid }
      mergeQueueEntry { state position enqueuer { __typename login } }
    }
  }
}`;

export const QUEUE_ENTRIES = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    mergeQueue(branch: "main") {
      entries(first: 100) { nodes { pullRequest { number } } }
    }
  }
}`;

const sleepSec = (s) => { if (s > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, s * 1000); };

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

const ownerName = (repo) => { const [owner, name] = repo.split("/"); return { owner, name }; };

/** The PR's queue state through GraphQL: { state, merged, headRefOid, mergeCommit, mergeQueueEntry }. */
export function prState(gh, repo, n) {
  const res = gh.graphql(PR_STATE, { ...ownerName(repo), n: Number(n) });
  const pr = res?.data?.repository?.pullRequest;
  if (!pr) throw new Error(`#${n} can't be read`);
  return pr;
}

/** The numbers of the PRs in main's queue, in order. Throws when it can't be read. */
export function queueEntries(gh, repo) {
  const repoNode = gh.graphql(QUEUE_ENTRIES, ownerName(repo))?.data?.repository;
  if (!repoNode) throw new Error("main's merge queue can't be read");
  return (repoNode.mergeQueue?.entries?.nodes ?? []).map((e) => e?.pullRequest?.number).filter(Number.isInteger);
}

/** Take a PR out of main's queue. No workflow run follows from it, so any write token will do. */
export function dequeue(gh, nodeId) {
  return gh.graphql(DEQUEUE, { id: nodeId });
}

/**
 * Put PR `n` in main's queue at exactly `sha`. `gh` reads; `queueGh` (the
 * App's token) sends the mutation. Already queued at that head counts as
 * queued (a retry must not fail on it). With `containsMain`, only a head that
 * already contains main is queued (the release: whatever lands below it must
 * be in its notes). Returns { queued, state, position, already[, enqueuer] };
 * { queued: false, why } when a check here stops it; { queued: false,
 * refused: true, why } when GitHub answers the mutation with GraphQL errors (a
 * refusal, graphqlRefusal). Throws when GitHub doesn't answer it (HTTP 5xx, a
 * rate limit, a timeout, the network) or answers without an entry: nothing
 * says it refused. Before either, one look at the PR: in the queue at `sha`
 * after all, it is { queued: true, recovered: true }. `enqueuer` (who GitHub says enqueued) is read afterwards,
 * best effort, in up to `looks` reads; it never decides the outcome.
 */
export function enqueue(gh, queueGh, repo, n, sha, { containsMain = false, looks = 1, sleep = sleepSec } = {}) {
  const pr = gh.get(`repos/${repo}/pulls/${n}`);
  const why = enqueueRefusals(pr, sha);
  if (why.length) return { queued: false, why };
  if (containsMain) {
    let behind = null;
    try { behind = gh.get(`repos/${repo}/compare/main...${sha}`)?.behind_by; } catch { behind = null; }
    if (behind !== 0) return { queued: false, why: [Number.isInteger(behind) ? `main moved: ${short(sha)} is ${behind} commit(s) behind it` : "can't tell whether the head contains main"] };
  }
  const now = prState(gh, repo, n);
  const withEnqueuer = (e) => (e?.enqueuer ? { enqueuer: e.enqueuer } : {});
  if (now.mergeQueueEntry && now.headRefOid === sha) return { queued: true, already: true, state: now.mergeQueueEntry.state, position: now.mergeQueueEntry.position, ...withEnqueuer(now.mergeQueueEntry) };
  // A timeout or a 5xx can come back after GitHub queued it: one look before calling it a failure.
  const queuedAnyway = (failure) => {
    let st = null;
    try { st = prState(gh, repo, n); } catch { /* unread: the failure stands */ }
    if (st?.mergeQueueEntry && st.headRefOid === sha) return { queued: true, already: false, recovered: true, state: st.mergeQueueEntry.state, position: st.mergeQueueEntry.position, ...withEnqueuer(st.mergeQueueEntry) };
    throw new Error(failure);
  };
  let res;
  try {
    res = queueGh.graphql(ENQUEUE, { id: pr.node_id, sha });
  } catch (e) {
    if (graphqlRefusal(e)) {
      const msgs = Array.isArray(e?.graphqlErrors) ? e.graphqlErrors.map((x) => x?.message ?? "error").join("; ") : ghReason(e);
      return { queued: false, refused: true, why: [`GraphQL: ${msgs}`] };
    }
    return queuedAnyway(`GitHub didn't answer the enqueue (not a refusal): ${ghReason(e)}`);
  }
  const entry = res?.data?.enqueuePullRequest?.mergeQueueEntry;
  if (!entry) return queuedAnyway(`GitHub returned no queue entry for #${n} (not a refusal)`);
  // Who enqueued, read back as automerge reads it (prState), best effort: it never undoes the enqueue.
  let enqueuer = null;
  for (let i = 0; i < looks && !enqueuer; i++) {
    if (i) sleep(2);
    try { const after = prState(gh, repo, n); if (after.headRefOid === sha) enqueuer = after.mergeQueueEntry?.enqueuer ?? null; } catch { /* unread: reported as such */ }
  }
  return { queued: true, already: false, state: entry.state, position: entry.position, ...withEnqueuer({ enqueuer }) };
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

/** Poll until main's queue is empty. Returns { empty: true } or { empty: false, why }. */
export function waitForEmpty(gh, repo, { timeoutSec = 2700, pollSec = 30, sleep = sleepSec, now = () => Date.now() } = {}) {
  const deadline = now() + timeoutSec * 1000;
  for (;;) {
    let left = null;
    try { left = queueEntries(gh, repo); } catch { left = null; }
    if (Array.isArray(left) && left.length === 0) return { empty: true };
    if (now() >= deadline) return { empty: false, why: Array.isArray(left) ? `main's merge queue still holds ${left.map((n) => `#${n}`).join(", ")}` : "main's merge queue can't be read" };
    sleep(pollSec);
  }
}

/**
 * The reads `check` makes before a token is minted (the PM's path): the PR,
 * CI on that head, main's queue, and the release pause every merge path keeps
 * (no merge while a release PR is open, except that release PR itself).
 */
export function checkRefusals(gh, repo, n, sha) {
  const why = enqueueRefusals(gh.get(`repos/${repo}/pulls/${n}`), sha);
  if (!why.length) {
    const ci = ciStatus(gh, repo, sha);
    if (ci !== "success") why.push(`CI is ${ci} on ${short(sha)}`);
  }
  let q;
  try { q = queueMode(gh, repo); } catch { q = null; }
  if (!q) why.push("can't tell whether main has a merge queue");
  else if (q.mode === "off") why.push("main has no merge queue: merge it directly (PUT …/pulls/<n>/merge with sha=<head>)");
  else if (q.mode === "incomplete") why.push(incompleteReason(q));
  let release;
  try { release = openReleasePr(gh, repo); } catch { release = "error"; }
  if (release === "error") why.push("can't tell whether a release PR is open");
  else if (release != null && release !== Number(n)) why.push(`release PR #${release} is open: merges wait until it lands, so the release ships what its notes list`);
  return why;
}

/**
 * How GitHub reports who enqueued: automerge.mjs (botQueued) treats an entry
 * a `User` enqueued as a person's and never touches it. An entry the App made
 * must read back as a `Bot`, or parking can't take automerge's own entries out
 * (docs/ROUTINES.md, "Watch the first merges").
 */
export function enqueuerLine(enqueuer, byApp) {
  if (!enqueuer) return "enqueuer: not reported";
  const who = `${enqueuer.__typename ?? "unknown type"} ${enqueuer.login ?? "(no login)"}`;
  if (byApp && enqueuer.__typename === "User") {
    return `::warning title=merge queue::GitHub reports this App-made entry as enqueued by ${who}, not a Bot: automerge will treat its own entries as someone else's (it leaves them alone, so parking won't take them out of the queue). See docs/ROUTINES.md, "Watch the first merges".`;
  }
  return `enqueuer: ${who}`;
}

function parseArgs(argv) {
  const opts = { repo: process.env.OCTOPUSH_ROUTINE_REPO || APP_REPO, timeoutSec: null, pollSec: 30, containsMain: false };
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repo") opts.repo = argv[++i];
    else if (a === "--timeout-sec") opts.timeoutSec = Number(argv[++i]);
    else if (a === "--poll-sec") opts.pollSec = Number(argv[++i]);
    else if (a === "--contains-main") opts.containsMain = true;
    else pos.push(a);
  }
  if (!/^[\w.-]+\/[\w.-]+$/.test(opts.repo ?? "")) throw new Error("--repo is owner/name");
  if ((opts.timeoutSec != null && (!Number.isFinite(opts.timeoutSec) || opts.timeoutSec < 0)) || !Number.isFinite(opts.pollSec) || opts.pollSec < 0) throw new Error("--timeout-sec and --poll-sec are seconds");
  return { opts, pos };
}

function main(argv, env = process.env) {
  const { opts, pos } = parseArgs(argv);
  const [cmd, n, sha] = pos;
  const gh = makeGh();
  if (cmd === "mode") {
    try {
      const q = queueMode(gh, opts.repo);
      if (q.mode === "incomplete") console.error(`merge-queue: ${incompleteReason(q)}`);
      console.log(q.mode);
      return 0;
    } catch (e) {
      console.error(`merge-queue: can't tell whether main has a merge queue: ${String(e?.message ?? e).split("\n")[0]}`);
      return 2;
    }
  }
  if (cmd === "entries") { for (const e of queueEntries(gh, opts.repo)) console.log(e); return 0; }
  if (cmd === "wait-empty") {
    const r = waitForEmpty(gh, opts.repo, { timeoutSec: opts.timeoutSec ?? 2700, pollSec: opts.pollSec });
    if (!r.empty) { console.error(`merge-queue: ${r.why}`); return 1; }
    return 0;
  }
  if (!["check", "enqueue", "wait"].includes(cmd) || !/^[1-9]\d{0,6}$/.test(n ?? "") || !SHA.test(sha ?? "")) {
    console.error("usage: merge-queue.mjs [--repo o/r] mode | entries | wait-empty | check <pr> <sha> | enqueue <pr> <sha> [--contains-main] | wait <pr> <sha> [--timeout-sec N] [--poll-sec N]");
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
    const r = enqueue(gh, token ? makeGh(ghRunAs(token)) : gh, opts.repo, n, sha, { containsMain: opts.containsMain, looks: 3 });
    if (!r.queued) { console.log(`not queued #${n}:\n${r.why.map((w) => `  - ${w}`).join("\n")}`); return 1; }
    console.log(`queued #${n} at ${short(sha)} in main's merge queue (${r.already ? "already there, " : ""}${r.state}, position ${r.position})`);
    console.log(enqueuerLine(r.enqueuer, !!token && !r.already));
    return 0;
  }
  const r = waitForMerge(gh, opts.repo, n, sha, { timeoutSec: opts.timeoutSec ?? 5400, pollSec: opts.pollSec });
  if (!r.merged) { console.error(`#${n} did not merge: ${r.why}`); return 1; }
  console.log(r.sha);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exit(main(process.argv.slice(2))); } catch (e) { reportFatal("merge-queue", e); process.exit(2); }
}
