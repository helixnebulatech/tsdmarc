// Port of mail-parser 4.14.0's `RecoveringMessage` and `RECOVERING_POLICY`
// (`mailparser/utils.py`), as they act on a message parsed from a `str`:
// every part mail-parser parses is a `RecoveringMessage`, which reads a
// malformed RFC 2231 parameter list as Python 3.14.10 does (and diagnoses
// it), refuses charset names outside RFC 2978, and is written back by the
// generator with its headers as stored. The messages parsedmarc parses
// itself (and mailsuite's `check_message_limits()`) stay plain compat32
// `Message`s.

import { PY_INT_MAX_STR_DIGITS } from '../../internal/int-max-str-digits';
import { PyValueError } from '../../internal/py';
import {
  EmbeddedNullError,
  LookupError,
  pyDecode,
  pyEncode,
  UnicodeError,
} from '../py-codecs';
import { hasSurrogates, sanitizeHeaderValue } from '../py-email/charset';
import { Message, parseParam } from '../py-email/message';
import {
  collapseRfc2231Value,
  decodeParams,
  type ParamValue,
  quote,
  rawUnicodeEscape,
  unquote,
} from '../py-email/utils';
import { pyIsSpace, pyRepr, pyRStrip, pySliceStart, pyStrip } from '../py-str';
import { isCharsetName, isPunycode } from './addresses';

/**
 * `InvalidCharsetName`: a sender-chosen charset name outside RFC 2978
 * section 2.3. A `LookupError`, so every recovery for a charset that names
 * no codec applies.
 */
export class InvalidCharsetName extends LookupError {
  override name = 'InvalidCharsetName';
}

/** `PunycodeCharset`: a charset that resolves to the punycode codec. */
export class PunycodeCharset extends InvalidCharsetName {
  override name = 'PunycodeCharset';
}

/** How much of an ill-formed charset name its error quotes. */
const MAX_SHOWN_CHARSET = 41;

/** `checked_charset()`: the name, when it is safe to look up. */
export function checkedCharset(name: string): string {
  if (!isCharsetName(name)) {
    throw new InvalidCharsetName(
      `ill-formed charset name: ${pyRepr(pySliceStart(name, MAX_SHOWN_CHARSET))}`,
    );
  }
  if (isPunycode(name)) {
    throw new PunycodeCharset('punycode is no charset for message text');
  }
  return name;
}

/** `_checked_param()`: check the charset of an RFC 2231 value. */
export function checkedParam(value: ParamValue): void {
  if (typeof value !== 'string' && value[0]) {
    checkedCharset(value[0]);
  }
}

/**
 * Python's `(LookupError, UnicodeError, ValueError)`: what a codec named by
 * the sender raises when it cannot be applied (`_CHARSET_ERRORS`).
 */
export function isCharsetError(error: unknown): error is Error {
  return (
    error instanceof LookupError ||
    error instanceof UnicodeError ||
    error instanceof EmbeddedNullError ||
    error instanceof PyValueError
  );
}

const RFC2231_CONTINUATION =
  /^(?<name>[A-Za-z0-9_]+)\*(?:(?<num>[0-9]+)\*?)?$/u;

type Section = [number: bigint | null, name: string, text: string];

/**
 * `_renumbered()`: the sections of malformed continued parameters (with and
 * without a number, a number repeated, several without one) numbered again
 * from 0 as Python 3.14.10 orders them, and the parameters whose number
 * `int()` refuses kept literal. `null` when no parameter is malformed.
 */
function renumbered(
  pairs: readonly (readonly [string, string])[],
): [decodable: [string, string][], literal: [string, string][]] | null {
  const decodable: [string, string][] = [];
  const literal: [string, string][] = [];
  const sections = new Map<string, Section[]>();
  for (const [name, text] of pairs) {
    const match = name.includes('*') ? RFC2231_CONTINUATION.exec(name) : null;
    if (match?.groups === undefined) {
      decodable.push([name, text]);
      continue;
    }
    const digits = match.groups.num;
    if (digits !== undefined && digits.length > PY_INT_MAX_STR_DIGITS) {
      literal.push([name, `"${quote(unquote(text))}"`]);
      continue;
    }
    const base = match.groups.name ?? '';
    const found = sections.get(base) ?? [];
    found.push([digits === undefined ? null : BigInt(digits), name, text]);
    sections.set(base, found);
  }
  let malformed = literal.length > 0;
  for (const [base, found] of sections) {
    const numbers = new Set(found.map(([number]) => number));
    const repeated = numbers.size < found.length;
    const mixed = numbers.has(null) && numbers.size > 1;
    if (!(repeated || mixed)) {
      for (const [, name, text] of found) {
        decodable.push([name, text]);
      }
      continue;
    }
    malformed = true;
    const kept = numbers.has(0n)
      ? found.filter(([number]) => number !== null)
      : found;
    // A stable sort, as Python's.
    const sorted = kept.toSorted(([a], [b]) => {
      const left = a ?? 0n;
      const right = b ?? 0n;
      return left < right ? -1 : left > right ? 1 : 0;
    });
    for (const [index, [, name, text]] of sorted.entries()) {
      const encoded = name.endsWith('*') ? '*' : '';
      decodable.push([`${base}*${index}${encoded}`, text]);
    }
  }
  return malformed ? [decodable, literal] : null;
}

