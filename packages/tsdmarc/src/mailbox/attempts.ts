// A persisted count of mailbox messages whose parsing never finished,
// ported from parsedmarc/attempts.py.
//
// A message whose parse kills the process (the out-of-memory killer, a
// container memory cap, V8's "Reached heap limit") is never moved out of the
// reports folder, so every later run fetches it and dies on it again.
// `AttemptStore` keeps a small JSON file that counts, per message, the parse
// attempts that started but never produced a result.
// `getDmarcReportsFromMailbox()` records an attempt before it parses a
// message and clears it as soon as the parse ends; a message whose count has
// reached `MAX_PARSE_ATTEMPTS` is set aside as invalid without being parsed
// again.
//
// The file is written atomically (a temporary file in the same directory,
// fsynced, then renamed over the old one), so a crash during a write leaves
// either the old file or the new one, and it is created readable by its
// owner only. A write that fails turns the store off for the rest of the
// batch instead of stopping the run: the protection is a backstop, and
// losing it must not cost the reports.

import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { constants as osConstants } from 'node:os';
import path from 'node:path';

import { pyJsonDumps, PyJsonNumber } from '../internal/py-json';
import { pyJsonLoads } from '../internal/py-json-loads';
import { logger } from '../log';
import { PyDateTime } from '../utils/datetime';
import { pyRepr } from '../utils/py-str';
import type { MessageId } from './base';

/**
 * How many parse attempts may die before the message is set aside. Two lets
 * a message survive one unrelated crash (a reboot, a kill during a deploy)
 * while the third run stops the loop.
 */
export const MAX_PARSE_ATTEMPTS = 2;

/**
 * Days after which an entry not touched since belongs to a message that left
 * the reports folder some other way (moved or deleted by hand); it is dropped
 * on load so the file does not grow forever (parsedmarc's `PRUNE_AFTER`).
 */
export const ATTEMPTS_PRUNE_AFTER_DAYS = 30;

/** The attempts file format version (parsedmarc's `FILE_VERSION`). */
export const ATTEMPTS_FILE_VERSION = 1;

/** How much of the message the key hashes, in code points or bytes. */
const KEY_CONTENT_PREFIX = 65_536;
const KEY_DIGEST_LENGTH = 16;
const MS_PER_DAY = 86_400_000;
const FILE_MODE = 0o600;
const TEMP_NAME_BYTES = 6;

const UNIT_SEPARATOR = '\u001F';
const INT_TEXT = /^-?\d+$/u;

/** One message's entry: unfinished attempts and the time of the last one. */
export interface AttemptEntry {
  count: number;
  /** ISO 8601 time with an offset (`datetime.isoformat()`). */
  last: string;
}

/**
 * UTF-8 with Python's `surrogatepass`: a lone surrogate takes three bytes
 * instead of failing (or becoming U+FFFD, as `TextEncoder` does).
 */
