// node --test scripts/routines/owned.test.mjs
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { makeGh } from "./gh.mjs";
import { MARKETING_FILES } from "./social.mjs";
import {
  xLength, blueskyLength, linkedinLength, linkOk, textProblems, checkPost, preparePosts, ownedBody, seenFingerprints,
  DRAFT_INPUT, makeBuffer, bufferChannels, saveDrafts, alreadyFiled, post, linkBudget, SEED_FILE, CAPS, TITLE, sourceOk, forBuffer, ownedAllowed,
  BUFFER_UPLOADS, assetsQuery, uploadMedia, makeMediaOf, mediaContext,
} from "./owned.mjs";
import {
  parseMedia, recordable, catalogProblems, loadCatalog, resolveMedia, clipJobs, postsOf, releaseChanges, mp4Args, allClips,
} from "./owned-media.mjs";

// Every folder a test makes goes in this one, removed when the suite ends.
const SUITE_TMP = mkdtempSync(join(tmpdir(), "owned-tests-"));
process.env.TMPDIR = SUITE_TMP;
after(() => { try { rmSync(SUITE_TMP, { recursive: true, force: true }); } catch { /* one a test closed */ } });

delete process.env.GITHUB_ACTIONS;
const BOT = "octopush-cycle[bot]";
const webIds = { owner: "johnatan", builder: BOT, reviewer: BOT };
const NOW = new Date(2026, 11, 14, 7).getTime();
const DAYMS = 864e5;
const SRC = "https://octopush.sh/docs/free-vs-pro/";

const p = (over = {}) => ({
  id: "P1",
  pillar: "gate",
  x: "Agents run the pipeline. You hold the gate.",
  bluesky: "Agents run the pipeline. You hold the gate.",
  claims: [{ claim: "A Direct run stops at every checkpoint you set", source: "https://octopush.sh/" }],
  flags: [],
  ...over,
});
const errs = (o) => checkPost(o).errors ?? [];
const batch = (...posts) => JSON.stringify({ posts });
const capture = () => { const out = []; return { out, log: (s) => out.push(String(s)), err: (s) => out.push(String(s)) }; };

function fakeGh(routes, { failWrites = false } = {}) {
  const writes = [];
  const run = (args, input) => {
    if (args[0] === "-X") {
      if (failWrites) throw new Error("HTTP 502");
      const [, method, path] = args;
      writes.push({ method, path, body: JSON.parse(input ?? "{}") });
      return JSON.stringify({ number: 900 + writes.length, html_url: `https://gh/${path}/${900 + writes.length}` });
    }
    const path = args[0].replace(/[?&]per_page=100&page=\d+$/, "");
    for (const [re, val] of routes) if (re.test(path)) return JSON.stringify(typeof val === "function" ? val(path) : val);
    throw new Error("HTTP 404");
  };
  return { gh: makeGh(run), writes };
}
const b64 = (s) => ({ content: Buffer.from(s).toString("base64") });
const webRoutes = (issues = [], { owned = true } = {}) => [
  ...MARKETING_FILES.map((f) => [new RegExp(`contents/${f.replace(/[./]/g, "\\$&")}\\?ref=main$`), b64(`rules from ${f}${owned && f.endsWith("README.md") ? "\n\n## Owned accounts\n\nApproval is Add to Queue in Buffer." : ""}`)]),
  [/contents\/src\/content\/docs\/docs\/free-vs-pro\.md\?ref=main$/, b64("Free is $0")],
  [/issues\?state=all&labels=social/, issues],
  [/\/comments$/, []],
];

/** A fake Buffer: records every request, answers the two queries and the draft mutation. */
function fakeBuffer({ channels = [{ id: "c-x", service: "twitter" }, { id: "c-bs", service: "bluesky" }], orgs = [{ id: "o1" }], refuse = new Set(), refuseAssets = new Set(), status = [], upload = "ready", assets = [], uploadStatus = 201 } = {}) {
  const calls = [];
  const uploads = [];
  const signals = [];
  const fetchImpl = async (url, init) => {
    signals.push(init.signal instanceof AbortSignal);
    if (url === BUFFER_UPLOADS) {
      uploads.push({ headers: init.headers, size: init.body.length });
      return { ok: uploadStatus < 300, status: uploadStatus, headers: new Map(), json: async () => ({ id: `asset${uploads.length}`, status: Array.isArray(upload) ? upload.shift() : upload }) };
    }
    const body = JSON.parse(init.body);
    calls.push({ url, auth: init.headers.Authorization, ...body });
    const st = status.shift();
    if (st) return { ok: false, status: st, headers: new Map([["retry-after", "1"]]), json: async () => ({}) };
    let data;
    if (/query Orgs/.test(body.query)) data = { account: { organizations: orgs } };
    else if (/query Channels/.test(body.query)) data = { channels };
    else if (/query Assets/.test(body.query)) data = { assets: { edges: [{ node: { id: "asset1", status: assets.shift() ?? "processing", type: "video" } }] } };
    else data = { createPost: refuse.has(body.variables.input.channelId) || (body.variables.input.assets && refuseAssets.has(body.variables.input.channelId)) ? { __typename: "MutationError", message: "no" } : { __typename: "PostActionSuccess", post: { id: `post-${calls.length}` } } };
    return { ok: true, status: 200, headers: new Map(), json: async () => ({ data }) };
  };
  return { call: makeBuffer("buf-key-0123456789", { fetchImpl, sleep: async () => {} }), calls, uploads, signals };
}