/** `_read_params()`: a parameter list as the email package reads it. */
export function readParams(value: string): {
  params: [string, ParamValue][];
  malformed: boolean;
} {
  const pairs: [string, string][] = parseParam(value).map(item => {
    const equals = item.indexOf('=');
    return equals === -1
      ? [pyStrip(item), '']
      : [pyStrip(item.slice(0, equals)), pyStrip(item.slice(equals + 1))];
  });
  const [first, ...rest] = pairs;
  const repaired = value.includes('*') ? renumbered(rest) : null;
  if (first === undefined) {
    return { params: [], malformed: false };
  }
  if (repaired === null) {
    return { params: decodeParams(pairs), malformed: false };
  }
  const [decodable, literal] = repaired;
  return {
    params: [...decodeParams([first, ...decodable]), ...literal],
    malformed: true,
  };
}

const REPLACEMENT = '�';
const ESCAPES = /[\udc80-\udcff]/u;

/**
 * `_decoded_boundary()`: the boundary, also when its RFC 2231 charset
 * cannot decode it (its percent-decoded octets as Latin-1 text).
 */
export function decodedBoundary(
  part: Message,
  defects?: string[],
): string | undefined {
  const value = part.getParam('boundary');
  if (value === undefined) {
    return undefined;
  }
  try {
    checkedParam(value);
    return pyRStrip(collapseRfc2231Value(value));
  } catch (error) {
    if (!isCharsetError(error) || typeof value === 'string') {
      throw error;
    }
    defects?.push(`invalid-boundary-parameter: raw=${paramRepr(value)}`);
    return pyRStrip(unquote(value[2]));
  }
}

/** Python's `repr()` of a parameter value: a str or a 3-tuple. */
export function paramRepr(value: ParamValue | undefined): string {
  if (value === undefined) {
    return 'None';
  }
  if (typeof value === 'string') {
    return pyRepr(value);
  }
  const items = value.map(item => (item === null ? 'None' : pyRepr(item)));
  return `(${items.join(', ')})`;
}

/** `RecoveringMessage`: a part whose parameters can always be read. */
export class RecoveringMessage extends Message {
  /** The generator writes a declared empty boundary as it is. */
  override get keepsEmptyBoundary(): boolean {
    return true;
  }

  /** `RecoveringPolicy.fold()` without a line length limit. */
  override foldHeader(name: string, value: string): string {
    return recoveringFold(name, value);
  }

  /**
   * `RecoveringPolicy.header_fetch_parse()`: a value whose surrogates are
   * not all escaped octets reads as the text it is.
   */
  protected override fetchValue(value: string): string {
    if (!hasSurrogates(value)) {
      return value;
    }
    try {
      return sanitizeHeaderValue(value);
    } catch (error) {
      if (error instanceof UnicodeError) {
        return value;
      }
      throw error;
    }
  }

  protected override getParamsPreserve(
    header: string,
  ): [string, ParamValue][] | undefined {
    const value = this.get(header);
    if (value === undefined) {
      return undefined;
    }
    return readParams(value).params;
  }

  /**
   * `get_boundary()`: decoded with a charset check; the octets of a
   * boundary the fetched header lost (U+FFFD) are read from the stored
   * Content-Type.
   */
  override getBoundary(): string | undefined {
    let boundary = decodedBoundary(this);
    if (boundary?.includes(REPLACEMENT)) {
      const stored = this.storedContentType();
      if (stored !== null) {
        boundary = decodedBoundary(stored);
      }
    }
    return boundary;
  }

  /** `_stored_content_type()`: the first Content-Type, unfetched. */
  private storedContentType(): Message | null {
    const raw = this.rawItems().find(
      ([name]) => name.toLowerCase() === 'content-type',
    )?.[1];
    if (raw === undefined || !ESCAPES.test(raw)) {
      return null;
    }
    const stored = new StoredMessage();
    stored.set('Content-Type', raw);
    return stored;
  }

