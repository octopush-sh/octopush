// Prompt genesis — pure helpers for turning a raw "what do you want to build"
// prompt into a project. No LLM here: the name is derived locally so genesis
// works before any provider key is configured.

/** How the genesis CTA starts (#1318). `first_build`: the project's First
 *  build starts at once, under this budget. `gated`: the Greenfield crew is
 *  staged at the Direct launcher, with this budget in its field (none:
 *  empty) and the prompt, or `brief`, as its brief. `talk`: the project is a
 *  sketch (#1950), and the prompt is the first message of its Talk. */
export type GenesisStart =
  | { kind: "first_build"; budgetUsd: number }
  | { kind: "gated"; budgetUsd: number | null; brief?: string }
  | { kind: "talk" };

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
  "de", "del", "la", "las", "el", "los", "lo", "un", "una", "unos", "unas",
  "para", "por", "que", "con", "en", "al", "y", "o", "mi", "mis", "tu", "tus",
  "su", "sus", "se", "te", "como", "quiero", "necesito", "crear", "crea",
  "hacer", "haz", "construir", "construye", "nueva", "nuevo", "aplicacion",
  "proyecto", "programa", "herramienta", "algo",
]);

/** Latin letters Unicode NFD doesn't split into a base letter and a mark,
 *  spelled the usual plain way. Mirrored by `workspace::plain_letter`. */
const PLAIN_LETTERS: Record<string, string> = {
  "ß": "ss", "ø": "o", "ł": "l", "æ": "ae", "œ": "oe", "đ": "d", "ð": "d", "þ": "th", "ı": "i",
};

/** Lowercased, accents taken off (`página` → `pagina`, `straße` → `strasse`),
 *  then ASCII word chars only, and bounded so a giant no-whitespace paste
 *  (URL, hash) can't blow past the filesystem's ~255-byte name limit. Letters
 *  outside the Latin script are dropped. Mirrored by `workspace::clean_token`. */
export function cleanToken(t: string): string {
  return t
    .toLowerCase()
    .normalize("NFD")
    .replace(/[ßøłæœđðþı]/g, (c) => PLAIN_LETTERS[c])
    // Drops the marks NFD split off, with everything else outside ASCII.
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
