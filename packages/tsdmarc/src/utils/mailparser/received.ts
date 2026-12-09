// Port of mail-parser 4.14.0 Received-header parsing (`received.py` and the
// `parse_received` / `receiveds_parsing` / `receiveds_format` helpers of
// `utils.py`, with the sender-address reading of the `from` clause that
// `parse_received()` checks for ambiguity).

import { pyDecode, pyEncode, UnicodeError } from '../py-codecs';
import { isIpAddressWithoutScope } from '../py-ipaddress';
import { pySplitWhitespace, pyStrip } from '../py-str';
import {
  type DateDiagnostic,
  dateDiagnostics,
  parseMailDate,
  type UtcDateTime,
  utcIsoformat,
} from './dates';
import { MailParserError } from './exceptions';
import {
  backslashReplace,
  hasLoneSurrogate,
  type ParserErrorSink,
  runUnit,
} from './guard';

/** mail-parser's `MailParserReceivedParsingError`. */
export class MailParserReceivedParsingError extends MailParserError {
  override name = 'MailParserReceivedParsingError';
}

const FWS = ' \t\r\n';

// `re.I | re.A`: ASCII case folding only. JavaScript's `i` flag with `u`
// also folds U+017F (long s) to `s` and U+212A (Kelvin) to `k`.
function asciiCaseless(name: string): string {
  return [...name]
    .map(char =>
      /[a-z]/u.test(char) ? `[${char}${char.toUpperCase()}]` : char,
    )
    .join('');
}

const KEYWORD = new RegExp(
  `(${['from', 'by', 'via', 'with', 'id', 'for', 'envelope-from', 'envelope-sender'].map(asciiCaseless).join('|')})(?=[ \\t\\r\\n])`,
  'uy',
);
// ASCII digits and white space (`re.A`): the digits of another script are
// a date for a str only, not for the same octets.
const ASCII_WS = '[ \\t\\n\\r\\f\\v]';
const SENDGRID_DATE = new RegExp(
  `([0-9]{4}-[0-9]{2}-[0-9]{2}${ASCII_WS}+[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{9}${ASCII_WS}+\\+0000${ASCII_WS}+${asciiCaseless('utc')})${ASCII_WS}+${asciiCaseless('m')}=\\+[0-9]+\\.[0-9]+`,
  'uy',
);
// Python tries the date at a character for which `str.isdigit()` is true;
// the pattern starts with an ASCII digit, so only those can match.
const DIGIT = /^[0-9]$/u;

/** A recovery diagnostic of the Received parser. */
export interface ReceivedDiagnostic {
  reason: string;
  recovered: boolean;
  raw?: string;
  header?: string;
  occurrence?: number;
}

/** One parsed Received hop, as mail-parser builds it. */
export type ReceivedHop = Record<string, string | number | null>;

/** `value.rstrip(" \\t\\r\\n")`. */
function pyRStripFws(value: string): string {
  let end = value.length;
  while (end > 0 && FWS.includes(value.charAt(end - 1))) {
    end -= 1;
  }
  return value.slice(0, end);
}

// Collapse formatting whitespace outside quoted strings (`_clause_value`).
function clauseValue(value: string): string {
  let output = '';
  let quoted = false;
  let escaped = false;
  let whitespace = false;
  for (const char of pyStrip(value, FWS)) {
    if (FWS.includes(char) && !quoted) {
      whitespace = true;
      continue;
    }
    if (whitespace) {
      output += ' ';
      whitespace = false;
    }
    output += char;
    if (escaped) {
      escaped = false;
    } else if (char === '\\') {
      escaped = true;
    } else if (char === '"') {
      quoted = !quoted;
    }
  }
  return output;
}

type Boundary = [index: number, start: number, keyword: string];

/** A `(start, end)` span of text, excluding its delimiters. */
export type Span = readonly [start: number, end: number];

/**
 * `split_received()`: top-level clauses and the date. `groups` receives
 * the spans of the top-level comments and domain literals.
 */
