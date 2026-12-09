// Port of mail-parser 4.14.0 (`mailparser/core.py` and the helpers of
// `mailparser/utils.py` it uses) for `parse_from_string()`.
//
// The output mirrors `json.loads(parser.mail_json)` and
// `json.loads(parser.headers_json)`: plain objects with mail-parser's own
// (snake_case / header-name) keys, address tuples as two-item arrays and
// datetimes as ISO strings. Python builds `mail` by iterating a `set`, so
// its key order (and the order of `to_domains` and `defects_categories`)
// varies between runs; here it is deterministic.
//
// Not ported, because parsedmarc never reads them: the MIME tree
// (`mime_tree`, `structure.py`), `message_as_string`, the sender IP walk
// (`get_server_ipaddress()`), `write_attachments()`, the bytes, file and
// Outlook factories, and the flattening fallback of `as_string_safe()`
// (the generator here never refuses a part parsed from a string).

import { randomInt } from 'node:crypto';

import { PyValueError } from '../../internal/py';
import { getLogger } from '../../log';
import { b64encode } from '../py-binascii';
import { pyDecode, pyEncode, UnicodeEncodeError } from '../py-codecs';
import { HeaderParseError, RecursionError } from '../py-email/errors';
import { boundedAsString } from '../py-email/generator';
import { decodeHeader } from '../py-email/header';
import type { Message } from '../py-email/message';
import { type MaxNesting, messageFromString } from '../py-email/parser';
import {
  type AddressPair,
  collapseRfc2231Value,
  type ParamValue,
  unquote,
} from '../py-email/utils';
import {
  PY_WS_CLASS,
  pyIsSpace,
  pyLen,
  pyRepr,
  pyRStrip,
  pySliceStart,
  pyStrip,
} from '../py-str';
import {
  type AddressDiagnostic,
  type EncodedWordMatch,
  encodedWordCharset,
  getAddresses,
  hasControlCharacters,
  hasInvalidEncodedText,
  hasSpacedEncodedText,
  isDelimited,
} from './addresses';
import {
  type DateDiagnostic,
  dateDiagnostics,
  parseMailDate,
  type UtcDateTime,
  utcIsoformat,
} from './dates';
import {
  MailParserRecursionError,
  MailParserUnexpectedError,
} from './exceptions';
import {
  backslashReplace,
  boundedLines,
  type BoundedText,
  errorClassName,
  errorDetail,
  hasLoneSurrogate,
  isPassThroughError,
  literalText,
  PARSER_ERROR_DETAIL_LIMIT,
  PARSER_ERROR_RAW_LIMIT,
  type ParserErrorDiagnostic,
  runUnit,
} from './guard';
import {
  type ReceivedDiagnostic,
  type ReceivedHop,
  receivedsParsing,
} from './received';
import {
  checkedCharset,
  checkedParam,
  decodedBoundary,
  InvalidCharsetName,
  isCharsetError,
  paramRepr,
  PunycodeCharset,
  readParams,
  RecoveringMessage,
} from './recovering';
import { SerializationBudget, SerializationLimitError } from './serialization';

const log = getLogger('mailparser');

/** Address headers mail-parser parses into `(name, address)` pairs. */
export const ADDRESSES_HEADERS: readonly string[] = [
  'bcc',
  'cc',
  'delivered-to',
  'from',
  'reply-to',
  'to',
];
const ADDRESS_HEADER_SET: ReadonlySet<string> = new Set(ADDRESSES_HEADERS);

const OTHERS_PARTS: readonly string[] = [
  'attachments',
  'body',
  'date',
  'message-id',
  'received',
  'subject',
  'timezone',
  'to_domains',
  'user-agent',
  'x-mailer',
  'x-original-to',
];

const COMPUTED_PARTS: ReadonlySet<string> = new Set([
  'attachments',
  'body',
  'date',
  'received',
  'timezone',
  'to_domains',
]);

const RESERVED_MAIL_KEYS: ReadonlySet<string> = new Set([
  'defects',
  'defects_categories',
  'has_defects',
  'address_header_defects',
  'received_header_defects',
  'date_header_defects',
  'header_decoding_defects',
  'resource_limit_defects',
  'parser_error_defects',
]);

const EPILOGUE_DEFECT = 'StartBoundaryNotFoundDefect';
const BODY_SEPARATOR = '\n--- mail_boundary ---\n';
const MIME_VIEW_HEADERS: ReadonlySet<string> = new Set([
  'content-type',
  'content-disposition',
  'content-id',
  'content-transfer-encoding',
]);
const PARAMETER_HEADERS: ReadonlySet<string> = new Set([
  'content-type',
  'content-disposition',
]);

/** One attachment as mail-parser reports it. */
export interface MailParserAttachment {
  filename: string;
  safe_filename: string | null;
  payload: string;
  binary: boolean;
  mail_content_type: string;
  'content-id': string;
  'content-disposition': string;
  charset: string | null;
  content_transfer_encoding: string;
}

/** A header value: decoded text, several of them, or address pairs. */
export type HeaderValue = string | string[] | [string, string][];

/**
 * A longer run of consecutive combining marks is left alone by {@link nfc}.
 * ICU reorders marks with an insertion sort: 80,000 marks take 26 s, and at
 * this length a whole email stays linear. No language needs a run this long.
 * The lookbehind only starts matching where a run starts.
 */
const LONG_MARK_RUN = /(?<!\p{M})\p{M}{129}/u;

/** `normalize("NFC", text)`, except for {@link LONG_MARK_RUN} (Python's sort is linear). */
function nfc(text: string): string {
  return LONG_MARK_RUN.test(text) ? text : text.normalize('NFC');
}

/** `ported_string()` for text: NFC-normalized, `''` for missing values. */
function portedString(value: string | null | undefined): string {
  return value ? nfc(value) : '';
}

/** `_ENCODED_WORD_RE`: each component stops at a question mark. */
const ENCODED_WORD = new RegExp(
  `=\\?([^?${PY_WS_CLASS}]+)\\?([bBqQ])\\?([^?${PY_WS_CLASS}]*)\\?=`,
  'gu',
);
/** `_SPACED_ENCODED_WORD_RE`: white space allowed in the encoded-text. */
const SPACED_ENCODED_WORD = new RegExp(
  `=\\?([^?${PY_WS_CLASS}]+)\\?([bBqQ])\\?([^?]*)\\?=`,
  'gu',
);
// Text kept around a glued encoded word in a diagnostic, per side.
const GLUE_CONTEXT = 16;

/** `HeaderDiagnostic`: evidence about the encoded words of one value. */
export interface HeaderDiagnostic {
  reason: string;
  raw: string;
  detail: string;
  /** The value could not be decoded and stays literal. */
  failed: boolean;
}

/**
 * `_glued_span()`: an encoded word with the text glued to it, at most
 * {@link GLUE_CONTEXT} code points on each side.
 */
function gluedSpan(source: string, start: number, end: number): string {
  // Two code units per code point at most.
  const before = [
    ...source.slice(Math.max(0, start - 2 * GLUE_CONTEXT), start),
  ];
  let left = before.length;
  while (left > Math.max(0, before.length - GLUE_CONTEXT)) {
    if (pyIsSpace(before[left - 1] ?? ' ')) {
      break;
    }
    left -= 1;
  }
  const after = [...source.slice(end, end + 2 * GLUE_CONTEXT)];
  let right = 0;
  while (right < Math.min(after.length, GLUE_CONTEXT)) {
    if (pyIsSpace(after[right] ?? ' ')) {
      break;
    }
    right += 1;
  }
  return (
    before.slice(left).join('') +
    source.slice(start, end) +
    after.slice(0, right).join('')
  );
}

