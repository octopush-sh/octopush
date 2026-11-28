/** Turn times are UI copy, so they are English whatever the system locale
 *  (CLAUDE.md rule 8), on a 24-hour clock: `14:02`, never `02:02 p. m.`.
 *  The chat list and the ⌘⌥K switcher (`chatTitle.formatRelTime`) share them,
 *  so the app writes the clock one way. */
export const TURN_LOCALE = "en-US";
export const CLOCK: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" };

/** A turn's time for its header: the clock time today (`14:02`), with the
 *  date in front on any other day (`Nov 23, 14:02`) and the year too in an
 *  earlier year (`Dec 30, 2025, 14:02`), so a thread picked up later still
 *  reads in order. Empty for a missing or bad date. (`chatTitle.formatRelTime`
 *  drops the clock time past today, which a turn needs, so it isn't reused.) */
export function turnTime(iso: string | null | undefined, now: Date = new Date()): string {
  if (!iso) return "";
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return "";
  const clock = then.toLocaleTimeString(TURN_LOCALE, CLOCK);
  const sameDay =
    then.getFullYear() === now.getFullYear() &&
    then.getMonth() === now.getMonth() &&
    then.getDate() === now.getDate();
  if (sameDay) return clock;
  const year = then.getFullYear() === now.getFullYear() ? undefined : "numeric";
  return `${then.toLocaleDateString(TURN_LOCALE, { year, month: "short", day: "numeric" })}, ${clock}`;
}

/** The full date and time of a turn, for its time's tooltip:
 *  `Tue, Nov 24, 2026, 14:02`. English and 24-hour, like `turnTime`. */
export function turnTimeFull(iso: string | null | undefined): string {
  if (!iso) return "";
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return "";
  const date = then.toLocaleDateString(TURN_LOCALE, { weekday: "short", year: "numeric", month: "short", day: "numeric" });
  return `${date}, ${then.toLocaleTimeString(TURN_LOCALE, CLOCK)}`;
}
