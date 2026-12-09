// Port of mail-parser 4.9.0 (`mailparser/core.py` and the helpers of
// `mailparser/utils.py` it uses) for `parse_from_string()`.
//
// The output mirrors `json.loads(parser.mail_json)` and
// `json.loads(parser.headers_json)`: plain objects with mail-parser's own
// (snake_case / header-name) keys, address tuples as two-item arrays and
// datetimes as ISO strings. Python builds `mail` by iterating a `set`, so
// its key order (and the order of `to_domains` and `defects_categories`)
// varies between runs; here it is deterministic.

import { randomInt } from 'node:crypto';

import { PyValueError } from '../../internal/py';
import { getLogger } from '../../log';
import { b64encode } from '../py-binascii';
import {
  EmbeddedNullError,
  LookupError,
  pyDecode,
  UnicodeEncodeError,
  UnicodeError,
} from '../py-codecs';
import { HeaderParseError, RecursionError } from '../py-email/errors';
import { boundedAsString } from '../py-email/generator';
import { decodeHeader } from '../py-email/header';
import { Message } from '../py-email/message';
import { messageFromString } from '../py-email/parser';
import { type AddressPair, type ParamValue, unquote } from '../py-email/utils';
import { PY_WS_CLASS, pyRepr, pyStrip } from '../py-str';
import { type AddressDiagnostic, getAddresses } from './addresses';
import {
  type DateDiagnostic,
  dateDiagnostics,
  parseMailDate,
  type UtcDateTime,
  utcIsoformat,
} from './dates';
import { MailParserRecursionError } from './exceptions';
import {
  type ReceivedDiagnostic,
  type ReceivedHop,
  receivedsParsing,
} from './received';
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
]);