export function splitReceived(
  value: string,
  defects?: ReceivedDiagnostic[],
  groups?: Span[],
): [clauses: [string, string][], date: string | null] {
  let boundaries: Boundary[] = [];
  let comment = 0;
  let quote = false;
  let literal = false;
  let angle = false;
  let escaped = false;
  const separators: number[] = [];
  let groupStart = 0;
  let sendgrid: RegExpExecArray | null = null;
  const contentEnd = pyRStripFws(value).length;
  for (let index = 0; index < value.length; index += 1) {
    const char = value.charAt(index);
    if (escaped) {
      escaped = false;
      continue;
    }
    if (comment) {
      if (char === '\\') {
        escaped = true;
      } else if (char === '(') {
        comment += 1;
      } else if (char === ')') {
        comment -= 1;
        if (!comment) {
          groups?.push([groupStart, index]);
        }
      }
      continue;
    }
    if (quote || literal) {
      if (char === '\\') {
        escaped = true;
      } else if (quote && char === '"') {
        quote = false;
      } else if (literal && char === ']') {
        literal = false;
        groups?.push([groupStart, index]);
      }
      continue;
    }
    if (char === '(') {
      comment = 1;
      groupStart = index + 1;
    } else if (char === ')') {
      throw new MailParserReceivedParsingError('unexpected-comment-close');
    } else if (char === '"') {
      quote = true;
    } else if (char === '[') {
      literal = true;
      groupStart = index + 1;
    } else if (char === '<') {
      if (angle) {
        throw new MailParserReceivedParsingError('nested-angle-address');
      }
      angle = true;
    } else if (char === '>') {
      angle = false;
    } else if (!angle) {
      if (char === ';') {
        separators.push(index);
      } else if (
        separators.length === 0 &&
        (index === 0 || `${FWS})`.includes(value.charAt(index - 1)))
      ) {
        KEYWORD.lastIndex = index;
        const match = KEYWORD.exec(value);
        if (match) {
          const keyword = (match[1] ?? '').toLowerCase();
          const matchEnd = index + match[0].length;
          let end = matchEnd;
          while (end < value.length && FWS.includes(value.charAt(end))) {
            end += 1;
          }
          // Keep the MTA TLS annotation "with cipher" inside the clause.
          if (
            keyword !== 'with' ||
            !value
              .slice(end, end + 6)
              .toLowerCase()
              .startsWith('cipher')
          ) {
            boundaries.push([index, matchEnd, keyword]);
          }
        } else if (DIGIT.test(char) && sendgrid === null) {
          // A date ends the header. One in the middle would cut the
          // clauses after it off: sender text before the address the
          // server found, in a HELO name.
          SENDGRID_DATE.lastIndex = index;
          sendgrid = SENDGRID_DATE.exec(value);
          if (
            sendgrid !== null &&
            sendgrid.index + sendgrid[0].length !== contentEnd
          ) {
            sendgrid = null;
          }
        }
      }
    }
  }
  if (comment || literal) {
    groups?.push([groupStart, value.length]);
  }
  const unclosed: [boolean, string][] = [
    [comment > 0, 'unclosed-comment'],
    [quote, 'unclosed-quoted-string'],
    [literal, 'unclosed-domain-literal'],
    [angle, 'unclosed-angle-address'],
  ];
  for (const [isUnclosed, reason] of unclosed) {
    if (isUnclosed) {
      throw new MailParserReceivedParsingError(reason);
    }
  }
  let end = value.length;
  let date: string | null = null;
  let extraClause: [string, string] | null = null;
  const [firstSeparator, secondSeparator] = separators;
  if (firstSeparator !== undefined) {
    end = firstSeparator;
    date = pyStrip(value.slice(end + 1), FWS);
    if (secondSeparator !== undefined) {
      // Recover only "id token; for <recipient>; date".
      const middle = pyStrip(value.slice(end + 1, secondSeparator), FWS);
      const parts = pySplitWhitespace(middle, 1);
      if (separators.length !== 2 || parts.length !== 2) {
        throw new MailParserReceivedParsingError('ambiguous-date-separators');
      }
      const [first = '', second = ''] = parts;
      if (
        boundaries.length === 0 ||
        boundaries.at(-1)?.[2] !== 'id' ||
        first.toLowerCase() !== 'for' ||
        !second.startsWith('<') ||
        !second.endsWith('>')
      ) {
        throw new MailParserReceivedParsingError('ambiguous-date-separators');
      }
      extraClause = ['for', clauseValue(second)];
      date = pyStrip(value.slice(secondSeparator + 1), FWS);
      defects?.push({ reason: 'misplaced-date-separator', recovered: true });
    }
  } else if (sendgrid !== null) {
    end = sendgrid.index;
    date = sendgrid[1] ?? '';
    const sendgridStart = sendgrid.index;
    boundaries = boundaries.filter(([index]) => index < sendgridStart);
  }
  const clauses: [string, string][] = [];
  for (const [position, [, start, keyword]] of boundaries.entries()) {
    const stop = boundaries[position + 1]?.[0] ?? end;
    clauses.push([keyword, clauseValue(value.slice(start, stop))]);
  }
  if (extraClause !== null) {
    clauses.push(extraClause);
  }
  return [clauses, date];
}

