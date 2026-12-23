// A model's name when the catalog can't give one: the composer's model
// selector names its model (`Claude Sonnet 5.5`), never its slug (#1582).

/** "claude-sonnet-5-5" → "Claude Sonnet 5.5", "claude-opus-4-1-20250805" →
 *  "Claude Opus 4.1". Only the `claude-<family>-<major>[-<minor>]` shape, with
 *  an optional date; anything else is null, so the caller keeps the id. */
export function claudeNameFromId(id: string): string | null {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id);
  if (!m) return null;
  const [, family, major, minor] = m;
  const version = minor ? `${major}.${minor}` : major;
  return `Claude ${family[0].toUpperCase()}${family.slice(1)} ${version}`;
}
