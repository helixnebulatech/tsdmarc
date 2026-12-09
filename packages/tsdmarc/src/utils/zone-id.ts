// Port of parsedmarc's _strip_zone_id() (11.3.0).

import { logger } from '../log';
import { sanitizeForLog } from './sanitize';

/**
 * Return an IP address without its IPv6 zone ID, if it has one.
 *
 * A zone ID (`fe80::1%eth0`) is local to the reporting host, and the
 * PostgreSQL `inet` type cannot hold one. `%` appears in no other form of an
 * IP address, so everything from the first `%` is removed (`fe80::1%25eth0`
 * and `fe80::1%` also give `fe80::1`), and a warning naming the field is
 * logged. The remaining text is not checked here.
 */
export function stripZoneId(value: string, fieldName: string): string {
  const index = value.indexOf('%');
  if (index === -1) {
    return value;
  }
  logger.warning(
    `Removed the IPv6 zone ID from ${fieldName}: ${sanitizeForLog(value)}`,
  );
  return value.slice(0, index);
}