type EnvelopeMarker = 'envelope-from' | 'envelope-sender';

// `re.compile(re.escape(name) + r"\s+<", re.I | re.ASCII)`.
const ENVELOPE_MARKERS: Readonly<Record<EnvelopeMarker, RegExp>> = {
  'envelope-from': new RegExp(
    `${asciiCaseless('envelope-from')}[ \\t\\n\\r\\f\\v]+<`,
    'gu',
  ),
  'envelope-sender': new RegExp(
    `${asciiCaseless('envelope-sender')}[ \\t\\n\\r\\f\\v]+<`,
    'gu',
  ),
};

type EnvelopeDefectReason =
  | 'nested-envelope-address'
  | 'unclosed-envelope-address';

/** `_envelope_path_end()`: a path's lexical end, each character visited once. */
function envelopePathEnd(
  value: string,
  start: number,
): [end: number, reason: EnvelopeDefectReason | null] {
  let quote = false;
  let literal = false;
  let comment = 0;
  let escaped = false;
  let nested = false;
  let depth = 1;
  for (let index = start; index < value.length; index += 1) {
    const char = value.charAt(index);
    if (escaped) {
      escaped = false;
    } else if (comment) {
      if (char === '\\') {
        escaped = true;
      } else if (char === '(') {
        comment += 1;
      } else if (char === ')') {
        comment -= 1;
      }
    } else if (quote || literal) {
      if (char === '\\') {
        escaped = true;
      } else if (quote && char === '"') {
        quote = false;
      } else if (literal && char === ']') {
        literal = false;
      }
    } else if (char === '"') {
      quote = true;
    } else if (char === '[') {
      literal = true;
    } else if (char === '(') {
      comment = 1;
    } else if (char === '<') {
      nested = true;
      depth += 1;
    } else if (char === '>') {
      depth -= 1;
      if (!depth) {
        return [index, nested ? 'nested-envelope-address' : null];
      }
    }
  }
  return [value.length, 'unclosed-envelope-address'];
}

/**
 * `extract_envelope_address()`: the first complete envelope path of
 * `value`, after `marker` when given. Quoted delimiters, comments and domain
 * literals stay literal; a nested or unclosed path yields nothing, and the
 * search resumes after a consumed path. Empty paths (`<>`) are skipped.
 */
export function extractEnvelopeAddress(
  value: string,
  marker: EnvelopeMarker | null = null,
  defects?: ReceivedDiagnostic[],
): string | null {
  let position = 0;
  let address: string | null = null;
  const reasons = new Set<EnvelopeDefectReason>();
  while (position < value.length) {
    let start: number;
    if (marker === null) {
      start = value.indexOf('<', position);
      if (start < 0) {
        break;
      }
    } else {
      const pattern = ENVELOPE_MARKERS[marker];
      pattern.lastIndex = position;
      const match = pattern.exec(value);
      if (match === null) {
        break;
      }
      start = match.index + match[0].length - 1;
    }
    const [end, reason] = envelopePathEnd(value, start + 1);
    if (reason !== null) {
      reasons.add(reason);
    } else if (end > start + 1) {
      address = value.slice(start + 1, end);
      break;
    }
    position = end + 1;
  }
  if (defects !== undefined) {
    for (const reason of [...reasons].toSorted()) {
      defects.push({ reason, recovered: address !== null });
    }
  }
  return address;
}

