// Port of TestPostgreSQLHelpers (tests/test_postgres.py), plus the libpq
// connection-string parsing.

import { describe, expect, it } from 'vitest';

import {
  hasUnencodedAt,
  isUri,
  parseConnectionString,
  parseKeywordValueString,
} from './dsn';
import {
  contactInfoToText,
  ensureUtcSuffix,
  naiveLocalToTimestamptz,
  normalizeArrivalDate,
  withoutNul,
} from './helpers';

function withTimezone<T>(timezone: string, fn: () => T): T {
  const previous = process.env.TZ;
  process.env.TZ = timezone;
  try {
    return fn();
  } finally {
    process.env.TZ = previous;
  }
}

describe('ensureUtcSuffix', () => {
  it('passes null through', () => {
    expect(ensureUtcSuffix(null)).toBeNull();
  });

  it('passes an empty string through', () => {
    expect(ensureUtcSuffix('')).toBe('');
  });

  it('appends +00 to a naive UTC timestamp', () => {
    expect(ensureUtcSuffix('2024-01-15 10:30:00')).toBe(
      '2024-01-15 10:30:00+00',
    );
  });

  it('leaves a timestamp with + unchanged', () => {
    expect(ensureUtcSuffix('2024-01-15 10:30:00+05:30')).toBe(
      '2024-01-15 10:30:00+05:30',
    );
  });

  it('leaves a timestamp with Z unchanged', () => {
    expect(ensureUtcSuffix('2024-01-15T10:30:00Z')).toBe(
      '2024-01-15T10:30:00Z',
    );
  });

  it('leaves a negative offset after the date unchanged', () => {
    expect(ensureUtcSuffix('2024-01-15 10:30:00-05:00')).toBe(
      '2024-01-15 10:30:00-05:00',
    );
  });

  it('appends +00 to a naive ISO timestamp with T', () => {
    expect(ensureUtcSuffix('2024-01-15T10:30:00')).toBe(
      '2024-01-15T10:30:00+00',
    );
  });
});

describe('naiveLocalToTimestamptz', () => {
  it('passes null through', () => {
    expect(naiveLocalToTimestamptz(null)).toBeNull();
  });

  it('passes an empty string through', () => {
    expect(naiveLocalToTimestamptz('')).toBe('');
  });

  it('attaches the local offset', () => {
    expect(naiveLocalToTimestamptz('2024-01-15 10:30:00')).toBe(
      '2024-01-15T10:30:00+00:00',
    );
    withTimezone('Europe/Warsaw', () => {
      expect(naiveLocalToTimestamptz('2024-01-15 10:30:00')).toBe(
        '2024-01-15T10:30:00+01:00',
      );
      expect(naiveLocalToTimestamptz('2024-07-15 10:30:00')).toBe(
        '2024-07-15T10:30:00+02:00',
      );
    });
    withTimezone('America/New_York', () => {
      expect(naiveLocalToTimestamptz('2024-01-15 10:30:00')).toBe(
        '2024-01-15T10:30:00-05:00',
      );
    });
  });

  it('accepts single-digit fields like strptime', () => {
    expect(naiveLocalToTimestamptz('2024-1-5 1:2:3')).toBe(
      '2024-01-05T01:02:03+00:00',
    );
  });

  it('raises for a bad format (ValueError from strptime)', () => {
    expect(() => naiveLocalToTimestamptz('not-a-date')).toThrow(
      new RangeError(
        "time data 'not-a-date' does not match format '%Y-%m-%d %H:%M:%S'",
      ),
    );
    expect(() => naiveLocalToTimestamptz('2024-02-30 00:00:00')).toThrow(
      RangeError,
    );
  });
});

