// One clock format for every time shown on desktop: 24-hour ("15:34"),
// whatever the system locale. "en" keeps the wording and numbers the rest of
// the app uses. Pure, so tests load this file directly.

/** "15:34"; `parts` adds date parts ("Nov 5, 15:34"), seconds or a time zone. */
export function formatTime(d: Date, parts: Intl.DateTimeFormatOptions = {}): string {
  return d.toLocaleString("en", { hour: "2-digit", minute: "2-digit", ...parts, hour12: undefined, hourCycle: "h23" });
}

/** "Nov 5, 2026, 15:34": a moment that may be on another day or year. */
export const formatDateTime = (d: Date) => formatTime(d, { day: "numeric", month: "short", year: "numeric" });