// Words a server writes before the name the client gave: qmail and
// CommuniGate write HELO, Yahoo EHLO, whichever command the client sent.
const HELO_MARKERS: ReadonlySet<string> = new Set(['helo', 'ehlo', 'ehelo']);

/** `_argument_token()`: the one token a HELO marker introduces. */
function argumentToken(value: string, start: number, end: number): Span {
  let stop = start;
  if (start < end && value.charAt(start) !== '(') {
    while (stop < end && !FWS.includes(value.charAt(stop))) {
      stop += 1;
    }
  }
  return [start, stop];
}

/** `_first_token_end()`: the offset that follows a comment's first token. */
function firstTokenEnd(value: string, start: number, end: number): number {
  let index = start;
  while (index < end && FWS.includes(value.charAt(index))) {
    index += 1;
  }
  while (index < end && !FWS.includes(value.charAt(index))) {
    index += 1;
  }
  return index;
}

/**
 * `helo_argument_spans()`: the sender-controlled HELO tails within the
 * comment spans of a `from` clause, at most one per comment. `argumentSpans`
 * receives the span of each one's HELO argument, in the same order.
 */
export function heloArgumentSpans(
  value: string,
  groups: readonly Span[],
  argumentSpans?: Span[],
): Span[] {
  const spans: Span[] = [];
  for (const [start, end] of groups) {
    if (value.charAt(start - 1) !== '(') {
      continue;
    }
    let initial = true;
    let opens = true;
    let escaped = false;
    for (let index = start; index < end; index += 1) {
      const char = value.charAt(index);
      if (escaped) {
        escaped = false;
        initial = false;
        opens = false;
        continue;
      }
      if (char === '\\') {
        escaped = true;
        initial = false;
        opens = false;
        continue;
      }
      if (char === '(') {
        // A nested comment opens no comment of the server: only the first
        // token of the top-level one is its own.
        opens = true;
        continue;
      }
      if (FWS.includes(char)) {
        continue;
      }
      const firstToken = initial;
      const opensComment = opens;
      initial = false;
      opens = false;
      if (index > start && !`${FWS}(`.includes(value.charAt(index - 1))) {
        continue;
      }
      const width =
        value.slice(index, index + 5).toLowerCase() === 'ehelo' ? 5 : 4;
      if (!HELO_MARKERS.has(value.slice(index, index + width).toLowerCase())) {
        continue;
      }
      let argument = index + width;
      if (argument >= end || !`${FWS}=`.includes(value.charAt(argument))) {
        continue;
      }
      while (argument < end && FWS.includes(value.charAt(argument))) {
        argument += 1;
      }
      const explicit = argument < end && value.charAt(argument) === '=';
      if (explicit) {
        argument += 1;
        while (argument < end && FWS.includes(value.charAt(argument))) {
          argument += 1;
        }
      }
      if (
        !explicit &&
        opensComment &&
        argument < end &&
        '(['.includes(value.charAt(argument))
      ) {
        continue;
      }
      argumentSpans?.push(argumentToken(value, argument, end));
      let spanStart = index;
      if (!firstToken) {
        // Never past the marker: one glued inside the first token
        // ("rdns(helo=x).example") keeps its argument excluded.
        spanStart = Math.min(index, firstTokenEnd(value, start, end));
      }
      spans.push([spanStart, end]);
      break;
    }
  }
  return spans;
}

/** `group_spans()`: the comment and literal spans of `text`, in order. */
function groupSpans(text: string): Span[] {
  const spans: Span[] = [];
  try {
    splitReceived(text, undefined, spans);
  } catch (error) {
    if (!(error instanceof MailParserReceivedParsingError)) {
      throw error;
    }
  }
  return spans;
}

