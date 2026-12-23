#!/usr/bin/env node
// Job picker for the nightly builders (docs/ROUTINES.md §2).
//
//   jobs.mjs check                 exit 0 when there is a job (read-only, fast); in the app repo, exit 3
//                                  (CHECK_MAIN_RED) when that job is main's fix while main is red, which
//                                  the chain jobs start past their daily cap (chain.mjs --main-red)
//   jobs.mjs next                  print the next job, fixes first:
//                                    pr<TAB>number<TAB>branch<TAB>title<TAB>url   (review sent back, red CI,
//                                                                                  or conflicts with main)
//                                    issue<TAB>number<TAB>title<TAB>url           (a `ready` issue)
//                                  In the app repo, while main's CI is red, it first opens or updates
//                                  the cycle's one "main is red" issue and offers it before anything
//                                  else; red-CI fix rounds wait (main is the likelier cause). Once main
//                                  is green, that issue is closed (main-health.mjs).
//   jobs.mjs claim issue|pr <n>    label it `in-progress` (claims expire after 24 h)
//   jobs.mjs release issue|pr <n>  remove the claim
//
//   jobs.mjs --repo octopush-sh/octopush-web check|next|claim|release …   the web builder (web-build.yml):
//                                  fixes on web PRs first, then the oldest `ready` web issue, then the
//                                  oldest app-repo issue labelled `area:web` + `ready`:
//                                    app-issue<TAB>number<TAB>title<TAB>url
//                                  (claim/release app-issue <n> label it in the app repo)
//
//   jobs.mjs --repo octopush-sh/epiku check|next|claim|release …    the Epiku builder (epiku-build.yml):
//                                  the plain queue above, in that private repo, with the App's token
//                                  (OCTOPUSH_EPIKU_TOKEN); `check` and `next` print no title or URL.
//
// `check` only reads: the lanes' chain jobs (chain.mjs) start the builder when it exits 0.
//
// Only builder-authored, same-repo PRs labelled `agent` count — as jobs and as
// claims on issues — so an outsider's PR can neither steal nor block work.
import { execFileSync } from "node:child_process";
import { makeGh, ghForRepo, APP_REPO, WEB_REPO, isPrivateLane, markPrivate, ciStatus, labelsOf, reportFatal } from "./gh.mjs";
import { loadIdentities, requireIdentities, assertActingAs, sameLogin, idsForRepo } from "./identity.mjs";
import { verdictFor, reviewRounds, MAX_REVIEW_ROUNDS, isQueueRed } from "./automerge.mjs";
import { mainCi, headIsRed, findMainRedIssue, syncMainRed, takeable } from "./main-health.mjs";

export const CLAIM_TTL_MS = 24 * 3600e3;
export const RED_CI_MAX_AGE_MS = 7 * 24 * 3600e3;
/** Fix rounds the builder may spend on one PR before it's parked for the owner. */
export const MAX_FIX_ROUNDS = 3;
const UPDATE_MARK = "<!-- octopush-build:update -->";
const PARKED = ["needs-owner", "proposal", "later"];
/** Ideas for the website/API live here too (area:web|api) but this repo's builder can't build them. */
const OTHER_AREA = ["area:web", "area:api"]; // skipped here, unless area:app + area:web (app work)
const APP_AREA = "area:app";
/** App-repo issues the web builder takes (VISION.md §8: website work queued in the hub). */
export const WEB_AREA = "area:web";