// ---------------------------------------------------------------- lengths
test("lengths: X counts a link as 23, LinkedIn as 24, Bluesky counts it whole", () => {
  const url = "https://octopush.sh/blog/seatbelt-sandbox-for-coding-agents/";
  assert.equal(xLength(`hi ${url}`), 3 + 23);
  assert.equal(blueskyLength(`hi ${url}`), 3 + url.length, "Bluesky counts the whole link");
  assert.equal(linkedinLength(`hi ${url}`), 3 + 24);
  assert.equal(xLength("a".repeat(280)), 280);
  assert.equal(xLength("漢"), 2, "CJK counts 2 on X");
  assert.equal(blueskyLength("é"), 1);
});

// ---------------------------------------------------------------- links
test("links: only octopush.sh pages, and /download?src= names the text's own channel", () => {
  assert.ok(linkOk("https://octopush.sh/", "x"));
  assert.ok(linkOk("https://octopush.sh/blog/unpriced-is-not-free/", "bluesky"));
  assert.ok(linkOk("https://octopush.sh/download?src=x", "x"));
  for (const bad of [
    "http://octopush.sh/", "https://octopush.sh/download?src=bluesky", "https://octopush.sh/download", "https://octopush.sh/blog/a/?utm_source=x",
    "https://evil.sh/", "https://octopush.sh.evil.sh/", "https://octopush.sh@evil.sh/", "https://octopush.sh/pricing", "https://octopush.sh/blog/a/#x",
  ]) assert.ok(!linkOk(bad, "x"), bad);
});

// ---------------------------------------------------------------- one post
test("a good post passes; its fingerprint is of the X text", () => {
  const r = checkPost(p());
  assert.equal(r.errors, undefined);
  assert.equal(r.post.link, false);
  assert.equal(r.post.fp.length, 8);
});

test("the text rules: length, hype, emoji, mentions, hashtags, HTML, other products", () => {
  assert.ok(errs(p({ x: "ab".repeat(141) })).some((e) => /x: 282 characters/.test(e)));
  assert.ok(errs(p({ x: "A revolutionary IDE." })).some((e) => /hype/.test(e)));
  assert.ok(errs(p({ x: "Ship it \u{1F680}" })).some((e) => /emoji/.test(e)));
  assert.ok(errs(p({ x: "Thanks @someone for the idea." })).some((e) => /@mention/.test(e)));
  assert.ok(errs(p({ x: "One #a #b #c" })).some((e) => /hashtags/.test(e)));
  assert.ok(errs(p({ x: "A <b>bold</b> claim." })).some((e) => /HTML/.test(e)));
  assert.ok(errs(p({ x: "Better than Cursor for this." })).some((e) => /another product/.test(e)));
  assert.ok(errs(p({ x: "Read https://example.com/x" })).some((e) => /link/.test(e)));
  assert.deepEqual(errs(p({ x: "Write to dev@octopush.sh any time." })).filter((e) => /@mention|bare domain/.test(e)), [], "an email address is not a mention");
  assert.ok(errs(p({ x: "Try bit.ly/abc today." })).some((e) => /bare domain/.test(e)));
  assert.ok(errs(p({ x: "See evil.com for more." })).some((e) => /bare domain/.test(e)));
  assert.ok(errs(p({ x: "Get it at octopush.sh today." })).some((e) => /bare domain/.test(e)));
  assert.deepEqual(errs(p({ x: "Works with Node.js and package.json." })).filter((e) => /bare domain/.test(e)), []);
  assert.ok(errs(p({ x: "Thanks ＠someone." })).some((e) => /look-alike/.test(e)), "fullwidth @");
  assert.ok(errs(p({ x: "Better than Cur\u200Bsor." })).some((e) => /invisible/.test(e)));
});

test("X and Bluesky are required, LinkedIn optional; unknown fields and pillars are refused", () => {
  assert.ok(errs(p({ bluesky: undefined })).includes("bluesky: missing or empty"));
  assert.ok(errs(p({ x: "" })).includes("x: missing or empty"));
  assert.equal(checkPost(p({ linkedin: "A longer version for the page." })).post.texts.linkedin, "A longer version for the page.");
  assert.ok(errs({ ...p(), extra: 1 }).includes("an unknown field"));
  assert.ok(errs(p({ pillar: "hype" })).some((e) => /pillar/.test(e)));
  assert.ok(errs(p({ id: "X1" })).some((e) => /id/.test(e)));
});

test("talk of plans or prices needs the plan-boundary flag", () => {
  assert.ok(errs(p({ x: "Pro is worth it." })).some((e) => /plan-boundary/.test(e)));
  assert.ok(errs(p({ bluesky: "Octopush Free includes 25 Direct runs a month." })).some((e) => /plan-boundary/.test(e)));
  assert.deepEqual(errs(p({ x: "Pro unlocks unlimited Direct runs.", flags: ["plan-boundary"] })), []);
  assert.ok(errs(p({ flags: ["approved"] })).some((e) => /flags/.test(e)));
  for (const t of ["Parallel Direct runs in the background.", "Security is never paywalled.", "Your keys stay on your Mac.", "Zero telemetry.", "Only €20."])
    assert.ok(errs(p({ x: t, bluesky: t })).some((e) => /plan-boundary/.test(e)), t);
  assert.deepEqual(errs(p({ x: "Plan on one model, build on another.", bluesky: "Plan on one model." })), [], "the verb plan is not a plan");
});

