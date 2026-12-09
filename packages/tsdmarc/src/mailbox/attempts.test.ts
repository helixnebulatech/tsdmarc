// Tests for mailbox/attempts.ts, ported from parsedmarc's
// tests/test_attempts.py, plus tsdmarc's key and ISO 8601 details.

import { createHash } from 'node:crypto';
import type * as Fs from 'node:fs';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { captureLogs, ERROR, type LogCapture, WARNING } from '../log';
import {
  ATTEMPTS_FILE_VERSION,
  ATTEMPTS_PRUNE_AFTER_DAYS,
  AttemptStore,
  attemptKey,
  awareIsoTimestamp,
  MAX_PARSE_ATTEMPTS,
} from './attempts';

const fsMock = vi.hoisted(() => ({ failRename: null as Error | null }));

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof Fs>();
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>): void => {
      if (fsMock.failRename !== null) {
        throw fsMock.failRename;
      }
      actual.renameSync(...args);
    },
  };
});

const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

describe('TestAttemptKey', () => {
  it('test_same_uid_with_different_content_gets_a_different_key', () => {
    const first = attemptKey('INBOX', 7, 'Subject: one\n\nbody\n');
    const second = attemptKey('INBOX', 7, 'Subject: two\n\nbody\n');
    expect(first).not.toBe(second);
    expect(first.startsWith('INBOX\u001F7\u001F')).toBe(true);
  });

  it('test_same_message_gets_the_same_key_as_str_or_bytes', () => {
    const text = 'Subject: one\n\nbody\n';
    expect(attemptKey('INBOX', 'a', text)).toBe(
      attemptKey('INBOX', 'a', new TextEncoder().encode(text)),
    );
  });

  it('test_folder_and_id_are_part_of_the_key', () => {
    const content = 'Subject: one\n\nbody\n';
    expect(attemptKey('INBOX', 1, content)).not.toBe(
      attemptKey('Reports', 1, content),
    );
    expect(attemptKey('INBOX', 1, content)).not.toBe(
      attemptKey('INBOX', 2, content),
    );
  });

  it('test_only_the_first_64_kib_is_hashed', () => {
    const prefix = 'x'.repeat(65_536);
    expect(attemptKey('INBOX', 1, `${prefix}tail one`)).toBe(
      attemptKey('INBOX', 1, `${prefix}tail two`),
    );
  });

  it('test_a_lone_surrogate_does_not_raise', () => {
    const key = attemptKey('INBOX', 1, 'Subject: \uDCFF\n\n');
    expect(key).not.toBe(attemptKey('INBOX', 1, 'Subject: \n\n'));
  });

  it("matches parsedmarc's key: 64 Ki code points, surrogatepass UTF-8", () => {
    // Python: hashlib.sha256(s[:65536].encode("utf-8", "surrogatepass")).
    const astral = '\u{1F600}'.repeat(65_536);
    const expected = createHash('sha256')
      .update(Buffer.from(astral, 'utf8'))
      .digest('hex')
      .slice(0, 16);
    expect(attemptKey('INBOX', 1, `${astral}tail`)).toBe(
      `INBOX\u001F1\u001F${expected}`,
    );
    // A lone surrogate takes three bytes (ED B3 BF), not U+FFFD.
    const lone = createHash('sha256')
      .update(Uint8Array.from([0xed, 0xb3, 0xbf]))
      .digest('hex')
      .slice(0, 16);
    expect(attemptKey('INBOX', 1, '\uDCFF')).toBe(`INBOX\u001F1\u001F${lone}`);
  });

  it('leads with the mailbox identity when there is one', () => {
    const content = 'Subject: one\n\nbody\n';
    const plain = attemptKey('INBOX', 1, content);
    expect(attemptKey('INBOX', 1, content, '')).toBe(plain);
    expect(attemptKey('INBOX', 1, content, 'a@imap.example:993')).toBe(
      `a@imap.example:993\u001F${plain}`,
    );
  });
});

