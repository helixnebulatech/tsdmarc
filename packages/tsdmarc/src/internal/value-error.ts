// Python's `except (ValueError, OverflowError)` around a date parse.

import { DateParseError } from '../utils/timestamps';
import { PyIndexError, PyValueError } from './py';

/**
 * Whether `error`, thrown by `humanTimestampToDatetime()` or the datetime
 * arithmetic after it, is one Python raises as `ValueError` (dateutil's
 * `ParserError`, an invalid field) or `OverflowError` (a date out of range,
 * a `RangeError` here, see Differences item 31). An `IndexError` and the
 * engine's own stack overflow are neither.
 */
export function isValueOrOverflowError(error: unknown): boolean {
  if (error instanceof DateParseError || error instanceof PyValueError) {
    return true;
  }
  return (
    error instanceof RangeError &&
    !(error instanceof PyIndexError) &&
    !error.message.includes('call stack')
  );
}