describe('normalizeArrivalDate', () => {
  it('passes null through', () => {
    expect(normalizeArrivalDate(null)).toBeNull();
  });

  it('passes an empty string through', () => {
    expect(normalizeArrivalDate('')).toBe('');
  });

  it('adds +00 to a naive ISO string', () => {
    expect(normalizeArrivalDate('2024-01-15 10:30:00')).toBe(
      '2024-01-15 10:30:00+00',
    );
  });

  it('converts an RFC 2822 date to UTC', () => {
    // 00:34:24 +0800 is 16:34:24 UTC on 27 Oct 2022.
    expect(normalizeArrivalDate('Fri, 28 Oct 2022 00:34:24 +0800')).toBe(
      '2022-10-27 16:34:24+00',
    );
  });

  it('accepts a string already ending with +00', () => {
    expect(normalizeArrivalDate('2024-01-15 10:30:00+00')).toBe(
      '2024-01-15 10:30:00+00',
    );
  });

  it('returns an unparseable string as is', () => {
    expect(normalizeArrivalDate('not a date at all')).toBe('not a date at all');
  });
});

describe('contactInfoToText', () => {
  it('passes null through', () => {
    expect(contactInfoToText(null)).toBeNull();
  });

  it('keeps a string', () => {
    expect(contactInfoToText('admin@example.com')).toBe('admin@example.com');
  });

  it('joins a list', () => {
    expect(contactInfoToText(['admin@example.com', 'abuse@example.com'])).toBe(
      'admin@example.com, abuse@example.com',
    );
  });

  it('joins an empty list to an empty string', () => {
    expect(contactInfoToText([])).toBe('');
  });

  it('stringifies other scalars', () => {
    expect(contactInfoToText(123)).toBe('123');
  });
});

describe('libpq connection strings', () => {
  // Expected values are psycopg's conninfo_to_dict() (PQconninfoParse).
  it('parses URIs like libpq', () => {
    const parse = (uri: string): Record<string, string> =>
      Object.fromEntries(parseConnectionString(uri));
    expect(
      parse(
        'postgresql://u:p%40x@h:5433/d%2Fb?sslmode=require&application_name=a+b',
      ),
    ).toEqual({
      user: 'u',
      password: 'p@x',
      host: 'h',
      port: '5433',
      dbname: 'd/b',
      sslmode: 'require',
      application_name: 'a+b',
    });
    expect(parse('postgresql://%2Fvar%2Frun@/db')).toEqual({
      user: '/var/run',
      dbname: 'db',
    });
    expect(parse('postgresql://[::1]:5/db')).toEqual({
      host: '::1',
      port: '5',
      dbname: 'db',
    });
    expect(parse('postgresql://u@h?ssl=true')).toEqual({
      user: 'u',
      host: 'h',
      sslmode: 'require',
    });
    expect(parse('postgresql:///?host=/tmp')).toEqual({ host: '/tmp' });
    expect(parse('postgresql://a@b@h/db')).toEqual({
      user: 'a',
      host: 'b@h',
      dbname: 'db',
    });
    expect(parse('postgresql://h/db?dbname=x')).toEqual({
      host: 'h',
      dbname: 'x',
    });
    expect(parse('postgres://')).toEqual({});
  });

  it('rejects unknown keywords like libpq', () => {
    expect(() => parseConnectionString('postgresql://h/db?foo=1')).toThrow(
      'invalid URI query parameter: not a libpq keyword',
    );
    expect(() => parseConnectionString('host=h foo=bar')).toThrow(
      'invalid connection option: not a libpq keyword',
    );
  });

  it('parses key=value pairs with quoting and escapes', () => {
    expect(
      parseKeywordValueString(
        "host = db  password='a b\\'c\\\\' user=x\\ y application_name=''",
      ),
    ).toEqual([
      { keyword: 'host', value: 'db' },
      { keyword: 'password', value: "a b'c\\" },
      { keyword: 'user', value: 'x y' },
      { keyword: 'application_name', value: '' },
    ]);
  });

  it('parses key=value strings', () => {
    expect(
      Object.fromEntries(
        parseConnectionString('host=/var/run/postgresql dbname=my/db'),
      ),
    ).toEqual({ host: '/var/run/postgresql', dbname: 'my/db' });
    expect(parseConnectionString('').size).toBe(0);
  });

  it('reports malformed strings like libpq', () => {
    expect(() => parseKeywordValueString('host')).toThrow(
      'missing "=" after "host" in connection info string',
    );
    expect(() => parseKeywordValueString("password='open")).toThrow(
      'unterminated quoted string in connection info string',
    );
  });
});

