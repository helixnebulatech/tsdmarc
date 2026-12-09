// Whether Python's `ipaddress.ip_address(value)` accepts a string, without
// a scope ID (CPython 3.14's `IPv4Address` / `IPv6Address` parsers). The
// same rules, with Python's canonical output, are in
// packages/search-common/src/ip.ts, which the core can't import.

const HEXTET_COUNT = 8;
const MAX_IPV6_LENGTH = 45;
const HEX_DIGITS = /^[0-9a-fA-F]{1,4}$/u;
const DECIMAL_DIGITS = /^[0-9]{1,3}$/u;

/** A dotted-quad IPv4 address as Python's `IPv4Address` reads it. */
function isIpv4(text: string): boolean {
  const octets = text.split('.');
  if (octets.length !== 4) {
    return false;
  }
  return octets.every(
    octet =>
      DECIMAL_DIGITS.test(octet) &&
      // Leading zeros are rejected (they would be ambiguous with octal).
      (octet === '0' || !octet.startsWith('0')) &&
      Number(octet) <= 255,
  );
}

/** Python's `_BaseV6._ip_int_from_string`, as a yes or no. */
function isIpv6(text: string): boolean {
  if (text === '' || text.length > MAX_IPV6_LENGTH) {
    return false;
  }
  const parts = text.split(':');
  if (parts.length < 3 || parts.length > HEXTET_COUNT + 2) {
    return false;
  }
  const last = parts.at(-1) ?? '';
  if (last.includes('.')) {
    if (!isIpv4(last)) {
      return false;
    }
    // An embedded IPv4 address takes two hextets.
    parts.splice(-1, 1, '0', '0');
  }
  if (parts.length > HEXTET_COUNT + 1) {
    return false;
  }
  let skipIndex: number | null = null;
  for (let index = 1; index < parts.length - 1; index += 1) {
    if (parts[index] === '') {
      if (skipIndex !== null) {
        return false;
      }
      skipIndex = index;
    }
  }
  let hextets: string[];
  if (skipIndex === null) {
    if (parts.length !== HEXTET_COUNT || parts[0] === '' || last === '') {
      return false;
    }
    hextets = parts;
  } else {
    let partsHi = skipIndex;
    let partsLo = parts.length - skipIndex - 1;
    if (parts[0] === '') {
      partsHi -= 1;
      if (partsHi !== 0) {
        return false;
      }
    }
    if (parts.at(-1) === '') {
      partsLo -= 1;
      if (partsLo !== 0) {
        return false;
      }
    }
    if (HEXTET_COUNT - (partsHi + partsLo) < 1) {
      return false;
    }
    hextets = [
      ...parts.slice(0, partsHi),
      ...parts.slice(parts.length - partsLo),
    ];
  }
  return hextets.every(hextet => HEX_DIGITS.test(hextet));
}

/**
 * Whether `value` is an IP address Python's `ipaddress.ip_address()`
 * accepts, a scope ID (`%eth0`) excluded: strict dotted-quad IPv4 (no
 * leading zeros, no short forms) or IPv6.
 */
export function isIpAddressWithoutScope(value: string): boolean {
  return !value.includes('%') && (isIpv4(value) || isIpv6(value));
}
