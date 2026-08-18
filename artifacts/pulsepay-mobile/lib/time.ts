/**
 * Relative time formatting, pure and testable.
 *
 * `now` is injected rather than read from Date.now() inside, so a test can pin it and
 * assert exact output. React Native has no reliable Intl.RelativeTimeFormat across all
 * engines/versions, and the app wants terse "3h" / "2d" labels anyway, so this is
 * hand-rolled rather than delegated.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

/**
 * A short relative label: "just now", "5m", "3h", "2d", "3w", else an absolute date.
 *
 * A future timestamp (clock skew between device and server) reads as "just now" rather
 * than a negative age — a notification cannot have arrived from the future, so the skew
 * is the only explanation and "just now" is the least wrong thing to show.
 */
export function formatRelativeTime(iso: string, now: number = Date.now()): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "";

  const diff = now - then;
  if (diff < 0) return "just now";
  if (diff < MINUTE) return "just now";
  if (diff < HOUR) return `${Math.floor(diff / MINUTE)}m`;
  if (diff < DAY) return `${Math.floor(diff / HOUR)}h`;
  if (diff < WEEK) return `${Math.floor(diff / DAY)}d`;

  const d = new Date(then);
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return d.toLocaleDateString("en-NG", {
    day: "numeric",
    month: "short",
    ...(sameYear ? {} : { year: "numeric" }),
  });
}
