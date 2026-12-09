// Port of mailsuite 2.3.7's `check_message_limits()` (mailsuite/utils.py),
// which parsedmarc 11.3.0 runs before parsing a report email or a failure
// report's sample.
//
// The counting itself lives in the feed parser (`py-email/parser.ts`,
// `ParseLimits`), as mailsuite subclasses Python's `FeedParser`; this module
// adds the checks of the parsed header fields and the second parse of a
// recovered epilogue.

import {
  DEFAULT_MAX_ADDRESS_HEADER_CHARS,
  DEFAULT_MAX_BOUNDARY_TESTS,
  DEFAULT_MAX_HEADER_FIELD_LENGTH,
  DEFAULT_MAX_HEADER_LINES,
  DEFAULT_MAX_MIME_PARTS,
  DEFAULT_MAX_PART_DEPTH,
  type ParserOptions,
} from '../config';
import { StartBoundaryNotFoundDefect } from './py-email/errors';
import type { Message } from './py-email/message';
import {
  limitExceeded,
  MESSAGE_FROM_STRING_MAX_NESTING,
  messageFromString,
  type ParseLimits,
} from './py-email/parser';
import { pyLen, pyStrip } from './py-str';
import { decodeUtf8 } from './text';

/**
 * The limits of {@link checkMessageLimits}, named like mailsuite's keyword
 * arguments. A missing limit takes mailsuite's default; `0` disables it.
 */
export interface MessageLimits {
  /** Most parts, the message itself included. Default: 10,000. */
  maxParts?: number;
  /** Deepest nesting of parts, the message itself being 1. Default: 100. */
  maxDepth?: number;
  /** Most tests of a line against an open boundary or block end. Default: 20,000,000. */
  maxBoundaryTests?: number;
  /** Longest header field, in code points of its name, colon and raw value. Default: 65,536. */
  maxHeaderFieldLength?: number;
  /** Most header lines over all parts, folded and defect lines included. Default: 100,000. */
  maxHeaderLines?: number;
  /** Most code points in the address headers of every part. Default: 262,144. */
  maxAddressHeaderChars?: number;
}

type ResolvedLimits = Required<MessageLimits>;

/**
 * The address headers mail-parser parses, plus `Sender` (mailsuite's
 * `_address_header_names`), lower case.
 */
const ADDRESS_HEADER_NAMES: ReadonlySet<string> = new Set([
  'from',
  'reply-to',
  'to',
  'cc',
  'bcc',
  'delivered-to',
  'sender',
]);

/** The {@link MessageLimits} of a parser config (its `maxMimeParts` is `max_parts`). */
export function messageLimitsFromConfig(
  config: Pick<
    ParserOptions,
    | 'maxMimeParts'
    | 'maxPartDepth'
    | 'maxBoundaryTests'
    | 'maxHeaderFieldLength'
    | 'maxHeaderLines'
    | 'maxAddressHeaderChars'
  >,
): MessageLimits {
  return {
    maxParts: config.maxMimeParts,
    maxDepth: config.maxPartDepth,
    maxBoundaryTests: config.maxBoundaryTests,
    maxHeaderFieldLength: config.maxHeaderFieldLength,
    maxHeaderLines: config.maxHeaderLines,
    maxAddressHeaderChars: config.maxAddressHeaderChars,
  };
}

function resolveLimits(limits: MessageLimits): ResolvedLimits {
  return {
    maxParts: limits.maxParts ?? DEFAULT_MAX_MIME_PARTS,
    maxDepth: limits.maxDepth ?? DEFAULT_MAX_PART_DEPTH,
    maxBoundaryTests: limits.maxBoundaryTests ?? DEFAULT_MAX_BOUNDARY_TESTS,
    maxHeaderFieldLength:
      limits.maxHeaderFieldLength ?? DEFAULT_MAX_HEADER_FIELD_LENGTH,
    maxHeaderLines: limits.maxHeaderLines ?? DEFAULT_MAX_HEADER_LINES,
    maxAddressHeaderChars:
      limits.maxAddressHeaderChars ?? DEFAULT_MAX_ADDRESS_HEADER_CHARS,
  };
}