describe('TestAttemptStore', () => {
  let directory: string;
  let filePath: string;
  let capture: LogCapture | null = null;

  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), 'tsdmarc-attempts-'));
    filePath = path.join(directory, 'attempts.json');
  });

  afterEach(() => {
    capture?.restore();
    capture = null;
    fsMock.failRename = null;
    rmSync(directory, { recursive: true, force: true });
  });

  const read = (): {
    version: number;
    attempts: Record<string, { count: number; last: string }>;
  } => JSON.parse(readFileSync(filePath, 'utf8'));

  const write = (document: unknown): void => {
    writeFileSync(filePath, JSON.stringify(document));
  };

  it('test_missing_file_is_an_empty_store_and_is_not_created_by_loading', () => {
    const store = new AttemptStore(filePath);
    expect(store.count('k')).toBe(0);
    expect(existsSync(filePath)).toBe(false);
  });

  it('test_record_increments_and_persists', () => {
    const store = new AttemptStore(filePath);
    expect(store.record('k')).toBe(1);
    expect(store.record('k')).toBe(2);
    const document = read();
    expect(document.version).toBe(ATTEMPTS_FILE_VERSION);
    expect(document.attempts.k?.count).toBe(2);
    const last = awareIsoTimestamp(document.attempts.k?.last ?? '');
    expect(last).not.toBeNull();
    expect(Date.now() - (last ?? 0)).toBeLessThan(60_000);

    const reloaded = new AttemptStore(filePath);
    expect(reloaded.count('k')).toBe(2);
    expect(reloaded.record('k')).toBe(3);
  });

  it('test_clear_rewrites_the_file_without_the_entry', () => {
    const store = new AttemptStore(filePath);
    store.record('k');
    store.record('other');
    store.clear('k');
    expect(Object.keys(read().attempts)).toEqual(['other']);
    expect(new AttemptStore(filePath).count('k')).toBe(0);
  });

  it('test_clear_of_an_unknown_key_does_not_write', () => {
    const store = new AttemptStore(filePath);
    store.clear('k');
    expect(existsSync(filePath)).toBe(false);
  });

  it.each<[string, Uint8Array | string]>([
    ['not json', '{not json'],
    ['not utf-8', Uint8Array.from([0xff, 0xfe, 0x00])],
    ['a list', '[]'],
    ['wrong version', JSON.stringify({ version: 2, attempts: {} })],
    ['attempts not a dict', JSON.stringify({ version: 1, attempts: [] })],
    ['entry not a dict', JSON.stringify({ version: 1, attempts: { k: 1 } })],
    [
      'count a bool',
      JSON.stringify({
        version: 1,
        attempts: { k: { count: true, last: '2026-11-09T00:00:00+00:00' } },
      }),
    ],
    [
      'count zero',
      JSON.stringify({
        version: 1,
        attempts: { k: { count: 0, last: '2026-11-09T00:00:00+00:00' } },
      }),
    ],
    [
      'count a float',
      '{"version": 1, "attempts": {"k": {"count": 1.0, "last": "2026-11-09T00:00:00+00:00"}}}',
    ],
    [
      'last not a str',
      JSON.stringify({ version: 1, attempts: { k: { count: 1, last: 5 } } }),
    ],
    [
      'last not a date',
      JSON.stringify({
        version: 1,
        attempts: { k: { count: 1, last: 'soon' } },
      }),
    ],
    [
      'last without a zone',
      JSON.stringify({
        version: 1,
        attempts: { k: { count: 1, last: '2026-11-09T00:00:00' } },
      }),
    ],
  ])('test_corrupt_file_warns_and_starts_empty: %s', (_name, raw) => {
    writeFileSync(filePath, raw);
    capture = captureLogs(undefined, WARNING);
    const store = new AttemptStore(filePath);
    expect(store.count('k')).toBe(0);
    expect(capture.output[0]).toBe(
      `WARNING:tsdmarc:Attempts file ${filePath} is not a version 1 attempts file; starting empty`,
    );
    // The next write replaces the corrupt file with a valid one.
    expect(store.record('k')).toBe(1);
    expect(read().attempts.k?.count).toBe(1);
  });

  it('accepts version 1.0 and true, which equal 1 in Python', () => {
    for (const version of ['1.0', 'true']) {
      writeFileSync(
        filePath,
        `{"version": ${version}, "attempts": {"k": {"count": 1, "last": "${new Date().toISOString()}"}}}`,
      );
      expect(new AttemptStore(filePath).count('k')).toBe(1);
    }
  });

  it('test_unreadable_file_warns_and_starts_empty', () => {
    capture = captureLogs(undefined, WARNING);
    // A directory can't be read as a file on any platform.
    const store = new AttemptStore(directory);
    expect(store.count('k')).toBe(0);
    expect(capture.output[0]).toMatch(
      new RegExp(
        `^WARNING:tsdmarc:Could not read attempts file ${directory.replaceAll('\\', '\\\\')}: .+; starting empty$`,
        'u',
      ),
    );
  });

  it('test_entries_older_than_the_prune_age_are_dropped_on_load', () => {
    const now = Date.now();
    const prune = ATTEMPTS_PRUNE_AFTER_DAYS * MS_PER_DAY;
    write({
      version: 1,
      attempts: {
        old: {
          count: 2,
          last: new Date(now - prune - MS_PER_HOUR).toISOString(),
        },
        recent: {
          count: 1,
          last: new Date(now - prune + MS_PER_HOUR).toISOString(),
        },
      },
    });
    const store = new AttemptStore(filePath);
    expect(store.count('old')).toBe(0);
    expect(store.count('recent')).toBe(1);
    store.record('new');
    expect(Object.keys(read().attempts).toSorted()).toEqual(['new', 'recent']);
  });

  it('test_failed_replace_keeps_the_old_file_and_disables_the_store', () => {
    const store = new AttemptStore(filePath);
    store.record('k');
    const before = read();

    fsMock.failRename = new Error('disk full');
    capture = captureLogs(undefined, ERROR);
    expect(store.record('k')).toBe(0);

    expect(read()).toEqual(before);
    expect(capture.output[0]).toBe(
      `ERROR:tsdmarc:Could not write attempts file ${filePath}: disk full; crashed-message protection is disabled for the rest of this batch`,
    );
    // No temporary file is left beside the attempts file.
    expect(readdirSync(directory)).toEqual(['attempts.json']);
    // Off for the rest of the batch: nothing more is counted or written.
    expect(store.enabled).toBe(false);
    fsMock.failRename = null;
    expect(store.record('other')).toBe(0);
    store.clear('k');
    expect(read()).toEqual(before);
  });

  it('test_unwritable_directory_disables_the_store_without_raising', () => {
    // A regular file where the parent directory should be.
    const blocker = path.join(directory, 'blocker');
    writeFileSync(blocker, '');
    const store = new AttemptStore(path.join(blocker, 'attempts.json'));
    capture = captureLogs(undefined, ERROR);
    expect(store.record('k')).toBe(0);
    expect(store.enabled).toBe(false);
    // Python's OSError text, from os.makedirs().
    if (process.platform !== 'win32') {
      expect(capture.output[0]).toContain(
        `: [Errno 17] File exists: '${blocker}'; crashed-message`,
      );
    }
  });

  it('test_missing_parent_directories_are_created', () => {
    const nested = path.join(directory, 'state', 'tsdmarc', 'attempts.json');
    const store = new AttemptStore(nested);
    expect(store.record('k')).toBe(1);
    expect(statSync(nested).isFile()).toBe(true);
  });

  it.skipIf(process.platform === 'win32')(
    'test_file_is_readable_by_its_owner_only',
    () => {
      const oldUmask = process.umask(0);
      try {
        const store = new AttemptStore(filePath);
        store.record('k');
        // oxlint-disable-next-line no-bitwise -- file mode bits.
        expect(statSync(filePath).mode & 0o777).toBe(0o600);
        store.clear('k');
        // oxlint-disable-next-line no-bitwise -- file mode bits.
        expect(statSync(filePath).mode & 0o777).toBe(0o600);
      } finally {
        process.umask(oldUmask);
      }
    },
  );

  it('writes json.dumps(..., sort_keys=True) text', () => {
    const store = new AttemptStore(filePath);
    store.record('b\u001Fké');
    store.record('a');
    store.record('\u{1F600}');
    store.record('￿');
    const text = readFileSync(filePath, 'utf8');
    // Code point order (U+FFFF before U+1F600), ensure_ascii escapes.
    expect(text).toMatch(
      /^\{"attempts": \{"a": \{"count": 1, "last": "[^"]+\+00:00"\}, "b\\u001fk\\u00e9": \{"count": 1, "last": "[^"]+"\}, "\\uffff": \{[^}]+\}, "\\ud83d\\ude00": \{[^}]+\}\}, "version": 1\}$/u,
    );
  });

  it('MAX_PARSE_ATTEMPTS is 2', () => {
    expect(MAX_PARSE_ATTEMPTS).toBe(2);
  });
});

