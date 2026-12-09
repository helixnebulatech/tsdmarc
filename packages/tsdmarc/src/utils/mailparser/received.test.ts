// Envelope addresses in Received headers, ported from mail-parser 4.9.0's
// tests/test_received_envelope.py, and the sender addresses of the `from`
// clause (mail-parser 4.14.0, tests/test_sender_address_ambiguity.py),
// checked against Python's `sender_ip_candidates()`.

import { describe, expect, it } from 'vitest';

import { MailParser } from './core';
import { parseReceived, senderIpCandidates } from './received';

/** CPU milliseconds since `start`: a loaded machine doesn't make bounds flaky. */
function cpuMsSince(start: NodeJS.CpuUsage): number {
  const { user, system } = process.cpuUsage(start);
  return (user + system) / 1000;
}

const DATE = 'Mon, 1 Jan 2024 00:00:00 +0000';

/** Place an MTA envelope annotation in either supported location. */
function trace(annotation: string, embedded: boolean): string {
  return embedded
    ? `from a by h (${annotation}); ${DATE}`
    : `from a by h ${annotation}; ${DATE}`;
}

const KEYWORDS = ['envelope-from', 'envelope-sender'] as const;
const keyOf = (keyword: string): string => keyword.replace('-', '_');

describe('envelope addresses (mail-parser 4.9.0)', () => {
  const addresses = [
    'sender@example.com',
    '"a<b"@example.com',
    '"a>b"@example.com',
    String.raw`"a\"<>b"@example.com`,
    '"two  spaces"@example.com',
    'sender@[IPv6:2001:db8::1]',
    'sender@[literal<>data]',
    '@old.example,@relay.example:sender@example.com',
    ' sender@example.com ',
    'sender(comment <nested> (note))@example.com',
    'utente@esempio.italia',
    'δοκιμή@παράδειγμα.δοκιμή',
  ];

  it.each(
    KEYWORDS.flatMap(keyword =>
      [false, true].flatMap(embedded =>
        addresses.map(address => [keyword, embedded, address] as const),
      ),
    ),
  )(
    'test_envelope_preserves_complete_lexical_path (%s, embedded %s, %s)',
    (keyword, embedded, address) => {
      const header = trace(`${keyword} <${address}>`, embedded);
      const mail = MailParser.fromString(
        `Received: ${header}\r\nSubject: intact\r\n\r\nbody`,
      );
      const [hop] = mail.received;
      expect(hop?.[keyOf(keyword)]).toBe(address.trim());
      expect(String(hop?.by)).toMatch(/^h/u);
      expect(hop?.date).toBe(DATE);
      expect(mail.headerValue('subject')).toBe('intact');
      expect(mail.body).toBe('body');
      expect(mail.receivedHeaderDefects).toEqual([]);
    },
  );

  it.each(
    KEYWORDS.flatMap(keyword =>
      [false, true].map(embedded => [keyword, embedded] as const),
    ),
  )(
    'test_null_envelope_keeps_existing_output (%s, %s)',
    (keyword, embedded) => {
      const mail = MailParser.fromString(
        `Received: ${trace(`${keyword} <>`, embedded)}\r\n\r\n`,
      );
      expect(mail.received[0]).not.toHaveProperty(keyOf(keyword));
      expect(mail.receivedHeaderDefects).toEqual([]);
    },
  );

  it.each(
    KEYWORDS.flatMap(keyword =>
      (
        [
          ['<'.repeat(2000), 'unclosed-envelope-address'],
          ['<outer<inner@example.com>>', 'nested-envelope-address'],
          ['<"unclosed@example.com>', 'unclosed-envelope-address'],
        ] as const
      ).map(([content, reason]) => [keyword, content, reason] as const),
    ),
  )(
    'test_bad_envelope_retains_evidence_and_neighboring_headers (%s)',
    (keyword, content, reason) => {
      const bad = trace(`${keyword} ${content}`, true);
      const good = `from neighbor by other; ${DATE}`;
      const mail = MailParser.fromString(
        `Received: ${bad}\r\nReceived: ${good}\r\n` +
          'From: alice@example.com\r\nSubject: intact\r\n\r\nbody',
      );
      expect(mail.received[1]).not.toHaveProperty(keyOf(keyword));
      expect(mail.received[1]?.date).toBe(DATE);
      expect(mail.received[0]?.from).toBe('neighbor');
      expect(mail.headerValue('from')).toEqual([['', 'alice@example.com']]);
      expect(mail.body).toBe('body');
      expect(mail.hasDefects).toBe(true);
      expect(mail.receivedHeaderDefects).toEqual([
        {
          reason,
          raw: bad,
          recovered: false,
          header: 'received',
          occurrence: 0,
        },
      ]);
      expect(mail.mail.received_header_defects).toEqual(
        mail.receivedHeaderDefects,
      );
    },
  );

  it('test_complete_annotation_after_bad_path_remains_recoverable', () => {
    const header = trace(
      'envelope-from <outer<bad@example.com>> envelope-from <good@example.com>',
      true,
    );
    const mail = MailParser.fromString(`Received: ${header}\r\n\r\n`);
    expect(mail.received[0]?.envelope_from).toBe('good@example.com');
    expect(mail.receivedHeaderDefects[0]).toMatchObject({
      reason: 'nested-envelope-address',
      recovered: true,
      raw: header,
    });
  });

  it.each([false, true])(
    'test_reported_payload_has_bounded_scanning_and_explicit_evidence (embedded %s)',
    embedded => {
      const annotation = embedded
        ? 'envelope-from <x '.repeat(40_000)
        : `envelope-from x (${'<'.repeat(400_000)})`;
      const header = trace(annotation, embedded);
      const start = process.cpuUsage();
      const mail = MailParser.fromString(`Received: ${header}\r\n\r\nbody`);
      expect(cpuMsSince(start)).toBeLessThan(3000);
      expect(mail.received[0]).not.toHaveProperty('envelope_from');
      expect(mail.received[0]?.date).toBe(DATE);
      expect(mail.receivedHeaderDefects[0]?.raw).toBe(header);
      expect(mail.body).toBe('body');
    },
  );

  it.each(
    ['from', 'by', 'with'].flatMap(clause =>
      KEYWORDS.map(keyword => [clause, keyword] as const),
    ),
  )(
    'test_all_embedded_locations_preserve_escaped_comments (%s, %s)',
    (clause, keyword) => {
      const address = String.raw`user(note\) with <data> (nested))@example.com`;
      const header = `${clause} host (${keyword.toUpperCase()} <${address}>); ${DATE}`;
      expect(parseReceived(header).get(keyOf(keyword))).toBe(address);
    },
  );

  it('test_folded_payload_through_public_factories', () => {
    const bad = `from a envelope-from x (${`${'<'.repeat(900)}\r\n\t`.repeat(24)})`;
    const header = `${bad}; ${DATE}`;
    const mail = MailParser.fromString(
      `Received: ${header}\r\nSubject: intact\r\n\r\nbody`,
    );
    expect(mail.received[0]).not.toHaveProperty('envelope_from');
    expect(mail.receivedHeaderDefects).toEqual([
      {
        reason: 'unclosed-envelope-address',
        raw: header,
        recovered: false,
        header: 'received',
        occurrence: 0,
      },
    ]);
    expect(mail.headerValue('subject')).toBe('intact');
  });

  it('test_many_bad_clauses_do_not_duplicate_raw_evidence', () => {
    const header = `from a by h ${'envelope-from (<<bad>>) '.repeat(2000)}; ${DATE}`;
    const mail = MailParser.fromString(`Received: ${header}\r\n\r\n`);
    expect(mail.receivedHeaderDefects).toHaveLength(1);
    expect(mail.receivedHeaderDefects[0]).toMatchObject({
      reason: 'nested-envelope-address',
      raw: header,
    });
  });

  it('test_both_envelope_annotations_remain_independent', () => {
    const header = trace(
      'envelope-from <outer<bad@example.com>> envelope-sender <"a>b"@example.com>',
      true,
    );
    const mail = MailParser.fromString(`Received: ${header}\r\n\r\n`);
    expect(mail.received[0]).not.toHaveProperty('envelope_from');
    expect(mail.received[0]?.envelope_sender).toBe('"a>b"@example.com');
    expect(mail.receivedHeaderDefects[0]?.raw).toBe(header);
  });

  it.each(
    KEYWORDS.flatMap(keyword =>
      [false, true].map(closed => [keyword, closed] as const),
    ),
  )(
    'test_nested_path_only_recovers_after_outer_close (%s, closed %s)',
    (keyword, closed) => {
      const annotation =
        `${keyword} <outer<junk> ${keyword} <false@example.com>` +
        (closed ? '>' : '') +
        ` ${keyword} <real@example.com>`;
      const header = trace(annotation, true);
      const neighbor = `from neighbor by other; ${DATE}`;
      const mail = MailParser.fromString(
        `Received: ${header}\r\nReceived: ${neighbor}\r\nSubject: intact\r\n\r\nbody`,
      );
      const key = keyOf(keyword);
      if (closed) {
        expect(mail.received[1]?.[key]).toBe('real@example.com');
      } else {
        expect(mail.received[1]).not.toHaveProperty(key);
      }
      expect(mail.received[0]?.from).toBe('neighbor');
      expect(mail.receivedHeaderDefects).toEqual([
        {
          reason: closed
            ? 'nested-envelope-address'
            : 'unclosed-envelope-address',
          raw: header,
          recovered: closed,
          header: 'received',
          occurrence: 0,
        },
      ]);
    },
  );

  it.each(['envelope-ſender', 'ENVELOPE-ſENDER'])(
    'test_unicode_marker_is_literal_evidence (%s)',
    marker => {
      const header = trace(`${marker} <sender@example.com>`, true);
      const mail = MailParser.fromString(
        `Received: ${header}\r\nSubject: intact\r\n\r\nbody`,
      );
      expect(mail.received[0]).not.toHaveProperty('envelope_sender');
      expect(mail.receivedHeaderDefects).toEqual([]);
    },
  );

  it.each(['ENVELOPE-SENDER', 'EnVeLoPe-FrOm'])(
    'test_ascii_marker_case_preserves_utf8_address (%s)',
    marker => {
      const address = 'δοκιμή@παράδειγμα.δοκιμή';
      const header = trace(`${marker} <${address}>`, true);
      const mail = MailParser.fromString(`Received: ${header}\r\n\r\n`);
      expect(mail.received[0]?.[keyOf(marker.toLowerCase())]).toBe(address);
      expect(mail.receivedHeaderDefects).toEqual([]);
    },
  );

  it('is linear on many `<` without a `>`', () => {
    // 40 KB took 6.5 s with mail-parser 4.8.0's regular expressions.
    const size = 200_000;
    const start = process.cpuUsage();
    for (const header of [
      `from a envelope-from x (${'<'.repeat(size)}); ${DATE}`,
      `from a envelope-from x (${'<'.repeat(size)}>); ${DATE}`,
      `by x (${'envelope-from <e'.repeat(size / 16)}); ${DATE}`,
      `by x (${'envelope-from <e'.repeat(size / 16)}>); ${DATE}`,
    ]) {
      parseReceived(header);
    }
    expect(cpuMsSince(start)).toBeLessThan(3000);
  });
});