  /** `get_content_charset()`, refusing an ill-formed name. */
  override getContentCharset(): string | undefined {
    const value = this.getParam('charset');
    if (value === undefined) {
      return undefined;
    }
    let charset: string;
    if (typeof value === 'string') {
      charset = value;
    } else {
      // RFC 2231: the text is decoded with the charset it names.
      checkedParam(value);
      try {
        charset = pyDecode(rawUnicodeEscape(value[2]), value[0] || 'us-ascii');
      } catch (error) {
        if (!(error instanceof LookupError || error instanceof UnicodeError)) {
          throw error;
        }
        charset = value[2];
      }
      for (let index = 0; index < charset.length; index += 1) {
        if (charset.charCodeAt(index) >= 0x80) {
          // Nothing was declared that can be read: as `Message`.
          return undefined;
        }
      }
    }
    return checkedCharset(charset).toLowerCase();
  }

  /**
   * `set_payload()` for the generator's copy of an 8-bit part: an RFC 2231
   * charset is the codec it names (`get_content_charset()`, which refuses
   * a name outside RFC 2978 or punycode).
   *
   * mail-parser also checks a plain charset name here, and its
   * `as_string_safe()` then writes the octets as they are; that fallback is
   * not ported (see architecture item 19), so a plain name keeps
   * `Message`'s path. Only lone surrogates reach this, which
   * `parseEmail()` never passes.
   */
  override setPayloadForParam(payload: string, charset: ParamValue): void {
    if (typeof charset === 'string') {
      super.setPayloadForParam(payload, charset);
      return;
    }
    const name = this.getContentCharset();
    if (name === undefined) {
      // Without a charset the payload would be stored as it is, and
      // written with an empty transfer encoding.
      throw new LookupError('RFC 2231 charset is not a codec name');
    }
    this.setPayload(payload, name);
  }

  /** `get_filename()`, refusing an ill-formed RFC 2231 charset. */
  override getFilename(): string | undefined {
    let value = this.getParam('filename', 'content-disposition');
    if (value === undefined) {
      value = this.getParam('name', 'content-type');
    }
    if (value === undefined) {
      return undefined;
    }
    checkedParam(value);
    return pyStrip(collapseRfc2231Value(value));
  }
}

/** `_RawPolicy`: values fetched exactly as stored. */
class StoredMessage extends RecoveringMessage {
  protected override fetchValue(value: string): string {
    return value;
  }
}

const LINE_BREAK = /\r\n|\r|\n/u;
// The ASCII characters `str.splitlines()` breaks at that the feed parser
// does not.
// oxlint-disable-next-line no-control-regex -- U+001C-U+001E are line boundaries in Python.
const SPLITLINES_ONLY = /[\v\f\u001c-\u001e]/u;
// oxlint-disable-next-line no-control-regex -- every ASCII code point, controls included.
const NON_ASCII = /[^\0-\u007f]/u;

/**
 * `_compat_lines()`: the lines of an ASCII value as compat32 writes them
 * when it does not fold.
 */
function compatLines(lines: readonly string[]): string[] {
  const written: string[] = [];
  for (const [number, original] of lines.entries()) {
    let line = original;
    if (
      lines.length > 1 &&
      line.endsWith(' ') &&
      !line.endsWith('  ') &&
      !line.endsWith('\t ')
    ) {
      line = line.slice(0, -1);
    }
    if (number === 0 || (line && !pyIsSpace(line))) {
      written.push(line);
    } else if (line) {
      written[written.length - 1] += line;
    }
  }
  return written;
}

/**
 * `RecoveringPolicy.fold()` without a line length limit (as the generator
 * writes headers for `as_string()`): the value as stored, its line breaks
 * written as `\n`, and every line after the first made a continuation.
 */
export function recoveringFold(name: string, value: string): string {
  const asciiValue = !NON_ASCII.test(value) && !SPLITLINES_ONLY.test(value);
  let lines = value.split(LINE_BREAK);
  if (
    lines
      .slice(1)
      .some(line => !(line.startsWith(' ') || line.startsWith('\t')))
  ) {
    lines = [
      lines[0] ?? '',
      ...lines
        .slice(1)
        .map(line =>
          line.startsWith(' ') || line.startsWith('\t') ? line : ` ${line}`,
        ),
    ];
  }
  if (asciiValue) {
    lines = compatLines(lines);
  }
  return `${name}: ${lines.join('\n')}\n`;
}

/**
 * Python's `str.encode("ascii", "surrogateescape")` succeeds: ASCII and
 * escaped octets only.
 */
export function isAsciiOrEscapes(text: string): boolean {
  try {
    pyEncode(text, 'ascii', 'surrogateescape');
    return true;
  } catch (error) {
    if (error instanceof UnicodeError) {
      return false;
    }
    throw error;
  }
}
