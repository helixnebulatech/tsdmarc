// Checks parsedmarc 11.3.0 applies to every report type, ported from
// parsedmarc/__init__.py: the size cap on report content
// (`_exceeds_size_cap`, `_size_cap_text`) and the future-date check
// (`_check_not_future`).

import { MAX_REPORT_FUTURE_DAYS } from './constants';
import { MAX_DECOMPRESSED_REPORT_SIZE } from './extract';
import { PyValueError } from './internal/py';
import type { PyDateTime } from './utils/datetime';

const SECONDS_PER_DAY = 86_400;
const MIB = 2 ** 20;

/**
 * The size of `text` in bytes of UTF-8, a lone surrogate counting 3 bytes
 * (Python's `encode("utf-8", "surrogatepass")`), or `limit + 1` as soon as
 * it is over `limit`.
 */
function utf8SizeUpTo(text: string, limit: number): number {
  let size = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      size += 1;
    } else if (code < 0x8_00) {
      size += 2;
    } else if (code >= 0xd8_00 && code <= 0xdb_ff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc_00 && next <= 0xdf_ff) {
        size += 4;
        index += 1;
      } else {
        size += 3;
      }
    } else {
      size += 3;
    }
    if (size > limit) {
      return limit + 1;
    }
  }
  return size;
}

/**
 * Whether `content` is more than {@link MAX_DECOMPRESSED_REPORT_SIZE} bytes,
 * text measured as UTF-8 (parsedmarc's `_exceeds_size_cap`), as the cap on
 * a compressed report measures its decompressed bytes.
 */
export function exceedsSizeCap(content: string | Uint8Array): boolean {
  const cap = MAX_DECOMPRESSED_REPORT_SIZE;
  if (typeof content !== 'string') {
    return content.length > cap;
  }
  // A UTF-16 code unit is at most 3 bytes of UTF-8 (a pair is 4).
  if (content.length * 3 <= cap) {
    return false;
  }
  return utf8SizeUpTo(content, cap) > cap;
}

/**
 * Why a report over the size cap is rejected (parsedmarc's
 * `_size_cap_text`): `the report is larger than 32 MiB`, with ` of UTF-8`
 * for text.
 */
export function sizeCapText(content: string | Uint8Array): string {
  const size = `${Math.floor(MAX_DECOMPRESSED_REPORT_SIZE / MIB)} MiB`;
  return typeof content === 'string'
    ? `the report is larger than ${size} of UTF-8`
    : `the report is larger than ${size}`;
}

/**
 * Throw `ValueError` when `moment` (an aware datetime) is more than
 * {@link MAX_REPORT_FUTURE_DAYS} days ahead of the current time
 * (parsedmarc's `_check_not_future`): the date that names a report's dated
 * Elasticsearch/OpenSearch index would otherwise create an index far in the
 * future. Each parser turns the error into its own `Invalid*Report`.
 */
export function checkNotFuture(moment: PyDateTime, what: string): void {
  const limit = Date.now() / 1000 + MAX_REPORT_FUTURE_DAYS * SECONDS_PER_DAY;
  if (moment.timestamp() > limit) {
    throw new PyValueError(
      `${what} ${moment.isoformat()} is more than ${MAX_REPORT_FUTURE_DAYS} days in the future`,
    );
  }
}