// Ported from TestEnsureUtcSuffixNonString (GHSA-4272-4r8g-6c5h).
describe('TestEnsureUtcSuffixNonString', () => {
  it.each([[5], [1.5], [['2024-01-01']]])(
    'test_non_string_is_returned_unchanged (%j)',
    value => {
      expect(ensureUtcSuffix(value as unknown as string)).toEqual(value);
    },
  );

  it('never throws converting contact_info', () => {
    expect(contactInfoToText({ toString: 1 })).toBe("{'toString': 1}");
    expect(contactInfoToText([{ toString: 1 }, 'a'])).toBe(
      "{'toString': 1}, a",
    );
  });
});

// Ported from TestNulReplacement.test_strip_nul_replaces_nested_strings_and_keys:
// bound values (TEXT[] items included) through withoutNul(); JSONB text
// through jsonWithoutNul() (tested in index.test.ts).
describe('TestNulReplacement', () => {
  it('replaces NUL in strings and in the items of string arrays', () => {
    expect(withoutNul('a\u0000b')).toBe('a\uFFFDb');
    expect(withoutNul(['a\u0000b', '\u0000\u0000', null])).toEqual([
      'a\uFFFDb',
      '\uFFFD\uFFFD',
      null,
    ]);
    expect(withoutNul(3)).toBe(3);
    expect(withoutNul(null)).toBeNull();
    expect(withoutNul(true)).toBe(true);
  });
});

/**
 * Ported from tests/test_postgres.py `_AT_RULE_CASES`: the text after
 * `postgresql://`, whether `hasUnencodedAt()` refuses it, and the part of
 * the password libpq parses into another component (`null` for a string
 * libpq parses as written).
 */
const AT_RULE_CASES: readonly [string, boolean, string | null][] = [
  ['u:SECRETX/x@db.invalid/d', true, 'SECRETX'],
  ['127.0.0.1:SECRETX/x@db.invalid/d', true, 'SECRETX'],
  ['u:pa?sslmode=SECRETX/x@db.invalid/d', true, 'SECRETX'],
  ['u:SECRETX/x?sslrootcert=a@b', true, 'SECRETX'],
  ['u:pa@ss-SECRETX,@db.invalid/d', true, 'SECRETX'],
  ['u:s3c@pw@db.example/d', true, 'pw@'],
  ['u:s3c@pw:x@db.example/d', true, 'x@db'],
  ['u:s3c@pw/x@db.example/d', true, 'x@db'],
  ['u:s3c@p,w@db.example/d', true, 'p,w'],
  ['u:a@b?sslmode=require@db/d', true, 'require@'],
  ['u:a@b?sslrootcert=SECRET@db', true, 'SECRET'],
  ['u/x:SECRETX@db.invalid/d', true, 'SECRETX'],
  ['u:/SECRETX@db.invalid/d', true, 'SECRETX'],
  ['u:12345/x@db.invalid/d', true, '12345'],
  // Not recognized, because each reads like a legitimate string: an empty
  // or all-digit password before a "/", with the "@" only in a query value
  // (host "u", port 12345 or none), and an "@", "?" and "/" in a password
  // (host "pw" and an sslmode after a "?", like a certificate path after
  // one).
  ['u:12345/x?sslrootcert=a@b', false, '12345'],
  ['u:/x?sslrootcert=SECRET@b', false, 'SECRET'],
  ['u:s3c@pw?sslmode=SECRET/x@db', false, 'SECRET'],
  ['u:p%40w@db/d', false, null],
  ['u@db/d', false, null],
  ['db.invalid/d?sslrootcert=/home/a@b/ca.pem', false, null],
  ['db.invalid:5432/d?sslrootcert=/home/a@b/ca.pem', false, null],
  ['u:p@db.invalid/d?sslrootcert=/home/a@b/ca.pem', false, null],
  ['u:p@db.invalid?sslrootcert=/home/a@b/ca.pem', false, null],
  ['/d?host=/tmp', false, null],
  ['?host=/tmp&sslrootcert=/a@b/c', false, null],
  ['u:pw@%40sock/d', false, null],
  ['u:p@db.invalid/d%40x', false, null],
  ['[::1]:5432/d', false, null],
  ['[::1]:5432/d?sslrootcert=/a@b/c', false, null],
  // An empty port is no port to libpq (host "db", sslrootcert "/a@b").
  ['db:/d?sslrootcert=/a@b', false, null],
  ['h1:,h2:5433/d?sslrootcert=/a@b', false, null],
  ['[::1]:/d?sslrootcert=/a@b', false, null],
  ['u:p@[::1]:5432/d', false, null],
  ['u:pa?x@db/d', false, null],
  ['u:p@h1:5432,h2:5433/d', false, null],
  ['db.invalid', false, null],
];