describe('awareIsoTimestamp (datetime.fromisoformat)', () => {
  const at = (text: string): number => Date.parse(text);

  it.each([
    [
      '2026-12-09T10:11:12.123456+00:00',
      at('2026-12-09T10:11:12.123Z') + 0.456,
    ],
    ['2026-12-09 10:11:12Z', at('2026-12-09T10:11:12Z')],
    ['2026-12-09x10:11:12+01', at('2026-12-09T09:11:12Z')],
    ['20261209T101112+0100', at('2026-12-09T09:11:12Z')],
    ['2026-W50-3T10:00+00:00', at('2026-12-09T10:00:00Z')],
    ['2026W503T10Z', at('2026-12-09T10:00:00Z')],
    ['2026-12-09T10:11:12,5Z', at('2026-12-09T10:11:12.500Z')],
    [
      '2026-12-09T10:11:12.1234567+00:00',
      at('2026-12-09T10:11:12.123Z') + 0.456,
    ],
    ['2026-12-09T24:00:00Z', at('2026-12-10T00:00:00Z')],
    ['2026-12-09T101112.5-0130', at('2026-12-09T11:41:12.500Z')],
    ['2026-12-09T10:00:00-23:59', at('2026-12-10T09:59:00Z')],
    ['2026-12-09T10:11:12+00:00:30', at('2026-12-09T10:10:42Z')],
  ])('reads %s like Python', (text, expected) => {
    expect(awareIsoTimestamp(text)).toBeCloseTo(expected, 3);
  });

  it.each([
    '2026-12-09',
    '2026-12-09T10:11',
    '2026-12-09T10:11:12.+00:00',
    '٢٠٢٦-12-09T10:00Z',
    '2026-12-09T10:00:00+24:00',
    '2026-1209T10Z',
    '2026-12-09T10:11Z ',
    '2026-12-09T10:11:60Z',
    '2026-02-30T10:00Z',
    '2026-12-09T10:11:12+0',
    '2026-12-09T10:11:12+00:0',
  ])('refuses %s (naive or invalid in Python)', text => {
    expect(awareIsoTimestamp(text)).toBeNull();
  });
});