/** `_span_index()`: the span that holds `position`, or -1. */
function spanIndex(position: number, spans: readonly Span[]): number {
  // The last span that starts at or before the position (bisect_right).
  let low = 0;
  let high = spans.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((spans[middle]?.[0] ?? 0) <= position) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  const index = low - 1;
  if (index >= 0 && position < (spans[index]?.[1] ?? 0)) {
    return index;
  }
  return -1;
}

/** `SenderAddresses`: what a `from` clause says of the sender. */
export interface SenderAddresses {
  addresses: string[];
  ambiguous: boolean;
}

// `NAME_CHARS`: characters that make an address text part of a name.
const NAME_CHARS = 'A-Za-z0-9._\\-';
const NAME_CHAR_SET: ReadonlySet<string> = new Set(
  'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-',
);
const IPV4 =
  '(?:(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\\.){3}(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)';
const H = '[0-9a-fA-F]{1,4}';
const IPV6 =
  `(?:(?:${H}:){7}${H}` +
  `|${H}:(?::${H}){1,6}` +
  `|(?:${H}:){1,2}(?::${H}){1,5}` +
  `|(?:${H}:){1,3}(?::${H}){1,4}` +
  `|(?:${H}:){1,4}(?::${H}){1,3}` +
  `|(?:${H}:){1,5}(?::${H}){1,2}` +
  `|(?:${H}:){1,6}:${H}` +
  `|:(?::${H}){1,7}` +
  `|(?:${H}:){1,7}:` +
  '|::)';
// A match starts only where no name character precedes it.
const IPV4_TOKEN = new RegExp(`(?<![${NAME_CHARS}])${IPV4}`, 'gu');
const IPV6_TOKEN = new RegExp(`(?<![${NAME_CHARS}:])${IPV6}`, 'gu');
// `re.compile(r"IPv6:", re.I | re.A)`.
const IPV6_TAG = new RegExp(`${asciiCaseless('ipv6')}:`, 'gu');
const IPV6_TAG_LENGTH = 'IPv6:'.length;
// No space, so that the first token stays one token, and no name character,
// so that the address after the tag starts a match.
const IPV6_TAG_FILLER = '/'.repeat(IPV6_TAG_LENGTH);
// What may follow the address of a literal that is a whole token.
const LITERAL_END = /^\](?::[0-9]{1,5})?$/u;

interface AddressMatch {
  text: string;
  start: number;
  end: number;
}

/** `_is_address_token()`: an address on its own, not inside a name. */
function isAddressToken(
  text: string,
  match: AddressMatch,
  tagEnds: ReadonlySet<number>,
): boolean {
  const glue = (char: string): boolean =>
    char !== '' &&
    (NAME_CHAR_SET.has(char) || (match.text.includes(':') && char === ':'));
  if (tagEnds.has(match.start)) {
    const tag = match.start - IPV6_TAG_LENGTH;
    if (glue(text.slice(Math.max(tag - 1, 0), tag))) {
      return false;
    }
  }
  return !glue(text.slice(match.end, match.end + 1));
}

/** `_is_literal_token()`: `[ip]`, `[IPv6:ip]` or `[ip]:port`. */
function isLiteralToken(
  token: string,
  match: AddressMatch,
  tagEnds: ReadonlySet<number>,
): boolean {
  let { start } = match;
  if (tagEnds.has(start)) {
    start -= IPV6_TAG_LENGTH;
  }
  return (
    start === 1 &&
    token.charAt(0) === '[' &&
    LITERAL_END.test(token.slice(match.end))
  );
}

/** `_is_token_and_comment()`: one literal token, then one flat comment. */
function isTokenAndComment(
  clause: string,
  tokenEnd: number,
  groups: readonly Span[],
): boolean {
  const [first, second] = groups;
  if (groups.length !== 2 || first === undefined || second === undefined) {
    return false;
  }
  if (first[1] >= tokenEnd) {
    return false;
  }
  const [start, end] = second;
  return (
    clause.charAt(start - 1) === '(' &&
    tokenEnd < start - 1 &&
    end < clause.length &&
    !pyStrip(clause.slice(tokenEnd, start - 1), FWS) &&
    !pyStrip(clause.slice(end + 1), FWS) &&
    !clause.slice(start, end).includes('(')
  );
}