/** mailsuite's `_parse_within_limits()`. */
function parseWithinLimits(text: string, limits: ResolvedLimits): Message {
  const parseLimits: ParseLimits = {
    maxParts: limits.maxParts,
    maxDepth: limits.maxDepth,
    maxBoundaryTests: limits.maxBoundaryTests,
    maxHeaderLines: limits.maxHeaderLines,
  };
  const message = messageFromString(
    text,
    MESSAGE_FROM_STRING_MAX_NESTING,
    parseLimits,
  );
  const { maxHeaderFieldLength, maxAddressHeaderChars } = limits;
  if (maxHeaderFieldLength <= 0 && maxAddressHeaderChars <= 0) {
    return message;
  }
  let addressChars = 0;
  for (const part of message.walk()) {
    for (const [name, value] of part.rawItems()) {
      const valueLength = pyLen(value);
      if (
        maxHeaderFieldLength > 0 &&
        pyLen(name) + 1 + valueLength > maxHeaderFieldLength
      ) {
        throw limitExceeded('max_header_field_length', maxHeaderFieldLength);
      }
      if (ADDRESS_HEADER_NAMES.has(name.toLowerCase())) {
        addressChars += valueLength;
        if (maxAddressHeaderChars > 0 && addressChars > maxAddressHeaderChars) {
          throw limitExceeded(
            'max_address_header_chars',
            maxAddressHeaderChars,
          );
        }
      }
    }
  }
  return message;
}

/**
 * The parsed message, after checking it like {@link checkMessageLimits}.
 * The message is what `email.message_from_string()` returns for the text,
 * so a caller can use it instead of parsing the text again.
 */
export function parseWithinMessageLimits(
  text: string,
  limits: MessageLimits = {},
): Message {
  const resolved = resolveLimits(limits);
  const message = parseWithinLimits(text, resolved);
  const hasStartBoundaryDefect = [...message.walk()].some(part =>
    part.defects.some(defect => defect instanceof StartBoundaryNotFoundDefect),
  );
  if (!hasStartBoundaryDefect) {
    return message;
  }
  // mail-parser parses one more text: the top-level epilogue between the
  // first `--<boundary>` and the next `--<boundary>--` (find_between()).
  const boundary = message.getBoundary();
  const { epilogue } = message;
  if (boundary === undefined || epilogue === null) {
    return message;
  }
  let start = epilogue.indexOf(`--${boundary}`);
  if (start < 0) {
    return message;
  }
  start += boundary.length + 2;
  const end = epilogue.indexOf(`--${boundary}--`, start);
  if (end < 0) {
    return message;
  }
  parseWithinLimits(pyStrip(epilogue.slice(start, end)), resolved);
  return message;
}

/**
 * Reject a message whose structure would make parsing it slow or
 * memory-hungry (mailsuite's `check_message_limits()`).
 *
 * The message is parsed with the port of Python's compat32 feed parser,
 * counting the parts it creates (the message itself, MIME parts,
 * `message/*` bodies and each block of a `message/delivery-status` body),
 * how deeply they nest, how many times it tests a line against an open
 * boundary or block end, and the lines of its header blocks (folded lines
 * and lines kept only as defects included); the parse stops as soon as a
 * count goes above its limit. The header fields of the parsed parts are then
 * limited in length, and in the total length of the address headers
 * (`From`, `Reply-To`, `To`, `Cc`, `Bcc`, `Delivered-To`, `Sender`) of every
 * part, in code points. When a part has a `StartBoundaryNotFoundDefect`, the
 * text mail-parser recovers from the top-level epilogue is checked too.
 *
 * Bytes are decoded as UTF-8, undecodable bytes replaced. Throws
 * `MessageLimitExceeded` (`Message exceeds <limit> (<value>)`).
 */
export function checkMessageLimits(
  data: string | Uint8Array,
  limits: MessageLimits = {},
): void {
  const text = typeof data === 'string' ? data : decodeUtf8(data, 'replace');
  parseWithinMessageLimits(text, limits);
}