export const closingRefs = (text) =>
  [...(text ?? "").matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+#(\d+)\b/gi)].map((m) => Number(m[1]));
/** `Closes octopush-sh/octopush#N` — how a web PR built for an app-repo issue names it (publish-build.mjs). */
export const appRefs = (text) =>
  [...(text ?? "").matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+octopush-sh\/octopush#(\d+)\b/gi)].map((m) => Number(m[1]));

/** When the `in-progress` label was last added, or null. */
function claimedAt(gh, repo, n) {
  const ev = gh.list(`repos/${repo}/issues/${n}/events`, 300).filter((e) => e.event === "labeled" && e.label?.name === "in-progress");
  return ev.length ? Date.parse(ev.at(-1).created_at) : null;
}

export function isFreshClaim(gh, repo, item, now) {
  if (!labelsOf(item).includes("in-progress")) return false;
  const at = claimedAt(gh, repo, item.number);
  return at !== null && now - at < CLAIM_TTL_MS;
}

export function builderPrs(gh, repo, ids) {
  return gh.list(`repos/${repo}/pulls?state=open`).filter((p) =>
    labelsOf(p).includes("agent") && sameLogin(p.user?.login, ids.builder) && p.head?.repo?.full_name === repo && p.base?.ref === "main");
}

/**
 * Builder PRs that need another pass: the reviewer sent them back, CI is red,
 * or (app repo) the PR conflicts with main — nightly-build.yml merges main into
 * the branch and leaves the conflicts for the agent to resolve. All three count
 * against the same MAX_FIX_ROUNDS.
 */
export function fixJobs(gh, repo, ids, now) {
  const out = [];
  for (const p of builderPrs(gh, repo, ids)) {
    if (labelsOf(p).includes("needs-owner") || isFreshClaim(gh, repo, p, now)) continue;
    const comments = gh.list(`repos/${repo}/issues/${p.number}/comments`);
    if (reviewRounds(comments, ids.reviewer) >= MAX_REVIEW_ROUNDS) continue; // the reviewer parks these
    const sentBack = verdictFor(comments, p.head.sha, ids.reviewer) === "changes";
    const red = ciStatus(gh, repo, p.head.sha) === "failure";
    // Left main's merge queue unmerged too often at this head (automerge.mjs MAX_QUEUE_TRIES):
    // merging main in makes the PR's own CI test what the queue tests.
    const queueRed = repo === APP_REPO && isQueueRed(comments, p.head.sha, ids.reviewer);
    const rounds = comments.filter((c) => sameLogin(c.user?.login, ids.builder) && (c.body ?? "").trimEnd().endsWith(UPDATE_MARK)).length;
    // Only the app's builder workflow merges main before a fix round; the other lanes don't.
    let conflicts = false;
    if (!sentBack && !red && !queueRed && repo === APP_REPO) { try { conflicts = gh.get(`repos/${repo}/pulls/${p.number}`)?.mergeable === false; } catch { conflicts = false; } }
    if (sentBack || red || queueRed || conflicts) {
      out.push({ pr: p, reason: sentBack ? "changes" : red ? "red-ci" : queueRed ? "queue-red" : "conflicts", stale: rounds >= MAX_FIX_ROUNDS || (red && now - Date.parse(p.created_at) > RED_CI_MAX_AGE_MS) });
    }
  }
  return out;
}

/**
 * Main's health for the app builder: `{ health, issue }`. With `write`, the
 * "main is red" issue is opened, updated or closed to match (syncMainRed);
 * without, it is only looked up. Never fatal: if main can't be read, the queue
 * runs as before.
 */
export function mainState(gh, repo, ids, { write = false } = {}) {
  if (repo !== APP_REPO) return { health: null, issue: null };
  try {
    const health = mainCi(gh, repo);
    if (!write) return { health, issue: findMainRedIssue(gh, repo, ids) };
    const { issue, opened = false } = syncMainRed(gh, repo, ids, health);
    return { health, issue, opened };
  } catch (e) {
    console.error(`jobs: main's CI unreadable (${String(e?.message ?? e).split("\n")[0].slice(0, 200)}) — queue as usual`);
    return { health: null, issue: null };
  }
}

/**
 * The PR that fixes main, when main moved past it while red: auto-merge is
 * paused, and only a head that contains main may merge, so a green, approved
 * fix that fell behind would wait forever. It gets a "behind-main" round
 * (nightly-build.yml merges main in; a round that is only that merge is
 * pushed as is). Anything unreadable gives no round.
 */
export function behindMainJobs(gh, repo, ids, now, { health, issue }, taken = []) {
  if (health?.state !== "red" || !health.sha || !issue) return [];
  const out = [];
  for (const p of builderPrs(gh, repo, ids)) {
    if (taken.includes(p.number) || !closingRefs(`${p.title}\n${p.body}`).includes(issue.number)) continue;
    if (labelsOf(p).includes("needs-owner") || isFreshClaim(gh, repo, p, now)) continue;
    let behind = null;
    try { behind = gh.get(`repos/${repo}/compare/${health.sha}...${p.head.sha}`)?.behind_by; } catch { behind = null; }
    if (!Number.isInteger(behind) || behind === 0) continue;
    const comments = gh.list(`repos/${repo}/issues/${p.number}/comments`);
    const rounds = comments.filter((c) => sameLogin(c.user?.login, ids.builder) && (c.body ?? "").trimEnd().endsWith(UPDATE_MARK)).length;
    out.push({ pr: p, reason: "behind-main", stale: rounds >= MAX_FIX_ROUNDS });
  }
  return out;
}

/**
 * The jobs in order, for `check` and `next` (app repo). While main's HEAD is
 * red: its issue first (if the builder may take it), and no red-CI rounds
 * except on the PR that fixes main. While main is red at all (a head still
 * running inherits its parent's red), the fix PR gets a round if it fell
 * behind main. Then fixes; then `ready` issues.
 */
export function orderedJobs(gh, repo, ids, now, { health, issue, opened = false }) {
  const headRed = headIsRed(health);
  const issues = issueJobs(gh, repo, ids, now);
  const fixesMain = (p) => !!issue && closingRefs(`${p.title}\n${p.body}`).includes(issue.number);
  const found = fixJobs(gh, repo, ids, now).filter((j) => !headRed || j.reason !== "red-ci" || fixesMain(j.pr));
  found.push(...behindMainJobs(gh, repo, ids, now, { health, issue }, found.map((j) => j.pr.number)));
  // While main is red (its head, or inherited), a round on the PR that closes its
  // (takeable) issue is main's fix: it comes before every other fix, as the issue
  // comes before every other job, and the chain jobs start it past their daily
  // cap (`mainRed`). Bounded by the one issue and MAX_FIX_ROUNDS.
  const forMain = (j) => health?.state === "red" && takeable(issue) && fixesMain(j.pr);
  const fixes = [...found.filter(forMain).map((j) => ({ ...j, mainRed: true })), ...found.filter((j) => !forMain(j))];
  // Just opened: nobody can have claimed it yet, even if the list hasn't caught up.
  const top = headRed && takeable(issue) ? issues.find((i) => i.number === issue.number) ?? (opened ? issue : null) : null;
  return { top, fixes, issues: top ? issues.filter((i) => i.number !== top.number) : issues };
}

const HIGH = "priority:high";

export function issueJobs(gh, repo, ids, now) {
  const claimed = new Set(builderPrs(gh, repo, ids).flatMap((p) => closingRefs(`${p.title}\n${p.body}`)));
  // In the app repo, website/API work waits for its own builder; in the web repo every issue is web work.
  const skip = repo === APP_REPO ? OTHER_AREA : [];
  return gh.list(`repos/${repo}/issues?labels=ready&state=open&sort=created&direction=asc`)
    // An issue labelled area:app is app work even if it also touches the site
    // (#298 and #300 carried area:web too and the builder skipped them).
    .filter((i) => !i.pull_request && !labelsOf(i).some((l) => PARKED.includes(l)) && !claimed.has(i.number))
    // ...but area:api still waits: nothing builds the API half, and shipping UI for a
    // missing endpoint is worse than waiting.
    .filter((i) => !labelsOf(i).some((l) => skip.includes(l) && (l !== WEB_AREA || !labelsOf(i).includes(APP_AREA))))
    .filter((i) => !isFreshClaim(gh, repo, i, now))
    // A `priority:high` issue goes first; otherwise the oldest. Without this a high bug
    // filed today waited behind every older ready issue (55 on 2026-12-23).
    .map((i, at) => ({ i, at, rank: labelsOf(i).includes(HIGH) ? 0 : 1 }))
    .sort((a, b) => a.rank - b.rank || a.at - b.at)
    .map(({ i }) => i);
}

/**
 * App-repo issues for the web builder: `area:web` + `ready`, not parked, not
 * claimed (a fresh `in-progress`, or an open web builder PR that references
 * `octopush-sh/octopush#N`). `appGh` reads the app repo, `webGh` the web repo;
 * `webIds` are the web repo's identities (its builder is the App's bot).
 */
export const MERGED_CLAIM_MS = 14 * 24 * 3600e3;
export function appWebIssueJobs(appGh, webGh, webIds, now) {
  const claimed = new Set(builderPrs(webGh, WEB_REPO, webIds).flatMap((p) => appRefs(`${p.title}\n${p.body}`)));
  // Done already: a web builder PR merged in the last two weeks names it. (The
  // App's bot can't close app-repo issues through a closing keyword; answers.mjs
  // closes them on `merge web#N`, and this keeps one that slipped through from
  // being rebuilt every two hours.)
  for (const p of webGh.list(`repos/${WEB_REPO}/pulls?state=closed&sort=updated&direction=desc`, 100)) {
    if (!p.merged_at || now - Date.parse(p.merged_at) > MERGED_CLAIM_MS) continue;
    if (!sameLogin(p.user?.login, webIds.builder) || p.head?.repo?.full_name !== WEB_REPO || p.base?.ref !== "main") continue;
    for (const n of appRefs(`${p.title}\n${p.body}`)) claimed.add(n);
  }
  return appGh.list(`repos/${APP_REPO}/issues?labels=ready,${WEB_AREA}&state=open&sort=created&direction=asc`)
    // area:app + area:web is app work (the app builder takes it), never both builders.
    .filter((i) => !i.pull_request && labelsOf(i).includes(WEB_AREA) && !labelsOf(i).includes(APP_AREA) && !labelsOf(i).some((l) => PARKED.includes(l)) && !claimed.has(i.number))
    .filter((i) => !isFreshClaim(appGh, APP_REPO, i, now));
}

/**
 * The line `next` prints for a job. For a private lane (epiku) it stops at the
 * number and the branch: a title or URL of that repo must never be one `cat`
 * away from this public repo's log.
 */
export function jobLine(j, repo) {
  const head = j.kind === "pr" ? [j.kind, j.n, j.branch] : [j.kind, j.n];
  return (isPrivateLane(repo) ? head : [...head, j.title, j.url]).join("\t");
}

function thisRepo() {
  if (process.env.OCTOPUSH_ROUTINE_REPO) return process.env.OCTOPUSH_ROUTINE_REPO;
  const url = execFileSync("git", ["remote", "get-url", "origin"], { encoding: "utf8" }).trim().replace(/\.git$/, "");
  return url.replace(/^.*[:/]([^/:]+\/[^/]+)$/, "$1");
}

async function main() {
  let argv = process.argv.slice(2);
  let repo = null;
  if (argv[0] === "--repo") { repo = argv[1]; argv = argv.slice(2); }
  repo ??= thisRepo();
  markPrivate(repo);
  const [cmd, kind, num] = argv;
  const baseIds = requireIdentities(loadIdentities());
  const ids = idsForRepo(baseIds, repo);
  const gh = ghForRepo(repo);
  const now = Date.now();
  if (repo === WEB_REPO) return webMain({ cmd, kind, num, gh, ids, baseIds, now });
  if (cmd === "check") {
    const j = appWork(gh, repo, ids, now);
    if (!j) { console.log(`no review fixes and no unclaimed ready issues in ${repo}`); return 1; }
    // Red with no issue yet: `next` opens it, so that is work.
    if (j.kind === "main-red") console.log("work: main is red (its issue is opened by the next build)");
    else console.log(`work: ${j.kind} #${j.n}${j.reason ? ` (${j.reason})` : ""}`);
    if (checkExit(j) === CHECK_MAIN_RED) console.log("main's fix: the chain starts it past its daily cap");
    return checkExit(j);
  }
  assertActingAs(gh, ids.builder, ids);
  if (cmd === "next") {
    const j = nextAppJob(gh, repo, ids, now);
    if (!j) { console.error(`nothing to do in ${repo}`); return 1; }
    console.log(jobLine(j, repo));
    return 0;
  }
  if ((cmd === "claim" || cmd === "release") && ["issue", "pr"].includes(kind) && /^\d+$/.test(num ?? "")) {
    if (cmd === "claim") gh.send("POST", `repos/${repo}/issues/${num}/labels`, { labels: ["in-progress"] });
    else { try { gh.send("DELETE", `repos/${repo}/issues/${num}/labels/in-progress`); } catch { /* not claimed */ } }
    console.log(`${cmd}ed ${kind} #${num}`);
    return 0;
  }
  console.error("usage: jobs.mjs check | next | claim issue|pr <n> | release issue|pr <n>");
  return 64;
}

/** `jobs.mjs check`'s exit code when the job is main's fix (`mainRed`): the chain jobs start it past their daily cap. */
export const CHECK_MAIN_RED = 3;
/** `jobs.mjs check`'s exit code for appWork's answer: 1 nothing, 0 work, CHECK_MAIN_RED main's fix. */
export const checkExit = (j) => (!j ? 1 : j.mainRed === true ? CHECK_MAIN_RED : 0);

/**
 * The builder's next job in the app repo (and Epiku's), read-only (`check`;
 * the chain jobs): what nextAppJob would pick, without opening the "main is
 * red" issue or parking a stale PR (`next` does both; here a stale PR is only
 * skipped). `{ kind, n, reason?, mainRed? }`; `{ kind: "main-red", n: null }`
 * when main's head is red and its issue isn't open yet (`next` opens it and
 * takes it); or null. The pauses are orderedJobs': while main's head is red,
 * red-CI rounds wait, except on the PR that fixes main. `mainRed: true` marks
 * main's fix — its issue, or a round on the PR that closes it while main is
 * red — which the chain jobs start past their daily cap (never past their busy
 * check). Only the app repo has a "main is red" issue.
 */
export function appWork(gh, repo, ids, now, state = mainState(gh, repo, ids)) {
  if (headIsRed(state.health) && !state.issue) return { kind: "main-red", n: null, mainRed: true };
  const { top, fixes, issues } = orderedJobs(gh, repo, ids, now, state);
  if (top) return { kind: "issue", n: top.number, reason: "main is red", mainRed: true };
  const f = fixes.find((j) => !j.stale);
  if (f) return { kind: "pr", n: f.pr.number, reason: f.reason, ...(f.mainRed ? { mainRed: true } : {}) };
  const [i] = issues;
  return i ? { kind: "issue", n: i.number } : null;
}

/**
 * The builder's queue in the app repo (and Epiku's), for `next`: the "main is
 * red" issue while main's head is red (opened or updated here), then fixes (a
 * stale one is parked and skipped), then the oldest unclaimed `ready` issue.
 * `{ kind, n, branch?, title, url }` or null.
 */
export function nextAppJob(gh, repo, ids, now) {
  const { top, fixes, issues } = orderedJobs(gh, repo, ids, now, mainState(gh, repo, ids, { write: true }));
  if (top) return { kind: "issue", n: top.number, title: top.title, url: top.html_url };
  for (const j of fixes) {
    if (j.stale) {
      gh.send("POST", `repos/${repo}/issues/${j.pr.number}/labels`, { labels: ["needs-owner"] });
      gh.send("POST", `repos/${repo}/issues/${j.pr.number}/comments`, { body: `Still failing after ${MAX_FIX_ROUNDS} fix rounds or a week of red CI — parking for the owner.\n\n<!-- octopush-jobs:stale -->` });
      continue;
    }
    return { kind: "pr", n: j.pr.number, branch: j.pr.head.ref, title: j.pr.title, url: j.pr.html_url };
  }
  const [i] = issues;
  return i ? { kind: "issue", n: i.number, title: i.title, url: i.html_url } : null;
}

/**
 * The web builder's next job, read-only (`check`; the chain jobs): what
 * nextWebJob would pick, without parking a stale PR (`next` parks and skips
 * those; here they are only skipped). `{ kind, n, reason? }` or null.
 */
export function webWork(webGh, appGh, ids, now) {
  const f = fixJobs(webGh, WEB_REPO, ids, now).find((j) => !j.stale);
  if (f) return { kind: "pr", n: f.pr.number, reason: f.reason };
  const [i] = issueJobs(webGh, WEB_REPO, ids, now);
  if (i) return { kind: "issue", n: i.number };
  const [a] = appWebIssueJobs(appGh, webGh, ids, now);
  if (a) return { kind: "app-issue", n: a.number };
  return null;
}

/** The web builder's queue: web PR fixes, web `ready` issues, then app-repo `area:web` issues. */
export function nextWebJob(webGh, appGh, ids, now) {
  for (const j of fixJobs(webGh, WEB_REPO, ids, now)) {
    if (j.stale) {
      webGh.send("POST", `repos/${WEB_REPO}/issues/${j.pr.number}/labels`, { labels: ["needs-owner"] });
      webGh.send("POST", `repos/${WEB_REPO}/issues/${j.pr.number}/comments`, { body: `Still failing after ${MAX_FIX_ROUNDS} fix rounds or a week of red CI — parking for the owner.\n\n<!-- octopush-jobs:stale -->` });
      continue;
    }
    return { kind: "pr", n: j.pr.number, branch: j.pr.head.ref, title: j.pr.title, url: j.pr.html_url };
  }
  const [i] = issueJobs(webGh, WEB_REPO, ids, now);
  if (i) return { kind: "issue", n: i.number, title: i.title, url: i.html_url };
  const [a] = appWebIssueJobs(appGh, webGh, ids, now);
  if (a) return { kind: "app-issue", n: a.number, title: a.title, url: a.html_url };
  return null;
}

function webMain({ cmd, kind, num, gh, ids, now }) {
  const appGh = makeGh(); // GH_TOKEN: the app repo (area:web issues live there)
  if (cmd === "check") {
    const j = webWork(gh, appGh, ids, now);
    if (!j) { console.log(`no review fixes and no unclaimed ready issues for ${WEB_REPO}`); return 1; }
    console.log(`work: ${j.kind} #${j.n}${j.reason ? ` (${j.reason})` : ""}`);
    return 0;
  }
  if (cmd === "next") {
    assertActingAs(gh, ids.builder, ids);
    const j = nextWebJob(gh, appGh, ids, now);
    if (!j) { console.error(`nothing to do for ${WEB_REPO}`); return 1; }
    console.log(j.kind === "pr" ? `pr\t${j.n}\t${j.branch}\t${j.title}\t${j.url}` : `${j.kind}\t${j.n}\t${j.title}\t${j.url}`);
    return 0;
  }
  if ((cmd === "claim" || cmd === "release") && ["issue", "pr", "app-issue"].includes(kind) && /^\d+$/.test(num ?? "")) {
    const [g, r] = kind === "app-issue" ? [appGh, APP_REPO] : [gh, WEB_REPO];
    if (cmd === "claim") g.send("POST", `repos/${r}/issues/${num}/labels`, { labels: ["in-progress"] });
    else { try { g.send("DELETE", `repos/${r}/issues/${num}/labels/in-progress`); } catch { /* not claimed */ } }
    console.log(`${cmd}ed ${kind} #${num}`);
    return 0;
  }
  console.error(`usage: jobs.mjs --repo ${WEB_REPO} check | next | claim|release issue|pr|app-issue <n>`);
  return 64;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then((c) => process.exit(c), (e) => { reportFatal("jobs", e); process.exit(2); });
}