/** The eight hextets of a valid IPv6 address, as numbers. */
function expandIpv6(text: string): string | null {
  const halves = text.split('::');
  if (halves.length > 2) {
    return null;
  }
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) {
    return null;
  }
  const hextets = [...head, ...new Array<string>(missing).fill('0'), ...tail];
  if (!hextets.every(hextet => /^[0-9a-fA-F]{1,4}$/u.test(hextet))) {
    return null;
  }
  return hextets.map(hextet => Number.parseInt(hextet, 16)).join(':');
}

/**
 * `_address_key()`: equal for two spellings of one IP address (the parsed
 * address), else the text.
 */
function addressKey(text: string): string {
  if (isIpAddressWithoutScope(text)) {
    return text.includes(':') ? `6:${expandIpv6(text) ?? text}` : `4:${text}`;
  }
  return `text:${text}`;
}

function findAll(pattern: RegExp, text: string): AddressMatch[] {
  return [...text.matchAll(pattern)].map(match => ({
    text: match[0],
    start: match.index,
    end: match.index + match[0].length,
  }));
}

/**
 * `from_clause_addresses()`: the IP addresses the receiving server wrote in
 * a `from` clause. The HELO name (the first token, and the argument of a
 * HELO marker in a comment) is never a candidate; a clause that names two
 * different addresses, or an address inside a HELO comment anywhere but at
 * its first token or argument, is ambiguous.
 */
export function fromClauseAddresses(clause: string): SenderAddresses {
  if (!clause) {
    return { addresses: [], ambiguous: false };
  }
  const tagEnds = new Set(
    [...clause.matchAll(IPV6_TAG)].map(match => match.index + match[0].length),
  );
  const fromPart = clause.replace(IPV6_TAG, IPV6_TAG_FILLER);
  const groups = groupSpans(fromPart);
  const argumentSpans: Span[] = [];
  const heloSpans = heloArgumentSpans(fromPart, groups, argumentSpans);
  const space = fromPart.indexOf(' ');
  const tokenEnd = space === -1 ? fromPart.length : space;
  const matches = [
    ...findAll(IPV4_TOKEN, fromPart),
    ...findAll(IPV6_TOKEN, fromPart),
  ]
    // The text as written: the filler of a tag is no name character, the
    // tag after "8.8.8.8IPv6:" is.
    .filter(match => isAddressToken(clause, match, tagEnds))
    .toSorted((a, b) => a.start - b.start);
  const kept: AddressMatch[] = [];
  for (const match of matches) {
    const index = spanIndex(match.start, heloSpans);
    if (index < 0) {
      kept.push(match);
      continue;
    }
    const [argumentStart, argumentEnd] = argumentSpans[index] ?? [0, 0];
    if (!(argumentStart <= match.start && match.start < argumentEnd)) {
      return { addresses: [], ambiguous: true };
    }
  }
  let candidates = kept
    .filter(match => match.start >= tokenEnd)
    .map(match => match.text);
  if (
    candidates.length === 0 &&
    heloSpans.length > 0 &&
    isTokenAndComment(fromPart, tokenEnd, groups)
  ) {
    // Exim/CommuniGate: the address is the first token because the HELO
    // name was recorded in the comment instead.
    const firstToken = fromPart.slice(0, tokenEnd);
    candidates = kept
      .filter(
        match =>
          match.start < tokenEnd && isLiteralToken(firstToken, match, tagEnds),
      )
      .map(match => match.text);
  }
  if (new Set(candidates.map(addressKey)).size > 1) {
    return { addresses: [], ambiguous: true };
  }
  return { addresses: candidates, ambiguous: false };
}

