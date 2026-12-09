// Value helpers of parsedmarc/postgres.py (`_ensure_utc_suffix`, ...).
//
// Two timestamp conventions coexist in parsed reports, so two helpers are
// needed; do not collapse them into one. Aggregate *report* begin/end dates
// come from `timestampToHuman()`, which is **local** naive time, so they go
// through `naiveLocalToTimestamptz()`. Aggregate *record* interval_begin/end
// and SMTP TLS begin/end are already **UTC** naive strings, so they only need
// a `+00` suffix via `ensureUtcSuffix()`. Using the wrong helper silently
// shifts timestamps.

import { humanTimestampToDatetime, PyDateTime, pyStr } from 'tsdmarc';

// `datetime.strptime(value, "%Y-%m-%d %H:%M:%S")`: %Y takes 4 digits, the
// other fields 1 or 2.
const NAIVE_TIMESTAMP =
  /^(\d{4})-(\d{1,2})-(\d{1,2}) (\d{1,2}):(\d{1,2}):(\d{1,2})$/u;
const DATE_PART_LENGTH = 10;

/** What stands for a NUL, which PostgreSQL rejects in `text` and `jsonb`. */
const NUL_REPLACEMENT = '\uFFFD';
const JSON_ESCAPE = /\\(?:u0000|[\s\S])/gu;

/**
 * `value`, as PostgreSQL's text types can hold it: NUL in a string, or in the
 * strings of an array (`TEXT[]` columns), becomes U+FFFD.
 */
export function withoutNul(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.replaceAll('\u0000', NUL_REPLACEMENT);
  }
  if (Array.isArray(value)) {
    return value.map(item => withoutNul(item));
  }
  return value;
}

/**
 * JSON text with its `\u0000` escapes replaced, which `jsonb` rejects. Every
 * escape is read whole, so `\\u0000` (a backslash and `u0000`) stays.
 */
export function jsonWithoutNul(text: string): string {
  return text.replace(JSON_ESCAPE, escape =>
    escape === String.raw`\u0000` ? NUL_REPLACEMENT : escape,
  );
}

/**
 * Append `+00` to a timestamp string if it lacks timezone info.
 *
 * Several parsers produce `YYYY-MM-DD HH:MM:SS` strings that are known to
 * be UTC but lack an explicit offset. PostgreSQL `TIMESTAMPTZ` columns need
 * the offset to avoid interpreting the value in the session timezone. A
 * value that is not a string is returned unchanged, for PostgreSQL to accept
 * or reject.
 */
export function ensureUtcSuffix<T extends string | null | undefined>(
  value: T,
): T | string {
  if (
    value &&
    typeof value === 'string' &&
    !value.includes('+') &&
    !value.slice(DATE_PART_LENGTH).includes('-') &&
    !value.includes('Z')
  ) {
    return `${value}+00`;
  }
  return value;
}

/**
 * Convert a naive local-time `YYYY-MM-DD HH:MM:SS` string to ISO 8601 with
 * the local UTC offset, so PostgreSQL does not read it in the session
 * timezone.
 *
 * @throws {RangeError} If `value` doesn't match the format (Python's
 *   `ValueError` from `strptime`).
 */
export function naiveLocalToTimestamptz<T extends string | null | undefined>(
  value: T,
): T | string {
  if (!value) {
    return value;
  }
  const match = NAIVE_TIMESTAMP.exec(value);
  if (!match) {
    throw new RangeError(
      `time data '${value}' does not match format '%Y-%m-%d %H:%M:%S'`,
    );
  }
  const [year, month, day, hour, minute, second] = match
    .slice(1)
    .map(Number) as [number, number, number, number, number, number];
  const naive = new PyDateTime({ year, month, day, hour, minute, second });
  return naive.toLocal().isoformat();
}

/**
 * Normalize a failure report `arrival_date` (RFC 2822 or ISO 8601) to a UTC
 * `YYYY-MM-DD HH:MM:SS+00` string. Unparseable values are returned as is,
 * for PostgreSQL to try.
 */
export function normalizeArrivalDate<T extends string | null | undefined>(
  value: T,
): T | string {
  if (!value) {
    return value;
  }
  try {
    const datetime = humanTimestampToDatetime(value, { toUtc: true });
    return `${datetime.strftime('%Y-%m-%d %H:%M:%S')}+00`;
  } catch {
    // If parsing fails, return as-is and let PostgreSQL try.
    return value;
  }
}

/**
 * Make `contact_info` a plain string: the TLS-RPT field is normally one
 * string, but a list is joined so it fits a `TEXT` column.
 */
export function contactInfoToText(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (Array.isArray(value)) {
    return value.map(pyStr).join(', ');
  }
  return pyStr(value);
}