const EPILOGUE_DEFECT = 'StartBoundaryNotFoundDefect';
const BODY_SEPARATOR = '\n--- mail_boundary ---\n';
const MIME_VIEW_HEADERS: ReadonlySet<string> = new Set([
  'content-type',
  'content-disposition',
  'content-id',
  'content-transfer-encoding',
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
const LONE_SURROGATE =
  /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/u;
const LONE_SURROGATES =
  /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/gu;

/** `str.encode("utf-8", "backslashreplace").decode("utf-8")`. */
function backslashReplace(text: string): string {
  return text.replaceAll(
    LONE_SURROGATES,
    char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/**
 * Whether `error` is one of Python's `(LookupError, UnicodeError,
 * ValueError)`: an unknown or unusable charset, or undecodable text.
 */
function isCharsetError(error: unknown): error is Error {
  return (
    error instanceof LookupError ||
    error instanceof UnicodeError ||
    error instanceof EmbeddedNullError ||
    error instanceof PyValueError
  );
}

/** `_header_text_chunks()`: encoded words decoded, literal spans kept. */
function headerTextChunks(source: string): string {
  let output = '';
  let position = 0;
  for (const match of source.matchAll(ENCODED_WORD)) {
    const literal = source.slice(position, match.index);
    // Only ASCII folding whitespace between encoded words disappears.
    if (!position || pyStrip(literal, ' \t\r\n')) {
      output += literal;
    }
    for (const [data, charset] of decodeHeader(match[0])) {
      if (typeof data === 'string') {
        output += data;
      } else {
        // RFC 2231 language metadata is not part of the codec name.
        const encoding = (charset || 'utf-8').split('*', 1)[0] ?? '';
        output += pyDecode(data, encoding);
      }
    }
    position = match.index + match[0].length;
  }
  return output + source.slice(position);
}

/**
 * mail-parser `decode_header_part()`. A header that can't be decoded
 * (malformed encoded word, unknown charset, undecodable bytes, lone
 * surrogates) is returned whole and literal, and described in `defects`.
 */
export function decodeHeaderPart(
  header: string | null | undefined,
  defects?: string[],
): string {
  if (!header) {
    return '';
  }
  let output: string;
  try {
    output = portedString(headerTextChunks(surrogateEscapedText(header)));
    if (LONE_SURROGATE.test(output)) {
      throw new UnicodeEncodeError(
        "'utf-8' codec can't encode character: surrogates not allowed",
      );
    }
  } catch (error) {
    if (!(error instanceof HeaderParseError || isCharsetError(error))) {
      throw error;
    }
    defects?.push(`invalid-encoded-word: ${error.name}; raw=${pyRepr(header)}`);
    // The whole literal value, never a decoded prefix plus the original.
    return pyStrip(backslashReplace(header));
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
  if (!LONE_SURROGATE.test(text)) {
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

/** Python's `repr()` of a parameter value: a str or a 3-tuple. */
function paramRepr(value: ParamValue | undefined): string {
  if (value === undefined) {
    return 'None';
  }
  if (typeof value === 'string') {
    return pyRepr(value);
  }
  const items = value.map(item => (item === null ? 'None' : pyRepr(item)));
  return `(${items.join(', ')})`;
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
    if (defects !== undefined) {
      defects.push(
        `invalid-charset-parameter: raw=${paramRepr(part.getParam('charset'))}`,
      );
    }
    return failobj;
  }
}

/** `find_between()`, including its `AttributeError` on `None`. */
function findBetween(
  text: string | null,
  first: string,
  last: string,
): string | null {
  if (text === null) {
    throw new TypeError("'NoneType' object has no attribute 'index'");
  }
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
    if (lower.endsWith(extension) && filename.length > extension.length) {
      return [
        filename.slice(0, -extension.length),
        filename.slice(-extension.length),
      ];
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

/** `mime_header_view()`: a header-only view of the MIME metadata. */
function mimeHeaderView(part: Message): Message {
  const view = new Message();
  view.setDefaultType(part.getDefaultType());
  for (const [name, value] of part.rawItems()) {
    if (MIME_VIEW_HEADERS.has(name.toLowerCase())) {
      view.set(name, value);
    }
  }
  return view;
}

type DefectEntry = Record<string, string[]>;

/** One `header_decoding_defects` entry. */
export interface HeaderDecodingDiagnostic {
  reason: 'invalid-encoded-word';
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

/**
 * Nesting levels `mailparser.parse_from_string()` parses when called from a
 * module's top level: its four extra frames leave 983 of CPython's default
 * recursion limit for the parser (measured with Python 3.14).
 */
export const MAIL_PARSER_MAX_NESTING = 983;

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
  readonly received: ReceivedHop[];
  readonly date: UtcDateTime | null = null;
  readonly timezone: string | 0 = 0;
  private readonly headerIndex = new Map<string, string[]>();
  private readonly addressHeaders = new Map<string, AddressPair[]>();
  // `_decoded_headers`: the decoded values of the message's own headers.
  private readonly decodedHeaders = new Map<string, string[]>();
  private readonly mailObject: Record<string, unknown>;

  /**
   * `mailparser.parse_from_string(text)`. A message nested deeper than
   * {@link MAIL_PARSER_MAX_NESTING} levels throws
   * {@link MailParserRecursionError}, as `_parse_guarded()` turns Python's
   * `RecursionError` into it. Like mail-parser, it doesn't limit the
   * message's structure: check it first (`checkMessageLimits()`), as
   * parsedmarc does.
   */
  static fromString(text: string): MailParser {
    try {
      return new MailParser(messageFromString(text, MAIL_PARSER_MAX_NESTING));
    } catch (error) {
      if (!(error instanceof RecursionError)) {
        throw error;
      }
      throw new MailParserRecursionError(
        'Message nesting too deep to parse (possible malicious multipart structure)',
        { cause: error },
      );
    }
  }

  constructor(message: Message) {
    this.message = message;
    for (const [name, value] of message.items()) {
      const key = name.toLowerCase();
      const list = this.headerIndex.get(key) ?? [];
      list.push(value);
      this.headerIndex.set(key, list);
    }
    this.collectAddressHeaders();
    const occurrences = new Map<string, number>();
    for (const [name, raw] of message.rawItems()) {
      const header = name.toLowerCase();
      if (header !== 'date' && header !== 'resent-date') {
        continue;
      }
      const occurrence = occurrences.get(header) ?? 0;
      occurrences.set(header, occurrence + 1);
      const result = parseMailDate(raw);
      if (header === 'date' && occurrence === 0) {
        this.date = result.value;
        this.timezone = result.timezone;
      }
      this.dateHeaderDefects.push(
        ...dateDiagnostics(result, raw, header, occurrence),
      );
    }
    this.received = receivedsParsing(
      message
        .rawItems()
        .filter(([name]) => name.toLowerCase() === 'received')
        .map(([, value]) => value),
      this.receivedHeaderDefects,
      this.dateHeaderDefects,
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
    this.parseParts();
    this.mailObject = this.makeMail();
  }

  private flagDefect(category: string, entry: DefectEntry): void {
    this.hasDefects = true;
    this.defectsCategories.add(category);
    this.defects.push(entry);
  }

  private collectAddressHeaders(): void {
    for (const header of ADDRESSES_HEADERS) {
      for (const [occurrence, value] of (
        this.headerIndex.get(header) ?? []
      ).entries()) {
        const diagnostics: AddressDiagnostic[] = [];
        const addresses = getAddresses(value, diagnostics, true);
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
      const diagnostics: string[] = [];
      const decoded = decodeHeaderPart(value, diagnostics);
      if (partIndex === 0) {
        const list = this.decodedHeaders.get(header) ?? [];
        list.push(decoded);
        this.decodedHeaders.set(header, list);
      }
      for (const detail of diagnostics) {
        this.headerDecodingDefects.push({
          reason: 'invalid-encoded-word',
          raw: backslashReplace(value),
          header,
          occurrence,
          part: partIndex,
          recovered: true,
        });
        this.flagDefect('HeaderDecodeDefect', {
          'header-decoding': [
            `HeaderDecodeDefect: part ${partIndex}, ${header}[${occurrence}]: ${detail}`,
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
      this.defects.push({ [contentType]: messages });
    }
  }

  private parseParts(): void {
    const parts: [Message, boolean][] = [];
    const serializationParts: Message[] = [];
    const attachmentDescendants = new Set<Message>();
    for (const part of this.message.walk()) {
      this.appendDefects(part, part.getContentType());
      const inside = attachmentDescendants.has(part);
      parts.push([part, inside]);
      serializationParts.push(part);
      if (part.isMultipart()) {
        const disposition = part.getContentDisposition();
        const blocksInline =
          (disposition !== undefined && disposition !== 'inline') ||
          (disposition !== 'inline' && Boolean(mimeFilename(part)));
        if (inside || blocksInline) {
          const payload = part.getPayload();
          for (const child of Array.isArray(payload) ? payload : []) {
            attachmentDescendants.add(child);
          }
        }
      }
    }
    if (this.defectsCategories.has(EPILOGUE_DEFECT)) {
      const boundary = this.message.getBoundary();
      if (boundary === undefined) {
        throw new TypeError('can only concatenate str (not "NoneType") to str');
      }
      const epilogue = findBetween(
        this.message.epilogue,
        `--${boundary}`,
        `--${boundary}--`,
      );
      if (epilogue !== null) {
        try {
          const part = messageFromString(epilogue, MAIL_PARSER_MAX_NESTING);
          // Recovered epilogues lack reliable nesting context.
          parts.push([part, true]);
          serializationParts.push(...part.walk());
        } catch {
          log.error('Failed to get epilogue part. Check raw mail.');
        }
      }
    }
    const budget = new SerializationBudget(serializationParts);
    for (const [index, [part, inside]] of parts.entries()) {
      this.parsePart(part, inside, index, budget);
    }
  }

  private parsePart(
    part: Message,
    inside: boolean,
    index: number,
    budget: SerializationBudget,
  ): void {
    this.decodePartHeaders(part, index);
    const metadata = mimeHeaderView(part);
    const metadataDefects: string[] = [];
    let filename = decodeHeaderPart(
      mimeFilename(metadata, metadataDefects),
      metadataDefects,
    );
    const charset = mimeCharset(metadata, 'utf-8', metadataDefects) ?? 'utf-8';
    const charsetRaw = mimeCharset(metadata);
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
   * fit the serialization budget and was left out (`continue` in Python).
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
        if (
          error instanceof SerializationLimitError ||
          error instanceof RecursionError
        ) {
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
      payload = b64encode(part.getDecodedPayload() ?? new Uint8Array());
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
      typeof part.payload === 'string'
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
      if (LONE_SURROGATE.test(text)) {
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
        [part.getContentType()]: [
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
    mail.has_defects = this.hasDefects;
    if (this.hasDefects) {
      mail.defects = this.defects;
      mail.defects_categories = [...this.defectsCategories];
    }
    return mail;
  }

  /** `json.loads(mail_json)`: a deep copy with the date as ISO text. */
  get mail(): Record<string, unknown> {
    const copy = structuredClone(this.mailObject);
    if (this.date !== null && copy.date) {
      copy.date = utcIsoformat(this.date);
    }
    return copy;
  }

  /** `json.loads(headers_json)`: every header, first spelling wins. */
  get headers(): Record<string, HeaderValue> {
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
  }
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
