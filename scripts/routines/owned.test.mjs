// node --test scripts/routines/owned.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { makeGh } from "./gh.mjs";
import { MARKETING_FILES } from "./social.mjs";
import {
  xLength, blueskyLength, linkedinLength, linkOk, textProblems, checkPost, preparePosts, ownedBody, seenFingerprints,
  DRAFT_INPUT, makeBuffer, bufferChannels, saveDrafts, alreadyFiled, post, linkBudget, SEED_FILE, CAPS, TITLE,
} from "./owned.mjs";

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

function fakeGh(routes) {
  const writes = [];
  const run = (args, input) => {
    if (args[0] === "-X") {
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
const webRoutes = (issues = []) => [
  ...MARKETING_FILES.map((f) => [new RegExp(`contents/${f.replace(/[./]/g, "\\$&")}\\?ref=main$`), b64(`rules from ${f}`)]),
  [/contents\/src\/content\/docs\/docs\/free-vs-pro\.md\?ref=main$/, b64("Free is $0")],
  [/issues\?state=all&labels=social/, issues],
  [/\/comments$/, []],
];

/** A fake Buffer: records every request, answers the two queries and the draft mutation. */
function fakeBuffer({ channels = [{ id: "c-x", service: "twitter" }, { id: "c-bs", service: "bluesky" }], orgs = [{ id: "o1" }], refuse = new Set(), status = [] } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, auth: init.headers.Authorization, ...body });
    const st = status.shift();
    if (st) return { ok: false, status: st, headers: new Map([["retry-after", "1"]]), json: async () => ({}) };
    let data;
    if (/query Orgs/.test(body.query)) data = { account: { organizations: orgs } };
    else if (/query Channels/.test(body.query)) data = { channels };
    else data = { createPost: refuse.has(body.variables.input.channelId) ? { __typename: "MutationError", message: "no" } : { __typename: "PostActionSuccess", post: { id: `post-${calls.length}` } } };
    return { ok: true, status: 200, headers: new Map(), json: async () => ({ data }) };
  };
  return { call: makeBuffer("buf-key-0123456789", { fetchImpl, sleep: async () => {} }), calls };
}

// ---------------------------------------------------------------- lengths
test("lengths: X counts a link as 23, Bluesky as host + 16, LinkedIn as 24", () => {
  const url = "https://octopush.sh/blog/seatbelt-sandbox-for-coding-agents/";
  assert.equal(xLength(`hi ${url}`), 3 + 23);
  assert.equal(blueskyLength(`hi ${url}`), 3 + "octopush.sh".length + 16);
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
  assert.deepEqual(errs(p({ x: "Write to dev@octopush.sh any time." })).filter((e) => /@mention/.test(e)), [], "an email address is not a mention");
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
});

test("every claim needs a source on the app repo or octopush.sh", () => {
  assert.ok(errs(p({ claims: [] })).some((e) => /claims/.test(e)));
  assert.ok(errs(p({ claims: [{ claim: "x", source: "https://news.ycombinator.com/" }] })).some((e) => /claims #1/.test(e)));
  assert.ok(errs(p({ claims: [{ claim: "x", source: "https://github.com/someone/octopush" }] })).some((e) => /claims #1/.test(e)));
  assert.deepEqual(errs(p({ claims: [{ claim: "x", source: "https://github.com/octopush-sh/octopush/releases/tag/v0.4.174" }] })), []);
});

// ---------------------------------------------------------------- a batch
test("a batch: bad posts, repeats and posts over the link budget are left out", () => {
  const link = (id, x) => p({ id, x: `${x} https://octopush.sh/`, bluesky: `${x} https://octopush.sh/` });
  const raw = batch(p(), p({ id: "P2" }), link("P3", "One."), link("P4", "Two."), p({ id: "P5", x: "A revolutionary IDE." }));
  const r = preparePosts(raw);
  assert.deepEqual(r.posts.map((q) => q.id), ["P1", "P3", "P4"]);
  assert.equal(linkBudget(5), 2);
  assert.deepEqual(r.rejected.map((q) => q.label), ["P2", "P5"]);
  assert.match(r.rejected[0].reasons[0], /same X text/);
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

test("Buffer: one draft per post per connected channel, LinkedIn skipped when not connected", async () => {
  const { call, calls } = fakeBuffer();
  const { posts } = preparePosts(batch(p(), p({ id: "P2", x: "Second.", bluesky: "Second.", linkedin: "Second, longer." })));
  const c = capture();
  const r = await saveDrafts(call, posts, c);
  assert.deepEqual(r, { ok: true, created: 4, failed: 0, skipped: ["linkedin"] });
  const creates = calls.filter((q) => /createPost/.test(q.query));
  assert.equal(creates.length, 4);
  for (const q of creates) {
    assert.equal(q.variables.input.saveToDraft, true);
    assert.deepEqual(Object.keys(q.variables.input).sort(), ["channelId", "mode", "saveToDraft", "schedulingType", "text"]);
  }
  assert.equal(calls[0].url, "https://api.buffer.com");
  assert.equal(calls[0].auth, "Bearer buf-key-0123456789");
  assert.ok(!c.out.join("\n").includes("Second"), "no post text in the public log");
});

test("Buffer: a refused draft is counted, a 429 is retried once, two channels of one kind are skipped", async () => {
  const { posts } = preparePosts(batch(p()));
  const a = fakeBuffer({ refuse: new Set(["c-bs"]) });
  assert.deepEqual(await saveDrafts(a.call, posts, capture()), { ok: true, created: 1, failed: 1, skipped: [] });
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
  assert.equal(writes.length, 1);
  assert.equal(writes[0].method, "POST");
  assert.equal(writes[0].body.title, "Owned posts 2026-12-14");
  assert.match(writes[0].body.body, /Buffer: 2 draft\(s\) saved/);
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