/**
 * `_encoded_word_flaws()`: encoded words that break RFC 2047 without
 * stopping decoding, one per reason, in order of finding.
 */
function encodedWordFlaws(source: string): Map<string, string> {
  const flaws = new Map<string, string>();
  for (const match of source.matchAll(SPACED_ENCODED_WORD)) {
    const word = match as unknown as EncodedWordMatch;
    const end = match.index + match[0].length;
    if (hasSpacedEncodedText(word)) {
      if (!flaws.has('invalid-encoded-word')) {
        flaws.set('invalid-encoded-word', match[0]);
      }
    } else if (
      !flaws.has('undelimited-encoded-word') &&
      !isDelimited(source, match.index, end, true, true)
    ) {
      flaws.set(
        'undelimited-encoded-word',
        gluedSpan(source, match.index, end),
      );
    }
  }
  return flaws;
}

/**
 * `_header_text_chunks()`: encoded words decoded, literal spans kept.
 * `flaws` receives the first word whose decoded text holds a control
 * character.
 */
function headerTextChunks(source: string, flaws: Map<string, string>): string {
  let output = '';
  let position = 0;
  for (const match of source.matchAll(ENCODED_WORD)) {
    const literal = source.slice(position, match.index);
    // Only ASCII folding whitespace between encoded words disappears.
    if (!position || pyStrip(literal, ' \t\r\n')) {
      output += literal;
    }
    const word = match as unknown as EncodedWordMatch;
    if (hasInvalidEncodedText(word)) {
      throw new PyValueError('invalid base64 payload in encoded word');
    }
    checkedCharset(encodedWordCharset(word));
    for (const [data, charset] of decodeHeader(match[0])) {
      let text: string;
      if (typeof data === 'string') {
        text = data;
      } else {
        // RFC 2231 language metadata is not part of the codec name.
        const encoding = (charset || 'utf-8').split('*', 1)[0] ?? '';
        text = pyDecode(data, encoding);
      }
      if (
        hasControlCharacters(text) &&
        !flaws.has('control-characters-in-encoded-word')
      ) {
        flaws.set('control-characters-in-encoded-word', match[0]);
      }
      output += text;
    }
    position = match.index + match[0].length;
  }
  return output + source.slice(position);
}

/** `_flaw_diagnostics()`: diagnostics of a value that was decoded. */
function flawDiagnostics(flaws: Map<string, string>): HeaderDiagnostic[] {
  return [...flaws].map(([reason, raw]) => ({
    reason,
    raw: backslashReplace(raw),
    detail: `${reason}; raw=${pyRepr(raw)}`,
    failed: false,
  }));
}

/** Whether `error` is one that makes `decode_header_part()` keep the value literal. */
function isHeaderDecodeError(error: unknown): error is Error {
  return error instanceof HeaderParseError || isCharsetError(error);
}

/**
 * mail-parser `decode_header_part()`. A header that can't be decoded
 * (malformed encoded word, ill-formed or unknown charset, undecodable
 * bytes, lone surrogates) is returned whole and literal; `defects` gets a
 * diagnostic for it and for each encoded word that breaks RFC 2047 but is
 * still read.
 */
export function decodeHeaderPart(
  header: string | null | undefined,
  defects?: HeaderDiagnostic[],
): string {
  if (!header) {
    return '';
  }
  let flaws = new Map<string, string>();
  let output: string;
  const decodedFlaws = new Map<string, string>();
  try {
    const source = surrogateEscapedText(header);
    if (defects !== undefined) {
      flaws = encodedWordFlaws(source);
    }
    output = portedString(headerTextChunks(source, decodedFlaws));
    if (hasLoneSurrogate(output)) {
      throw new UnicodeEncodeError(
        "'utf-8' codec can't encode character: surrogates not allowed",
      );
    }
  } catch (error) {
    if (!isHeaderDecodeError(error)) {
      throw error;
    }
    if (defects !== undefined) {
      const reason = 'invalid-encoded-word';
      let cause = error.name;
      if (error instanceof PunycodeCharset) {
        cause = 'punycode-charset';
      } else if (error instanceof InvalidCharsetName) {
        cause = 'invalid-charset-name';
      }
      // The literal value is the evidence of the failure itself.
      flaws.delete(reason);
      defects.push(
        {
          reason,
          raw: backslashReplace(header),
          detail: `${reason}: ${cause}; raw=${pyRepr(header)}`,
          failed: true,
        },
        ...flawDiagnostics(flaws),
      );
    }
    // The whole literal value, never a decoded prefix plus the original.
    return pyStrip(backslashReplace(header));
  }
  if (defects !== undefined) {
    const merged = new Map(flaws);
    for (const [reason, raw] of decodedFlaws) {
      merged.set(reason, raw);
    }
    defects.push(...flawDiagnostics(merged));
  }
  return pyStrip(output);
}

const SURROGATE_ESCAPE_START = 0xdc_80;
const SURROGATE_ESCAPE_END = 0xdc_ff;

/**
 * `text.encode("utf-8", "surrogateescape").decode("utf-8")`: a value
 * Python's bytes parser stored as surrogateescaped octets, decoded again.
 * Text without lone surrogates is returned as is.
 */
function surrogateEscapedText(text: string): string {
  if (!hasLoneSurrogate(text)) {
    return text;
  }
  const bytes: number[] = [];
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= SURROGATE_ESCAPE_START && code <= SURROGATE_ESCAPE_END) {
      bytes.push(code - 0xdc_00);
    } else if (code >= 0xd8_00 && code <= 0xdf_ff) {
      throw new UnicodeEncodeError(
        "'utf-8' codec can't encode character: surrogates not allowed",
      );
    } else {
      bytes.push(...Buffer.from(char, 'utf8'));
    }
  }
  return pyDecode(Uint8Array.from(bytes), 'utf-8');
}

/** `email.utils.unquote()` of a parameter, or its RFC 2231 text. */
function paramText(value: ParamValue): string {
  return typeof value === 'string' ? value : unquote(value[2]);
}

/**
 * `mime_filename()`: `get_filename()`, or the literal parameter text when
 * its RFC 2231 charset can't be used.
 */
export function mimeFilename(
  part: Message,
  defects?: string[],
): string | undefined {
  try {
    return part.getFilename();
  } catch (error) {
    if (!isCharsetError(error)) {
      throw error;
    }
    let value = part.getParam('filename', 'content-disposition');
    if (value === undefined) {
      value = part.getParam('name', 'content-type');
    }
    defects?.push(
      `invalid-filename-charset: raw parameter=${paramRepr(value)}`,
    );
    return value === undefined ? undefined : paramText(value);
  }
}

/** `mime_charset()`: `get_content_charset()`, `failobj` when it can't be read. */
export function mimeCharset(
  part: Message,
  failobj: string | null = null,
  defects?: string[],
): string | null {
  try {
    return part.getContentCharset() ?? failobj;
  } catch (error) {
    if (!isCharsetError(error)) {
      throw error;
    }
    defects?.push(
      `invalid-charset-parameter: raw=${paramRepr(part.getParam('charset'))}`,
    );
    return failobj;
  }
}

