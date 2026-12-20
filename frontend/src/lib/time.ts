/**
 * The one place the UI turns a timestamp into text.
 *
 * Every displayed date goes through `formatShortDate` or `formatAbsoluteDate`
 * here with the fixed locale `DISPLAY_LOCALE`, so a browser set to another
 * language still shows the same English text as every other viewer. Relative
 * times ("5m ago") are built from numbers and end in the short form, so they
 * are locale-independent too.
 *
 * Both formats render in the viewer's own time zone (no `timeZone` option is
 * passed): a due date is stored as the viewer's local midnight (see
 * `toLocalDayInput`, which is what the edit form's date field round-trips),
 * so showing it in any other zone would name the day before.
 */

/** The UI is English-only: never format with the browser's locale. */
const DISPLAY_LOCALE = "en-US";

export type DateInput = string | Date;

function asDate(value: DateInput): Date {
  return value instanceof Date ? value : new Date(value);
}

/** A missing or unparseable timestamp: rendered as nothing, never as "NaN". */
function isUnreadable(date: Date): boolean {
  return Number.isNaN(date.getTime());
}

/** "Oct 25", or "Oct 25, 2027" when the year is not the current one. */
const SHORT_DATE: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" };
const SHORT_DATE_WITH_YEAR: Intl.DateTimeFormatOptions = {
  year: "numeric",
  month: "short",
  day: "numeric",
};
/** "October 25, 2026 at 6:06 PM". */
const ABSOLUTE_DATE: Intl.DateTimeFormatOptions = {
  year: "numeric",
  month: "long",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
};

/**
 * Date-only label in the short form: "Oct 25", or "Oct 25, 2027" when the
 * year differs from now. Used for due dates, created/joined dates, token
 * expiry and invitation expiry. The day is the viewer's local calendar day,
 * which is the day a due date was entered as (local midnight).
 */
export function formatShortDate(value: DateInput): string {
  const date = asDate(value);
  if (isUnreadable(date)) return "";
  const options =
    date.getFullYear() === new Date().getFullYear() ? SHORT_DATE : SHORT_DATE_WITH_YEAR;
  return new Intl.DateTimeFormat(DISPLAY_LOCALE, options).format(date);
}

/** Date and time in the absolute form: "October 25, 2026 at 6:06 PM". */
export function formatAbsoluteDate(value: DateInput): string {
  const date = asDate(value);
  if (isUnreadable(date)) return "";
  return new Intl.DateTimeFormat(DISPLAY_LOCALE, ABSOLUTE_DATE).format(date);
}

/**
 * The same local calendar day as `formatShortDate`, shaped `YYYY-MM-DD` for
 * an `<input type="date">`. Returns "" for a missing value. Round-trips with
 * the `YYYY-MM-DDT00:00:00` (local midnight) value the forms submit, so
 * opening and saving a task leaves its due date on the day it showed.
 */
export function toLocalDayInput(value: string | null | undefined): string {
  if (!value) return "";
  const date = asDate(value);
  if (isUnreadable(date)) return "";
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

export function formatRelativeTime(iso: string): string {
  const now = Date.now();
  const then = new Date(iso).getTime();
  const diffMs = now - then;
  const diffSec = Math.floor(diffMs / 1000);

  if (diffSec < 60) return "just now";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  if (diffSec < 604800) return `${Math.floor(diffSec / 86400)}d ago`;
  if (diffSec < 2592000) return `${Math.floor(diffSec / 604800)}w ago`;

  return formatShortDate(iso);
}