function encodeUtf8SurrogatePass(text: string): Uint8Array {
  const bytes: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    let code = text.charCodeAt(index);
    if (code >= 0xd8_00 && code <= 0xdb_ff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc_00 && next <= 0xdf_ff) {
        code = 0x1_00_00 + ((code - 0xd8_00) << 10) + (next - 0xdc_00);
        index += 1;
      }
    }
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x8_00) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x1_00_00) {
      bytes.push(
        0xe0 | (code >> 12),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return Uint8Array.from(bytes);
}

/** The first `count` code points of `text` (Python's `text[:count]`). */
function codePointPrefix(text: string, count: number): string {
  if (text.length <= count) {
    return text;
  }
  let units = 0;
  for (let taken = 0; taken < count && units < text.length; taken += 1) {
    const code = text.charCodeAt(units);
    const next = text.charCodeAt(units + 1);
    const pair =
      code >= 0xd8_00 && code <= 0xdb_ff && next >= 0xdc_00 && next <= 0xdf_ff;
    units += pair ? 2 : 1;
  }
  return text.slice(0, units);
}

/**
 * The store key of one message in one reports folder (parsedmarc's
 * `attempt_key`): the folder, the backend's message ID and a hash of the
 * message's first 64 KiB (code points of a string, bytes of a byte array).
 * The hash keeps a new message that reuses the UID of an old one (an IMAP
 * folder recreated with a new UIDVALIDITY) from inheriting the old one's
 * count.
 *
 * Unlike parsedmarc, a non-empty `mailboxIdentity` (`user@host:port` for
 * IMAP) leads the key, so two IMAP accounts sharing one attempts file and
 * folder names don't share counts. Without it the key is parsedmarc's.
 */
export function attemptKey(
  reportsFolder: string,
  messageId: MessageId,
  content: string | Uint8Array,
  mailboxIdentity = '',
): string {
  const raw =
    typeof content === 'string'
      ? encodeUtf8SurrogatePass(codePointPrefix(content, KEY_CONTENT_PREFIX))
      : content.subarray(0, KEY_CONTENT_PREFIX);
  const digest = createHash('sha256')
    .update(raw)
    .digest('hex')
    .slice(0, KEY_DIGEST_LENGTH);
  const key = [reportsFolder, String(messageId), digest].join(UNIT_SEPARATOR);
  return mailboxIdentity === ''
    ? key
    : `${mailboxIdentity}${UNIT_SEPARATOR}${key}`;
}

// --- datetime.fromisoformat() ----------------------------------------------

const ISO_DATE =
  /^(?:(?<year>\d{4})-(?<month>\d{2})-(?<day>\d{2})|(?<byear>\d{4})(?<bmonth>\d{2})(?<bday>\d{2})|(?<wyear>\d{4})-W(?<week>\d{2})(?:-(?<wday>\d))?|(?<bwyear>\d{4})W(?<bweek>\d{2})(?<bwday>\d)?)/u;
const ISO_TIME =
  /^(?<hour>\d{2})(?:(?<colon>:?)(?<minute>\d{2})(?:\k<colon>(?<second>\d{2})(?:[.,](?<fraction>\d+))?)?)?(?<tz>.*)$/u;
const ISO_OFFSET =
  /^\s*(?:(?<zulu>Z)|(?<sign>[+-])(?<hours>\d{2})(?:(?<colon>:?)(?<minutes>\d{2})(?:\k<colon>(?<seconds>\d{2})(?:[.,](?<fraction>\d{1,6}))?)?)?)$/u;

const HOURS_PER_DAY = 24;
const MINUTES_PER_HOUR = 60;
const SECONDS_PER_MINUTE = 60;
const MS_PER_SECOND = 1000;
const DAYS_PER_WEEK = 7;
const MAX_WEEK = 53;
const MAX_MONTH = 12;
const MICROSECOND_DIGITS = 6;

function daysInMonth(year: number, month: number): number {
  const date = new Date(0);
  date.setUTCFullYear(year, month, 0);
  return date.getUTCDate();
}

/** The date of ISO year/week/weekday, as [year, month, day], or null. */
function isoWeekDate(
  isoYear: number,
  week: number,
  weekday: number,
): [number, number, number] | null {
  if (week < 1 || week > MAX_WEEK || weekday < 1 || weekday > DAYS_PER_WEEK) {
    return null;
  }
  // Week 1 holds January 4th; weeks start on Monday.
  const jan4 = new Date(0);
  jan4.setUTCFullYear(isoYear, 0, 4);
  const jan4Weekday = jan4.getUTCDay() || DAYS_PER_WEEK;
  if (week === MAX_WEEK) {
    // Only years starting on a Thursday, or leap years starting on a
    // Wednesday, have 53 weeks.
    const jan1 = new Date(0);
    jan1.setUTCFullYear(isoYear, 0, 1);
    const jan1Weekday = jan1.getUTCDay() || DAYS_PER_WEEK;
    const leap = daysInMonth(isoYear, 2) === 29;
    const thursday = 4;
    const wednesday = 3;
    if (!(jan1Weekday === thursday || (leap && jan1Weekday === wednesday))) {
      return null;
    }
  }
  const date = new Date(jan4);
  date.setUTCDate(
    4 - jan4Weekday + 1 + (week - 1) * DAYS_PER_WEEK + weekday - 1,
  );
  return [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate()];
}

/**
 * The POSIX time in milliseconds of an aware ISO 8601 string Python's
 * `datetime.fromisoformat()` accepts; `null` when Python would raise or the
 * value is naive. Covers the extended and basic date, week date, time and
 * offset forms; a few rarer spellings Python also takes are refused.
 */
export function awareIsoTimestamp(text: string): number | null {
  const date = ISO_DATE.exec(text);
  if (date?.groups === undefined) {
    return null;
  }
  const groups = date.groups;
  let ymd: [number, number, number] | null;
  const weekYear = groups.wyear ?? groups.bwyear;
  if (weekYear === undefined) {
    ymd = [
      Number(groups.year ?? groups.byear),
      Number(groups.month ?? groups.bmonth),
      Number(groups.day ?? groups.bday),
    ];
  } else {
    ymd = isoWeekDate(
      Number(weekYear),
      Number(groups.week ?? groups.bweek),
      Number(groups.wday ?? groups.bwday ?? 1),
    );
  }
  if (ymd === null) {
    return null;
  }
  const [year, month, day] = ymd;
  if (
    year < 1 ||
    month < 1 ||
    month > MAX_MONTH ||
    day < 1 ||
    day > daysInMonth(year, month)
  ) {
    return null;
  }
  const rest = text.slice(date[0].length);
  // A date alone is naive.
  if (rest === '') {
    return null;
  }
  // Any one character separates the date from the time.
  const separatorLength = (rest.codePointAt(0) ?? 0) > 0xff_ff ? 2 : 1;
  const time = ISO_TIME.exec(rest.slice(separatorLength));
  if (time?.groups === undefined) {
    return null;
  }
  const hour = Number(time.groups.hour);
  const minute = Number(time.groups.minute ?? 0);
  const second = Number(time.groups.second ?? 0);
  const fraction = (time.groups.fraction ?? '')
    .slice(0, MICROSECOND_DIGITS)
    .padEnd(MICROSECOND_DIGITS, '0');
  const microsecond = Number(fraction);
  const midnightNextDay =
    hour === HOURS_PER_DAY && minute === 0 && second === 0 && microsecond === 0;
  if (
    (hour >= HOURS_PER_DAY && !midnightNextDay) ||
    minute >= MINUTES_PER_HOUR ||
    second >= SECONDS_PER_MINUTE
  ) {
    return null;
  }
  const offset = ISO_OFFSET.exec(time.groups.tz ?? '');
  if (offset?.groups === undefined) {
    return null;
  }
  let offsetMs = 0;
  if (offset.groups.zulu === undefined) {
    const offsetFraction = (offset.groups.fraction ?? '').padEnd(
      MICROSECOND_DIGITS,
      '0',
    );
    offsetMs =
      ((Number(offset.groups.hours) * MINUTES_PER_HOUR +
        Number(offset.groups.minutes ?? 0)) *
        SECONDS_PER_MINUTE +
        Number(offset.groups.seconds ?? 0)) *
        MS_PER_SECOND +
      Number(offsetFraction) / MS_PER_SECOND;
    if (
      offsetMs >=
        HOURS_PER_DAY * MINUTES_PER_HOUR * SECONDS_PER_MINUTE * MS_PER_SECOND ||
      Number(offset.groups.minutes ?? 0) >= MINUTES_PER_HOUR ||
      Number(offset.groups.seconds ?? 0) >= SECONDS_PER_MINUTE
    ) {
      return null;
    }
    if (offset.groups.sign === '-') {
      offsetMs = -offsetMs;
    }
  }
  const utc = new Date(0);
  utc.setUTCFullYear(year, month - 1, day);
  utc.setUTCHours(hour, minute, second, 0);
  return utc.getTime() + microsecond / MS_PER_SECOND - offsetMs;
}

// --- The store ---------------------------------------------------------------

// Python's `strerror` for the errors file writes hit most often; others
// use Node's description.
const STRERROR: Readonly<Record<string, string>> = {
  EACCES: 'Permission denied',
  EEXIST: 'File exists',
  EISDIR: 'Is a directory',
  ENOENT: 'No such file or directory',
  ENOSPC: 'No space left on device',
  ENOTDIR: 'Not a directory',
  EPERM: 'Operation not permitted',
  EROFS: 'Read-only file system',
};

/** Python's `str(OSError)` for a Node file system error. */
function osErrorText(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  const {
    code,
    path: source,
    dest,
  } = error as NodeJS.ErrnoException & {
    dest?: string;
  };
  const errno =
    code === undefined
      ? undefined
      : osConstants.errno[code as keyof typeof osConstants.errno];
  if (code === undefined || errno === undefined) {
    return error.message;
  }
  const described = /^[A-Z]+: (?<text>[^,]*)/u.exec(error.message)?.groups
    ?.text;
  const strerror =
    STRERROR[code] ??
    (described === undefined
      ? code
      : described.charAt(0).toUpperCase() + described.slice(1));
  let text = `[Errno ${errno}] ${strerror}`;
  if (source !== undefined) {
    text += `: ${pyRepr(source)}`;
    if (dest !== undefined) {
      text += ` -> ${pyRepr(dest)}`;
    }
  }
  return text;
}

/** Python's string order (by code point), for `sort_keys`. */
function compareCodePoints(left: string, right: string): number {
  const leftPoints = [...left];
  const rightPoints = [...right];
  const length = Math.min(leftPoints.length, rightPoints.length);
  for (let index = 0; index < length; index += 1) {
    const difference =
      (leftPoints[index]?.codePointAt(0) ?? 0) -
      (rightPoints[index]?.codePointAt(0) ?? 0);
    if (difference !== 0) {
      return difference;
    }
  }
  return leftPoints.length - rightPoints.length;
}

/**
 * The `attempts` mapping of a version 1 file, or `null` when the text is
 * not one (parsedmarc's `_parse_attempts`). `count` must be an int of at
 * least 1 (not a float or a bool), `last` an aware ISO 8601 time.
 */
function parseAttempts(raw: Uint8Array): Map<string, AttemptEntry> | null {
  let document: unknown;
  try {
    const text = new TextDecoder('utf-8', {
      fatal: true,
      ignoreBOM: false,
    }).decode(raw);
    document = pyJsonLoads(text, { exactNumbers: true });
  } catch {
    // Invalid UTF-8 or JSON: ValueErrors in Python.
    return null;
  }
  if (!isPlainObject(document)) {
    return null;
  }
  const version = Object.hasOwn(document, 'version')
    ? document.version
    : undefined;
  // Python's `!=`: 1, 1.0 and true all equal 1.
  const versionValue =
    version instanceof PyJsonNumber ? Number(version.text) : version;
  if (versionValue !== ATTEMPTS_FILE_VERSION && versionValue !== true) {
    return null;
  }
  const attempts = Object.hasOwn(document, 'attempts')
    ? document.attempts
    : undefined;
  if (!isPlainObject(attempts)) {
    return null;
  }
  const entries = new Map<string, AttemptEntry>();
  for (const [key, entry] of Object.entries(attempts)) {
    if (!isPlainObject(entry)) {
      return null;
    }
    const count = Object.hasOwn(entry, 'count') ? entry.count : undefined;
    const last = Object.hasOwn(entry, 'last') ? entry.last : undefined;
    // An int is written without a fraction or exponent.
    const countText = count instanceof PyJsonNumber ? count.text : null;
    if (countText === null || !INT_TEXT.test(countText)) {
      return null;
    }
    const countValue = Number(countText);
    if (countValue < 1 || typeof last !== 'string') {
      return null;
    }
    if (awareIsoTimestamp(last) === null) {
      return null;
    }
    entries.set(key, { count: countValue, last });
  }
  return entries;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof PyJsonNumber)
  );
}