test("every claim needs a source on the app repo or octopush.sh", () => {
  assert.ok(errs(p({ claims: [] })).some((e) => /claims/.test(e)));
  assert.ok(errs(p({ claims: [{ claim: "x", source: "https://news.ycombinator.com/" }] })).some((e) => /claims #1/.test(e)));
  assert.ok(errs(p({ claims: [{ claim: "x", source: "https://github.com/someone/octopush" }] })).some((e) => /claims #1/.test(e)));
  assert.deepEqual(errs(p({ claims: [{ claim: "x", source: "https://github.com/octopush-sh/octopush/releases/tag/v0.4.174" }] })), []);
  assert.ok(sourceOk("https://github.com/octopush-sh/octopush/blob/v0.4.174/docs/FEATURES.md"));
  assert.ok(sourceOk("https://octopush.sh/docs/free-vs-pro/"));
  for (const bad of [
    "https://github.com/octopush-sh/octopush/issues/1", "https://github.com/octopush-sh/octopush/pull/2", "https://github.com/octopush-sh/octopush/blob/main/README.md",
    "https://octopush.sh/x) [evil](https://evil.sh", "https://octopush.sh/a b", "https://octopush.sh/?q=1", "https://github.com/octopush-sh/octopush/blob/v1.0.0/../x",
  ]) assert.ok(!sourceOk(bad), bad);
});

// ---------------------------------------------------------------- a batch
test("a batch: bad posts, repeats and posts over the link budget are left out", () => {
  const link = (id, x) => p({ id, x: `${x} https://octopush.sh/`, bluesky: `${x} https://octopush.sh/` });
  const raw = batch(p(), p({ id: "P2" }), link("P3", "One."), link("P4", "Two."), p({ id: "P5", x: "A revolutionary IDE." }));
  const r = preparePosts(raw);
  assert.equal(linkBudget(3), 1, "the budget counts the 3 kept posts, not the 5 written");
  assert.deepEqual(r.posts.map((q) => q.id), ["P1", "P3"]);
  assert.deepEqual(r.rejected.map((q) => q.label), ["P2", "P5", "P4"]);
  assert.match(r.rejected[0].reasons[0], /same X text/);
  assert.match(r.rejected[2].reasons[0], /link budget/);
  const bsLink = p({ id: "P2", x: "No link on X.", bluesky: "But one here https://octopush.sh/" });
  const r2 = preparePosts(batch(link("P1", "One."), bsLink, p({ id: "P3", x: "Third." })));
  assert.deepEqual(r2.posts.map((q) => q.id), ["P1", "P3"], "a link on Bluesky counts too");
  const seen = new Set([checkPost(p()).post.fp]);
  assert.deepEqual(preparePosts(batch(p()), { seen }).errors, ["no usable post"], "a post drafted in an earlier week is not drafted again");
  assert.deepEqual(preparePosts("{oops").errors, ["social-owned.json is not valid JSON"]);
  assert.deepEqual(preparePosts(batch(...Array.from({ length: CAPS.posts + 1 }, (_, i) => p({ id: `P${i + 1}`, x: `Post ${i}` })))).errors, [`more than ${CAPS.posts} posts`]);
  assert.deepEqual(preparePosts(batch(p({ x: "sk-secret-0123456789" })), { secrets: ["sk-secret-0123456789"] }).errors.length, 1);
});

test("the checked-in seed batch passes the validator whole", () => {
  const raw = readFileSync(SEED_FILE, "utf8");
  const r = preparePosts(raw);
  assert.equal(r.errors, undefined, JSON.stringify(r.errors));
  assert.deepEqual(r.rejected, [], JSON.stringify(r.rejected));
  assert.equal(r.posts.length, JSON.parse(raw).posts.length);
  assert.equal(forBuffer(r.posts, { seed: true }).length, r.posts.length, "the reviewed seed goes to Buffer whole");
  assert.ok(forBuffer(r.posts).length < r.posts.length, "an agent's plan-boundary post would not");
});

// ---------------------------------------------------------------- the issue
test("the issue quotes each text, and its fingerprints are read back next week", () => {
  const { posts } = preparePosts(batch(p(), p({ id: "P2", x: "Second post.", bluesky: "Second post." })));
  const body = ownedBody({ posts, buffer: { ok: true, created: 4, failed: 0, skipped: [] }, title: TITLE.weekly("2026-12-14") });
  assert.match(body, /Buffer: 4 draft\(s\) saved\./);
  assert.match(body, /Add to Queue/);
  const issues = [{ title: "Owned posts 2026-12-14", user: { login: BOT }, body }];
  const fps = seenFingerprints(issues, NOW + 7 * DAYMS, webIds);
  assert.deepEqual([...fps].sort(), posts.map((q) => q.fp).sort());
  assert.equal(seenFingerprints([{ ...issues[0], user: { login: "stranger" } }], NOW, webIds).size, 0, "only the bot's issues count");
  const later = preparePosts(batch(p({ id: "P1", x: "From a manual run.", bluesky: "From a manual run." }))).posts;
  const comment = ownedBody({ posts: later, buffer: { ok: true, created: 0, failed: 0, skipped: [] }, title: "x" });
  const withComments = [{ ...issues[0], comments: 2 }];
  const fps2 = seenFingerprints(withComments, NOW, webIds, () => [{ user: { login: BOT }, body: comment }, { user: { login: "stranger" }, body: ownedBody({ posts: preparePosts(batch(p({ x: "Stranger.", bluesky: "Stranger." }))).posts, buffer: { ok: true, created: 0, failed: 0, skipped: [] }, title: "y" }) }]);
  assert.ok(fps2.has(later[0].fp), "the bot's comment counts");
  assert.equal(fps2.size, 3, "a stranger's comment doesn't");
});

test("alreadyFiled: this week's issue, or this release's", () => {
  const week = { title: "Owned posts 2026-12-10", user: { login: BOT } };
  const old = { title: "Owned posts 2026-12-01", user: { login: BOT } };
  const rel = { title: "Owned posts 2026-12-12 · v0.4.174", user: { login: BOT } };
  assert.equal(alreadyFiled([old, rel], { kind: "weekly", now: NOW, webIds }), null, "a release issue isn't this week's");
  assert.equal(alreadyFiled([week], { kind: "weekly", now: NOW, webIds }), week);
  assert.equal(alreadyFiled([{ ...week, user: { login: "stranger" } }], { kind: "weekly", now: NOW, webIds }), null);
  assert.equal(alreadyFiled([rel], { kind: "release", now: NOW, tag: "v0.4.174", webIds }), rel);
  assert.equal(alreadyFiled([rel], { kind: "release", now: NOW, tag: "v0.4.175", webIds }), null);
});

// ---------------------------------------------------------------- Buffer: drafts only
test("Buffer: every post input is a draft, and no other query can be sent", async () => {
  assert.deepEqual(DRAFT_INPUT, { schedulingType: "automatic", mode: "addToQueue", saveToDraft: true });
  assert.ok(Object.isFrozen(DRAFT_INPUT));
  const { call } = fakeBuffer();
  await assert.rejects(call("mutation { deletePost(input: {id: \"1\"}) { __typename } }"), /refusing/);
});

test("Buffer: one draft per post per connected channel; LinkedIn only when its channel is pinned", async () => {
  const { call, calls } = fakeBuffer({ channels: [{ id: "c-x", service: "twitter" }, { id: "c-bs", service: "bluesky" }, { id: "c-li", service: "linkedin" }] });
  const { posts } = preparePosts(batch(p(), p({ id: "P2", x: "Second.", bluesky: "Second.", linkedin: "Second, longer." })));
  const c = capture();
  const r = await saveDrafts(call, posts, c);
  assert.deepEqual(r, { ok: true, created: 4, failed: 0, skipped: ["linkedin"], withMedia: 0, mediaMissing: [] });
  const creates = calls.filter((q) => /createPost/.test(q.query));
  assert.equal(creates.length, 4);
  for (const q of creates) {
    assert.equal(q.variables.input.saveToDraft, true);
    assert.deepEqual(Object.keys(q.variables.input).sort(), ["channelId", "mode", "saveToDraft", "schedulingType", "text"]);
  }
  assert.equal(calls[0].url, "https://api.buffer.com");
  assert.equal(calls[0].auth, "Bearer buf-key-0123456789");
  assert.ok(!c.out.join("\n").includes("Second"), "no post text in the public log");
  const pinned = fakeBuffer({ channels: [{ id: "c-x", service: "twitter" }, { id: "c-bs", service: "bluesky" }, { id: "c-li", service: "linkedin" }] });
  assert.equal((await saveDrafts(pinned.call, posts, { pinned: { linkedin: "c-li" }, ...capture() })).created, 5);
  const wrong = fakeBuffer();
  const out = await bufferChannels(wrong.call, null, { x: "not-there" });
  assert.deepEqual([out.ids, out.missing], [{ bluesky: "c-bs" }, ["x"]]);
});

test("Buffer: a refused draft is counted, a 429 is retried once, two channels of one kind are skipped", async () => {
  const { posts } = preparePosts(batch(p()));
  const a = fakeBuffer({ refuse: new Set(["c-bs"]) });
  assert.deepEqual(await saveDrafts(a.call, posts, capture()), { ok: true, created: 1, failed: 1, skipped: [], withMedia: 0, mediaMissing: [] });
  const b = fakeBuffer({ status: [429] });
  assert.equal((await saveDrafts(b.call, posts, capture())).created, 2);
  const c = fakeBuffer({ channels: [{ id: "x1", service: "twitter" }, { id: "x2", service: "twitter" }, { id: "b", service: "bluesky" }] });
  assert.deepEqual((await bufferChannels(c.call)).ambiguous, ["x"]);
  const d = fakeBuffer({ orgs: [{ id: "o1" }, { id: "o2" }] });
  await assert.rejects(bufferChannels(d.call), /BUFFER_ORGANIZATION_ID/);
  const e = fakeBuffer({ orgs: [{ id: "o1" }, { id: "o2" }] });
  await bufferChannels(e.call, "o2");
  assert.equal(e.calls[0].variables.input.organizationId, "o2", "a set organization skips the lookup");
});

// ---------------------------------------------------------------- post
test("post: files the issue as the bot, saves drafts, never logs the texts or the key", async () => {
  const { gh, writes } = fakeGh(webRoutes());
  const { call } = fakeBuffer();
  const c = capture();
  const rc = await post(batch(p()), { web: gh, now: NOW, webIds, env: {}, buffer: call, ...c });
  assert.equal(rc, 0);
  assert.equal(writes.length, 2, "the issue, then the Buffer result as a comment");
  assert.equal(writes[0].body.title, "Owned posts 2026-12-14");
  assert.match(writes[0].body.body, /saving the drafts now/);
  assert.match(writes[1].path, /issues\/901\/comments$/);
  assert.match(writes[1].body.body, /Buffer: 2 draft\(s\) saved/);
  assert.ok(!c.out.join("\n").includes("hold the gate"));
});

test("post: without a Buffer key the posts are filed only; a key in the agent's file stops everything", async () => {
  const f1 = fakeGh(webRoutes());
  const c = capture();
  assert.equal(await post(batch(p()), { web: f1.gh, now: NOW, webIds, env: {}, ...c }), 0);
  assert.match(f1.writes[0].body.body, /Buffer: not reached \(no BUFFER_API_KEY secret\)/);
  const f2 = fakeGh(webRoutes());
  const key = "buf-key-0123456789";
  assert.equal(await post(batch(p({ x: `Key ${key}` })), { web: f2.gh, now: NOW, webIds, env: { BUFFER_API_KEY: key }, ...capture() }), 2);
  assert.equal(f2.writes.length, 0);
});

test("post: a second run in the same week comments on that week's issue", async () => {
  const existing = { number: 77, title: "Owned posts 2026-12-14", user: { login: BOT }, body: "" };
  const { gh, writes } = fakeGh(webRoutes([existing]));
  assert.equal(await post(batch(p()), { web: gh, now: NOW, webIds, env: {}, ...capture() }), 0);
  assert.match(writes[0].path, /issues\/77\/comments$/);
});

test("post: nothing is filed or drafted until the rulebook has an Owned accounts section", async () => {
  const { gh, writes } = fakeGh(webRoutes([], { owned: false }));
  const { call, calls } = fakeBuffer();
  assert.equal(await post(batch(p()), { web: gh, now: NOW, webIds, env: {}, buffer: call, ...capture() }), 0);
  assert.equal(writes.length, 0);
  assert.equal(calls.length, 0);
  assert.equal(ownedAllowed({ missing: [], files: { "marketing/README.md": "## Owned accounts" } }), true);
});

test("post: flagged posts stay in the issue; a failed issue leaves no drafts; a Buffer failure fails the run", async () => {
  const f1 = fakeGh(webRoutes());
  const b1 = fakeBuffer();
  const flagged = p({ id: "P2", x: "Pro unlocks unlimited Direct runs.", bluesky: "Pro unlocks unlimited Direct runs.", flags: ["plan-boundary"] });
  assert.equal(await post(batch(p(), flagged), { web: f1.gh, now: NOW, webIds, env: {}, buffer: b1.call, ...capture() }), 0);
  assert.equal(b1.calls.filter((q) => /createPost/.test(q.query)).length, 2, "only P1, on two channels");
  assert.match(f1.writes[0].body.body, /Not sent to Buffer: it carries a flag/);
  const f2 = fakeGh(webRoutes(), { failWrites: true });
  const b2 = fakeBuffer();
  await assert.rejects(post(batch(p()), { web: f2.gh, now: NOW, webIds, env: {}, buffer: b2.call, ...capture() }));
  assert.equal(b2.calls.length, 0, "the issue was not filed, so no draft was made");
  const f3 = fakeGh(webRoutes());
  const b3 = fakeBuffer({ refuse: new Set(["c-x", "c-bs"]) });
  assert.equal(await post(batch(p()), { web: f3.gh, now: NOW, webIds, env: {}, buffer: b3.call, ...capture() }), 2);
  assert.match(f3.writes[1].body.body, /2 failed/);
});

// ---------------------------------------------------------------- media

test("media: the field takes a clip, a release change, a shot, blog or none; absent means none", () => {
  assert.deepEqual(parseMedia("clip:four-panes"), { kind: "clip", key: "four-panes" });
  assert.deepEqual(parseMedia("change:open-what-a-workspace-serves"), { kind: "change", key: "open-what-a-workspace-serves" });
  assert.deepEqual(parseMedia("blog"), { kind: "blog", key: null });
  assert.deepEqual(parseMedia(undefined), { kind: "none", key: null });
  for (const bad of ["clip:", "clip:Four", "clip:../x", "video:x", "https://evil.example/x.mp4", 3, "shot:a/b"]) assert.equal(parseMedia(bad), null, String(bad));
  assert.ok(errs(p({ media: "clip:../../etc" })).some((e) => /^media:/.test(e)));
  assert.deepEqual(checkPost(p({ media: "shot:review" })).post.media, { kind: "shot", key: "review" });
});

test("media: every catalog clip is a released changeset with app steps, every shot a file under 10 MB", () => {
  const catalog = loadCatalog();
  assert.deepEqual(catalogProblems(catalog), []);
  assert.ok(Object.keys(catalog.clips).length >= 10);
  assert.equal(recordable("---\ntitle: t\narea: app\nsteps:\n  - target: a\n    caption: c\n---\nbody"), true);
  assert.equal(recordable("---\ntitle: t\narea: web\nsteps:\n  - target: a\n---\nbody"), false);
  assert.equal(recordable("---\ntitle: t\narea: app\n---\nbody"), false);
  const scenarios = readFileSync(new URL("../clips/scenarios/index.ts", import.meta.url), "utf8");
  for (const c of Object.values(catalog.clips)) {
    const sc = /^scenario:\s*([a-z0-9-]+)/m.exec(readFileSync(new URL(`../../${c.changeset}`, import.meta.url), "utf8"))?.[1];
    if (sc) assert.ok(new RegExp(`(?:^|[\\s"{,])${sc}"?\\s*[:,]`, "m").test(scenarios), `${c.changeset}: scenario ${sc} is registered`);
  }
});

test("media: what gets recorded comes from the catalog only; changes only in a release run; blog needs a blog link", () => {
  const catalog = loadCatalog();
  const texts = { x: "Read it: https://octopush.sh/blog/seatbelt-sandbox-for-coding-agents/", bluesky: "Read it." };
  assert.equal(resolveMedia("clip:not-in-catalog", texts, { catalog }), null);
  assert.equal(resolveMedia("blog", { x: "No link here." }, { catalog }), null);
  assert.equal(resolveMedia("blog", texts, { catalog }).url, "https://octopush.sh/blog/og/seatbelt-sandbox-for-coding-agents.png");
  assert.equal(resolveMedia("change:open-what-a-workspace-serves", texts, { catalog }), null, "no tag, no change clip");
  assert.equal(resolveMedia("change:open-what-a-workspace-serves", texts, { catalog, tag: "v0.4.195" }).name, "change-open-what-a-workspace-serves");
  assert.equal(resolveMedia("change:../../x", texts, { catalog, tag: "v0.4.195" }), null);
  assert.ok(releaseChanges("v0.4.195").length >= 1);
  assert.deepEqual(releaseChanges("not-a-tag"), []);
  const jobs = clipJobs(postsOf(JSON.stringify({ posts: [{ media: "clip:four-panes" }, { media: "clip:four-panes" }, { media: "shot:review" }, { media: "clip:nope" }, { media: "blog", x: texts.x }] })), { catalog });
  assert.deepEqual(jobs.map((j) => j.name), ["four-panes"], "one recording per clip, shots and blog need none");
  assert.match(jobs[0].changeset, /whats-new\/0\.4\.104\/run-three-and-four-panes\.md$/);
  assert.equal(allClips(catalog).length, Object.keys(catalog.clips).length);
  const withRelease = allClips(catalog, "v0.4.195");
  assert.ok(withRelease.some((j) => j.name === "change-open-what-a-workspace-serves"), "a release run records that release's changes too");
  assert.equal(withRelease.length, Object.keys(catalog.clips).length + releaseChanges("v0.4.195").length);
  const seedJobs = clipJobs(postsOf(readFileSync(SEED_FILE, "utf8")), { catalog });
  assert.ok(seedJobs.length >= 6, "the seed posts carry clips");
  assert.ok(mp4Args("a.webm", "a.mp4").includes("libx264") && mp4Args("a.webm", "a.mp4").includes("yuv420p"));
});

test("media: the agent's context lists the catalog, and a release's own changes", () => {
  const ctx = mediaContext("release", "v0.4.195").join("\n");
  assert.match(ctx, /`clip:four-panes`/);
  assert.match(ctx, /`shot:review`/);
  assert.match(ctx, /`change:open-what-a-workspace-serves`/);
  assert.doesNotMatch(mediaContext("weekly").join("\n"), /`change:/);
});

test("media: with this run's clips dir, the agent is offered only the clips that recorded", () => {
  const dir = mkdtempSync(join(tmpdir(), "owned-clips-"));
  try {
    const none = mediaContext("release", "v0.4.195", { clipsDir: dir }).join("\n");
    assert.doesNotMatch(none, /`clip:/);
    assert.match(none, /No clip recorded this run/);
    assert.match(none, /`shot:review`/);
    assert.match(none, /`none`: text only/);
    assert.match(none, /own clips \(`change:<slug>`\).*: none\./);
    writeFileSync(join(dir, "four-panes.mp4"), "x");
    writeFileSync(join(dir, "change-open-what-a-workspace-serves.mp4"), "x");
    writeFileSync(join(dir, "run-grids.webm"), "x");
    const some = mediaContext("release", "v0.4.195", { clipsDir: dir }).join("\n");
    assert.deepEqual(some.match(/`clip:[^`]+`/g), ["`clip:four-panes`"]);
    assert.deepEqual(some.match(/`change:[a-z0-9-]+`/g), ["`change:open-what-a-workspace-serves`"]);
    assert.doesNotMatch(some, /No clip recorded/);
    assert.equal(mediaContext("weekly", null, { clipsDir: join(dir, "missing") }).join("\n").includes("`clip:"), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("media: every seed post names media the catalog still has", () => {
  const catalog = loadCatalog();
  for (const post of postsOf(readFileSync(SEED_FILE, "utf8"))) {
    const m = String(post.media ?? "none");
    if (m.startsWith("clip:")) assert.ok(Object.hasOwn(catalog.clips, m.slice(5)), `${post.id}: ${m}`);
    if (m.startsWith("shot:")) assert.ok(Object.hasOwn(catalog.shots, m.slice(5)), `${post.id}: ${m}`);
  }
});

test("Buffer media: uploaded once per post, attached on every channel; a video waits until ready", async () => {
  const { posts } = preparePosts(batch(p({ media: "clip:four-panes" }), p({ id: "P2", x: "Second.", bluesky: "Second.", media: "shot:review" })));
  const f = fakeBuffer({ upload: ["processing", "ready"], assets: ["processing", "ready"] });
  const mediaOf = async (post) => (post.media.kind === "clip"
    ? { bytes: Buffer.from("mp4"), filename: "four-panes.mp4", type: "video" }
    : { bytes: Buffer.from("png"), filename: "03-review.png", type: "image", alt: "Review mode" });
  const r = await saveDrafts(f.call, posts, { mediaOf, ...capture() });
  assert.deepEqual([r.created, r.withMedia, r.mediaMissing], [4, 2, []]);
  assert.equal(f.uploads.length, 2, "one upload per post, not per channel");
  assert.equal(f.uploads[0].headers["Tus-Resumable"], "1.0.0");
  assert.equal(f.uploads[0].headers.Authorization, "Bearer buf-key-0123456789");
  assert.equal(Buffer.from(f.uploads[0].headers["Upload-Metadata"].split(",")[1].split(" ")[1], "base64").toString(), "o1");
  const creates = f.calls.filter((q) => /createPost/.test(q.query)).map((q) => q.variables.input);
  assert.deepEqual(creates[0].assets, [{ video: { id: "asset1" } }]);
  assert.deepEqual(creates[2].assets, [{ image: { id: "asset2", metadata: { altText: "Review mode" } } }]);
  assert.ok(creates.every((i) => i.saveToDraft === true));
  assert.equal(f.calls.filter((q) => /query Assets/.test(q.query)).length, 2, "polled until ready");
});

test("Buffer media: a clip that can't be made or never gets ready leaves the post as text", async () => {
  const { posts } = preparePosts(batch(p({ media: "clip:four-panes" })));
  const none = fakeBuffer();
  const r = await saveDrafts(none.call, posts, { mediaOf: async () => null, ...capture() });
  assert.deepEqual([r.created, r.withMedia, r.mediaMissing], [2, 0, ["P1"]]);
  assert.ok(none.calls.filter((q) => /createPost/.test(q.query)).every((q) => !q.variables.input.assets));
  const stuck = fakeBuffer({ upload: "processing" });
  await assert.rejects(uploadMedia(stuck.call, "o1", { bytes: Buffer.from("x"), filename: "a.mp4", type: "video" }, { budgetMs: 20000 }), /still processing/);
  const failed = fakeBuffer({ upload: "processing", assets: ["failed"] });
  await assert.rejects(uploadMedia(failed.call, "o1", { bytes: Buffer.from("x"), filename: "a.mp4", type: "video" }), /failed/);
  const refused = fakeBuffer({ uploadStatus: 403 });
  await assert.rejects(uploadMedia(refused.call, "o1", { bytes: Buffer.from("x"), filename: "a.png", type: "image" }), /HTTP 403/);
  await assert.rejects(uploadMedia(none.call, "o1", { bytes: Buffer.alloc(11 * 1024 * 1024), filename: "a.png", type: "image" }), /too large/);
  await assert.rejects(none.call.upload(Buffer.from("x"), "../a.png", "o1"), /malformed/);
  assert.throws(() => assetsQuery("o1", 'x"] } }) { x } mutation {'), /malformed/);
  await assert.rejects(none.call('query Assets { assets(input: { organizationId: "o1", ids: ["a"] }) { edges { node { id status type url } } } }'), /refusing/);
});

test("Buffer media: a channel that refuses the media still gets the text; a shared clip is uploaded once; the run's media has one deadline", async () => {
  const { posts } = preparePosts(batch(p({ media: "clip:four-panes" }), p({ id: "P2", x: "Second.", bluesky: "Second.", media: "clip:four-panes" })));
  const clip = async () => ({ bytes: Buffer.from("mp4"), filename: "four-panes.mp4", type: "video" });
  const f = fakeBuffer({ refuseAssets: new Set(["c-bs"]) });
  const r = await saveDrafts(f.call, posts, { mediaOf: clip, ...capture() });
  assert.deepEqual([r.created, r.failed, r.withMedia, r.mediaMissing], [4, 0, 2, ["P1", "P2"]]);
  assert.equal(f.uploads.length, 1, "the same clip is uploaded once");
  const creates = f.calls.filter((q) => /createPost/.test(q.query)).map((q) => q.variables.input);
  assert.deepEqual(creates.filter((i) => i.channelId === "c-bs").map((i) => !!i.assets), [true, false, true, false], "retried as text");
  assert.ok(creates.filter((i) => i.channelId === "c-x").every((i) => i.assets));

  const big = fakeBuffer();
  const pic = async () => ({ bytes: Buffer.alloc(2 * 1024 * 1024), filename: "blog-a.png", type: "image" });
  const b = await saveDrafts(big.call, posts.slice(0, 1), { mediaOf: pic, ...capture() });
  const bc = big.calls.filter((q) => /createPost/.test(q.query)).map((q) => q.variables.input);
  assert.deepEqual(bc.map((i) => [i.channelId, !!i.assets]), [["c-x", true], ["c-bs", false]], "Bluesky gets no picture over its size limit");
  assert.deepEqual(b.mediaMissing, ["P1"]);

  let t = 0;
  const late = fakeBuffer();
  const slow = async (post) => { t += 4 * 60_000; return { bytes: Buffer.from("mp4"), filename: `${post.id.toLowerCase()}.mp4`, type: "video" }; };
  const l = await saveDrafts(late.call, posts, { mediaOf: slow, clock: () => t, ...capture() });
  assert.deepEqual([l.created, l.withMedia, l.mediaMissing], [4, 1, ["P2"]], "making the media counts too; past the deadline, the rest go out as text");
  assert.ok(late.signals.length && late.signals.every(Boolean), "every Buffer request can time out");
});

test("Buffer media: the budget is a hard end, every request is cut to it", async () => {
  let t = 0;
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push(url);
    t += 50_000;   // each request takes 50 s
    if (url === BUFFER_UPLOADS) return { ok: true, status: 201, headers: new Map(), json: async () => ({ id: "asset1", status: "processing" }) };
    return { ok: true, status: 200, headers: new Map(), json: async () => ({ data: { assets: { edges: [{ node: { id: "asset1", status: "processing" } }] } } }) };
  };
  const call = makeBuffer("buf-key-0123456789", { fetchImpl, sleep: async (ms) => { t += ms; }, clock: () => t });
  await assert.rejects(uploadMedia(call, "o1", { bytes: Buffer.from("x"), filename: "a.mp4", type: "video" }, { budgetMs: 120_000 }), /out of time|still processing/);
  assert.ok(t <= 120_000 + 50_000, `stopped near the end (${t} ms)`);
  assert.ok(seen.length <= 3);
});

test("Buffer media: a draft with media has the media deadline; out of time it goes as text; the log never shows the agent's key", async () => {
  const { posts } = preparePosts(batch(p({ media: "clip:four-panes" })));
  let t = 0;
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = url === BUFFER_UPLOADS ? null : JSON.parse(init.body);
    if (url === BUFFER_UPLOADS) { t += 9_500; return { ok: true, status: 201, headers: new Map(), json: async () => ({ id: "asset1", status: "ready" }) }; }
    if (/query Orgs/.test(body.query)) return { ok: true, status: 200, headers: new Map(), json: async () => ({ data: { account: { organizations: [{ id: "o1" }] } } }) };
    if (/query Channels/.test(body.query)) return { ok: true, status: 200, headers: new Map(), json: async () => ({ data: { channels: [{ id: "c-x", service: "twitter" }] } }) };
    calls.push(!!body.variables.input.assets);
    return { ok: true, status: 200, headers: new Map(), json: async () => ({ data: { createPost: { post: { id: "p" } } } }) };
  };
  const call = makeBuffer("buf-key-0123456789", { fetchImpl, sleep: async () => {}, clock: () => t });
  // Making the clip leaves 10 s; the upload takes 9.5 s; no time is left to draft it with media.
  const mediaOf = async () => { t += 8 * 60_000 - 10_000; return { bytes: Buffer.from("x"), filename: "four-panes.mp4", type: "video" }; };
  const r = await saveDrafts(call, posts, { mediaOf, clock: () => t, ...capture() });
  assert.deepEqual([r.created, r.failed, r.mediaMissing], [1, 0, ["P1"]]);
  assert.deepEqual(calls, [false], "the draft with media was never sent; the text was");
  const lines = [];
  await saveDrafts(fakeBuffer().call, preparePosts(batch(p({ media: "clip:secret-words-from-context" }))).posts, { mediaOf: async () => null, log: (l) => lines.push(l), err: (l) => lines.push(l) });
  assert.ok(lines.length && lines.every((l) => !/secret-words/.test(l)), "only the media kind reaches the public log");
});

test("media: keys never reach the object prototype; a long blog slug keeps its .png", async () => {
  const catalog = loadCatalog();
  for (const v of ["clip:constructor", "shot:constructor", "clip:hasownproperty", "shot:tostring"]) assert.equal(resolveMedia(v, {}, { catalog }), null, v);
  assert.deepEqual(clipJobs(postsOf(JSON.stringify({ posts: [{ media: "clip:constructor" }, { media: "clip:four-panes" }] })), { catalog }).map((j) => j.name), ["four-panes"]);
  assert.deepEqual(catalogProblems({ clips: { "notes-x": { changeset: "whats-new/0.4.104/run-three-and-four-panes.md", about: "a" }, "change-x": { changeset: "whats-new/0.4.104/run-three-and-four-panes.md", about: "a" } } }), ["clip notes-x: reserved key", "clip change-x: reserved key"]);
  const slug = "a".repeat(80);
  const fetchImpl = async () => ({ ok: true, headers: new Map([["content-type", "image/png"]]), arrayBuffer: async () => new ArrayBuffer(3) });
  const m = await makeMediaOf({ catalog, fetchImpl })({ media: { kind: "blog", key: null }, texts: { x: `https://octopush.sh/blog/${slug}/` } });
  assert.match(m.filename, /^blog-a{59}\.png$/);
});

test("makeMediaOf: clips from the record dir, shots from the checkout, blog covers from octopush.sh only", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "owned-media-"));
  writeFileSync(join(dir, "four-panes.mp4"), "video");
  const fetched = [];
  const fetchImpl = async (url, init) => { fetched.push([url, init]); return { ok: true, headers: new Map([["content-type", "image/png"]]), arrayBuffer: async () => new TextEncoder().encode("png").buffer }; };
  const mediaOf = makeMediaOf({ catalog: loadCatalog(), dir, fetchImpl });
  const clip = await mediaOf({ media: { kind: "clip", key: "four-panes" }, texts: {} });
  assert.deepEqual([clip.type, clip.filename, String(clip.bytes)], ["video", "four-panes.mp4", "video"]);
  assert.equal(await mediaOf({ media: { kind: "clip", key: "run-grids" }, texts: {} }), null, "not recorded: no clip");
  const shot = await mediaOf({ media: { kind: "shot", key: "review" }, texts: {} });
  assert.deepEqual([shot.type, shot.filename, !!shot.alt], ["image", "03-review.png", true]);
  const blog = await mediaOf({ media: { kind: "blog", key: null }, texts: { x: "https://octopush.sh/blog/seatbelt-sandbox-for-coding-agents/" } });
  assert.equal(blog.type, "image");
  assert.equal(blog.key, "https://octopush.sh/blog/og/seatbelt-sandbox-for-coding-agents.png", "two covers never share an upload");
  assert.ok(fetched[0][1].signal instanceof AbortSignal, "the cover fetch can time out");
  assert.deepEqual(fetched.map(([u, i]) => [u, i.redirect]), [["https://octopush.sh/blog/og/seatbelt-sandbox-for-coding-agents.png", "error"]]);
  const html = makeMediaOf({ catalog: loadCatalog(), dir, fetchImpl: async () => ({ ok: true, headers: new Map([["content-type", "text/html"]]), arrayBuffer: async () => new ArrayBuffer(3) }) });
  assert.equal(await html({ media: { kind: "blog", key: null }, texts: { x: "https://octopush.sh/blog/a/" } }), null);
});