describe('TestPostgreSQLTLS: unencoded "@" or "/" in a URI', () => {
  it.each(AT_RULE_CASES)(
    'test_unencoded_at_rule_table: %s',
    (rest, refused, fragment) => {
      expect(hasUnencodedAt(`postgresql://${rest}`)).toBe(refused);
      if (refused) {
        expect(fragment).not.toBeNull();
      }
    },
  );

  // test_real_parser_agrees_with_the_rule_table, against tsdmarc's port of
  // libpq's URI parser (psycopg's conninfo_to_dict in parsedmarc).
  it.each(AT_RULE_CASES)(
    'test_real_parser_agrees_with_the_rule_table: %s',
    (rest, _refused, fragment) => {
      const parameters = parseConnectionString(`postgresql://${rest}`);
      const others = [...parameters]
        .filter(([key]) => key !== 'user' && key !== 'password')
        .map(([, value]) => value);
      if (fragment !== null) {
        expect(others.some(value => value.includes(fragment))).toBe(true);
        return;
      }
      for (const key of ['host', 'port', 'dbname']) {
        const value = parameters.get(key) ?? '';
        expect(!value.includes('@') || rest.includes('%40')).toBe(true);
      }
      const port = parameters.get('port') ?? '';
      expect(
        port
          .split(',')
          .filter(Boolean)
          .every(entry => /^\d+$/u.test(entry)),
      ).toBe(true);
    },
  );

  it('recognizes the URI form whatever the case or leading whitespace', () => {
    expect(isUri(' PostgreSQL://u:s3c@pw@db.example/d')).toBe(true);
    expect(isUri('postgres://h')).toBe(true);
    expect(isUri('host=db password=postgresql://')).toBe(false);
  });
});

describe('connection string errors never quote password text', () => {
  it.each([
    ['postgresql+psycopg://user:S3cret@db/dmarc'],
    ['POSTGRESQL://u:S3cret=x@h'],
    ['pgsql://user:S3cret@db'],
    ['password=mi S3cret'],
    ['password=mi S3cret=x'],
    ['postgresql://u:pa/S3cret%word@h/db'],
    ['postgresql://u:pa/s?S3cret@h/db'],
    ['postgresql://u:pa/s?S3cret=1@h/db'],
    ['postgresql://u:pa/s?S3cret%zz=1@h/db'],
    ['postgresql://u:pa/s?x=S3cret%zz@h/db'],
  ])('%s', dsn => {
    expect(() => parseConnectionString(dsn)).toThrow(Error);
    expect(() => parseConnectionString(dsn)).not.toThrow(/S3cret/u);
  });

  it('points at the scheme of an unsupported URI', () => {
    expect(() => parseConnectionString('pgsql://u:p@h')).toThrow(
      'unsupported URI scheme in connection string (use postgresql:// or postgres://)',
    );
  });

  it('reads a ? in the password like libpq', () => {
    expect(
      Object.fromEntries(parseConnectionString('postgresql://u:pa?ss@h/db')),
    ).toEqual({ user: 'u', password: 'pa?ss', host: 'h', dbname: 'db' });
  });
});
