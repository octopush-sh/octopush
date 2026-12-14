#!/usr/bin/env node
// Clips and pictures for the owned posts (docs/ROUTINES.md "Owned posts").
//
// Each post names one `media` value. The agent picks it from a fixed list, so
// it never chooses what gets recorded or uploaded:
//
//   clip:<key>     a clip from owned-media.json: a released What's new changeset
//                  with steps, recorded by scripts/clips on the real frontend
//                  with mocked data (no account, no real repo, no keys)
//   change:<slug>  release runs only: a changeset of that release with steps
//   shot:<key>     a screenshot of this repo, listed in owned-media.json
//   blog           the cover image of the octopush.sh blog post the text links to
//   none           text only
//
//   owned-media.mjs plan <posts.json|seed|all> <dir> [tag]   (all + tag: also that release's changes)
//       copy the changesets of the clips to record into <dir> (named after the
//       clip), and print how many; `all` takes the whole catalog (preview runs)
//   owned-media.mjs mp4 <dir>
//       turn every recorded <name>.webm in <dir> into an H.264 <name>.mp4 for
//       the networks (X takes MP4, not WebM)
//
// No token and no network here. Uploading to Buffer is owned.mjs's job.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(HERE, "..", "..");
export const CATALOG_FILE = join(HERE, "owned-media.json");
export const SEED_FILE = join(HERE, "owned-seed.json");

const KEY = "[a-z0-9][a-z0-9-]{0,47}";
const MEDIA_RE = new RegExp(`^(?:(clip|shot|change):(${KEY})|(blog|none))$`);
/** The blog cover images, by slug: octopush-web's public/blog/og/<slug>.png. */
export const blogImageUrl = (slug) => `https://octopush.sh/blog/og/${slug}.png`;
const BLOG_LINK = /https:\/\/octopush\.sh\/blog\/([a-z0-9-]+)\/?(?=[\s.,;:!?)]|$)/;
const TAG = /^v(\d+\.\d+\.\d+)$/;

/** `clip:four-panes` → { kind: "clip", key: "four-panes" }; null when it isn't a media value (pure). */
export function parseMedia(v) {
  if (v === undefined) return { kind: "none", key: null };
  const m = typeof v === "string" ? MEDIA_RE.exec(v) : null;
  if (!m) return null;
  return m[3] ? { kind: m[3], key: null } : { kind: m[1], key: m[2] };
}
export const mediaLabel = (m) => (m.key ? `${m.kind}:${m.key}` : m.kind);

export const loadCatalog = (file = CATALOG_FILE) => JSON.parse(readFileSync(file, "utf8"));

/**
 * Whether a changeset can be recorded (pure): `area: app` and 1–6 steps, each
 * with a target. The recorder parses it fully; this keeps an obviously
 * unusable one out without a YAML parser (the routine scripts run from a copy
 * with no node_modules).
 */
