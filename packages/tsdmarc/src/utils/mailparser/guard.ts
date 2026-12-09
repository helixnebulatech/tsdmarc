// Port of mail-parser 4.14.0's nets for unexpected exceptions
// (`UnitGuard`, `literal_text()`, `bounded_lines()` of `mailparser/utils.py`):
// a unit of the message (a header occurrence, a Received hop, a MIME part)
// that fails with an error the parser did not expect becomes a
// `ParserErrorDefect` instead of ending the parse.

import { getLogger } from '../../log';
import { pyDecode, pyEncode, UnicodeError } from '../py-codecs';
import { RecursionError } from '../py-email/errors';
import { pyLen, pySliceStart } from '../py-str';
import { MailParserError } from './exceptions';

const log = getLogger('mailparser');

/** Bounds of the text a failed unit reports (`PARSER_ERROR_*_LIMIT`). */
export const PARSER_ERROR_RAW_LIMIT = 1024;
export const PARSER_ERROR_DETAIL_LIMIT = 200;

const LONE_SURROGATE =
  /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/u;
const LONE_SURROGATES =
  /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/gu;

/** `str.encode("utf-8", "backslashreplace").decode("utf-8")`. */
export function backslashReplace(text: string): string {
  return text.replaceAll(
    LONE_SURROGATES,
    char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/** Whether `text` holds a code unit that is no Unicode scalar value. */
export function hasLoneSurrogate(text: string): boolean {
  return LONE_SURROGATE.test(text);
}

/**
 * `literal_text()`: surrogate-escaped octets read back as UTF-8, the ones
 * that are not valid UTF-8 as `\xNN`, other surrogates as `\uXXXX`.
 */
export function literalText(value: string): string {
  if (!hasLoneSurrogate(value)) {
    return value;
  }
  let octets: Uint8Array;
  try {
    octets = pyEncode(value, 'utf-8', 'surrogateescape');
  } catch (error) {
    if (!(error instanceof UnicodeError)) {
      throw error;
    }
    return backslashReplace(value);
  }
  return pyDecode(octets, 'utf-8', 'backslashreplace');
}

/** Python's `text[:limit]`, in code points. */
function head(text: string, limit: number): string {
  return pySliceStart(text, limit);
}

/** `BoundedText`: text already bounded, with whether it was cut. */
export interface BoundedText {
  text: string;
  truncated: boolean;
}

/** `bounded_lines()`: each line escaped, then cut to `limit` characters. */
export function boundedLines(
  lines: readonly string[],
  limit: number,
): BoundedText {
  const shown: string[] = [];
  let cut = false;
  for (const line of lines) {
    let text = literalText(head(line, limit));
    if (pyLen(text) > limit || pyLen(line) > limit) {
      cut = true;
    }
    if (pyLen(text) > limit) {
      text = head(text, limit);
      const start = text.lastIndexOf('\\');
      // Python's `rfind()` counts code points; `slice()` needs the offset.
      if (start !== -1 && pyLen(text.slice(0, start)) > limit - 6) {
        text = text.slice(0, start);
      }
    }
    shown.push(text);
  }
  return { text: shown.join('\n'), truncated: cut };
}

/** One `parser_error_defects` entry. */
export interface ParserErrorDiagnostic {
  reason: 'unexpected-parser-error';
  unit: string;
  header: string | null;
  occurrence: number | null;
  part: number | null;
  raw: string;
  truncated: boolean;
  recovered: false;
  exception: string;
  detail: string;
}

/** Where a failed unit is reported (`_record_parser_error`). */
export type ParserErrorSink = (defect: ParserErrorDiagnostic) => void;

/** What a unit is: its kind, and the header, occurrence and part it is. */
export interface UnitInfo {
  header?: string | null;
  occurrence?: number | null;
  part?: number | null;
  raw?: string | BoundedText;
}

/**
 * An error's `message` or `name` when it is a string: anything can be
 * thrown, and reporting it must not throw in turn.
 */
function stringProperty(error: Error, key: 'message' | 'name'): string | null {
  try {
    const value: unknown = error[key];
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

/** The engine running out of stack: Python's `RecursionError`. */
export function isStackOverflow(error: unknown): boolean {
  return (
    error instanceof RangeError &&
    (stringProperty(error, 'message')?.includes(
      'Maximum call stack size exceeded',
    ) ??
      false)
  );
}

/**
 * `PASS_THROUGH_ERRORS`: the hierarchy, the stack (and, in Python, memory)
 * keep their own handling.
 */
export function isPassThroughError(error: unknown): boolean {
  return (
    !(error instanceof Error) ||
    error instanceof MailParserError ||
    error instanceof RecursionError ||
    isStackOverflow(error)
  );
}

/** The class name Python would print for `error`. */
export function errorClassName(error: unknown): string {
  if (!(error instanceof Error)) {
    return typeof error;
  }
  return stringProperty(error, 'name') ?? error.constructor.name;
}

/** `str(exc)`: empty for an error without a string message. */
export function errorDetail(error: unknown): string {
  if (error instanceof Error) {
    return stringProperty(error, 'message') ?? '';
  }
  try {
    return String(error);
  } catch {
    return '';
  }
}

/**
 * `with UnitGuard(unit, sink, ...)`: run `body`; an unexpected error is
 * logged, reported to `sink` and swallowed (`failed` is then true). Without
 * a sink every error propagates.
 */
export function runUnit(
  unit: string,
  sink: ParserErrorSink | null | undefined,
  info: UnitInfo,
  body: () => void,
): boolean {
  try {
    body();
    return false;
  } catch (error) {
    if (sink === null || sink === undefined || isPassThroughError(error)) {
      throw error;
    }
    const header = info.header ?? null;
    const occurrence = info.occurrence ?? null;
    const part = info.part ?? null;
    log.error(
      `Unexpected ${errorClassName(error)} in unit ${unit} (header ${header === null ? 'None' : `'${header}'`}, occurrence ${occurrence ?? 'None'}, part ${part ?? 'None'})`,
      { error },
    );
    const raw = info.raw ?? '';
    const text = typeof raw === 'string' ? raw : raw.text;
    const truncated =
      pyLen(text) > PARSER_ERROR_RAW_LIMIT ||
      (typeof raw !== 'string' && raw.truncated);
    sink({
      reason: 'unexpected-parser-error',
      unit,
      header,
      occurrence,
      part,
      raw: head(
        literalText(head(text, PARSER_ERROR_RAW_LIMIT)),
        PARSER_ERROR_RAW_LIMIT,
      ),
      truncated,
      recovered: false,
      exception: errorClassName(error),
      detail: head(
        literalText(head(errorDetail(error), PARSER_ERROR_DETAIL_LIMIT)),
        PARSER_ERROR_DETAIL_LIMIT,
      ),
    });
    return true;
  }
}