/**
 * Unfinished parse attempts per message, persisted in a JSON file
 * (parsedmarc's `AttemptStore`). The file holds
 * `{"version": 1, "attempts": {key: {"count": n, "last": "<ISO 8601 time>"}}}`.
 * A missing file is an empty store; a file that can't be read or doesn't
 * have that shape is logged as a warning and replaced on the next write.
 *
 * Synchronous on purpose: an attempt must be on disk before the parse it
 * guards starts, and nothing else runs between the write and the parse.
 */
export class AttemptStore {
  readonly path: string;
  /** False once a write failed: the store does nothing more in this batch. */
  enabled = true;
  private attempts = new Map<string, AttemptEntry>();

  constructor(filePath: string) {
    this.path = filePath;
    this.load();
  }

  /**
   * Read the file, replacing the store's entries. Entries whose last
   * attempt is older than {@link ATTEMPTS_PRUNE_AFTER_DAYS} are dropped.
   */
  load(): void {
    this.attempts = new Map();
    let raw: Uint8Array;
    try {
      raw = readFileSync(this.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return;
      }
      logger.warning(
        `Could not read attempts file ${this.path}: ${osErrorText(error)}; starting empty`,
      );
      return;
    }
    const attempts = parseAttempts(raw);
    if (attempts === null) {
      logger.warning(
        `Attempts file ${this.path} is not a version ${ATTEMPTS_FILE_VERSION} attempts file; starting empty`,
      );
      return;
    }
    const cutoff = Date.now() - ATTEMPTS_PRUNE_AFTER_DAYS * MS_PER_DAY;
    for (const [key, entry] of attempts) {
      if ((awareIsoTimestamp(entry.last) ?? 0) >= cutoff) {
        this.attempts.set(key, entry);
      }
    }
  }

