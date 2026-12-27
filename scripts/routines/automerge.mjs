#!/usr/bin/env node
// Nightly review + guarded auto-merge for agent PRs in the app repo
// (VISION.md §8). The reviewer agent only judges; it posts its verdict through
// `review`, which signs it as the reviewer account. THIS script is the only
// thing that merges, and it re-checks every rule on the PR's head commit.
//
//   automerge.mjs check                         exit 0 if a builder PR with green CI awaits review
//   automerge.mjs queue                         those PRs: number<TAB>head-sha<TAB>title<TAB>url
//   automerge.mjs review <n> <sha> approve|changes <body-file>
//                                               post the review as the reviewer (refuses if the head moved)
//   automerge.mjs review-json <n> <sha> <file>  post a reviewer agent's verdict file
//                                               ({"verdict":"approve|changes","body":"…",
//                                               "user_visible":true|false,"user_visible_reason":"…"})
//                                               after validating it and scanning it for secrets
//   automerge.mjs review-failed <n> <sha> <code-file>
//                                               say on the PR, once per head, that its review has no
//                                               verdict, and why (a code of review.mjs)
//   automerge.mjs approved                      builder PRs already approved on their head (merge retries)
//   automerge.mjs queued                        builder PRs in main's merge queue (rechecked: a hard
//                                               refusal takes one out of the queue)
//   automerge.mjs merge <n>                     verify every rule, then merge (or, when main has a
//                                               merge queue, put it in the queue at that head with
//                                               OCTOPUSH_QUEUE_TOKEN); exit 0 merged or queued,
//                                               1 refused, 2 error
//
//   --repo octopush-sh/octopush-web (before the command) runs queue / review-json / review-failed for the
//   website's agent PRs (web-review.yml). Website PRs never auto-merge (VISION.md §8): there is
//   no `merge` for them here — the owner answers `merge web#N` in the digest (answers.mjs).
//
//   --repo octopush-sh/epiku runs queue / review-json / review-failed / approved / merge <n> [--dry-run] for
//   Epiku's agent PRs (epiku-review.yml). Epiku PRs DO auto-merge (Epiku's VISION.md §2), under
//   `epikuRefusals` below; everything else is parked for the owner. Epiku is private and this
//   repo is public, so for it these commands print numbers, commit ids and reason codes only.
//
// Identities (owner / builder / reviewer) come from identity.mjs.
import { readFileSync } from "node:fs";
import { makeGh, ghRunAs, ghForRepo, APP_REPO, WEB_REPO, EPIKU_REPO, tokenEnvFor, markPrivate, safeError, ciStatus, mainCi, labelsOf, sanitize, reportFatal, openReleasePr, ghReason } from "./gh.mjs";
import { loadIdentities, requireIdentities, reviewerToken, assertActingAs, sameLogin, idsForRepo, ACTIONS_BOT } from "./identity.mjs";
import { queueMode, incompleteReason, enqueue, dequeue, prState, queueEntries } from "./merge-queue.mjs";

export const MAX_CHANGED_LINES = 800;
export const MAX_REVIEW_ROUNDS = 3;
const GITHUB_FILES_CAP = 3000;

/**
 * Paths an agent PR may never auto-merge (VISION.md §8 human-only areas, plus
 * anything that runs at install/build/CI time on the owner's machine).
 * Matched case-insensitively against both the new and the previous filename.
 */
export const HUMAN_ONLY = [
  /^\.github\//i,
  /^vision\.md$/i,
  // Agent instructions anywhere (a nested CLAUDE.md would brief every later agent).
  /(^|\/)(claude|agents)(\.local)?\.md$/i, /(^|\/)\.claude\//i,
  /(^|\/)\.gitattributes$/i, // can hide diffs from the reviewer (-diff, textconv)
  /^scripts\//i, // release, routines, deploy, clips, whats-new — all executed by CI or the Mac
  /^\.npmrc$/i, /^\.nvmrc$/i, /^\.husky\//i,
  /^package(-lock)?\.json$/i, /^npm-shrinkwrap\.json$/i, /^pnpm-lock\.yaml$/i, /^yarn\.lock$/i,
  /^vite\.config\.[cm]?[jt]s$/i, /^vitest\.config\.[cm]?[jt]s$/i, /^tsconfig[^/]*\.json$/i,
  /^src-tauri\/cargo\.(toml|lock)$/i, /^src-tauri\/build\.rs$/i, /^src-tauri\/\.cargo\//i,
  /^src-tauri\/tauri(\.[a-z]+)?\.conf\.json$/i, /^src-tauri\/capabilities\//i, /^src-tauri\/icons\//i,
  /^src-tauri\/src\/(billing|entitlement|auth|sync|settings|updater)\.rs$/i,
  /^src\/components\/settings\/(privacypane|accountpane)\.tsx$/i,
  /^src\/lib\/(entitlement|auth)[^/]*\.ts$/i,
  /^clips\.html$/i, /^index\.html$/i,
];

/**
 * Paths an agent PR may change but this script never merges (#2040): the PM
 * reviews those itself. By area, which the reason names. `x.rs` stands for the
 * folder `x/` too. Files too busy to hold whole are in PM_REVIEW_LINES; more
 * credentials live in auth.rs, settings.rs and entitlement.rs (HUMAN_ONLY).
 */
export const PM_REVIEW = {
  "the ship-nothing barrier": ["src-tauri/src/ship_barrier.rs", "src-tauri/src/ship_guard.rs", "src-tauri/src/orchestrator/read_only.rs", "src-tauri/src/mission.rs"],
  "the sandbox": ["src-tauri/src/orchestrator/sandbox.rs", "src-tauri/src/orchestrator/boundary.rs"],
  "the secret guard": ["src-tauri/src/secret_scan.rs", "src-tauri/src/secret_places.rs", "src-tauri/src/findings.rs"],
  "the Talk guard": ["src-tauri/src/talk_guard.rs", "src-tauri/src/permissions.rs", "src-tauri/src/mcp/trust.rs", "src-tauri/src/name_fold.rs"],
  "credentials": ["src-tauri/src/mcp/secrets.rs", "src-tauri/src/entitlement_token.rs", "src-tauri/src/connection.rs", "src-tauri/src/issue_tracker/epiku.rs", "src-tauri/src/issue_tracker/jira.rs", "src-tauri/src/tls.rs"],
  "repo hooks": ["src-tauri/src/repo_hooks.rs", "src-tauri/src/mcp/approval.rs", "src-tauri/src/codex_trust.rs"],
};
const pmAreas = (paths) => {
  const touches = (file) => paths.map((p) => p.toLowerCase()).some((p) => p === file || p.startsWith(file.replace(/\.rs$/, "/")));
  return Object.keys(PM_REVIEW).filter((area) => PM_REVIEW[area].some(touches));
};