describe('sender addresses of the from clause (mail-parser 4.14.0)', () => {
  it.each([
    [
      'from mail.example.com ([8.8.8.8]) by mx.example.net with ESMTP id 1; Mon, 30 Nov 2026 19:00:00 +0100',
      ['8.8.8.8'],
      false,
    ],
    [
      'from evil (helo=[1.2.3.4]) ([9.9.9.9]) by mx.example.net; Mon, 30 Nov 2026 19:00:01 +0100',
      ['9.9.9.9'],
      false,
    ],
    [
      'from relay (relay [10.0.0.1] [10.0.0.2]) by mx.example.net; Mon, 30 Nov 2026 19:00:02 +0100',
      [],
      true,
    ],
    [
      'from x (rdns [1.2.3.4]) by z (rdns [5.6.7.8]) by mx; Mon, 30 Nov 2026 19:00:03 +0100',
      [],
      true,
    ],
    [
      'from [8.8.4.4] (helo=x) by mx.example.net; Mon, 30 Nov 2026 19:00:04 +0100',
      ['8.8.4.4'],
      false,
    ],
    [
      'from 8.8.8.8 (HELO x) (helo=x@1.2.3.4) by mx; Mon, 30 Nov 2026 19:00:04 +0100',
      [],
      false,
    ],
    [
      'from x (account 8.8.8.8@evil.example HELO y) ([5.6.7.8]) by mx; Mon, 30 Nov 2026 19:00:04 +0100',
      [],
      true,
    ],
    [
      'from host ([IPv6:2001:db8::1]) by mx; Mon, 30 Nov 2026 19:00:04 +0100',
      ['2001:db8::1'],
      false,
    ],
    [
      'from host (2001:db8::1 [2001:0db8:0:0::1]) by mx; Mon, 30 Nov 2026 19:00:04 +0100',
      ['2001:db8::1', '2001:0db8:0:0::1'],
      false,
    ],
    [
      'from static.4.3.2.1.example ([1.2.3.4]) by mx; Mon, 30 Nov 2026 19:00:04 +0100',
      ['1.2.3.4'],
      false,
    ],
    [
      'from x ([8.8.8.8]:25 helo=y) by mx; Mon, 30 Nov 2026 19:00:04 +0100',
      ['8.8.8.8'],
      false,
    ],
    [
      'from x (helo=y 8.8.8.8) by mx; Mon, 30 Nov 2026 19:00:04 +0100',
      [],
      true,
    ],
    [
      'from x ([1.2.3.4]) by z (rdns by q) ; Mon, 30 Nov 2026 19:00:04 +0100',
      [],
      true,
    ],
    ['by mx; Mon, 30 Nov 2026 19:00:04 +0100', [], false],
    ['from x ([1.2.3.4]', [], false],
  ] as const)('%s', (header, addresses, ambiguous) => {
    expect(senderIpCandidates(header)).toEqual({ addresses, ambiguous });
  });

  it('reports an ambiguous hop as a defect', () => {
    const parsed = MailParser.fromString(
      `Received: from relay (relay [10.0.0.1] [10.0.0.2]) by mx; ${DATE}\r\n\r\nbody`,
    );
    expect(parsed.receivedHeaderDefects).toEqual([
      {
        reason: 'ambiguous-sender-address',
        recovered: false,
        raw: `from relay (relay [10.0.0.1] [10.0.0.2]) by mx; ${DATE}`,
        header: 'received',
        occurrence: 0,
      },
    ]);
  });

  it('reads the from clause in linear time', () => {
    // The comments are closed, so that the clause is split and every HELO
    // marker is scanned (an unclosed comment ends the split at once).
    const start = process.cpuUsage();
    senderIpCandidates(`from ${'ffff:'.repeat(50_000)} by mx; ${DATE}`);
    expect(
      senderIpCandidates(
        `from x ${'(helo=x) '.repeat(20_000)}([1.2.3.4]) by mx; ${DATE}`,
      ),
    ).toEqual({ addresses: ['1.2.3.4'], ambiguous: false });
    expect(
      senderIpCandidates(
        `from x (${'helo=x '.repeat(20_000)}[1.2.3.4]) by mx; ${DATE}`,
      ),
    ).toEqual({ addresses: [], ambiguous: true });
    expect(cpuMsSince(start)).toBeLessThan(4000);
  });
});