test("workflow: post runs from a snapshot that holds the media it reads", () => {
  const wf = readFileSync(new URL("../../.github/workflows/social-owned.yml", import.meta.url), "utf8");
  for (const dir of ["scripts/routines", "docs/screenshots", "whats-new"]) assert.match(wf, new RegExp(`cp -R ${dir} "\\$snap/${dir}"`), dir);
  assert.match(wf, /node "\$RUNNER_TEMP\/snapshot\/scripts\/routines\/owned\.mjs" post/);
  assert.doesNotMatch(wf, /RUNNER_TEMP\/routines\//);
  assert.doesNotMatch(wf, /owned-posts|path:.*agent-out/, "the posts are never an artifact");
});

test("owned-media mp4: a conversion that fails leaves no MP4 behind; a whole one is renamed into place", async () => {
  const { mkdtempSync, writeFileSync, chmodSync, readdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const bin = mkdtempSync(join(tmpdir(), "fake-ffmpeg-"));
  const dir = mkdtempSync(join(tmpdir(), "owned-mp4-"));
  // A stand-in ffmpeg: writes its output, then fails for clips named bad-*.
  writeFileSync(join(bin, "ffmpeg"), '#!/bin/sh\nfor a; do last="$a"; done\necho half > "$last"\ncase "$*" in *bad-*) exit 1;; esac\n');
  chmodSync(join(bin, "ffmpeg"), 0o755);
  writeFileSync(join(dir, "good.webm"), "w");
  writeFileSync(join(dir, "bad-one.webm"), "w");
  const out = execFileSync(process.execPath, [new URL("./owned-media.mjs", import.meta.url).pathname, "mp4", dir], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  assert.match(out, /1 clip\(s\) ready as MP4: good/);
  assert.deepEqual(readdirSync(dir).filter((f) => !f.endsWith(".webm")).sort(), ["good.mp4"]);
});