export function recordable(text) {
  const m = /^---\n([\s\S]*?)\n---/.exec(String(text ?? "").replace(/\r\n/g, "\n"));
  if (!m) return false;
  const fm = m[1];
  if (!/^area:\s*app\s*(?:#.*)?$/m.test(fm)) return false;
  const steps = /^steps:\s*\n((?:[ \t]+.*\n?)+)/m.exec(fm + "\n");
  if (!steps) return false;
  const n = (steps[1].match(/^ {2}- /gm) ?? []).length;
  return n >= 1 && n <= 6 && /\btarget:\s*\S/.test(steps[1]);
}

/** Problems with the catalog against this checkout (for the tests). */
export function catalogProblems(catalog, root = ROOT) {
  const e = [];
  const key = new RegExp(`^${KEY}$`);
  for (const [k, c] of Object.entries(catalog.clips ?? {})) {
    if (!key.test(k)) e.push(`clip ${k}: bad key`);
    // The recorder skips notes*/readme* changesets, and change-<slug> names are taken by change: clips.
    if (/^(notes|readme|change-)/.test(k)) e.push(`clip ${k}: reserved key`);
    if (!/^whats-new\/\d+\.\d+\.\d+\/[a-z0-9-]+\.md$/.test(c.changeset ?? "")) { e.push(`clip ${k}: changeset must be a released whats-new/<version>/<slug>.md`); continue; }
    const p = join(root, c.changeset);
    if (!existsSync(p)) e.push(`clip ${k}: ${c.changeset} does not exist`);
    else if (!recordable(readFileSync(p, "utf8"))) e.push(`clip ${k}: ${c.changeset} has no app steps to record`);
    if (!c.about) e.push(`clip ${k}: no about`);
  }
  for (const [k, s] of Object.entries(catalog.shots ?? {})) {
    if (!key.test(k)) e.push(`shot ${k}: bad key`);
    if (!/^docs\/screenshots\/[a-z0-9-]+\.png$/.test(s.file ?? "")) { e.push(`shot ${k}: file must be docs/screenshots/<name>.png`); continue; }
    const p = join(root, s.file);
    if (!existsSync(p)) e.push(`shot ${k}: ${s.file} does not exist`);
    else if (statSync(p).size > 10 * 1024 * 1024) e.push(`shot ${k}: over Buffer's 10 MB image limit`);
    if (!s.about || !s.alt) e.push(`shot ${k}: needs about and alt`);
  }
  return e;
}

/** The changesets of a release that can be recorded: their slugs (reads this checkout). */
export function releaseChanges(tag, root = ROOT) {
  const v = TAG.exec(tag ?? "")?.[1];
  const dir = v && join(root, "whats-new", v);
  if (!dir || !existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => /^[a-z0-9][a-z0-9-]{0,47}\.md$/.test(f))
    .filter((f) => recordable(readFileSync(join(dir, f), "utf8"))).map((f) => basename(f, ".md")).sort();
}

/** The file stem a clip is recorded under. */
export const clipName = (m) => (m.kind === "change" ? `change-${m.key}` : m.key);

/**
 * Where a post's media comes from, or null when it has none or can't have it
 * (an unknown key, a change outside a release run, a blog image without a blog
 * link). Pure apart from reading this checkout.
 * Returns { kind: "clip", name, changeset } | { kind: "shot", file, alt } | { kind: "blog", url, slug }.
 */
export function resolveMedia(media, texts, { catalog, tag = null, root = ROOT } = {}) {
  const m = typeof media === "string" ? parseMedia(media) : media;
  if (!m || m.kind === "none") return null;
  if (m.kind === "clip") {
    const c = Object.hasOwn(catalog.clips ?? {}, m.key) ? catalog.clips[m.key] : null;
    return c ? { kind: "clip", name: clipName(m), changeset: join(root, c.changeset) } : null;
  }
  if (m.kind === "change") {
    if (!releaseChanges(tag, root).includes(m.key)) return null;
    return { kind: "clip", name: clipName(m), changeset: join(root, "whats-new", TAG.exec(tag)[1], `${m.key}.md`) };
  }
  if (m.kind === "shot") {
    const s = Object.hasOwn(catalog.shots ?? {}, m.key) ? catalog.shots[m.key] : null;
    return s ? { kind: "shot", file: join(root, s.file), alt: s.alt } : null;
  }
  if (m.kind === "blog") {
    for (const t of Object.values(texts ?? {})) {
      const slug = BLOG_LINK.exec(String(t))?.[1];
      if (slug) return { kind: "blog", url: blogImageUrl(slug), slug };
    }
  }
  return null;
}

/** The posts of an agent or seed file: [{ media, texts }] (unvalidated beyond media). */
export function postsOf(raw) {
  let data;
  try { data = JSON.parse(raw); } catch { return []; }
  return (Array.isArray(data?.posts) ? data.posts : []).map((p) => ({
    media: p?.media,
    texts: Object.fromEntries(["x", "bluesky", "linkedin"].filter((c) => typeof p?.[c] === "string").map((c) => [c, p[c]])),
  }));
}

/** The clips to record for these posts: [{ name, changeset }], each once. */
export function clipJobs(posts, opts) {
  const jobs = new Map();
  for (const p of posts) {
    const r = resolveMedia(p.media, p.texts, opts);
    if (r?.kind === "clip") jobs.set(r.name, r.changeset);
  }
  return [...jobs].map(([name, changeset]) => ({ name, changeset }));
}

/**
 * Every clip a run may need: the whole catalog, plus (with a release tag) that
 * release's recordable changes. Recorded before the agent writes, so nothing
 * the agent wrote has to leave its job.
 */
export function allClips(catalog, tag = null, root = ROOT) {
  const v = TAG.exec(tag ?? "")?.[1];
  return [
    ...Object.entries(catalog.clips ?? {}).map(([k, c]) => ({ name: k, changeset: join(root, c.changeset) })),
    ...releaseChanges(tag, root).map((slug) => ({ name: clipName({ kind: "change", key: slug }), changeset: join(root, "whats-new", v, `${slug}.md`) })),
  ];
}

/** ffmpeg arguments for a WebM → H.264 MP4 the networks take (pure). */
export function mp4Args(src, dest) {
  return ["-y", "-loglevel", "error", "-i", src, "-an", "-c:v", "libx264", "-preset", "medium", "-crf", "20",
    "-pix_fmt", "yuv420p", "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2", "-movflags", "+faststart", dest];
}

function main() {
  const [cmd, a, b, c] = process.argv.slice(2);
  if (cmd === "plan" && a && b) {
    const catalog = loadCatalog();
    const jobs = a === "all" ? allClips(catalog, c ?? null) : clipJobs(postsOf(readFileSync(a === "seed" ? SEED_FILE : a, "utf8")), { catalog, tag: c ?? null });
    mkdirSync(b, { recursive: true });
    for (const j of jobs) copyFileSync(j.changeset, join(b, `${j.name}.md`));
    console.log(String(jobs.length));
    return 0;
  }
  if (cmd === "mp4" && a) {
    let n = 0;
    const ready = [];
    for (const f of existsSync(a) ? readdirSync(a) : []) {
      if (!/^[a-z0-9-]+\.webm$/.test(f)) continue;
      // Written under another name and renamed when whole, so a cut-off conversion is never uploaded.
      const part = join(a, f.replace(/\.webm$/, ".part")), out = join(a, f.replace(/\.webm$/, ".mp4"));
      try {
        execFileSync("ffmpeg", [...mp4Args(join(a, f), part).slice(0, -1), "-f", "mp4", part], { stdio: ["ignore", "ignore", "pipe"], timeout: 90_000 });
        renameSync(part, out); ready.push(f.replace(/\.webm$/, "")); n++;
      } catch { rmSync(part, { force: true }); console.error(`owned-media: could not convert ${f}`); }
    }
    console.log(`${n} clip(s) ready as MP4${ready.length ? `: ${ready.join(", ")}` : ""}`);
    return 0;
  }
  console.error("usage: owned-media.mjs plan <posts.json|seed|all> <dir> [vX.Y.Z] | mp4 <dir>");
  return 64;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(main());