  /** The number of unfinished attempts recorded for `key`. */
  count(key: string): number {
    return this.attempts.get(key)?.count ?? 0;
  }

  /** The keys with an entry, for tests and tools. */
  keys(): string[] {
    return [...this.attempts.keys()];
  }

  /**
   * Count one more attempt for `key` and write the file. Returns the new
   * count, or `0` when the store is off.
   */
  record(key: string): number {
    if (!this.enabled) {
      return 0;
    }
    const count = this.count(key) + 1;
    this.attempts.set(key, {
      count,
      last: PyDateTime.now(true).isoformat(),
    });
    if (!this.flush()) {
      return 0;
    }
    return count;
  }

  /** Forget `key` and write the file, if it had an entry. */
  clear(key: string): void {
    if (!this.enabled || !this.attempts.has(key)) {
      return;
    }
    this.attempts.delete(key);
    this.flush();
  }

  /** The file's text: `json.dumps(..., sort_keys=True)`. */
  private serialize(): string {
    const keys = [...this.attempts.keys()].toSorted(compareCodePoints);
    const items = keys.map(key => {
      const entry = this.attempts.get(key) as AttemptEntry;
      return `${pyJsonDumps(key)}: {"count": ${entry.count}, "last": ${pyJsonDumps(entry.last)}}`;
    });
    return `{"attempts": {${items.join(', ')}}, "version": ${ATTEMPTS_FILE_VERSION}}`;
  }

  /** Write the store atomically; on failure, log and turn it off. */
  private flush(): boolean {
    const directory = path.dirname(path.resolve(this.path));
    const body = new TextEncoder().encode(this.serialize());
    let tempPath: string | null = null;
    try {
      mkdirSync(directory, { recursive: true });
      // Like mkstemp: a new file only its owner can read, which the rename
      // carries over to the attempts file.
      const candidate = path.join(
        directory,
        `.attempts-${randomBytes(TEMP_NAME_BYTES).toString('hex')}.tmp`,
      );
      const descriptor = openSync(candidate, 'wx', FILE_MODE);
      tempPath = candidate;
      try {
        let written = 0;
        while (written < body.length) {
          written += writeSync(descriptor, body, written);
        }
        fsyncSync(descriptor);
      } finally {
        closeSync(descriptor);
      }
      renameSync(tempPath, this.path);
    } catch (error) {
      if (tempPath !== null) {
        try {
          unlinkSync(tempPath);
        } catch {
          // Already gone, or the directory is unwritable.
        }
      }
      this.enabled = false;
      logger.error(
        `Could not write attempts file ${this.path}: ${osErrorText(error)}; crashed-message protection is disabled for the rest of this batch`,
      );
      return false;
    }
    return true;
  }
}