// The word "by" where the scanner would read a keyword if nothing enclosed
// it: after white space or a delimiter, before white space.
const BY_WORD = /(?:^|(?<=[ \t\r\n()[\]"<]))[bB][yY](?=[ \t\r\n]|$)/u;

/**
 * `clause_sender_addresses()`: the addresses of the `from` clause, read
 * only when `by` follows it, comes once and doesn't appear in its clause.
 */
export function clauseSenderAddresses(
  clauses: readonly (readonly [string, string])[],
): SenderAddresses {
  const keywords = clauses.map(([keyword]) => keyword);
  const index = keywords.indexOf('from');
  if (index === -1) {
    return { addresses: [], ambiguous: false };
  }
  const found = fromClauseAddresses(clauses[index]?.[1] ?? '');
  if (
    keywords[index + 1] !== 'by' ||
    keywords.filter(keyword => keyword === 'by').length !== 1 ||
    BY_WORD.test(clauses[index + 1]?.[1] ?? '')
  ) {
    return {
      addresses: [],
      ambiguous: found.addresses.length > 0 || found.ambiguous,
    };
  }
  return found;
}

/**
 * `sender_ip_candidates()`: the addresses named in the `from` clause of a
 * Received header, or none when its clauses are ambiguous.
 */
export function senderIpCandidates(received: string): SenderAddresses {
  let clauses: [string, string][];
  try {
    [clauses] = splitReceived(received);
  } catch (error) {
    if (!(error instanceof MailParserReceivedParsingError)) {
      throw error;
    }
    clauses = [];
  }
  return clauseSenderAddresses(clauses);
}

/** `parse_received()`. */
export function parseReceived(
  received: string,
  defects?: ReceivedDiagnostic[],
): Map<string, string> {
  const values = new Map<string, string>();
  const envelopeDefects: ReceivedDiagnostic[] = [];
  const [clauses, date] = splitReceived(received, defects);
  if (date !== null) {
    values.set('date', date);
  }
  for (const [keyword, value] of clauses) {
    if (keyword === 'envelope-from' || keyword === 'envelope-sender') {
      const address = extractEnvelopeAddress(value, null, envelopeDefects);
      if (address !== null) {
        values.set(keyword.replace('-', '_'), address);
      }
    } else if (keyword === 'from') {
      if (!values.has('from')) {
        values.set(keyword, value);
      }
    } else {
      values.set(keyword, value);
    }
  }
  // Some MTAs put envelope-from inside a comment of another clause.
  for (const clauseKey of ['by', 'from', 'with']) {
    const clauseVal = values.get(clauseKey) ?? '';
    for (const [envKey, envName] of [
      ['envelope_from', 'envelope-from'],
      ['envelope_sender', 'envelope-sender'],
    ] as const) {
      if (!values.has(envKey)) {
        const address = extractEnvelopeAddress(
          clauseVal,
          envName,
          envelopeDefects,
        );
        if (address !== null) {
          values.set(envKey, address);
        }
      }
    }
  }
  if (defects !== undefined) {
    // One diagnostic per reason: each will carry the whole raw field.
    const reasons = new Map<string, boolean>();
    for (const { reason, recovered } of envelopeDefects) {
      reasons.set(reason, (reasons.get(reason) ?? false) || recovered);
    }
    for (const [reason, recovered] of reasons) {
      defects.push({ reason, recovered });
    }
    // The clauses as split above: no second scan of the header.
    if (clauseSenderAddresses(clauses).ambiguous) {
      defects.push({ reason: 'ambiguous-sender-address', recovered: false });
    }
  }
  if (values.size === 0) {
    throw new MailParserReceivedParsingError(
      `Unable to match any clauses in ${received}`,
    );
  }
  return values;
}

interface ParsedHop {
  values: Map<string, string>;
}

/** `str.encode("utf-8", "surrogateescape").decode("utf-8", "surrogateescape")`. */
function surrogateEscapeRoundTrip(text: string): string {
  try {
    return pyDecode(
      pyEncode(text, 'utf-8', 'surrogateescape'),
      'utf-8',
      'surrogateescape',
    );
  } catch (error) {
    if (!(error instanceof UnicodeError)) {
      throw error;
    }
    return text;
  }
}

/**
 * `receiveds_parsing()` followed by `receiveds_format()`. With `onError`,
 * a hop that fails unexpectedly is kept as its raw text and reported there.
 */
export function receivedsParsing(
  receiveds: readonly string[],
  defects?: ReceivedDiagnostic[],
  dateDefects?: DateDiagnostic[],
  onError?: ParserErrorSink,
): ReceivedHop[] {
  const parsed: ParsedHop[] = [];
  for (const [index, received] of receiveds.entries()) {
    let diagnostics: ReceivedDiagnostic[] = [];
    const rawEvidence = backslashReplace(received);
    let value = received;
    let hop: ParsedHop = { values: new Map([['raw', rawEvidence]]) };
    const failed = runUnit(
      'received-header',
      onError,
      { header: 'received', occurrence: index, raw: received },
      () => {
        // A str from bytes holds raw octets as surrogate escapes: decode
        // the valid UTF-8, keeping the malformed octets.
        if (hasLoneSurrogate(received)) {
          value = surrogateEscapeRoundTrip(received);
        }
        try {
          const values = parseReceived(value, diagnostics);
          const escaped = new Map<string, string>();
          for (const [key, item] of values) {
            escaped.set(key, backslashReplace(item));
          }
          hop = { values: escaped };
        } catch (error) {
          if (!(error instanceof MailParserReceivedParsingError)) {
            throw error;
          }
          // Unrecognized but balanced obsolete trace tokens are not
          // necessarily invalid (RFC 5322 section 4.5.7).
          if (!error.message.startsWith('Unable to match any clauses')) {
            diagnostics.push({ reason: error.message, recovered: false });
          }
        }
      },
    );
    if (failed) {
      // Only the unit's own evidence survives: the raw hop.
      hop = { values: new Map([['raw', rawEvidence]]) };
      diagnostics = [];
    }
    parsed.push(hop);
    if (hasLoneSurrogate(value)) {
      diagnostics.push({
        reason: 'invalid-utf8',
        recovered: !hop.values.has('raw'),
      });
    }
    if (defects !== undefined) {
      for (const defect of diagnostics) {
        defect.raw = rawEvidence;
        defect.header = 'received';
        defect.occurrence = index;
        defects.push(defect);
      }
    }
  }
  return receivedsFormat(parsed, receiveds, dateDefects, onError);
}

function receivedsFormat(
  receiveds: readonly ParsedHop[],
  rawHeaders: readonly string[],
  dateDefects?: DateDiagnostic[],
  onError?: ParserErrorSink,
): ReceivedHop[] {
  const output: Record<string, string | number | null>[] = [];
  const utcValues: (UtcDateTime | null | undefined)[] = [];
  let hop = 0;
  for (
    let occurrence = receiveds.length - 1;
    occurrence >= 0;
    occurrence -= 1
  ) {
    const { values } = receiveds[occurrence] ?? { values: new Map() };
    let entry: Record<string, string | number | null> = {};
    for (const [key, value] of values) {
      if (value) {
        entry[key] = key === 'raw' ? value : pyStrip(value);
      }
    }
    entry.hop = hop + 1;
    let now: UtcDateTime | null | undefined;
    const date = values.get('date');
    if (date !== undefined) {
      const raw = rawHeaders[occurrence] ?? date;
      let result: ReturnType<typeof parseMailDate> | undefined;
      let diagnostics: DateDiagnostic[] = [];
      const failed = runUnit(
        'received-header',
        onError,
        { header: 'received', occurrence, raw },
        () => {
          result = parseMailDate(date);
          diagnostics =
            dateDefects === undefined
              ? []
              : dateDiagnostics(result, raw, 'received', occurrence);
        },
      );
      if (failed || result === undefined) {
        // Only the unit's own evidence survives: the raw hop.
        entry = { raw: backslashReplace(raw), hop: entry.hop };
      } else {
        now = result.value;
        entry.date_utc = null;
        dateDefects?.push(...diagnostics);
      }
    }
    if (output.length > 0 && now) {
      const before = utcValues[hop - 1];
      entry.delay = before ? (now.epochMs - before.epochMs) / 1000 : 0;
    } else {
      entry.delay = 0;
    }
    if (now) {
      entry.date_utc = utcIsoformat(now);
    }
    output.push(entry);
    utcValues.push(now);
    hop += 1;
  }
  return output;
}