/** The line that starts `fn name`. */
const fnLine = (name) => new RegExp(`^ *(pub\\S* )?fn ${name}\\b`);
/** The first and last line (from 0) of `fn name`, which rustfmt closes at its own indentation; null when there is none. */
const fnSpan = (lines, name) => {
  const fn = fnLine(name), from = lines.findIndex((l) => fn.test(l));
  const to = from < 0 ? -1 : lines.indexOf(`${/^ */.exec(lines[from])[0]}}`, from);
  return to < 0 ? null : [from, to];
};
/** How a database is opened and made: these, and whatever `migrate` calls (the backfills). */
const SCHEMA_FNS = ["migrate", "open", "open_without_migrations", "open_raw", "default_path"];
const schemaSpans = (lines) => {
  const own = SCHEMA_FNS.map((f) => fnSpan(lines, f));
  if (!own[0]) return [null];
  const called = [...lines.slice(...own[0]).join("\n").matchAll(/\bself\.(\w+)\(|\b(add_column_if_missing)\(/g)].map((m) => m[1] ?? m[2]);
  return [...own, ...[...new Set(called)].map((f) => fnSpan(lines, f)).filter(Boolean)];
};
/** Everything from the start of `fn first` to the end of `fn last`, and any line removed that calls one of the functions there. */
const block = (first, last) => ({
  names: [first, last],
  spans: (lines) => {
    const [from, to] = [first, last].map((f) => fnSpan(lines, f));
    if (!from || !to) return [from, to]; // the one that is there still counts
    return [from[0] < to[1] ? [from[0], to[1]] : null];
  },
  calls: (lines, [span]) => {
    const inIt = span ? lines.slice(span[0], span[1] + 1).map((l) => /^(?:pub\S* )?(?:\w+ )*fn (\w+)/.exec(l)?.[1]).filter(Boolean) : [];
    return new RegExp(`\\b(${[...new Set([first, last, ...inIt])].join("|")})\\(`);
  },
});
/**
 * The same, for files where only some lines count: the area, the functions the
 * rule looks for, the lines that count (a null: one of those is gone), words
 * that count on any line, and calls that count on a removed one.
 */
export const PM_REVIEW_LINES = new Map([
  ["src-tauri/src/db.rs", { area: "the stored schema", names: SCHEMA_FNS, spans: schemaSpans, words: /\b(CREATE|ALTER|DROP)\b.*\b(TABLE|INDEX|VIEW|TRIGGER|COLUMN)\b/i }],
  // From the command check's first function to the end of its last one, the regexes.
  ["src-tauri/src/chat_engine.rs", { area: "the Talk guard", ...block("dangerous_command", "danger_regexes") }],
  // From where Claude Code's own sandbox is switched off to the end of what opens its ports.
  ["src-tauri/src/orchestrator/cli_runner.rs", { area: "the sandbox", ...block("turn_off_inner_sandbox", "open_workspace_ports") }],
]);
/**
 * What a diff does to the lines that count: "changed", null for nothing, or
 * "behind" when it touches none it can see but the file, at the PR's head
 * (`source`), is from before a function the rule looks for: main has it and the
 * diff didn't remove it, so the branch is behind main. Without a diff, or with
 * a function that it removes, renames or breaks, a change can't be ruled out.
 */
export function changesLines({ names, spans, words = null, calls = null }, patch, source) {
  if (!patch) return "changed";
  const lines = source.split("\n"), counted = spans(lines), diff = patch.split("\n"), call = calls?.(lines, counted);
  let at = 0; // the line of `source` the diff is at
  const touched = diff.some((l) => {
    const hunk = /^@@ -\S+ \+(\d+)/.exec(l);
    if (hunk) { at = Number(hunk[1]) - 1; return false; }
    const removed = l.startsWith("-"), here = removed ? at : at++;
    return /^[-+]/.test(l) && (words?.test(l) || (removed && call?.test(l)) || counted.some((s) => s && here >= s[0] && here <= s[1]));
  });
  if (touched) return "changed";
  if (!counted.includes(null)) return null;
  const gone = names.filter((n) => !fnSpan(lines, n)), had = [...lines, ...diff.filter((l) => l.startsWith("-")).map((l) => l.slice(1))];
  return gone.length && !gone.some((n) => had.some((l) => fnLine(n).test(l))) ? "behind" : "changed";
}
/** PM_REVIEW_LINES for a PR's files: the areas it changes, the files its branch is too old to tell for, and those that couldn't be read. */
function lineAreas(gh, files) {
  const areas = [], behind = [], unread = [];
  for (const f of files) {
    const was = PM_REVIEW_LINES.get(f.previous_filename?.toLowerCase()), rule = PM_REVIEW_LINES.get(f.filename.toLowerCase());
    if (was) areas.push(was.area); // renamed away
    if (!rule) continue;
    try {
      const what = f.status === "removed" ? "changed" : changesLines(rule, f.patch, Buffer.from(gh.get(`repos/${APP_REPO}/git/blobs/${f.sha}`).content, "base64").toString());
      if (what) (what === "behind" ? behind : areas).push(what === "behind" ? f.filename : rule.area);
    } catch { unread.push(f.filename); }
  }
  return { areas, behind, unread };
}

/**
 * octopush-web's human-only paths (its CLAUDE.md "Human-only areas"), plus the
 * same agent-instruction, git-attribute and dependency guards as the app. An
 * agent's web PR may not touch them (publish-build.mjs), and `merge web#N`
 * refuses a PR that does — the owner merges those on GitHub after reading them.
 */
export const WEB_HUMAN_ONLY = [
  /^\.github\//i,
  /(^|\/)(claude|agents)(\.local)?\.md$/i, /(^|\/)\.claude\//i,
  /(^|\/)\.gitattributes$/i,
  /^\.npmrc$/i, /^\.nvmrc$/i,
  /^package(-lock)?\.json$/i, /^npm-shrinkwrap\.json$/i, /^pnpm-lock\.yaml$/i, /^yarn\.lock$/i, /^tsconfig[^/]*\.json$/i,
  // Legal pages (any format: .astro, .md, .mdx, .html, or a folder).
  /^src\/pages\/(terms|privacy|refunds)(\.|\/)/i, /^src\/layouts\/legallayout\.astro$/i, /^src\/legal-config\.ts$/i,
  // Prices and the Free/Pro boundary (release.ts holds the prices and the version).
  /^src\/data\/release\.ts$/i, /^src\/content\/docs\/docs\/free-vs-pro\.mdx?$/i,
  // Privacy copy and analytics (astro.config.mjs carries the analytics snippet).
  /^src\/components\/analytics\.astro$/i, /^astro\.config\.[cm]?[jt]s$/i,
  // Deploy, the /download edge function, updater redirects, the truth gate and build scripts.
  /^scripts\//i, /^vercel\.json$/i, /^api\//i, /^\.vercel\//i, /^\.vercelignore$/i,
  // A real file wins over a vercel.json rewrite/redirect: a page or static file at
  // /download, /api or /update would shadow the download path or the updater feeds.
  /^src\/pages\/(download|api|update)(\.|\/)/i, /^public\/(download|api|update)(\.|\/|$)/i,
  // A root dynamic route ([slug].astro, [...path].astro) can generate any of them.
  /^src\/pages\/\[/i,
  // Content collections config (drafts, what gets published).
  /^src\/content\.config\.[cm]?[jt]s$/i,
];
/**
 * Epiku's human-only paths (its VISION.md §2 "Human-only areas"), plus the same
 * agent-instruction and git-attribute guards as the other repos. An agent's
 * Epiku PR may not touch them (publish-build.mjs) and the merge refuses one
 * that does. `package.json` is refused whole: VISION.md lets an agent edit its
 * `scripts` block but not its dependencies, and a path rule can't tell the two
 * apart, so the stricter reading applies. What no path rule can see is left to
 * the reviewer's brief and to `epikuRefusals`: `useToken` inside `lib/store.ts`,
 * and code that reads an environment variable.
 */
export const EPIKU_HUMAN_ONLY = [
  /^\.github\//i,
  /^vision\.md$/i,
  /(^|\/)(claude|agents)(\.local)?\.md$/i, /(^|\/)\.claude\//i, /(^|\/)\.agents\//i, /^skills-lock\.json$/i,
  /(^|\/)\.gitattributes$/i, /(^|\/)\.gitmodules$/i,
  // Real project plans: read-only for agents, and nothing of theirs may be copied anywhere.
  /^data(\/|$)/i,
  // Authentication, tokens and credentials.
  /^lib\/(identidad|auth|api|person-tokens|unknown-route|github-(app(-[^/]*)?|user-access|webhook)|link-(authorization|return|creation|changes|request|reconcile))\.[cm]?[jt]sx?$/i,
  /^scripts\/tokens\.py$/i, /^lib\/oauth(\/|$)/i, /^components\/consent\.[jt]sx?$/i,
  /^app\/api\/(personas\/tokens|\[\.\.\.path\]|oauth|github|proyectos\/\[id\]\/links)(\/|$)/i, /^app\/(oauth\/authorize|github\/callback)(\/|$)/i,
  // Deploy and environment configuration.
  /^next\.config\.[^/]+$/i, /^vercel\.json$/i, /^\.vercel(\/|$)/i, /^\.vercelignore$/i,
  /^\.npmrc$/i, /^\.nvmrc$/i, /(^|\/)\.env[^/]*$/i,
  // Code Next runs on every request or at server start, outside any route's permission check.
  /^(src\/)?(proxy|middleware)\.[cm]?[jt]sx?$/i, /^(src\/)?instrumentation[^/]*\.[cm]?[jt]sx?$/i,
  // Build and test configuration: executed by CI and by the build (stricter than Epiku's VISION.md §2).
  /^tsconfig[^/]*\.json$/i, /^postcss\.config\.[^/]+$/i, /^vitest\.config\.[^/]+$/i,
  // Dependencies.
  /^package(-lock)?\.json$/i, /^npm-shrinkwrap\.json$/i, /^pnpm-lock\.yaml$/i, /^yarn\.lock$/i,
];
/**
 * Epiku's two guard tests (every route checks permissions; backups restore).
 * An agent may change them, saying why, but such a PR is never auto-merged:
 * loosening one is how tenant isolation or the restore path would break quietly.
 */
export const EPIKU_GUARD_TESTS = [/^tests\/rutas\.test\.[cm]?[jt]sx?$/i, /^tests\/backup-roundtrip\.test\.[cm]?[jt]sx?$/i];
/**
 * Paths an Epiku PR may change but that are never auto-merged, by path alone.
 * OWNER DECISION, empty for now: the storage layer and the route handlers stay
 * auto-mergeable under the review and the other rules. To park every PR that
 * touches them, list them here, e.g. [/^lib\/almacen\.ts$/i, /^app\/api\//i].
 */
export const EPIKU_PARK_PATHS = [];
/** Human-only paths per repo. */
export const humanOnlyFor = (repo) => (repo === WEB_REPO ? WEB_HUMAN_ONLY : repo === EPIKU_REPO ? EPIKU_HUMAN_ONLY : HUMAN_ONLY);

/**
 * Why `merge web#N` must NOT merge a website PR (pure). The owner's answer is
 * the OK; these re-check that it is still the PR the review approved: opened by
 * the cycle's App from a branch of the web repo into main, labelled `agent`, CI
 * green and an approving review on the exact head commit, no human-only path,
 * the full file list, no conflicts.
 */
export function webMergeRefusals({ pr, files, ci, verdict, ids }) {
  const r = [];
  const labels = labelsOf(pr);
  if (pr.state !== "open") r.push("not open");
  if (pr.draft) r.push("a draft");
  if (!labels.includes("agent")) r.push("not labelled `agent`");
  if (labels.includes("needs-owner")) r.push("labelled `needs-owner` — read it and merge it on GitHub yourself");
  if (labels.includes("in-progress")) r.push("the web builder is working on it (`in-progress`) — answer again after its next push is reviewed");
  if (!sameLogin(pr.user?.login, ids.builder)) r.push("not opened by the web builder");
  if (pr.head?.repo?.full_name !== WEB_REPO || pr.base?.ref !== "main") r.push("must be a same-repo PR into main");
  if (ci !== "success") r.push(`CI is ${ci}`);
  if (verdict !== "approve") r.push(verdict === "changes" ? "the review asked for changes" : `no approving review on ${String(pr.head?.sha).slice(0, 7)}`);
  if (files.length >= GITHUB_FILES_CAP || (Number.isInteger(pr.changed_files) && files.length !== pr.changed_files)) r.push("file list incomplete");
  const blocked = [...new Set(files.flatMap((f) => [f.filename, f.previous_filename].filter(Boolean)).filter((n) => WEB_HUMAN_ONLY.some((re) => re.test(n))))];
  if (blocked.length) r.push(`touches human-only paths (${blocked.join(", ")}) — read it and merge it on GitHub yourself`);
  if (pr.mergeable === false) r.push("has merge conflicts");
  if (pr.mergeable == null) r.push("GitHub hasn't computed mergeability yet — answer again in a minute");
  return r;
}

/**
 * How the Epiku reviewer classifies a PR's effect on stored data and on the API
 * contract (Epiku's VISION.md §2, docs/DATA-SAFETY.md §3): `none`, `additive`
 * (backward-compatible: auto-mergeable) or `breaking` (the owner merges).
 * postReview signs it into the verdict comment, right before the verdict
 * marker, for the same commit; agent text can't carry either (sanitize).
 */
export const DATA_CLASSES = ["none", "additive", "breaking"];
export const dataMarker = (sha, cls) => `<!-- octopush-data:${sha}:${cls} -->`;
/** The class signed into the reviewer's latest verdict comment on `sha`, or null. */
export function dataClassFor(comments, sha, reviewer) {
  const tail = new RegExp(`<!-- octopush-data:${sha}:(none|additive|breaking) -->\\n<!-- octopush-review:${sha}:(?:approve|changes) -->$`);
  let cls = null;
  for (const c of comments) {
    if (!sameLogin(c.user?.login, reviewer)) continue;
    const body = (c.body ?? "").trimEnd();
    if (!new RegExp(`<!-- octopush-review:${sha}:(?:approve|changes) -->$`).test(body)) continue;
    cls = tail.exec(body)?.[1] ?? null; // a later verdict without a class clears an earlier one
  }
  return cls;
}

/**
 * Added lines that could read an environment variable or a secret (human-only
 * in Epiku, whatever the file). Deliberately broad — any use or aliasing of
 * `process`, `globalThis`, `import.meta.env`, a quoted "env" key, Python's
 * environ — because parking a harmless PR costs the owner a minute. It is a
 * tripwire, not a proof: the reviewer's brief carries the rule itself.
 */
const ENV_READ = [
  /\bprocess\s*(\?\.|\.|\[)/, /[=(,:]\s*process\b/, /["'`](node:)?process["'`]/,
  /\bglobalThis\b/, /\bglobal\s*(\?\.|\.|\[)/,
  /\bimport\s*\.\s*meta\s*(\?\.|\.|\[)\s*["'`]?env\b/, /[=(,:]\s*import\s*\.\s*meta\b(?!\s*\.\s*(url|dirname|filename)\b)/,
  /["'`]env["'`]/, /\benviron\b/, /\bgetenv\b/, /\bDeno\s*\./, /\bBun\s*\./,
  /dotenv/i, /loadEnvConfig/, /@next\/env/,
];
export const readsEnv = (line) => ENV_READ.some((re) => re.test(line));
const addedLines = (patch) => String(patch).split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++"));
const hunks = (patch) => String(patch).split(/^(?=@@)/m);
const isDoc = (n) => /\.mdx?$/i.test(n);
const EPIKU_ISSUE_PARKED = ["needs-owner", "proposal", "later"];
/** Where the browser keeps the token (`useToken`): human-only, inside a file that otherwise isn't. */
const TOKEN_STORE_FILE = /^lib\/store\.[cm]?[jt]sx?$/i;
const TOKEN_STORE = /token|localStorage|sessionStorage|cookie/i;
/** The builder's branches in Epiku, as publish-build.mjs names them. */
export const EPIKU_BRANCH = /^agent\/issue-\d+$/;

/**
 * Comments that can carry a verdict in Epiku: written by the cycle's App bot
 * — matched by its numeric account id, not its login — and never edited since
 * (a maintainer can edit anyone's comment; an edit moves `updated_at`).
 */
export function trustedComments(comments, botId) {
  return comments.filter((c) => Number.isInteger(botId) && c.user?.id === botId && typeof c.created_at === "string" && c.created_at === c.updated_at);
}

/** Was the issue's `ready` label last applied by the owner, and not removed since? (issue events, oldest first) */
export function readyByOwner(events, owner) {
  const last = events.filter((e) => ["labeled", "unlabeled"].includes(e.event) && e.label?.name === "ready").at(-1);
  return !!last && last.event === "labeled" && sameLogin(last.actor?.login, owner);
}

/**
 * Is every commit of the PR the bot's? Author and committer must be the App's
 * bot (by account id). The one exception is the merge commit GitHub itself
 * writes when the merge script updates the branch from main: authored by the
 * bot, committed and signed by GitHub.
 */
export function commitsByBot(commits, botId) {
  if (!Number.isInteger(botId) || !commits.length || commits.length >= 250) return false; // 250: the API's cap — can't see them all
  return commits.every((c) => c.author?.id === botId && (c.committer?.id === botId
    || (c.committer?.login === "web-flow" && c.parents?.length === 2 && c.commit?.verification?.verified === true)));
}

/** Did the App's bot make the latest push to the branch, and is it this commit? (repository activity, newest first) */
export function pushedByBot(activity, sha, botId) {
  const last = activity[0];
  return Number.isInteger(botId) && !!last && last.after === sha && last.actor?.id === botId;
}

/**
 * Why an Epiku agent PR must NOT be auto-merged (pure). Each reason is
 * `{ code, text, transient? }`: the code is all that reaches this public
 * repo's log, the text goes into the comment on the private PR. Mirrors the
 * six auto-merge conditions of Epiku's VISION.md §2, the app lane's size cap,
 * and the checks a script can make for what those conditions leave to judgement:
 *   - `issue` is the issue the PR body closes (`Closes #n` on its first line), or null;
 *   - `dataClass` is the reviewer's signed classification for the head commit.
 *   - `provenance` is what tryMergeEpiku established from GitHub about who did
 *     what: `{ author, ready, commits, pusher }` (the PR author's account id, readyByOwner,
 *     commitsByBot, pushedByBot);
 *     anything not `true` refuses;
 *   - `behind` is how many commits of main the head lacks (0 = up to date).
 * A `transient` reason means "not yet" and never parks the PR.
 */
export function epikuRefusals({ pr, files, ci, verdict, dataClass, issue, ids, provenance = {}, behind = null }) {
  const r = [];
  const no = (code, text, transient = false) => r.push(transient ? { code, text, transient } : { code, text });
  const labels = labelsOf(pr);
  const sha7 = String(pr.head?.sha).slice(0, 7);
  if (pr.state !== "open") no("closed", "the PR is not open");
  if (pr.draft) no("draft", "the PR is a draft");
  if (!labels.includes("agent")) no("label", "the PR is not labelled `agent`");
  if (labels.includes("needs-owner")) no("needs-owner", "the PR is labelled `needs-owner`");
  if (labels.includes("in-progress")) no("in-progress", "the builder is working on it (`in-progress`)", true);
  if (!sameLogin(pr.user?.login, ids.builder) || provenance.author !== true) no("author", "the PR was not opened by the cycle's builder");
  if (pr.head?.repo?.full_name !== EPIKU_REPO || pr.base?.repo?.full_name !== EPIKU_REPO || pr.base?.ref !== "main" || !EPIKU_BRANCH.test(pr.head?.ref ?? "")) no("branch", "it must be a PR from one of the builder's branches of this repo into main");
  if (provenance.commits !== true) no("commits", "not every commit on the branch is authored and committed by the cycle's App");
  if (provenance.pusher !== true) no("pusher", "the head commit is not the latest push to the branch by the cycle's App");
  if (ci !== "success") no("ci", `CI is ${ci} on ${sha7}`, ci === "pending" || ci === "none");
  if (verdict !== "approve") no("review", verdict === "changes" ? "the review requested changes" : `no approving review on ${sha7}`, verdict == null);
  const issueLabels = issue ? labelsOf(issue) : [];
  if (!issue || issue.pull_request || issue.state !== "open" || !issueLabels.includes("ready") || issueLabels.some((l) => EPIKU_ISSUE_PARKED.includes(l))) {
    no("issue", "its first line does not close an open issue labelled `ready` (and not parked)");
  } else if (provenance.ready !== true) no("issue-owner", "the `ready` label on its issue was not applied by the owner");
  const changed = (pr.additions ?? 0) + (pr.deletions ?? 0);
  if (changed > MAX_CHANGED_LINES) no("size", `${changed} changed lines (max ${MAX_CHANGED_LINES})`);
  if (files.length >= GITHUB_FILES_CAP || (Number.isInteger(pr.changed_files) && files.length !== pr.changed_files)) {
    no("files", `file list incomplete (${files.length} of ${pr.changed_files} files): the paths can't be verified`);
  }
  const paths = [...new Set(files.flatMap((f) => [f.filename, f.previous_filename].filter(Boolean)))];
  const blocked = paths.filter((n) => EPIKU_HUMAN_ONLY.some((re) => re.test(n)));
  if (blocked.length) no("human-only", `touches human-only paths: ${blocked.join(", ")}`);
  const guards = paths.filter((n) => EPIKU_GUARD_TESTS.some((re) => re.test(n)));
  if (guards.length) no("guard-test", `changes a guard test (${guards.join(", ")}): the owner checks it was not loosened`);
  const parkPaths = paths.filter((n) => EPIKU_PARK_PATHS.some((re) => re.test(n)));
  if (parkPaths.length) no("park-path", `touches paths the owner merges himself: ${parkPaths.join(", ")}`);
  const code = files.filter((f) => !isDoc(f.filename));
  const envReads = code.filter((f) => typeof f.patch === "string" && addedLines(f.patch).some(readsEnv)).map((f) => f.filename);
  if (envReads.length) no("env-read", `may add or change a read of an environment variable or secret (${envReads.join(", ")})`);
  // No patch at all — a binary file, a file with a NUL byte in it, a pure rename, a very large
  // diff: whatever the line counts say, nothing above could look inside it.
  const blind = code.filter((f) => typeof f.patch !== "string").map((f) => f.filename);
  if (blind.length) no("no-diff", `GitHub returned no diff for ${blind.join(", ")}: it can't be checked`);
  const tokenStore = files.filter((f) => TOKEN_STORE_FILE.test(f.filename) && typeof f.patch === "string" && hunks(f.patch).some((h) => TOKEN_STORE.test(h))).map((f) => f.filename);
  if (tokenStore.length) no("token-store", `changes code next to how the browser stores the token (${tokenStore.join(", ")})`);
  // A route file that disappears or moves changes an existing API contract, whatever the review says.
  const routes = files.filter((f) => ["removed", "renamed"].includes(f.status))
    .flatMap((f) => [f.filename, f.previous_filename].filter(Boolean)).filter((n) => /^app\/api\//i.test(n));
  if (routes.length) no("api-removed", `removes or moves an API route file (${[...new Set(routes)].join(", ")}): a breaking API change`);
  if (verdict === "approve") {
    if (!DATA_CLASSES.includes(dataClass)) no("data-class", "the approving review carries no data/API classification for this commit");
    else if (dataClass === "breaking") no("breaking", "the review classifies it as a breaking data or API change: the owner merges those");
    else if (dataClass === "additive") {
      const kept = (re) => files.some((f) => re.test(f.filename) && f.status !== "removed");
      const missing = [
        kept(/^tests\/.+\.test\.[cm]?[jt]sx?$/i) ? null : "a test under `tests/` (one that loads old-shape data)",
        kept(/^docs\/data-safety\.md$/i) ? null : "`docs/DATA-SAFETY.md`",
        kept(/^docs\/features\.md$/i) ? null : "`docs/FEATURES.md`",
      ].filter(Boolean);
      if (missing.length) no("additive-proof", `an additive data or API change must also change ${missing.join(", ")}`);
    }
  }
  if (pr.mergeable === false) no("conflicts", "the PR has merge conflicts");
  if (pr.mergeable == null) no("mergeability", "GitHub hasn't computed mergeability yet", true);
  // CI was green on this commit, not on what main would become with it: two green PRs can break
  // main together. Only a head that already contains main merges; the script updates the branch
  // instead (a new commit: CI and the review run again on it).
  if (behind !== 0) no("behind", Number.isInteger(behind) ? `the branch is ${behind} commit(s) behind main` : "can't tell whether the branch contains main", true);
  return r;
}

/**
 * User-visible change heuristic: non-test code under src/ (frontend) or
 * src-tauri/src/. Used only when the reviewer's verdict doesn't say (see
 * `visibleMarker`): it parks backend-only slices, comment and docs fixes too.
 */
const isTest = (n) => /\.test\.[cm]?[jt]sx?$/i.test(n) || /(^|\/)tests?\.rs$/i.test(n) || /(^|\/)tests?\//i.test(n);
const USER_VISIBLE = (n) => /^(src|src-tauri\/src)\//.test(n) && !isTest(n);
const CHANGESET = /^whats-new\/unreleased\/[a-z0-9-]+\.md$/;

export const marker = (sha, verdict) => `<!-- octopush-review:${sha}:${verdict} -->`;
const markerRe = (sha) => new RegExp(`<!-- octopush-review:${sha}:(approve|changes) -->`, "g");

/**
 * The app reviewer's answer to "would a user notice this change?", signed by
 * postReview into the verdict comment right before the other markers, for that
 * commit (agent text can't carry it: sanitize). It decides whether a missing
 * changeset parks the PR; without it, the path heuristic decides, as before.
 */
export const visibleMarker = (sha, visible) => `<!-- octopush-visible:${sha}:${visible ? "true" : "false"} -->`;
export const MAX_VISIBLE_REASON = 200;
/** true | false from the reviewer's latest verdict comment on `sha`, or null (no answer: use the heuristic). */
export function userVisibleFor(comments, sha, reviewer) {
  const tail = new RegExp(`<!-- octopush-visible:${sha}:(true|false) -->\\n(?:<!-- octopush-data:${sha}:(?:none|additive|breaking) -->\\n)?<!-- octopush-review:${sha}:(?:approve|changes) -->$`);
  let v = null;
  for (const c of comments) {
    if (!sameLogin(c.user?.login, reviewer)) continue;
    const body = (c.body ?? "").trimEnd();
    if (!new RegExp(`<!-- octopush-review:${sha}:(?:approve|changes) -->$`).test(body)) continue;
    const m = tail.exec(body)?.[1];
    v = m === "true" ? true : m === "false" ? false : null; // a later verdict without the answer clears an earlier one
  }
  return v;
}

/**
 * The latest review verdict on `sha` by the reviewer account, or null. Only a
 * marker that ends the comment counts — postReview always appends it last, so
 * a marker smuggled into other text (a file name in a refusal, say) never does.
 */
export function verdictFor(comments, sha, reviewer) {
  let v = null;
  for (const c of comments) {
    if (!sameLogin(c.user?.login, reviewer)) continue;
    const body = (c.body ?? "").trimEnd();
    const all = [...body.matchAll(markerRe(sha))];
    const last = all.at(-1);
    if (last && last.index + last[0].length === body.length) v = last[1];
  }
  return v;
}

/**
 * Why a review left no verdict, by code: what the PR and the daily digest say
 * (#2106). `api-<status>` is the API's answer. Fixed words: a review's
 * transcript never leaves the runner.
 */
export const REVIEW_FAILURES = {
  "no-start": "the reviewer failed twice, the last time because it didn't start",
  "no-result": "the reviewer failed twice, the last time because it ended without a result",
  "max-turns": "the reviewer failed twice, the last time because it ran out of turns",
  error: "the reviewer failed twice, the last time because it stopped with an error",
  "no-verdict": "the reviewer failed twice, the last time because it wrote no verdict",
  "bad-verdict": "the reviewer failed twice, the last time because its verdict couldn't be read",
  "too-big": "its thread and the names of its files alone are too long for one review",
  "no-diff": "its diff couldn't be read",
  withheld: "the verdict held a secret value, so it wasn't posted",
};
export function reviewFailure(code) {
  const api = /^api-([1-5]\d\d)$/.exec(code ?? "")?.[1];
  return api ? `the reviewer failed twice, the last time because the API answered with an error (${api})` : Object.hasOwn(REVIEW_FAILURES, code ?? "") ? REVIEW_FAILURES[code] : null;
}
export const reviewFailedMarker = (sha, code, again = 0) => `<!-- octopush-review-failed:${sha}:${code}:${again} -->`;
/**
 * What the reviewer's comment says of `sha`'s failed review, or null: `{ code,
 * again, id, at }`, `again` the later runs that failed too and `at` when the
 * last run did (the comment is edited then). Only a marker that ends the
 * comment counts, as a verdict's.
 */
export function reviewFailedFor(comments, sha, reviewer) {
  const tail = new RegExp(`<!-- octopush-review-failed:${sha}:([a-z0-9-]+):(\\d+) -->$`);
  for (const c of comments) {
    const m = sameLogin(c.user?.login, reviewer) && tail.exec((c.body ?? "").trimEnd());
    if (m && reviewFailure(m[1])) return { code: m[1], again: Number(m[2]), id: c.id, at: Date.parse(c.updated_at ?? c.created_at) };
  }
  return null;
}
/**
 * How long a commit whose review failed with `code` waits for its next run
 * (pure). Each run tries the reviewer twice at most (review.mjs REVIEW_TRIES),
 * so 12 hours is four tries a day at most, however many runs there are. A
 * failure that says nothing of the commit (a sign-in, an API with no room or
 * broken down, a reviewer that didn't start) waits an hour, 48 tries a day at
 * most: less than the two hours between the review's own runs, so the next one
 * takes it.
 */
export const failedReviewWait = (code) => (/^(api-(401|403|429|5\d\d)|no-start)$/.test(code) ? 1 : 12) * 3600e3;

/** How many times the reviewer has sent this PR back (any commit). */
export function reviewRounds(comments, reviewer) {
  return comments.filter((c) => sameLogin(c.user?.login, reviewer) && /<!-- octopush-review:\w+:changes -->/.test(c.body ?? "")).length;
}

/**
 * Pure rule check. Returns a list of reasons the PR may NOT be merged.
 *   - `userVisible`: the reviewer's signed answer (userVisibleFor) — true, false or null
 *     (no answer: the path heuristic decides whether a changeset is required);
 *   - `main`: mainCi's `{ state, sha }`, or `{ state: "error" }` when it couldn't be read;
 *   - `behind`: how many commits of main the head lacks (null: unknown) — while main is red,
 *     only a head that contains it may merge (its green CI then proves the fix);
 *   - `release`: the number of an open release PR, "error" when that couldn't be read, or null;
 *   - `queue`: main has a merge queue (true), none (false), "error" when its rules couldn't be read,
 *     or `{ mode: "incomplete", missing }` when it doesn't require CI's checks (merge-queue.mjs queueMode);
 *   - `canEnqueue`: this run holds the token to put a PR in that queue (OCTOPUSH_QUEUE_TOKEN);
 *   - `queueState`: "error" when the PR's place in that queue couldn't be read;
 *   - `lines`: lineAreas' `{ areas, behind, unread }`.
 * Paused, conflicted and not-yet reasons are transient: they never park the PR.
 */
export function refusals({ pr, files, ci, verdict, ids, betaLive, userVisible = null, main = null, behind = null, release = null, queue = false, canEnqueue = false, queueState = null, lines = { areas: [], behind: [], unread: [] } }) {
  const r = [];
  const labels = labelsOf(pr);
  if (!betaLive) r.push("the beta channel isn't live yet (no .github/workflows/promote.yml on main) — auto-merge would reach every user");
  if (queue === "error") r.push("paused: can't tell whether main has a merge queue — retried next run");
  else if (queue?.mode === "incomplete") r.push(`paused: ${incompleteReason(queue)} — fix the ruleset; retried next run`);
  else if (queue === true && !canEnqueue) r.push("paused: main has a merge queue and this run has no token to put the PR in it (OCTOPUSH_QUEUE_TOKEN) — retried next run");
  if (queueState === "error") r.push("paused: can't read the PR's place in main's merge queue — retried next run");
  if (release === "error") r.push("paused: can't tell whether a release PR is open — retried next run");
  else if (release != null) r.push(`paused: release PR #${release} is open — merges wait until it lands, so the release merges the main it tested`);
  if (main?.state === "error") r.push("paused: can't read main's CI — retried next run");
  else if (main?.state === "red" && behind !== 0) r.push(`paused: main's CI is red at ${String(main.redSha ?? main.sha).slice(0, 7)} — merges wait until it is green (a PR whose head contains main may still merge)`);
  if (pr.state !== "open") r.push("PR is not open");
  if (pr.draft) r.push("PR is a draft");
  if (!labels.includes("agent")) r.push("PR is not labelled `agent`");
  if (labels.includes("needs-owner")) r.push("PR is labelled `needs-owner`");
  if (!sameLogin(pr.user?.login, ids.builder)) r.push(`PR author ${pr.user?.login} is not the builder account`);
  if (pr.head?.repo?.full_name !== pr.base?.repo?.full_name) r.push("PR comes from a fork");
  if (pr.base?.ref !== "main") r.push(`PR targets ${pr.base?.ref}, not main`);
  if (ci !== "success") r.push(`CI is ${ci} on ${pr.head.sha.slice(0, 7)}`);
  if (verdict !== "approve") r.push(verdict === "changes" ? "the review requested changes" : `no approving review on ${pr.head.sha.slice(0, 7)}`);
  const changed = (pr.additions ?? 0) + (pr.deletions ?? 0);
  if (changed > MAX_CHANGED_LINES) r.push(`${changed} changed lines (max ${MAX_CHANGED_LINES})`);
  if (files.length >= GITHUB_FILES_CAP || (Number.isInteger(pr.changed_files) && files.length !== pr.changed_files)) {
    r.push(`file list incomplete (${files.length} of ${pr.changed_files} files) — can't verify paths`);
  }
  const paths = files.flatMap((f) => [f.filename, f.previous_filename].filter(Boolean));
  const blocked = [...new Set(paths.filter((n) => HUMAN_ONLY.some((re) => re.test(n))))];
  if (blocked.length) r.push(`touches human-only paths: ${blocked.join(", ")}`);
  const areas = [...new Set([...pmAreas(paths), ...lines.areas])];
  const held = [areas.length ? `it changes ${areas.join(", ")}` : "", lines.behind.length ? `its branch is behind main, so what it changes in ${lines.behind.join(", ")} can't be told` : ""].filter(Boolean);
  if (held.length) r.push(`the PM reviews this one: ${held.join("; ")}`);
  if (lines.unread.length) r.push(`paused: can't read what changes in ${lines.unread.join(", ")} — retried next run`);
  // The reviewer's answer wins either way; only without one does the path heuristic decide.
  const visible = typeof userVisible === "boolean" ? userVisible : files.some((f) => USER_VISIBLE(f.filename));
  const hasChangeset = files.some((f) => CHANGESET.test(f.filename) && f.status !== "removed");
  if (visible && !hasChangeset) r.push(`user-visible change without a whats-new changeset${userVisible === true ? " (the review says users will notice it)" : ""}`);
  // A fix round, not a park: the builder merges main, resolves the conflicts and the PR is reviewed again (jobs.mjs).
  if (pr.mergeable === false) r.push("PR has merge conflicts — the builder resolves them in a fix round");
  if (pr.mergeable == null) r.push("GitHub hasn't computed mergeability yet");
  return r;
}

/**
 * The reviewer's `user_visible` answer, if it gave a usable one: a boolean and a
 * one-line reason (its first line, capped). Anything else is no answer, which
 * keeps the path heuristic: a malformed field can only make the rule stricter.
 */
export function visibleAnswer(v) {
  if (typeof v?.user_visible !== "boolean" || typeof v.user_visible_reason !== "string") return null;
  const reason = v.user_visible_reason.split("\n")[0].replace(/\s+/g, " ").trim();
  if (reason.length < 3) return null;
  return { userVisible: v.user_visible, userVisibleReason: reason.length > MAX_VISIBLE_REASON ? `${reason.slice(0, MAX_VISIBLE_REASON - 1)}…` : reason };
}

/** Validate a reviewer agent's verdict file. Returns { verdict, body[, userVisible, userVisibleReason] } or { error }. */
export function parseVerdict(text, secrets = [], { dataClass = false } = {}) {
  let v;
  try { v = JSON.parse(text); } catch { return { error: "verdict file is not valid JSON" }; }
  if (!v || !["approve", "changes"].includes(v.verdict)) return { error: 'verdict must be "approve" or "changes"' };
  if (typeof v.body !== "string" || v.body.trim().length < 20 || v.body.length > 20000) return { error: "body must be 20–20000 chars" };
  const s = secrets.map((x) => x.trim()).filter((x) => x.length >= 8);
  const visible = dataClass ? null : visibleAnswer(v);
  if (s.some((x) => v.body.includes(x) || visible?.userVisibleReason.includes(x))) return { error: "the review contains a secret value — not posted", withheld: true };
  // Epiku: the reviewer must also classify the change (DATA_CLASSES); an approval without it can't merge.
  if (dataClass && !DATA_CLASSES.includes(v.data_change)) return { error: `data_change must be one of ${DATA_CLASSES.join(" | ")}` };
  return dataClass ? { verdict: v.verdict, body: v.body, dataClass: v.data_change } : { verdict: v.verdict, body: v.body, ...(visible ?? {}) };
}

/**
 * Main's merge queue, per head commit: each time automerge puts a PR in the
 * queue it says so in a comment ending in `queuedMarker(sha)`. Found again
 * open, approved on that head and out of the queue, the PR left it unmerged
 * (its merge group failed or didn't report in time, a conflict, a removal).
 * After MAX_QUEUE_TRIES such tries it isn't queued again at that commit: it is
 * labelled QUEUE_RED_LABEL and marked `queueRedMarker(sha)`, which sends it to
 * a fix round (jobs.mjs): the builder merges main into the branch, so the PR's
 * own CI runs on what the queue tests, and its failures reach the builder like
 * any red CI. Two tries, because one failure can be a flake or a starved
 * macOS runner, and a second on a newer main is the PR itself; a third would
 * cost another full CI run per attempt and hold up the PRs behind it. Only
 * markers that end a comment of the reviewer account count (postReview's rule):
 * agent text is sanitized and can't carry one.
 *
 * The queued marker is posted before the enqueue, so a try counts even if
 * nothing can be posted after it; an enqueue GitHub refuses is then marked
 * `queueFailedMarker(sha)`, and one GitHub didn't answer (gh.mjs
 * graphqlRefusal) `queuePausedMarker(sha)`: both take that try back, and each
 * kind has its own cap before the PR is parked (queueStreaks). (If that comment fails too, the try still
 * counts: one fix round too early, never an endless loop.)
 * pm-merge.yml marks its own enqueues `pmQueuedMarker(sha)`. A PR in the queue
 * is automerge's to take out only when its last such marker at that head is
 * automerge's own queued marker and no person enqueued it by hand: entries
 * the PM, the owner or anyone else put there are left alone.
 */
export const MAX_QUEUE_TRIES = 2;
/** GitHub refusals in a row at one head before the PR is parked (each costs two comments, every run). */
export const MAX_QUEUE_REFUSALS = 3;
/**
 * Enqueues GitHub didn't answer, in a row at one head (a pause streak), park
 * the PR by either of two rules, both measured from the streak's first pause:
 * - MAX_QUEUE_PAUSES of them, the streak spanning at least MIN_QUEUE_PAUSE_SPAN_MS;
 * - at least MIN_QUEUE_PAUSES_FOR_AGE of them, the first QUEUE_PAUSE_MAX_MS old.
 * An incident passes within that; a failure that doesn't heal (GitHub erroring
 * on this PR, the App's access) would otherwise cost two comments every run, forever.
 */
export const MAX_QUEUE_PAUSES = 6;
/**
 * 4 h: on the 2-hourly cron alone, six pauses already span 10 h, so this never
 * delays that case. It stops agent-CI dispatches, which can run automerge
 * minutes apart on top of the cron, from piling six pauses into one passing
 * incident (a rate limit clears within its hour); a streak still failing 4 h
 * on, six times over, has outlasted that.
 */
export const MIN_QUEUE_PAUSE_SPAN_MS = 4 * 3600e3;
export const QUEUE_PAUSE_MAX_MS = 24 * 3600e3;
/**
 * 3: the age rule needs the failure to have come back twice after the first
 * pause. Tries at one head can stop for days (a release PR open, main red), so
 * with only two pauses the first one's age says nothing: they can be two
 * unrelated incidents, and the next run would most likely have queued the PR.
 */
export const MIN_QUEUE_PAUSES_FOR_AGE = 3;
export const QUEUE_RED_LABEL = "queue-red";
export const queuedMarker = (sha) => `<!-- octopush-queued:${sha} -->`;
export const queueFailedMarker = (sha) => `<!-- octopush-queue-failed:${sha} -->`;
/** The enqueue failed without GitHub refusing it (an HTTP error, a timeout, a rate limit): the try is taken back, and it isn't a refusal either. */
export const queuePausedMarker = (sha) => `<!-- octopush-queue-paused:${sha} -->`;
export const pmQueuedMarker = (sha) => `<!-- octopush-pm-queued:${sha} -->`;
export const queueRedMarker = (sha) => `<!-- octopush-queue-red:${sha} -->`;
const endingWith = (comments, mark, by) => comments.filter((c) => sameLogin(c.user?.login, by) && (c.body ?? "").trimEnd().endsWith(mark)).length;
export const queueTries = (comments, sha, by) => Math.max(0, endingWith(comments, queuedMarker(sha), by) - endingWith(comments, queueFailedMarker(sha), by) - endingWith(comments, queuePausedMarker(sha), by));
export const isQueueRed = (comments, sha, by) => endingWith(comments, queueRedMarker(sha), by) > 0;
/**
 * How many of automerge's tries at `sha` GitHub refused in a row, counting back
 * from the last: a try is its queued marker, a refusal the failed marker right
 * after it. A try with neither a failed nor a paused marker after it went in
 * (or its outcome couldn't be posted), and ends the run of refusals; a paused
 * one (GitHub didn't answer) neither counts nor ends it.
 */
export function queueRefusals(comments, sha, by) {
  return queueStreaks(comments, sha, by).refused;
}
/**
 * Both runs at `sha`, counted back from the last try: `refused` (GitHub's
 * refusals; a pause neither counts nor ends it) and `paused` (enqueues GitHub
 * didn't answer; a refusal ends it), with `pausedSince`, when the first pause of
 * the run was said. A try that went in ends both.
 */
export function queueStreaks(comments, sha, by) {
  let refused = 0, paused = 0, pausedSince = null, open = null;
  for (const c of comments) {
    if (!sameLogin(c.user?.login, by)) continue;
    const body = (c.body ?? "").trimEnd();
    if (body.endsWith(queuedMarker(sha))) { if (open) { refused = 0; paused = 0; pausedSince = null; } open = c; }
    else if (body.endsWith(queueFailedMarker(sha)) && open) { refused++; paused = 0; pausedSince = null; open = null; }
    else if (body.endsWith(queuePausedMarker(sha)) && open) { if (!paused) pausedSince = c.created_at ?? open.created_at ?? null; paused++; open = null; }
  }
  return open ? { refused: 0, paused: 0, pausedSince: null } : { refused, paused, pausedSince };
}
/**
 * Did automerge itself put the PR in the queue at `sha` (its queue entry `entry`)?
 * A person's entry (the owner's or a collaborator's *Merge when ready*) never is;
 * a bot's (the App enqueues for both automerge and pm-merge) is automerge's only
 * when its last queue marker at that head is automerge's own.
 */
export function botQueued(comments, sha, by, entry, owner) {
  if (!entry) return false;
  const who = entry.enqueuer;
  if (who && (who.__typename === "User" || sameLogin(who.login, owner))) return false;
  let last = null;
  for (const c of comments) {
    const login = c.user?.login;
    const body = (c.body ?? "").trimEnd();
    // pm-merge.yml always posts as the workflow's bot, the reviewer account in
    // Actions; it counts from there in a Mac setup too (it can only leave an entry alone).
    if (body.endsWith(pmQueuedMarker(sha)) && (sameLogin(login, by) || sameLogin(login, ACTIONS_BOT))) { last = "pm"; continue; }
    if (!sameLogin(login, by)) continue;
    if (body.endsWith(queuedMarker(sha))) last = "bot";
    else if (body.endsWith(queueFailedMarker(sha)) || body.endsWith(queuePausedMarker(sha))) last = "failed";
  }
  return last === "bot";
}

/** "Not yet" reasons that shouldn't park a PR (paused, conflicts: a fix round). */
const transient = (w) => /^CI is (pending|none)|^no approving review|^GitHub hasn't computed|^the beta channel isn't live|^paused: |^PR has merge conflicts|^could not put it in the merge queue|^left main's merge queue|^in main's merge queue, put there by/.test(w);

export function betaChannelLive(gh) {
  try { return !!gh.get(`repos/${APP_REPO}/contents/.github/workflows/promote.yml?ref=main`)?.sha; } catch { return false; }
}

/**
 * Builder PRs with green CI and no verdict on their head, for the review to
 * take from the front. One whose review failed on that head goes after the
 * others, and only once its wait has passed (failedReviewWait), so that a few
 * the review can't judge never take every place of a run.
 */
export function reviewQueue(gh, ids, repo = APP_REPO, now = Date.now()) {
  const out = [], failed = [];
  for (const p of gh.list(`repos/${repo}/pulls?state=open`)) {
    const l = labelsOf(p);
    if (!l.includes("agent") || l.includes("needs-owner") || l.includes("in-progress") || p.draft) continue;
    if (!sameLogin(p.user?.login, ids.builder) || p.head?.repo?.full_name !== repo || p.base?.ref !== "main") continue;
    if (ciStatus(gh, repo, p.head.sha) !== "success") continue;
    const comments = gh.list(`repos/${repo}/issues/${p.number}/comments`);
    if (verdictFor(comments, p.head.sha, ids.reviewer)) continue;
    const last = reviewFailedFor(comments, p.head.sha, ids.reviewer);
    if (last && now - last.at < failedReviewWait(last.code)) continue;
    // A conflicted app PR goes to the builder first (a fix round merges main): its head will change.
    if (repo === APP_REPO && gh.get(`repos/${repo}/pulls/${p.number}`)?.mergeable === false) continue;
    (last ? failed : out).push(p);
  }
  return [...out, ...failed];
}

/**
 * Post a verdict as the reviewer. `visible` is the app reviewer's
 * `{ userVisible, userVisibleReason }` (visibleAnswer), or null: its reason is
 * shown in the comment and its answer signed next to the verdict.
 */
export function postReview(gh, reviewerGh, ids, n, sha, verdict, body, repo = APP_REPO, dataClass = null, visible = null) {
  if (!["approve", "changes"].includes(verdict)) throw new Error("verdict must be approve|changes");
  if (dataClass != null && !DATA_CLASSES.includes(dataClass)) throw new Error(`data class must be ${DATA_CLASSES.join("|")}`);
  if (visible != null && typeof visible.userVisible !== "boolean") throw new Error("user_visible must be true|false");
  const pr = gh.get(`repos/${repo}/pulls/${n}`);
  if (pr.head.sha !== sha) throw safeError(`head moved: reviewed ${sha.slice(0, 7)}, PR is now at ${pr.head.sha.slice(0, 7)} — review it again`);
  // With separate bot accounts the reviewer must not have opened the PR. In
  // Actions both are github-actions[bot]; independence comes from the agents
  // holding no token (identity.mjs).
  if (!sameLogin(ids.builder, ids.reviewer) && sameLogin(pr.user?.login, ids.reviewer)) throw new Error("the reviewer can't review its own PR");
  assertActingAs(reviewerGh, ids.reviewer, ids);
  const seen = visible ? `**User-visible:** ${visible.userVisible ? "yes" : "no"} — ${sanitize(visible.userVisibleReason).replace(/\s+/g, " ").trim()}\n\n` : "";
  const markers = [visible ? visibleMarker(sha, visible.userVisible) : null, dataClass ? dataMarker(sha, dataClass) : null, marker(sha, verdict)].filter(Boolean).join("\n");
  reviewerGh.send("POST", `repos/${repo}/issues/${n}/comments`, { body: `${sanitize(body).trim()}\n\n${seen}${markers}` });
  if (verdict === "approve" && dataClass === "breaking") {
    // Sound work, but never auto-merged: parked now, so no merge step even looks at it.
    reviewerGh.send("POST", `repos/${repo}/issues/${n}/labels`, { labels: ["needs-owner"] });
    reviewerGh.send("POST", `repos/${repo}/issues/${n}/comments`, { body: `The review approves this but classifies it as a **breaking** data or API change (VISION.md §2). Those are never auto-merged: parked for the owner to read and merge.\n\n<!-- octopush-automerge:${sha}:breaking -->` });
  }
  if (verdict === "changes") {
    const rounds = reviewRounds(gh.list(`repos/${repo}/issues/${n}/comments`), ids.reviewer);
    if (rounds >= MAX_REVIEW_ROUNDS) {
      reviewerGh.send("POST", `repos/${repo}/issues/${n}/labels`, { labels: ["needs-owner"] });
      reviewerGh.send("POST", `repos/${repo}/issues/${n}/comments`, { body: `Sent back ${rounds} times — parking for the owner instead of another nightly round.\n\n<!-- octopush-automerge:${sha}:rounds -->` });
    }
  }
  return pr;
}

/**
 * Say on the PR that the review of `sha` has no verdict and why, in one comment
 * for that commit however many runs fail on it (#2106): a later failure edits
 * it, which notifies nobody and starts the wait of reviewQueue again. Returns
 * "said", "again" or, when there is nothing to say, null.
 */
export function postReviewFailure(gh, reviewerGh, ids, n, sha, code, repo = APP_REPO, now = Date.now()) {
  const why = reviewFailure(code);
  if (!why) throw safeError("unknown review failure code");
  if (gh.get(`repos/${repo}/pulls/${n}`).head.sha !== sha) return null; // another commit: its own review
  const comments = gh.list(`repos/${repo}/issues/${n}/comments`);
  if (verdictFor(comments, sha, ids.reviewer)) return null;
  const last = reviewFailedFor(comments, sha, ids.reviewer);
  const again = last ? last.again + 1 : 0;
  const hours = failedReviewWait(code) / 3600e3;
  const body = [
    `Commit ${sha.slice(0, 7)} has no review: ${why}. The PR waits behind the others: the review takes it again ${hours} hour${hours === 1 ? "" : "s"} after the last failure at the soonest, and says so only here. A new commit starts over; so does deleting this comment.`,
    ...(again ? [`Failed in ${again} later run${again === 1 ? "" : "s"} too, the last on ${new Date(now).toISOString().slice(0, 16).replace("T", " at ")} UTC.`] : []),
    reviewFailedMarker(sha, code, again),
  ].join("\n\n");
  assertActingAs(reviewerGh, ids.reviewer, ids);
  if (last) reviewerGh.send("PATCH", `repos/${repo}/issues/comments/${last.id}`, { body });
  else reviewerGh.send("POST", `repos/${repo}/issues/${n}/comments`, { body });
  return last ? "again" : "said";
}

/** `review-failed`, and a verdict that can't be posted: prints a number, a commit and a code, nothing of the PR. */
function sayReviewFailed(gh, reviewerGh, ids, n, sha, code, repo, name) {
  const said = postReviewFailure(gh, reviewerGh, ids, n, sha, code, repo);
  console.log(`::warning title=review::${name} has no review at ${sha.slice(0, 7)} (${code})${said ? `, ${said === "said" ? "said" : "noted"} on the PR` : ""}`);
}

/** Approved-on-head builder PRs still open (a merge left for a transient reason). */
export function approvedQueue(gh, ids, repo = APP_REPO) {
  const out = [];
  for (const p of gh.list(`repos/${repo}/pulls?state=open`)) {
    const l = labelsOf(p);
    // in-progress: the builder has claimed it for another round — not now.
    if (!l.includes("agent") || l.includes("needs-owner") || l.includes("in-progress") || p.draft) continue;
    if (!sameLogin(p.user?.login, ids.builder) || p.head?.repo?.full_name !== repo) continue;
    if (verdictFor(gh.list(`repos/${repo}/issues/${p.number}/comments`), p.head.sha, ids.reviewer) === "approve") out.push(p);
  }
  return out;
}

const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); // sleeps, doesn't spin

// The open release PR and its pause live in gh.mjs (merge-queue.mjs's PM path checks it too).
export { RELEASE_BRANCH, RELEASE_PR_STALE_MS, openReleasePr } from "./gh.mjs";


/**
 * Merge an approved app PR, after re-checking every rule on its current head.
 * Without a merge queue on main: a direct merge pinned to that head (`actGh`).
 * With one (docs/ROUTINES.md "The merge queue"): the PR goes in the queue at
 * that head with the App's token (`queueGh`; merge-queue.mjs), and the queue
 * merges it once CI passes on it on top of main. A PR automerge queued that now
 * meets a hard refusal is taken out of the queue as it is parked; an entry the
 * PM or a person queued is left alone (botQueued). One that left the queue
 * unmerged MAX_QUEUE_TRIES times goes to a fix round instead of back in, or is
 * parked when its head already contains main; one GitHub refuses to enqueue
 * MAX_QUEUE_REFUSALS times in a row at one head is parked, and so is one it
 * doesn't answer MAX_QUEUE_PAUSES times in a row over MIN_QUEUE_PAUSE_SPAN_MS,
 * or MIN_QUEUE_PAUSES_FOR_AGE times in a row over QUEUE_PAUSE_MAX_MS.
 * Returns { merged }, { queued }, { queueRed[, parked] }, { leftAlone } or { merged: false, why }.
 */
export function tryMerge(gh, actGh, n, ids, { waitMs = 3000, tries = 6, queueGh = null, now = () => Date.now() } = {}) {
  // GitHub computes mergeability lazily (null right after main moves): ask again briefly.
  let pr = gh.get(`repos/${APP_REPO}/pulls/${n}`);
  for (let i = 1; pr.mergeable == null && i < tries; i++) { sleepMs(waitMs); pr = gh.get(`repos/${APP_REPO}/pulls/${n}`); }
  const sha = pr.head.sha;
  const files = gh.list(`repos/${APP_REPO}/pulls/${n}/files`, GITHUB_FILES_CAP);
  const comments = gh.list(`repos/${APP_REPO}/issues/${n}/comments`);
  const ci = ciStatus(gh, APP_REPO, sha);
  const verdict = verdictFor(comments, sha, ids.reviewer);
  // The pauses fail closed: a lookup that fails is "paused", retried next run.
  let main, release, behind = null, queue, state = null, queueState = null;
  try { main = mainCi(gh, APP_REPO); } catch { main = { state: "error" }; }
  try { release = openReleasePr(gh, APP_REPO); } catch { release = "error"; }
  try { const q = queueMode(gh, APP_REPO); queue = q.mode === "on" ? true : q.mode === "off" ? false : q; } catch { queue = "error"; }
  if (queue === true || queue?.mode === "incomplete") { try { state = prState(gh, APP_REPO, n); } catch { queueState = "error"; } }
  const inQueue = !!state?.mergeQueueEntry && state.headRefOid === sha;
  // Someone else's entry (pm-merge's, or a person's by hand): not automerge's to
  // take out, label or comment on, whatever the rules below would say.
  if (inQueue && !botQueued(comments, sha, ids.reviewer, state.mergeQueueEntry, ids.owner)) {
    return { merged: false, leftAlone: true, why: ["in main's merge queue, put there by the PM or a person, not automerge: left alone"] };
  }
  if (main.state === "red") { try { behind = gh.get(`repos/${APP_REPO}/compare/${main.sha}...${sha}`)?.behind_by ?? null; } catch { behind = null; } }
  // Already queued at this head: no token is needed for it.
  const why = refusals({ pr, files, ci, verdict, ids, betaLive: betaChannelLive(gh), userVisible: userVisibleFor(comments, sha, ids.reviewer), main, behind, release, queue, canEnqueue: !!queueGh || inQueue, queueState, lines: lineAreas(gh, files) });
  if (why.length) {
    let dequeued = null;
    if (why.some((w) => !transient(w))) {
      // Parked while waiting in the queue where automerge put it: out of it too,
      // or the queue would still merge it. (Others' entries returned above.)
      if (inQueue) { try { dequeue(actGh, pr.node_id); dequeued = true; } catch { dequeued = false; } }
      const queueLine = dequeued === true ? "Taken out of main's merge queue.\n\n"
        : dequeued === false ? "**Still in main's merge queue:** it couldn't be taken out; use *Remove from queue* on this PR.\n\n" : "";
      actGh.send("POST", `repos/${APP_REPO}/issues/${n}/labels`, { labels: ["needs-owner"] });
      actGh.send("POST", `repos/${APP_REPO}/issues/${n}/comments`, {
        body: `Not auto-merged — needs the owner:\n\n${why.map((w) => `- ${sanitize(w)}`).join("\n")}\n\n${queueLine}<!-- octopush-automerge:${sha}:refused -->`,
      });
    }
    return { merged: false, why, ...(dequeued == null ? {} : { dequeued }) };
  }
  if (queue === true) {
    // The queue tests the PR on top of main and merges that tested commit, so
    // nothing here needs the head to contain main (only the red-main pause above
    // asks for it). enqueue re-reads the PR and pins the mutation to this head.
    if (inQueue) return { merged: false, queued: true, already: true, state: state.mergeQueueEntry.state, why: [] };
    const done = queueTries(comments, sha, ids.reviewer);
    if (done >= MAX_QUEUE_TRIES) {
      if (isQueueRed(comments, sha, ids.reviewer)) return { merged: false, queueRed: true, why: [`left main's merge queue ${done} times at ${sha.slice(0, 7)} without merging: sent to a fix round`] };
      // A fix round merges main into the branch. When the head already contains
      // main there is nothing to merge, and the builder's round would change no
      // files: parked instead, for the PM or the owner to read the merge group's run.
      let behindMain = null;
      try { behindMain = gh.get(`repos/${APP_REPO}/compare/main...${sha}`)?.behind_by; } catch { behindMain = null; }
      if (!Number.isInteger(behindMain)) return { merged: false, why: ["paused: can't tell whether the head contains main (it left the queue unmerged twice) — retried next run"] };
      if (behindMain === 0) {
        actGh.send("POST", `repos/${APP_REPO}/issues/${n}/labels`, { labels: ["needs-owner", QUEUE_RED_LABEL] });
        actGh.send("POST", `repos/${APP_REPO}/issues/${n}/comments`, {
          body: `Not auto-merged — needs the owner:\n\n- left main's merge queue ${done} times at \`${sha.slice(0, 7)}\` without merging, and this head already contains main, so a fix round would have nothing to merge: read its merge groups' failed CI runs (or the queue's reason) and decide.\n\n<!-- octopush-automerge:${sha}:refused -->`,
        });
        return { merged: false, queueRed: true, parked: true, why: [`left main's merge queue ${done} times at ${sha.slice(0, 7)}, and the head already contains main: parked`] };
      }
      actGh.send("POST", `repos/${APP_REPO}/issues/${n}/labels`, { labels: [QUEUE_RED_LABEL] });
      actGh.send("POST", `repos/${APP_REPO}/issues/${n}/comments`, {
        body: `Left main's merge queue ${done} times at \`${sha.slice(0, 7)}\` without merging: its merge group's CI failed or didn't report in time on top of main (or it conflicted, or someone removed it). Not queued again at this commit. Sent to the builder for a fix round: main, ${behindMain} commit(s) ahead of this branch, is merged in, so this PR's own CI runs on what the queue tests.\n\n${queueRedMarker(sha)}`,
      });
      return { merged: false, queueRed: true, why: [`left main's merge queue ${done} times at ${sha.slice(0, 7)} without merging: sent to a fix round`] };
    }
    // The try is recorded before the enqueue, so it counts even if nothing can be posted after it.
    try {
      actGh.send("POST", `repos/${APP_REPO}/issues/${n}/comments`, {
        body: `Putting this in main's merge queue at \`${sha.slice(0, 7)}\` (try ${done + 1} of ${MAX_QUEUE_TRIES}${done ? "; it left the queue unmerged before" : ""}).\n\n${queuedMarker(sha)}`,
      });
    } catch (e) {
      return { merged: false, why: [`paused: couldn't record the try on the PR, so it isn't queued (${ghReason(e)}) — retried next run`] };
    }
    let q;
    try {
      q = enqueue(gh, queueGh, APP_REPO, n, sha);
    } catch (e) {
      q = { queued: false, why: [ghReason(e)] };
    }
    if (!q.queued && !q.refused) {
      // Not GitHub refusing it (an HTTP error, a timeout, a rate limit, a check
      // here): the try is taken back and it isn't a refusal, so an API incident
      // can't park every approved PR. One that doesn't heal still ends:
      // MAX_QUEUE_PAUSES in a row over at least 4 h, or at least
      // MIN_QUEUE_PAUSES_FOR_AGE in a row with the first a day old, park it.
      const reason = sanitize(q.why.join("; ")).replace(/\s+/g, " ").trim();
      const s = queueStreaks(comments, sha, ids.reviewer);
      const paused = s.paused + 1;
      const since = s.pausedSince != null && Number.isFinite(Date.parse(s.pausedSince)) ? Date.parse(s.pausedSince) : now();
      const span = now() - since;
      if ((paused >= MAX_QUEUE_PAUSES && span >= MIN_QUEUE_PAUSE_SPAN_MS) || (paused >= MIN_QUEUE_PAUSES_FOR_AGE && span >= QUEUE_PAUSE_MAX_MS)) {
        const when = new Date(since).toISOString().replace(/\.\d{3}Z$/, "Z");
        const what = `GitHub hasn't accepted the enqueue ${paused} times since ${when} at ${sha.slice(0, 7)} (last: ${q.why.join("; ")})`;
        try {
          actGh.send("POST", `repos/${APP_REPO}/issues/${n}/comments`, {
            body: `Not auto-merged — needs the owner:\n\n- GitHub hasn't accepted the enqueue ${paused} times since ${when} at \`${sha.slice(0, 7)}\`; last: ${reason}. It didn't refuse it either (an error, a timeout or a limit that hasn't cleared): check GitHub's status and the Octopush Cycle App's access to this repo, then remove \`needs-owner\` for one more try.\n\n${queuePausedMarker(sha)}`,
          });
        } catch (e) {
          return { merged: false, parked: false, why: [`${what}: not parked, the comment couldn't be posted (${ghReason(e)}) — retried next run`] };
        }
        try { actGh.send("POST", `repos/${APP_REPO}/issues/${n}/labels`, { labels: ["needs-owner"] }); } catch (e) {
          return { merged: false, parked: false, why: [`${what}: said on the PR, but the needs-owner label couldn't be added (${ghReason(e)}) — the next pause parks it`] };
        }
        return { merged: false, parked: true, why: [`${what}: parked`] };
      }
      const rules = `parked at ${MAX_QUEUE_PAUSES} over at least ${MIN_QUEUE_PAUSE_SPAN_MS / 3600e3} h, or at ${MIN_QUEUE_PAUSES_FOR_AGE} once the first is ${QUEUE_PAUSE_MAX_MS / 3600e3} h old`;
      try { actGh.send("POST", `repos/${APP_REPO}/issues/${n}/comments`, { body: `It didn't go in the queue, and GitHub didn't refuse it (${paused} ${paused === 1 ? "pause" : "pauses"} in a row; ${rules}): ${reason}. Retried next run.\n\n${queuePausedMarker(sha)}` }); } catch { /* counted as a try: MAX_QUEUE_TRIES still bounds it */ }
      return { merged: false, why: [`paused: couldn't put it in the merge queue (${q.why.join("; ")}), and GitHub didn't refuse it — retried next run`] };
    }
    if (!q.queued) {
      // Not in: that try is taken back (best effort; if this fails too, it still counts).
      // GitHub refusing again and again at one head would cost two comments every
      // run without end: after MAX_QUEUE_REFUSALS in a row, parked instead, with
      // one comment that still takes the try back (removing needs-owner buys one more).
      const refused = queueRefusals(comments, sha, ids.reviewer) + 1;
      const reason = sanitize(q.why.join("; ")).replace(/\s+/g, " ").trim();
      if (refused >= MAX_QUEUE_REFUSALS) {
        const what = `GitHub refused to put it in main's merge queue ${refused} times in a row at ${sha.slice(0, 7)} (last: ${q.why.join("; ")})`;
        // The comment first: it takes the try back even if the label fails (then the next refusal parks it).
        try {
          actGh.send("POST", `repos/${APP_REPO}/issues/${n}/comments`, {
            body: `Not auto-merged — needs the owner:\n\n- GitHub refused to put this in main's merge queue ${refused} times in a row at \`${sha.slice(0, 7)}\` (last: ${reason}). Not tried again at this commit: fix what GitHub names, or remove \`needs-owner\` for one more try.\n\n${queueFailedMarker(sha)}`,
          });
        } catch (e) {
          // Without it the try counts as one that went in: MAX_QUEUE_TRIES still bounds it.
          return { merged: false, parked: false, why: [`${what}: not parked, the comment couldn't be posted (${ghReason(e)}) — retried next run`] };
        }
        try { actGh.send("POST", `repos/${APP_REPO}/issues/${n}/labels`, { labels: ["needs-owner"] }); } catch (e) {
          return { merged: false, parked: false, why: [`${what}: said on the PR, but the needs-owner label couldn't be added (${ghReason(e)}) — the next refusal parks it`] };
        }
        return { merged: false, parked: true, why: [`${what}: parked`] };
      }
      try { actGh.send("POST", `repos/${APP_REPO}/issues/${n}/comments`, { body: `It didn't go in the queue (refusal ${refused} of ${MAX_QUEUE_REFUSALS} in a row before it is parked): ${reason}\n\n${queueFailedMarker(sha)}` }); } catch { /* counted: an early fix round at worst */ }
      return { merged: false, why: q.why.map((w) => `could not put it in the merge queue: ${w}`) };
    }
    if (labelsOf(pr).includes(QUEUE_RED_LABEL)) { try { actGh.send("DELETE", `repos/${APP_REPO}/issues/${n}/labels/${QUEUE_RED_LABEL}`); } catch { /* a stale label only */ } }
    return { merged: false, queued: true, state: q.state, already: q.already, why: [] };
  }
  const res = actGh.send("PUT", `repos/${APP_REPO}/pulls/${n}/merge`, { merge_method: "merge", sha });
  return { merged: !!res?.merged, why: res?.merged ? [] : [res?.message ?? "merge failed"] };
}

/**
 * Builder PRs (agent branches of this repo, labelled `agent`, by the builder)
 * in main's merge queue, by number: rechecked each run even when parked, so a
 * hard refusal takes them out. Others' PRs in the queue are left alone.
 */
export function queuedBuilderPrs(gh, ids) {
  const out = [];
  for (const n of queueEntries(gh, APP_REPO)) {
    const p = gh.get(`repos/${APP_REPO}/pulls/${n}`);
    if (labelsOf(p).includes("agent") && sameLogin(p.user?.login, ids.builder) && p.head?.repo?.full_name === APP_REPO && /^agent\//.test(p.head?.ref ?? "")) out.push(n);
  }
  return out;
}

/**
 * Epiku's guarded merge: re-read everything on the PR's current head, refuse
 * on any rule of `epikuRefusals`, else merge that exact commit. One client:
 * in Epiku the App's bot reads, comments and merges. With `dryRun` nothing is
 * written (no label, no comment, no merge): it reports what a real run would do.
 */
export function tryMergeEpiku(gh, n, ids, { waitMs = 3000, tries = 6, dryRun = false } = {}) {
  const repo = EPIKU_REPO;
  let pr = gh.get(`repos/${repo}/pulls/${n}`);
  for (let i = 1; pr.mergeable == null && i < tries; i++) { sleepMs(waitMs); pr = gh.get(`repos/${repo}/pulls/${n}`); }
  const sha = pr.head.sha;
  // Anything that can't be read counts as "no": every lookup below fails closed.
  const or = (fallback, fn) => { try { return fn(); } catch { return fallback; } };
  const botId = or(null, () => gh.get(`users/${encodeURIComponent(ids.reviewer)}`)?.id);
  const files = gh.list(`repos/${repo}/pulls/${n}/files`, GITHUB_FILES_CAP);
  // Verdicts count only from unedited comments of the App's bot account (by id).
  const comments = trustedComments(gh.list(`repos/${repo}/issues/${n}/comments`), botId);
  // The builder's PR body starts with `Closes #<n>` (publish-build.mjs); nothing later in it counts.
  const closes = /^closes #(\d+)\s*(\n|$)/i.exec(pr.body ?? "")?.[1];
  const issue = closes ? or(null, () => gh.get(`repos/${repo}/issues/${closes}`)) : null;
  const branch = EPIKU_BRANCH.test(pr.head?.ref ?? "") ? pr.head.ref : null;
  const provenance = {
    author: Number.isInteger(botId) && pr.user?.id === botId, // the account, not just a login that reads the same
    ready: !!closes && readyByOwner(or([], () => gh.list(`repos/${repo}/issues/${closes}/events`, 500)), ids.owner),
    commits: commitsByBot(or([], () => gh.list(`repos/${repo}/pulls/${n}/commits`, 250)), botId),
    pusher: !!branch && pushedByBot(or([], () => gh.get(`repos/${repo}/activity?ref=${encodeURIComponent(`refs/heads/${branch}`)}&per_page=30`) ?? []), sha, botId),
  };
  const behind = or(null, () => gh.get(`repos/${repo}/compare/main...${sha}`)?.behind_by);
  const why = epikuRefusals({
    pr, files, issue, ids, provenance, behind: Number.isInteger(behind) ? behind : null,
    ci: ciStatus(gh, repo, sha),
    verdict: verdictFor(comments, sha, ids.reviewer),
    dataClass: dataClassFor(comments, sha, ids.reviewer),
  });
  if (why.length) {
    if (!dryRun && why.some((w) => !w.transient)) {
      gh.send("POST", `repos/${repo}/issues/${n}/labels`, { labels: ["needs-owner"] });
      gh.send("POST", `repos/${repo}/issues/${n}/comments`, {
        body: `Not auto-merged — needs the owner:\n\n${why.map((w) => `- ${sanitize(w.text)}`).join("\n")}\n\n<!-- octopush-automerge:${sha}:refused -->`,
      });
    } else if (!dryRun && why.length === 1 && why[0].code === "behind" && Number.isInteger(behind)) {
      // Everything else holds: bring main into the branch. That is a new head — CI runs on it
      // and the review must approve it again before the next run can merge it.
      try {
        gh.send("PUT", `repos/${repo}/pulls/${n}/update-branch`, { expected_head_sha: sha });
        return { merged: false, why, sha, updated: true };
      } catch {
        // Never left waiting silently: if the branch can't be updated, the owner hears about it.
        const stuck = { code: "update-failed", text: "the branch is behind main and could not be updated automatically" };
        gh.send("POST", `repos/${repo}/issues/${n}/labels`, { labels: ["needs-owner"] });
        gh.send("POST", `repos/${repo}/issues/${n}/comments`, { body: `Not auto-merged — needs the owner:\n\n- ${stuck.text}\n\n<!-- octopush-automerge:${sha}:refused -->` });
        return { merged: false, why: [...why, stuck], sha };
      }
    }
    return { merged: false, why, sha };
  }
  if (dryRun) return { merged: false, why: [], sha, wouldMerge: true };
  const res = gh.send("PUT", `repos/${repo}/pulls/${n}/merge`, { merge_method: "merge", sha });
  return { merged: !!res?.merged, why: res?.merged ? [] : [{ code: "merge-failed", text: res?.message ?? "merge failed", transient: true }], sha };
}

async function main() {
  let argv = process.argv.slice(2);
  let repo = APP_REPO;
  if (argv[0] === "--repo") { repo = argv[1]; argv = argv.slice(2); }
  if (![APP_REPO, WEB_REPO, EPIKU_REPO].includes(repo)) throw new Error(`--repo is ${APP_REPO}, ${WEB_REPO} or ${EPIKU_REPO}`);
  markPrivate(repo);
  const [cmd, a, b, c, d] = argv;
  const ids = idsForRepo(requireIdentities(loadIdentities()), repo);
  if (tokenEnvFor(repo)) {
    // The App's repos: its installation token (OCTOPUSH_WEB_TOKEN / OCTOPUSH_EPIKU_TOKEN) reads and posts.
    // Website PRs are reviewed only; Epiku's are also merged, under epikuRefusals.
    const epiku = repo === EPIKU_REPO;
    const tag = epiku ? "epiku" : "web";
    const gh = ghForRepo(repo);
    if (cmd === "queue") {
      // Epiku is private: its queue carries numbers and commits, never a title or URL.
      for (const p of reviewQueue(gh, ids, repo)) console.log(epiku ? `${p.number}\t${p.head.sha}` : `${p.number}\t${p.head.sha}\t${p.title}\t${p.html_url}`);
      return 0;
    }
    if (cmd === "review-json") {
      if (!/^\d+$/.test(a ?? "") || !/^[0-9a-f]{40}$/.test(b ?? "") || !c) throw new Error(`usage: --repo <${tag}> review-json <n> <head-sha> <file>`);
      const v = parseVerdict(readFileSync(c, "utf8"), (process.env.OCTOPUSH_SECRETS ?? "").split("\n"), { dataClass: epiku });
      if (v.error) { console.error(`not posted ${tag}#${a}: ${v.error}`); sayReviewFailed(gh, gh, ids, Number(a), b, v.withheld ? "withheld" : "bad-verdict", repo, `${tag}#${a}`); return 1; }
      postReview(gh, gh, ids, Number(a), b, v.verdict, v.body, repo, v.dataClass ?? null);
      console.log(`posted ${v.verdict} on ${tag}#${a} at ${b.slice(0, 7)}`);
      return 0;
    }
    if (cmd === "review-failed") {
      if (!/^\d+$/.test(a ?? "") || !/^[0-9a-f]{40}$/.test(b ?? "") || !c) throw new Error(`usage: --repo <${tag}> review-failed <n> <head-sha> <code-file>`);
      sayReviewFailed(gh, gh, ids, Number(a), b, readFileSync(c, "utf8").trim(), repo, `${tag}#${a}`);
      return 0;
    }
    if (epiku && cmd === "approved") {
      for (const p of approvedQueue(gh, ids, repo)) console.log(String(p.number));
      return 0;
    }
    if (epiku && cmd === "merge") {
      if (!/^\d+$/.test(a ?? "") || (b !== undefined && b !== "--dry-run")) throw new Error("usage: --repo <epiku> merge <pr-number> [--dry-run]");
      assertActingAs(gh, ids.reviewer, ids);
      const dryRun = b === "--dry-run";
      const r = tryMergeEpiku(gh, Number(a), ids, { dryRun });
      const at = String(r.sha).slice(0, 7);
      if (r.merged) { console.log(`merged epiku#${a} at ${at}`); return 0; }
      if (r.wouldMerge) { console.log(`dry run: epiku#${a} at ${at} would be merged`); return 0; }
      // Reason codes only: the reasons themselves name files of a private repo and are on the PR.
      console.log(`${dryRun ? "dry run: " : ""}not merged epiku#${a} at ${at}: ${r.why.map((w) => w.code).join(", ")}${r.updated ? " (branch updated from main; CI and the review run again)" : ""}`);
      return 1;
    }
    console.error(epiku
      ? `usage: automerge.mjs --repo ${EPIKU_REPO} queue | review-json <n> <sha> <file> | review-failed <n> <sha> <code-file> | approved | merge <n> [--dry-run]`
      : `usage: automerge.mjs --repo ${WEB_REPO} queue | review-json <n> <sha> <file> | review-failed <n> <sha> <code-file> (website PRs never auto-merge)`);
    return 64;
  }
  const gh = makeGh(); // the builder's default login — used for reads
  const reviewerGh = () => makeGh(ghRunAs(reviewerToken()));
  if (cmd === "approved") {
    for (const p of approvedQueue(gh, ids)) console.log(String(p.number)); // numbers only: titles never reach the log
    return 0;
  }
  if (cmd === "queued") {
    for (const num of queuedBuilderPrs(gh, ids)) console.log(String(num));
    return 0;
  }
  if (cmd === "check" || cmd === "queue") {
    const q = reviewQueue(gh, ids);
    if (cmd === "queue") { for (const p of q) console.log(`${p.number}\t${p.head.sha}\t${p.title}\t${p.html_url}`); return 0; }
    if (!q.length) { console.log("no agent PRs awaiting review"); return 1; }
    console.log(`${q.length} agent PR(s) awaiting review: ${q.map((p) => `#${p.number}`).join(" ")}`);
    return 0;
  }
  if (cmd === "review") {
    if (!/^\d+$/.test(a ?? "") || !/^[0-9a-f]{40}$/.test(b ?? "") || !d) throw new Error("usage: review <n> <head-sha> approve|changes <body-file>");
    postReview(gh, reviewerGh(), ids, Number(a), b, c, readFileSync(d, "utf8"));
    console.log(`posted ${c} on #${a} at ${b.slice(0, 7)}`);
    return 0;
  }
  if (cmd === "review-json") {
    if (!/^\d+$/.test(a ?? "") || !/^[0-9a-f]{40}$/.test(b ?? "") || !c) throw new Error("usage: review-json <n> <head-sha> <file>");
    const v = parseVerdict(readFileSync(c, "utf8"), (process.env.OCTOPUSH_SECRETS ?? "").split("\n"));
    if (v.error) { console.error(`not posted #${a}: ${v.error}`); sayReviewFailed(gh, reviewerGh(), ids, Number(a), b, v.withheld ? "withheld" : "bad-verdict", APP_REPO, `#${a}`); return 1; }
    const visible = typeof v.userVisible === "boolean" ? { userVisible: v.userVisible, userVisibleReason: v.userVisibleReason } : null;
    postReview(gh, reviewerGh(), ids, Number(a), b, v.verdict, v.body, APP_REPO, null, visible);
    console.log(`posted ${v.verdict} on #${a} at ${b.slice(0, 7)}`);
    return 0;
  }
  if (cmd === "review-failed") {
    if (!/^\d+$/.test(a ?? "") || !/^[0-9a-f]{40}$/.test(b ?? "") || !c) throw new Error("usage: review-failed <n> <head-sha> <code-file>");
    sayReviewFailed(gh, reviewerGh(), ids, Number(a), b, readFileSync(c, "utf8").trim(), APP_REPO, `#${a}`);
    return 0;
  }
  if (cmd === "merge") {
    if (!/^\d+$/.test(a ?? "")) throw new Error("usage: merge <pr-number>");
    // Main's merge queue is entered only with the App's token: a GITHUB_TOKEN enqueue starts no merge_group run.
    const queueToken = process.env.OCTOPUSH_QUEUE_TOKEN;
    const r = tryMerge(gh, reviewerGh(), Number(a), ids, { queueGh: queueToken ? makeGh(ghRunAs(queueToken)) : null });
    if (r.merged) { console.log(`merged #${a}`); return 0; }
    if (r.queued) { console.log(`queued #${a} in main's merge queue (${r.already ? "already there, " : ""}${r.state})`); return 0; }
    if (r.queueRed) { console.log(`not queued #${a}: ${r.why[0]}`); return 1; }
    if (r.leftAlone) { console.log(`left #${a} alone: ${r.why[0]}`); return 0; }
    console.log(`not merged #${a}:\n${r.why.map((w) => `  - ${w}`).join("\n")}`);
    return 1;
  }
  console.error("usage: automerge.mjs check | queue | approved | queued | review <n> <sha> approve|changes <file> | review-json <n> <sha> <file> | review-failed <n> <sha> <code-file> | merge <n>");
  return 64;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then((code) => process.exit(code), (e) => { reportFatal("automerge", e); process.exit(2); });
}