// RFC 2046 section 5.1.1: DIGIT, ALPHA, ' ( ) + _ , - . / : = ? and space.
const BOUNDARY_NOT_BCHARS = /[^0-9A-Za-z'()+_,\-./:=? ]/u;
const BOUNDARY_MAX_LENGTH = 70;
const NON_ASCII = /[^\0-\u007f]/u;

/** `_boundary_violations()`: how a boundary breaks RFC 2046's grammar. */
function boundaryViolations(declared: string): string[] {
  const violations: string[] = [];
  if (BOUNDARY_NOT_BCHARS.test(declared)) {
    violations.push('characters outside RFC 2046 bchars');
  }
  if (pyLen(pyRStrip(declared)) > BOUNDARY_MAX_LENGTH) {
    violations.push('longer than 70 characters');
  }
  if (declared.endsWith(' ')) {
    violations.push('trailing space');
  }
  return violations;
}

/** `_declared_boundary()`: the boundary as declared, trailing space kept. */
function declaredBoundary(part: Message, boundary: string): string {
  const declared = part.getParam('boundary');
  if (declared === undefined || typeof declared === 'string') {
    return declared ?? boundary;
  }
  try {
    checkedParam(declared);
    return collapseRfc2231Value(declared);
  } catch (error) {
    if (!isCharsetError(error)) {
      throw error;
    }
    return boundary;
  }
}

/**
 * `mime_boundary()`: a multipart boundary as text that is safe to
 * serialize, with a defect for one that is missing (on a container), empty,
 * outside RFC 2046's grammar, or decodes to lone surrogates.
 */
export function mimeBoundary(
  part: Message,
  defects?: string[],
  container = false,
): string | undefined {
  const boundary = decodedBoundary(part, defects);
  if (boundary === undefined && container) {
    // RFC 2046 section 5.1.1: a multipart has a boundary parameter.
    defects?.push('invalid-boundary-parameter: missing');
  } else if (boundary === '') {
    // RFC 2046 section 5.1.1: a boundary is 1 to 70 characters.
    defects?.push(
      `invalid-boundary-parameter: empty; raw=${paramRepr(part.getParam('boundary'))}`,
    );
  } else if (boundary && defects !== undefined) {
    const declared = declaredBoundary(part, boundary);
    const violations = boundaryViolations(declared);
    if (violations.length > 0) {
      // One defect that names every rule: the declared value is
      // attacker-sized and is quoted once, not once per rule.
      defects.push(
        `invalid-boundary-parameter: ${violations.join(', ')}; raw=${pyRepr(declared)}`,
      );
    }
  }
  if (boundary === undefined || !NON_ASCII.test(boundary)) {
    return boundary;
  }
  const escaped = backslashReplace(boundary);
  if (escaped !== boundary) {
    defects?.push(`invalid-boundary-parameter: decoded=${pyRepr(escaped)}`);
  }
  return escaped;
}

/** `find_between()`: the stripped text between two tokens, or `null`. */
function findBetween(text: string, first: string, last: string): string | null {
  const firstIndex = text.indexOf(first);
  if (firstIndex === -1) {
    return null;
  }
  const start = firstIndex + first.length;
  const end = text.indexOf(last, start);
  if (end === -1) {
    return null;
  }
  return pyStrip(text.slice(start, end));
}

const LOWERCASE = 'abcdefghijklmnopqrstuvwxyz';

/** `random_string()`: ten random lowercase letters. */
function randomString(length = 10): string {
  let output = '';
  for (let index = 0; index < length; index += 1) {
    output += LOWERCASE.charAt(randomInt(LOWERCASE.length));
  }
  return output;
}

const COMPOUND_EXTENSIONS = [
  '.tar.bz2',
  '.tar.gz',
  '.tar.lz',
  '.tar.lzma',
  '.tar.xz',
  '.tar.z',
  '.tar.zst',
] as const;
const MAX_FILENAME_BYTES = 240;

function utf8Length(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

// `os.path.splitext()` (POSIX): leading dots do not start an extension.
function splitext(filename: string): [string, string] {
  const dot = filename.lastIndexOf('.');
  if (dot <= 0) {
    return [filename, ''];
  }
  let leading = 0;
  while (filename.charAt(leading) === '.') {
    leading += 1;
  }
  if (dot < leading) {
    return [filename, ''];
  }
  return [filename.slice(0, dot), filename.slice(dot)];
}

function splitAttachmentExtension(filename: string): [string, string] {
  const lower = filename.toLowerCase();
  for (const extension of COMPOUND_EXTENSIONS) {
    const root = filename.slice(0, -extension.length);
    // A root of dots is no name ("..tar.gz").
    if (lower.endsWith(extension) && pyStrip(root, '.')) {
      return [root, filename.slice(-extension.length)];
    }
  }
  return splitext(filename);
}

function clampToBudget(text: string, budget: number): string {
  let output = '';
  let used = 0;
  for (const char of text) {
    const size = utf8Length(char);
    if (used + size > Math.max(0, budget)) {
      break;
    }
    output += char;
    used += size;
  }
  return output;
}

/** `_safe_attachment_filename()`; `null` where Python raises ValueError. */
export function safeAttachmentFilename(filename: string): string | null {
  if (filename.includes('\u0000')) {
    return null;
  }
  const normalized = filename.replaceAll('\\', '/');
  const basename = normalized.slice(normalized.lastIndexOf('/') + 1);
  if (basename === '' || basename === '.' || basename === '..') {
    return null;
  }
  if (utf8Length(basename) <= MAX_FILENAME_BYTES) {
    return basename;
  }
  let [root, extension] = splitAttachmentExtension(basename);
  if (utf8Length(extension) > MAX_FILENAME_BYTES / 2) {
    root = basename;
    extension = '';
  }
  return (
    clampToBudget(root, MAX_FILENAME_BYTES - utf8Length(extension)) + extension
  );
}

const SURROGATE_CHARS = /[\ud800-\udfff]/gu;

/**
 * `mime_header_view()`: a header-only view of the MIME metadata, with
 * descriptions of invalid UTF-8 values and malformed parameter lists.
 */
function mimeHeaderView(part: Message): [Message, string[]] {
  const view = new RecoveringMessage();
  view.setDefaultType(part.getDefaultType());
  const defects: string[] = [];
  const occurrences = new Map<string, number>();
  for (const [name, raw] of part.rawItems()) {
    const header = name.toLowerCase();
    if (!MIME_VIEW_HEADERS.has(header)) {
      continue;
    }
    const occurrence = occurrences.get(header) ?? 0;
    occurrences.set(header, occurrence + 1);
    let value = raw;
    let evidence: string | null = null;
    if (hasLoneSurrogate(value)) {
      let octets: Uint8Array | null = null;
      try {
        octets = pyEncode(value, 'utf-8', 'surrogateescape');
      } catch {
        // A direct string caller can supply non-octet surrogates.
        evidence = backslashReplace(value);
        value = value.replace(SURROGATE_CHARS, '�');
      }
      if (octets !== null) {
        try {
          value = pyDecode(octets, 'utf-8');
        } catch {
          evidence = pyDecode(octets, 'ascii', 'backslashreplace');
          value = pyDecode(octets, 'utf-8', 'replace');
        }
      }
    }
    if (evidence !== null) {
      defects.push(
        `${header}[${occurrence}]: invalid UTF-8; raw=${pyRepr(evidence)}`,
      );
    }
    view.set(name, value);
    if (occurrence || !PARAMETER_HEADERS.has(header)) {
      continue;
    }
    if (readParams(value).malformed) {
      defects.push(
        `${header}[0]: invalid-parameter-continuation; raw=${pyRepr(value)}`,
      );
    }
  }
  return [view, defects];
}

/**
 * `_walk_with_parents()`: every part with the index of its enclosing part,
 * in `walk()` order, without recursion.
 * @yields {[Message, number | null]} Each part and its parent's index.
 */
function* walkWithParents(
  message: Message,
): Generator<[Message, number | null]> {
  yield [message, null];
  let index = 0;
  const pending: [Message[], number, number][] = [];
  if (Array.isArray(message.payload)) {
    pending.push([message.payload, 0, 0]);
  }
  for (let top = pending.at(-1); top !== undefined; top = pending.at(-1)) {
    const child = top[0][top[1]];
    if (child === undefined) {
      pending.pop();
      continue;
    }
    top[1] += 1;
    index += 1;
    yield [child, top[2]];
    if (Array.isArray(child.payload)) {
      pending.push([child.payload, 0, index]);
    }
  }
}

/**
 * `_EnclosingBoundaries`: the boundaries of the parts that enclose the part
 * being walked, to find a delimiter that ends an enclosing part (RFC 2046
 * section 5.1.1).
 */
class EnclosingBoundaries {
  private readonly open: [number, string | undefined][] = [];
  private readonly byBoundary = new Map<string, number[]>();

  enter(
    index: number,
    parent: number | null,
    boundary: string | undefined,
  ): number | null {
    for (
      let top = this.open.at(-1);
      top !== undefined && top[0] !== parent;
      top = this.open.at(-1)
    ) {
      this.open.pop();
      this.leave(top[1]);
    }
    const clashes: number[] = [];
    if (boundary !== undefined) {
      const candidates = [boundary, `${boundary}--`];
      if (boundary.endsWith('--')) {
        candidates.push(boundary.slice(0, -2));
      }
      for (const candidate of candidates) {
        const last = this.byBoundary.get(candidate)?.at(-1);
        if (last !== undefined) {
          clashes.push(last);
        }
      }
    }
    this.open.push([index, boundary]);
    if (boundary !== undefined) {
      const indices = this.byBoundary.get(boundary) ?? [];
      indices.push(index);
      this.byBoundary.set(boundary, indices);
    }
    return clashes.length > 0 ? Math.max(...clashes) : null;
  }

  private leave(boundary: string | undefined): void {
    if (boundary === undefined) {
      return;
    }
    const indices = this.byBoundary.get(boundary) ?? [];
    indices.pop();
    if (indices.length === 0) {
      this.byBoundary.delete(boundary);
    }
  }
}

// A line break that no white space follows: it would end a header.
const BARE_BREAK = /\r\n(?![ \t])|\r(?![\n \t])|\n(?![ \t])/u;
const REGEX_SPECIAL = /[.*+?^${}()|[\]\\]/gu;

/** `_declared_content_type()`: the first Content-Type as written. */
function declaredContentType(part: Message): string {
  return (
    part
      .rawItems()
      .find(([name]) => name.toLowerCase() === 'content-type')?.[1] ?? ''
  );
}

// Each line of `_declared_headers()`.
const DECLARED_LINE_LIMIT = Math.floor((PARSER_ERROR_RAW_LIMIT - 1) / 2);

/** `_declared_headers()`: the evidence a failed part keeps. */
function declaredHeaders(part: Message): BoundedText {
  const found = new Map<string, string>();
  for (const [name, value] of part.rawItems()) {
    const key = name.toLowerCase();
    if (!found.has(key)) {
      found.set(key, value);
    }
  }
  const lines: string[] = [];
  const contentType = found.get('content-type');
  if (contentType !== undefined) {
    lines.push(contentType);
  }
  const disposition = found.get('content-disposition');
  if (disposition !== undefined) {
    lines.push(`Content-Disposition: ${disposition}`);
  }
  return boundedLines(lines, DECLARED_LINE_LIMIT);
}

/** `_unexpected_error()`: the error for an unexpected exception. */
function unexpectedError(
  error: unknown,
  stage: string,
): MailParserUnexpectedError {
  const name = errorClassName(error);
  log.error(`Unexpected ${name} in ${stage}`, { error });
  const detail = literalText(
    pySliceStart(errorDetail(error), PARSER_ERROR_DETAIL_LIMIT),
  );
  return new MailParserUnexpectedError(
    `Unexpected ${name} in ${stage}: ${detail}`,
    { cause: error },
  );
}

/** `_unexpected_errors_guarded`: keep a failure inside `MailParserError`. */
function guarded<T>(stage: string, body: () => T): T {
  try {
    return body();
  } catch (error) {
    if (isPassThroughError(error)) {
      throw error;
    }
    throw unexpectedError(error, stage);
  }
}

type DefectEntry = Record<string, string[]>;

/** One `header_decoding_defects` entry. */
export interface HeaderDecodingDiagnostic {
  reason: string;
  raw: string;
  header: string;
  occurrence: number;
  part: number;
  recovered: true;
}

/** One `resource_limit_defects` entry. */
export interface ResourceLimitDiagnostic {
  reason: 'container-serialization-limit';
  part: number;
  filename: string;
  recovered: false;
}

/** What `parse()` keeps of one MIME part (`_PartRecord`). */
interface PartRecord {
  part: Message;
  parent: number | null;
  failed: boolean;
}

/**
 * The nesting `mailparser.parse_from_string()` parses when called from a
 * module's top level, with CPython's default recursion limit: 981 levels,
 * 979 for a multipart, whose `RecoveringMessage.get_boundary()` reads the
 * boundary two frames deeper than `_new_message()` reads a content type
 * (measured with Python 3.14 and mail-parser 4.14.0).
 */
export const MAIL_PARSER_MAX_NESTING: MaxNesting = {
  parts: 981,
  multiparts: 979,
};

/**
 * The nesting of a part `_recover_part()` parses from the root's epilogue:
 * `parse()` → `_recover_part()` → `message_from_string()` starts six frames
 * deeper than the parse of the message.
 */
export const EPILOGUE_MAX_NESTING: MaxNesting = {
  parts: 975,
  multiparts: 973,
};

/**
 * The nesting of the sub-parts `_recover_close_clashes()` reads from an
 * ancestor's epilogue, one frame deeper still.
 */
export const CLOSE_CLASH_MAX_NESTING: MaxNesting = {
  parts: 974,
  multiparts: 972,
};

const NESTING_MESSAGE =
  'Message nesting too deep to parse (possible malicious multipart structure)';

function newPart(): Message {
  return new RecoveringMessage();
}

/** Whether `error` is Python's `RecursionError`, or the engine's. */
function isRecursion(error: unknown): boolean {
  return (
    error instanceof RecursionError ||
    (error instanceof RangeError &&
      error.message.includes('Maximum call stack size exceeded'))
  );
}

/** Port of mail-parser's `MailParser`, built with `parse_from_string()`. */
export class MailParser {
  readonly message: Message;
  readonly attachments: MailParserAttachment[] = [];
  readonly textPlain: string[] = [];
  readonly textHtml: string[] = [];
  readonly textNotManaged: string[] = [];
  readonly defects: DefectEntry[] = [];
  readonly defectsCategories: Set<string> = new Set();
  hasDefects = false;
  readonly addressHeaderDefects: AddressDiagnostic[] = [];
  readonly receivedHeaderDefects: ReceivedDiagnostic[] = [];
  readonly dateHeaderDefects: DateDiagnostic[] = [];
  readonly headerDecodingDefects: HeaderDecodingDiagnostic[] = [];
  readonly resourceLimitDefects: ResourceLimitDiagnostic[] = [];
  readonly parserErrorDefects: ParserErrorDiagnostic[] = [];
  readonly received: ReceivedHop[];
  readonly date: UtcDateTime | null = null;
  readonly timezone: string | 0 = 0;
  private readonly addressHeaders = new Map<string, AddressPair[]>();
  // `_decoded_headers`: the decoded values of the message's own headers.
  private readonly decodedHeaders = new Map<string, string[]>();
  private readonly records: PartRecord[] = [];
  private structuralParts = 0;
  private readonly listedSubparts = new Set<number>();
  private readonly mailObject: Record<string, unknown>;
  private readonly recordParserError = (
    defect: ParserErrorDiagnostic,
  ): void => {
    this.parserErrorDefects.push(defect);
    this.hasDefects = true;
    this.defectsCategories.add('ParserErrorDefect');
    let where: string;
    if (defect.part === null) {
      where = `${defect.header ?? 'None'}[${defect.occurrence ?? 'None'}]`;
    } else {
      where = `part ${defect.part}`;
      if (defect.header !== null) {
        where += `, ${defect.header}[${defect.occurrence ?? 'None'}]`;
      }
    }
    this.defects.push({
      'parser-errors': [
        `ParserErrorDefect: ${defect.unit} ${where}: ${defect.exception}`,
      ],
    });
  };

  /**
   * `mailparser.parse_from_string(text)`. A message nested deeper than
   * {@link MAIL_PARSER_MAX_NESTING} allows throws
   * {@link MailParserRecursionError}, and any other unexpected error
   * {@link MailParserUnexpectedError}, as `_parse_guarded()` does. Like
   * mail-parser, it doesn't limit the message's structure: check it first
   * (`checkMessageLimits()`), as parsedmarc does.
   */
  static fromString(text: string): MailParser {
    let message: Message;
    try {
      message = messageFromString(text, MAIL_PARSER_MAX_NESTING, null, newPart);
    } catch (error) {
      throw MailParser.parseError(error, 'parsing');
    }
    try {
      return new MailParser(message);
    } catch (error) {
      throw MailParser.parseError(error, 'parsing');
    }
  }

  private static parseError(error: unknown, stage: string): unknown {
    if (isRecursion(error)) {
      return new MailParserRecursionError(NESTING_MESSAGE, { cause: error });
    }
    if (isPassThroughError(error)) {
      return error;
    }
    return unexpectedError(error, stage);
  }

  constructor(message: Message) {
    this.message = message;
    // `parse()`: its unexpected errors become MailParserUnexpectedError
    // ("in parse"), its recursion MailParserRecursionError.
    try {
      this.received = this.reset();
      this.parse();
      this.mailObject = this.makeMail();
    } catch (error) {
      throw MailParser.parseError(error, 'parse');
    }
  }

  private flagDefect(category: string, entry: DefectEntry): void {
    this.hasDefects = true;
    this.defectsCategories.add(category);
    this.defects.push(entry);
  }

  /** `_reset()`: the address, Date and Received headers of the message. */
  private reset(): ReceivedHop[] {
    const rawValues = new Map<string, string[]>();
    for (const [name, raw] of this.message.rawItems()) {
      const header = name.toLowerCase();
      if (ADDRESS_HEADER_SET.has(header)) {
        const list = rawValues.get(header) ?? [];
        list.push(raw);
        rawValues.set(header, list);
      }
    }
    for (const header of ADDRESSES_HEADERS) {
      for (const [occurrence, value] of (
        rawValues.get(header) ?? []
      ).entries()) {
        let diagnostics: AddressDiagnostic[] = [];
        let addresses: AddressPair[] = [];
        const failed = runUnit(
          'address-header',
          this.recordParserError,
          { header, occurrence, raw: value },
          () => {
            addresses = getAddresses(value, diagnostics, true);
          },
        );
        if (failed) {
          diagnostics = [];
        }
        if (occurrence === 0) {
          this.addressHeaders.set(header, addresses);
        }
        for (const defect of diagnostics) {
          defect.header = header;
          defect.occurrence = occurrence;
          this.addressHeaderDefects.push(defect);
        }
      }
    }
    if (this.addressHeaderDefects.length > 0) {
      this.flagDefect('AddressHeaderDefect', {
        'address-headers': this.addressHeaderDefects.map(
          defect =>
            `AddressHeaderDefect: ${defect.header}[${defect.occurrence}]: ${defect.reason}`,
        ),
      });
    }
    const occurrences = new Map<string, number>();
    for (const [name, raw] of this.message.rawItems()) {
      const header = name.toLowerCase();
      if (header !== 'date' && header !== 'resent-date') {
        continue;
      }
      const occurrence = occurrences.get(header) ?? 0;
      occurrences.set(header, occurrence + 1);
      runUnit(
        'date-header',
        this.recordParserError,
        { header, occurrence, raw },
        () => {
          const result = parseMailDate(raw);
          const diagnostics = dateDiagnostics(result, raw, header, occurrence);
          if (header === 'date' && occurrence === 0) {
            (this as { date: UtcDateTime | null }).date = result.value;
            (this as { timezone: string | 0 }).timezone = result.timezone;
          }
          this.dateHeaderDefects.push(...diagnostics);
        },
      );
    }
    const received = receivedsParsing(
      this.message
        .rawItems()
        .filter(([name]) => name.toLowerCase() === 'received')
        .map(([, value]) => value),
      this.receivedHeaderDefects,
      this.dateHeaderDefects,
      this.recordParserError,
    );
    if (this.receivedHeaderDefects.length > 0) {
      this.flagDefect('ReceivedHeaderDefect', {
        'received-headers': this.receivedHeaderDefects.map(
          defect =>
            `ReceivedHeaderDefect: received[${defect.occurrence}]: ${defect.reason}`,
        ),
      });
    }
    if (this.dateHeaderDefects.length > 0) {
      this.flagDefect('DateHeaderDefect', {
        'date-headers': this.dateHeaderDefects.map(
          defect =>
            `DateHeaderDefect: ${defect.header}[${defect.occurrence}]: ${defect.reason}`,
        ),
      });
    }
    return received;
  }

  /** `_header_value()`: a header by its exact name off the wire. */
  headerValue(name: string): HeaderValue {
    const lower = name.toLowerCase();
    if (ADDRESS_HEADER_SET.has(lower)) {
      return (this.addressHeaders.get(lower) ?? [])
        .filter(([, address]) => address)
        .map(([displayName, address]): [string, string] => [
          displayName === address ? '' : displayName,
          address,
        ]);
    }
    const values = this.decodedHeaders.get(lower) ?? [];
    if (values.length === 1) {
      return values[0] ?? '';
    }
    return values.length > 0 ? values : '';
  }

  /** `_decode_part_headers()`: each header occurrence of a part decoded once. */
  private decodePartHeaders(part: Message, partIndex: number): void {
    const occurrences = new Map<string, number>();
    for (const [name, value] of part.rawItems()) {
      const header = name.toLowerCase();
      const occurrence = occurrences.get(header) ?? 0;
      occurrences.set(header, occurrence + 1);
      if (ADDRESS_HEADER_SET.has(header)) {
        continue;
      }
      let diagnostics: HeaderDiagnostic[] = [];
      let decoded = '';
      const failed = runUnit(
        'header-decoding',
        this.recordParserError,
        { header, occurrence, part: partIndex, raw: value },
        () => {
          let source = value;
          if (header === 'subject') {
            // RFC 5322 2.2.3, plus LF-only local message copies. Before
            // decoding: encoded newlines are not wire folds.
            source = value.replace(SUBJECT_FOLD, '');
          }
          decoded = decodeHeaderPart(source, diagnostics);
          if (source !== value && diagnostics.some(d => d.failed)) {
            // Failed decoding retains the complete original evidence.
            diagnostics = [];
            decoded = decodeHeaderPart(value, diagnostics);
          }
        },
      );
      if (failed) {
        // The value as written, never a decoded prefix.
        diagnostics = [];
        decoded = pyStrip(literalText(value));
      }
      if (partIndex === 0) {
        const list = this.decodedHeaders.get(header) ?? [];
        list.push(decoded);
        this.decodedHeaders.set(header, list);
      }
      for (const diagnostic of diagnostics) {
        this.headerDecodingDefects.push({
          reason: diagnostic.reason,
          raw: diagnostic.raw,
          header,
          occurrence,
          part: partIndex,
          recovered: true,
        });
        this.flagDefect('HeaderDecodeDefect', {
          'header-decoding': [
            `HeaderDecodeDefect: part ${partIndex}, ${header}[${occurrence}]: ${diagnostic.detail}`,
          ],
        });
      }
    }
  }

  /** `_record_container_limit()`: an attachment copy left out. */
  private recordContainerLimit(partIndex: number, filename: string): void {
    this.resourceLimitDefects.push({
      reason: 'container-serialization-limit',
      part: partIndex,
      filename,
      recovered: false,
    });
    this.flagDefect('ResourceLimitDefect', {
      'mime-resources': [
        `ResourceLimitDefect: part ${partIndex}; container representation omitted; original MIME part and child recovery retained`,
      ],
    });
  }

  private appendDefects(part: Message, contentType: string): void {
    const messages: string[] = [];
    for (const defect of part.defects) {
      messages.push(`${defect.name}: ${defect.doc}`);
      this.defectsCategories.add(defect.name);
    }
    if (messages.length > 0) {
      this.hasDefects = true;
      this.defects.push({ [literalText(contentType)]: messages });
    }
  }

  /** `_record_payload_defect()`. */
  private recordPayloadDefect(
    contentType: string,
    partIndex: number,
    subject: string,
    shown: string,
  ): void {
    this.flagDefect('PayloadEncodingDefect', {
      [literalText(contentType)]: [
        `PayloadEncodingDefect: part ${partIndex}, ${subject}; shown as ${shown}. Original bytes remain in the MIME part.`,
      ],
    });
  }

  /**
   * `_check_wire_surrogates()`: a text payload the email package rewrites
   * to decode it (`raw-unicode-escape` for every character that is not
   * ASCII or an escaped octet) is reported.
   */
  private checkWireSurrogates(
    part: Message,
    contentType: string,
    partIndex: number,
  ): void {
    const text = part.payload;
    if (typeof text !== 'string') {
      return;
    }
    let total = 0;
    let octets = 0;
    let refused = false;
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      if (code < 0x80) {
        continue;
      }
      if (code >= 0xd8_00 && code <= 0xdb_ff) {
        const next = text.charCodeAt(index + 1);
        if (next >= 0xdc_00 && next <= 0xdf_ff) {
          index += 1;
          refused = true;
          total += 1;
          continue;
        }
      }
      total += 1;
      if (code <= 0xff) {
        octets += 1;
        refused = true;
      } else if (code < SURROGATE_ESCAPE_START || code > SURROGATE_ESCAPE_END) {
        refused = true;
      }
    }
    if (!refused) {
      return;
    }
    const kinds: [number, string][] = [
      [octets, 'Latin-1 octet(s) (U+0080..U+00FF)'],
      [
        total - octets,
        String.raw`\uXXXX or \UXXXXXXXX escape(s) (every other code point, surrogates included)`,
      ],
    ];
    const shown = kinds
      .filter(([count]) => count)
      .map(([count, kind]) => `${count} ${kind}`)
      .join(' and ');
    this.recordPayloadDefect(
      contentType,
      partIndex,
      `${total} non-ASCII code point(s) are not octets of the wire`,
      `${shown}, as the email package decodes them`,
    );
  }

  /**
   * `_utf8_payload()`: an attachment payload that encodes as UTF-8, and
   * whether it is base64 text.
   */
  private utf8Payload(
    payload: string,
    contentType: string,
    partIndex: number,
    binary: boolean,
  ): [string, boolean] {
    if (!hasLoneSurrogate(payload)) {
      return [payload, binary];
    }
    const count = payload.match(SURROGATE_CHARS)?.length ?? 0;
    let shown: string;
    let output = payload;
    let isBinary = binary;
    if (binary) {
      output = payload.replace(SURROGATE_CHARS, '�');
      shown = 'U+FFFD, outside the base64 alphabet';
    } else {
      let octets: Uint8Array | null = null;
      try {
        octets = pyEncode(payload, 'utf-8', 'surrogateescape');
      } catch {
        output = literalText(payload);
        shown = 'an escape or the UTF-8 text of their octets';
      }
      if (octets === null) {
        shown = 'an escape or the UTF-8 text of their octets';
      } else {
        output = b64encode(octets);
        isBinary = true;
        shown = 'the base64 of their octets, as a binary attachment';
      }
    }
    this.recordPayloadDefect(
      contentType,
      partIndex,
      `${count} surrogate code point(s) are not UTF-8`,
      shown,
    );
    return [output, isBinary];
  }

  /** `parse()`: walk the parts, recover the epilogue, read each part. */
  private parse(): void {
    const parts: [Message, boolean][] = [];
    const serializationParts: Message[] = [];
    const attachmentDescendants = new Set<Message>();
    for (const [part, parent] of walkWithParents(this.message)) {
      const index = parts.length;
      const record: PartRecord = { part, parent, failed: false };
      const inside = attachmentDescendants.has(part);
      parts.push([part, inside]);
      this.records.push(record);
      serializationParts.push(part);
      record.failed = runUnit(
        'mime-part',
        this.recordParserError,
        { part: index, raw: declaredHeaders(part) },
        () => {
          this.appendDefects(part, part.getContentType());
          if (part.isMultipart()) {
            const disposition = part.getContentDisposition();
            // RFC 2183 section 2.9 applies disposition to the entire
            // container.
            const blocksInline =
              (disposition !== undefined && disposition !== 'inline') ||
              (disposition !== 'inline' && Boolean(mimeFilename(part)));
            if (inside || blocksInline) {
              addChildren(attachmentDescendants, part);
            }
          }
        },
      );
      if (record.failed && part.isMultipart()) {
        // Its disposition is unknown: fail closed.
        addChildren(attachmentDescendants, part);
      }
    }
    this.structuralParts = parts.length;

    // The walk of enclosing boundaries runs before the recovery, which
    // needs the clashes: recovered parts are no entries of it.
    const enclosing = new EnclosingBoundaries();
    const clashes = parts.map(([part], index) =>
      this.enterEnclosing(index, part, enclosing),
    );

    if (this.defectsCategories.has(EPILOGUE_DEFECT)) {
      // Only the root's epilogue is searched; the defect may sit on a
      // nested part while the root has no boundary or no epilogue.
      const recovered = this.recoverCloseClashes(
        parts,
        clashes,
        serializationParts,
      );
      const boundary = this.message.getBoundary();
      const rootEpilogue = this.message.epilogue;
      let epilogue: string | null = null;
      if (
        boundary !== undefined &&
        rootEpilogue !== null &&
        !recovered.has(0)
      ) {
        epilogue = findBetween(
          rootEpilogue,
          `--${boundary}`,
          `--${boundary}--`,
        );
      }
      if (epilogue !== null) {
        // Recovered epilogues lack reliable nesting context.
        this.recoverPart(
          parts,
          serializationParts,
          epilogue,
          [0, 0],
          epilogue,
          EPILOGUE_MAX_NESTING,
        );
      }
    }

    const budget = new SerializationBudget(serializationParts);
    for (const [index, [part, inside]] of parts.entries()) {
      const record = this.records[index] as PartRecord;
      if (record.failed) {
        continue;
      }
      const outputs = [
        this.attachments,
        this.textPlain,
        this.textHtml,
        this.textNotManaged,
      ] as unknown[][];
      const sizes = outputs.map(output => output.length);
      const clash = clashes[index] ?? null;
      const failed = runUnit(
        'mime-part',
        this.recordParserError,
        { part: index, raw: declaredHeaders(part) },
        () => {
          this.parsePart(index, part, inside, budget, clash);
        },
      );
      if (failed) {
        // The part contributes no attachment and no text.
        for (const [position, output] of outputs.entries()) {
          output.length = sizes[position] ?? output.length;
        }
        record.failed = true;
      }
    }
  }

  /**
   * `_recover_part()`: parse a part hidden in an epilogue and add it to the
   * walk; a failure is a defect of the part that owns the epilogue.
   */
  private recoverPart(
    parts: [Message, boolean][],
    serializationParts: Message[],
    text: string,
    [owner, parent]: readonly [owner: number, parent: number],
    raw: string,
    nesting: MaxNesting,
    listed = false,
  ): void {
    runUnit(
      'epilogue-recovery',
      this.recordParserError,
      { part: owner, raw },
      () => {
        const part = messageFromString(text, nesting, null, newPart);
        const nodes = [...walkWithParents(part)];
        const first = parts.length;
        const entries = listed ? nodes : nodes.slice(0, 1);
        for (const [sub, above] of entries) {
          parts.push([sub, true]);
          this.records.push({
            part: sub,
            parent: above === null ? parent : first + above,
            failed: false,
          });
        }
        for (const [sub] of nodes) {
          serializationParts.push(sub);
        }
        if (listed) {
          this.listedSubparts.add(first);
        }
      },
    );
  }

  /**
   * `_recover_close_clashes()`: the sub-parts of an inner multipart whose
   * boundary is an ancestor's boundary plus `--`, read once from that
   * ancestor's epilogue. Returns the ancestors whose epilogue was read.
   */
  private recoverCloseClashes(
    parts: [Message, boolean][],
    clashes: readonly (number | null)[],
    serializationParts: Message[],
  ): Set<number> {
    const read = new Set<number>();
    const chosen: [number, number, string, string][] = [];
    for (let index = clashes.length - 1; index >= 0; index -= 1) {
      const clash = clashes[index];
      if (clash === null || clash === undefined || read.has(clash)) {
        continue;
      }
      const inner = this.records[index]?.part.getBoundary();
      const outer = this.records[clash]?.part.getBoundary();
      const epilogue = parts[clash]?.[0].epilogue ?? null;
      if (
        inner === undefined ||
        outer === undefined ||
        epilogue === null ||
        inner !== `${outer}--` ||
        inner.includes('\r') ||
        inner.includes('\n')
      ) {
        continue;
      }
      read.add(clash);
      chosen.push([index, clash, inner, epilogue]);
    }
    for (const [index, clash, inner, epilogue] of chosen.toReversed()) {
      const close = new RegExp(
        `(?:^|(?<=[\\r\\n]))--${inner.replace(REGEX_SPECIAL, '\\$&')}--[ \\t]*(?:\\r\\n|\\r|\\n|$)`,
        'u',
      ).exec(epilogue);
      const hidden =
        close === null
          ? epilogue
          : epilogue.slice(0, close.index + close[0].length);
      const part = parts[index]?.[0] as Message;
      const text = `Content-Type: ${containerType(part, inner)}\n\n--${inner}\n${hidden}`;
      this.recoverPart(
        parts,
        serializationParts,
        text,
        [clash, index],
        hidden,
        CLOSE_CLASH_MAX_NESTING,
        true,
      );
    }
    return read;
  }

  /** `_enter_enclosing()`: open a container part in the boundary walk. */
  private enterEnclosing(
    index: number,
    part: Message,
    enclosing: EnclosingBoundaries,
  ): number | null {
    const record = this.records[index] as PartRecord;
    let boundary: string | undefined;
    if (part.getContentMaintype() === 'multipart') {
      boundary = part.getBoundary();
    }
    if (
      index >= this.structuralParts ||
      (boundary === undefined && !part.isMultipart())
    ) {
      return null;
    }
    return enclosing.enter(index, record.parent, boundary);
  }

  private parsePart(
    index: number,
    part: Message,
    inside: boolean,
    budget: SerializationBudget,
    clash: number | null,
  ): void {
    this.decodePartHeaders(part, index);
    const [metadata, metadataDefects] = mimeHeaderView(part);
    const filenameDiagnostics: HeaderDiagnostic[] = [];
    let filename = decodeHeaderPart(
      mimeFilename(metadata, metadataDefects),
      filenameDiagnostics,
    );
    metadataDefects.push(...filenameDiagnostics.map(d => d.detail));
    const charset = mimeCharset(metadata, 'utf-8', metadataDefects) ?? 'utf-8';
    const charsetRaw = mimeCharset(metadata);
    let boundary: string | undefined;
    if (part.getContentMaintype() === 'multipart') {
      boundary = mimeBoundary(metadata, metadataDefects, part.isMultipart());
    }
    if (clash !== null) {
      metadataDefects.push(
        `invalid-boundary-parameter: matches the delimiter of part ${clash}; raw=${boundary === undefined ? 'None' : pyRepr(boundary)}`,
      );
    }
    if (index >= this.structuralParts && !this.listedSubparts.has(index)) {
      // The sub-parts of a part rebuilt from the epilogue are no entries of
      // the walk: they are reported on that part.
      let number = 0;
      for (const [sub] of walkWithParents(part)) {
        if (number > 0) {
          const [subMetadata, details] = mimeHeaderView(sub);
          if (sub.getContentMaintype() === 'multipart') {
            mimeBoundary(subMetadata, details, sub.isMultipart());
          }
          metadataDefects.push(
            ...details.map(detail => `sub-part ${number}: ${detail}`),
          );
        }
        number += 1;
      }
    }
    if (metadataDefects.length > 0) {
      this.flagDefect('MimeHeaderDefect', {
        'mime-headers': metadataDefects.map(
          detail => `MimeHeaderDefect: part ${index}, ${detail}`,
        ),
      });
    }
    const disposition = portedString(
      metadata.getContentDisposition(),
    ).toLowerCase();
    if (part.isMultipart() && disposition !== 'attachment') {
      return;
    }
    const contentId = portedString(metadata.get('content-id'));
    const contentSubtype = portedString(metadata.getContentSubtype());
    const isInlineBody =
      !inside &&
      !part.isMultipart() &&
      disposition === 'inline' &&
      ['text/plain', 'text/html'].includes(part.getContentType());
    let isAttachment = false;
    if (filename) {
      isAttachment = true;
    } else if (
      contentId &&
      contentSubtype !== 'html' &&
      contentSubtype !== 'plain'
    ) {
      isAttachment = true;
      filename = contentId;
    } else if ('rtf'.includes(contentSubtype)) {
      // Python's `content_subtype in ("rtf")` is a substring test.
      isAttachment = true;
      filename = `${randomString()}.rtf`;
    } else if (disposition === 'attachment') {
      isAttachment = true;
      filename = `${randomString()}.txt`;
    }
    if (
      isAttachment &&
      !this.addAttachment(
        part,
        metadata,
        filename,
        charsetRaw,
        contentId,
        index,
        budget,
      )
    ) {
      return;
    }
    if (!isAttachment || isInlineBody) {
      if (!isAttachment) {
        this.checkWireSurrogates(part, part.getContentType(), index);
      }
      const payload = this.decodeBodyPayload(part, charset, index);
      if (payload) {
        const subtype = part.getContentSubtype();
        if (subtype === 'html') {
          this.textHtml.push(payload);
        } else if (subtype === 'plain') {
          this.textPlain.push(payload);
        } else {
          log.warning(`Email content ${pyRepr(subtype)} not handled`);
          this.textNotManaged.push(payload);
        }
      }
    }
  }

  /**
   * Add an attachment; `false` when a multipart attachment's copy didn't
   * fit the serialization budget and was left out (`return` in Python).
   */
  private addAttachment(
    part: Message,
    metadata: Message,
    filename: string,
    charsetRaw: string | null,
    contentId: string,
    index: number,
    budget: SerializationBudget,
  ): boolean {
    const mailContentType = portedString(metadata.getContentType());
    let transferEncoding = pyStrip(
      portedString(metadata.get('content-transfer-encoding') ?? ''),
    ).toLowerCase();
    const contentDisposition = portedString(
      metadata.get('content-disposition'),
    );
    let payload: string;
    let binary: boolean;
    const raw = part.getPayload();
    if (Array.isArray(raw)) {
      try {
        budget.check(part);
        let characters = 0;
        payload = '';
        for (const child of raw) {
          const [text, length] = boundedAsString(child, budget);
          payload += text;
          characters += length;
        }
        budget.spend(characters, 0);
      } catch (error) {
        if (error instanceof SerializationLimitError || isRecursion(error)) {
          this.recordContainerLimit(index, filename);
          return false;
        }
        throw error;
      }
      binary = false;
    } else if (transferEncoding === 'base64') {
      payload = raw ?? '';
      binary = true;
    } else {
      // Every other encoding is re-encoded to base64 from the decoded bytes.
      this.checkWireSurrogates(part, mailContentType, index);
      payload = b64encode(part.getDecodedPayload() ?? new Uint8Array());
      binary = true;
      transferEncoding = 'base64';
    }
    const [checked, encodable] = this.utf8Payload(
      payload,
      mailContentType,
      index,
      binary,
    );
    payload = checked;
    if (encodable && !binary) {
      binary = true;
      transferEncoding = 'base64';
    }
    this.attachments.push({
      filename,
      safe_filename: safeAttachmentFilename(filename),
      payload,
      binary,
      mail_content_type: mailContentType,
      'content-id': contentId,
      'content-disposition': contentDisposition,
      charset: charsetRaw,
      content_transfer_encoding: transferEncoding,
    });
    return true;
  }

  private decodeBodyPayload(
    part: Message,
    charset: string,
    index: number,
  ): string {
    const payload = part.getDecodedPayload();
    const cte = pyStrip(
      portedString(part.get('Content-Transfer-Encoding') ?? ''),
    ).toLowerCase();
    if (
      (!cte || cte === '7bit' || cte === '8bit') &&
      typeof part.payload === 'string' &&
      !hasLoneSurrogate(part.payload)
    ) {
      return part.payload;
    }
    if (payload === null || payload.length === 0) {
      return '';
    }
    let text: string;
    try {
      text = pyDecode(payload, charset);
      // Some Python codecs can produce lone surrogates, which are not
      // Unicode text (`text.encode("utf-8")` fails).
      if (hasLoneSurrogate(text)) {
        throw new UnicodeEncodeError(
          "'utf-8' codec can't encode character: surrogates not allowed",
        );
      }
    } catch (error) {
      if (!isCharsetError(error)) {
        throw error;
      }
      let recovery: string;
      try {
        text = pyDecode(payload, 'utf-8');
        recovery = 'decoded with utf-8';
      } catch {
        text = pyDecode(payload, 'utf-8', 'replace');
        recovery = 'decoded with utf-8 replacement characters';
      }
      this.flagDefect('CharsetDecodeDefect', {
        [literalText(part.getContentType())]: [
          `CharsetDecodeDefect: part ${index}, charset ${pyRepr(charset)} failed; ${recovery}. Original bytes remain in the MIME part.`,
        ],
      });
    }
    return nfc(text);
  }

  /** `body`: text parts joined with the mail boundary marker. */
  get body(): string {
    return [...this.textPlain, ...this.textHtml, ...this.textNotManaged].join(
      BODY_SEPARATOR,
    );
  }

  /** `to_domains`: domains of the To and Reply-To addresses. */
  get toDomains(): string[] {
    const domains = new Set<string>();
    const pairs = [this.headerValue('to'), this.headerValue('reply-to')];
    for (const list of pairs) {
      for (const pair of Array.isArray(list) ? list : []) {
        if (Array.isArray(pair)) {
          domains.add(pyStrip((pair[1].split('@').at(-1) ?? '').toLowerCase()));
        }
      }
    }
    return [...domains];
  }

  private computedPart(name: string): unknown {
    switch (name) {
      case 'attachments':
        return this.attachments;
      case 'body':
        return this.body;
      case 'date':
        return this.date;
      case 'received':
        return this.received;
      case 'timezone':
        return this.timezone;
      default:
        return this.toDomains;
    }
  }

  private makeMail(): Record<string, unknown> {
    const mail: Record<string, unknown> = {};
    const keys = new Set<string>([
      ...this.message.keys().map(key => key.toLowerCase()),
      ...ADDRESSES_HEADERS,
      ...OTHERS_PARTS,
    ]);
    for (const key of keys) {
      if (RESERVED_MAIL_KEYS.has(key)) {
        continue;
      }
      const value = COMPUTED_PARTS.has(key)
        ? this.computedPart(key)
        : this.headerValue(key);
      if (isTruthy(value)) {
        defineKey(mail, key, value);
      }
    }
    if (this.addressHeaderDefects.length > 0) {
      mail.address_header_defects = this.addressHeaderDefects;
    }
    if (this.receivedHeaderDefects.length > 0) {
      mail.received_header_defects = this.receivedHeaderDefects;
    }
    if (this.dateHeaderDefects.length > 0) {
      mail.date_header_defects = this.dateHeaderDefects;
    }
    if (this.headerDecodingDefects.length > 0) {
      mail.header_decoding_defects = this.headerDecodingDefects;
    }
    if (this.resourceLimitDefects.length > 0) {
      mail.resource_limit_defects = this.resourceLimitDefects;
    }
    if (this.parserErrorDefects.length > 0) {
      mail.parser_error_defects = this.parserErrorDefects;
    }
    mail.has_defects = this.hasDefects;
    if (this.hasDefects) {
      mail.defects = this.defects;
      mail.defects_categories = [...this.defectsCategories];
    }
    return mail;
  }

  /** `json.loads(mail_json)`: a deep copy with the date as ISO text. */
  get mail(): Record<string, unknown> {
    return guarded('mail_json', () => {
      const copy = structuredClone(this.mailObject);
      if (this.date !== null && copy.date) {
        copy.date = utcIsoformat(this.date);
      }
      return copy;
    });
  }

  /** `json.loads(headers_json)`: every header, first spelling wins. */
  get headers(): Record<string, HeaderValue> {
    return guarded('headers', () => {
      const names = new Map<string, string>();
      for (const key of this.message.keys()) {
        if (!names.has(key.toLowerCase())) {
          names.set(key.toLowerCase(), key);
        }
      }
      const headers: Record<string, HeaderValue> = {};
      for (const name of names.values()) {
        defineKey(headers, name, this.headerValue(name));
      }
      return headers;
    });
  }
}

const SUBJECT_FOLD = /\r?\n(?=[ \t])/gu;

function addChildren(set: Set<Message>, part: Message): void {
  const payload = part.getPayload();
  for (const child of Array.isArray(payload) ? payload : []) {
    set.add(child);
  }
}

/** `_container_type()`: the Content-Type a rebuilt container is read with. */
function containerType(part: Message, boundary: string): string {
  const declared = declaredContentType(part);
  if (declared && !BARE_BREAK.test(declared)) {
    return declared;
  }
  const quoted = boundary.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
  return `multipart/mixed; boundary="${quoted}"`;
}

/** Set an own enumerable property, even for names like `__proto__`. */
export function defineKey(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function isTruthy(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  return Boolean(value);
}
