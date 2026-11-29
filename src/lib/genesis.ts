// Prompt genesis — pure helpers for turning a raw "what do you want to build"
// prompt into a project. No LLM here: the name is derived locally so genesis
// works before any provider key is configured.

/** The one canonical scope promise — the single source for every genesis
 *  surface's copy (honesty constitution). Never promise a finished app. */
export const GENESIS_PROMISE =
  "A crew scaffolds it and ships a first working slice — you direct every gate.";

/** The promise line once a template is chosen (#1320): the template's own end
 *  ("a page you can open") takes the place of "a first working slice", which
 *  is what the build is checked against when it ends. */
export function genesisPromise(endsWith?: string | null): string {
  return endsWith ? `A crew scaffolds it and it ends with ${endsWith} — you direct every gate.` : GENESIS_PROMISE;
}

/** Filler words dropped when deriving a project name from a prompt. Exported so
 *  the test pins the list. */
export const GENESIS_STOPWORDS = new Set([
  "a", "an", "the", "i", "me", "my", "we", "our", "you", "your", "it", "its",
  "this", "that", "these", "to", "of", "in", "into", "on", "for", "from", "and",
  "or", "with", "without", "so", "as", "at", "by", "is", "are", "be", "am",
  "build", "builds", "make", "makes", "create", "creates", "write", "develop",
  "want", "wants", "would", "like", "need", "needs", "please", "help", "let",
  "lets", "some", "new", "app", "apps", "application", "project", "program",
  "software", "tool", "thing", "something", "which", "can", "will", "should",
  "me", "us",
]);

/** Keep ASCII word chars only, lowercased, and bounded so a giant no-whitespace
 *  paste (URL, hash) can't blow past the filesystem's ~255-byte name limit.
 *  Mirrored by `workspace::clean_token` in Rust. */
export function cleanToken(t: string): string {
  return t
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "")
    .slice(0, 24);
}

/** The first `n` significant words of a text (filler dropped), or its first
 *  `n` words when everything is filler. The one word-picking rule behind
 *  project names and branch names; mirrored by `workspace::pick_words`. */
export function pickWords(text: string, n: number): string[] {
  const words = text.split(/\s+/).map(cleanToken).filter(Boolean);
  const significant = words.filter((w) => !GENESIS_STOPWORDS.has(w));
  return (significant.length > 0 ? significant : words).slice(0, n);
}

/**
 * Derive a filesystem/git-safe project slug from a build prompt: drop filler
 * words, keep the first ~4 significant tokens, join with `-`. E.g. "Build me an
 * iOS app to track my daily tasks" → "ios-track-daily-tasks". Falls back to the
 * raw tokens (then "new-project") when everything is filler.
 */
export function deriveProjectName(prompt: string): string {
  return pickWords(prompt, 4).join("-") || "new-project";
}
