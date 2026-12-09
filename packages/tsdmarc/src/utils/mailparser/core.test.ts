// Header decoding, MIME metadata recovery and the serialization budget,
// ported from mail-parser 4.9.0's tests/test_security_recovery.py (the
// `string` factory: tsdmarc parses decoded text, never surrogateescaped
// bytes).

import { describe, expect, it } from 'vitest';

import { boundedAsString } from '../py-email/generator';
import { MailParser } from './core';
import { SerializationBudget, SerializationLimitError } from './serialization';

const parse = (text: string): MailParser => MailParser.fromString(text);

describe('header decoding (mail-parser 4.9.0)', () => {
  it.each([
    ['日本語 =?utf-8?q?test?=', '日本語 test'],
    ['=?utf-8?q?test?= café', 'test café'],
    ['café =?utf-8?q?test?= 日本語', 'café test 日本語'],
    ['😀 =?utf-8?q?test?=', '😀 test'],
    ['pré  =?utf-8?q?test?=', 'pré  test'],
    ['=?utf-8?q?test?= \u0085fin', 'test \u0085fin'],
    [String.raw`literal 日 =?utf-8?q?test?=`, String.raw`literal 日 test`],
    ['=?utf-8?q?one?=   =?utf-8?q?two?=', 'one   two'],
  ])(
    'test_mixed_unicode_header_preserves_literal_spans (%j)',
    (value, expected) => {
      const parsed = parse(
        `Subject: ${value}\r\nTo: good@example.com\r\n\r\nneighbor`,
      );
      expect(parsed.headerValue('subject')).toBe(expected);
      expect(parsed.headers.Subject).toBe(expected);
      expect(parsed.headerValue('to')).toEqual([['', 'good@example.com']]);
      expect(parsed.body).toBe('neighbor');
      expect(parsed.hasDefects).toBe(false);
      expect(parsed.headerDecodingDefects).toEqual([]);
      expect(parsed.mail.subject).toBe(expected);
    },
  );

  it.each([
    ['=?UTF-8*en?q?hello?=', 'hello'],
    ['=?iso-8859-1*fr?q?caf=E9?=', 'café'],
    ['=?UTF-8*ja?b?5pel5pys6Kqe?=', '日本語'],
    ['=?UTF-8*en?q?hello?=\r\n \t=?UTF-8*fr?q?_ami?=', 'hello ami'],
  ])(
    'test_encoded_word_language_is_separate_from_charset (%j)',
    (value, expected) => {
      const parsed = parse(`Subject: ${value}\r\n\r\n`);
      expect(parsed.headerValue('subject')).toBe(expected);
      expect(parsed.hasDefects).toBe(false);
      expect(parsed.headerDecodingDefects).toEqual([]);
    },
  );

  it.each(['utf-8', 'no-such-codec', 'utf\0-8'])(
    'test_language_tag_keeps_strict_decoding (%j)',
    charset => {
      const value = `=?${charset}*en?b?YWJj/2RlZg==?=`;
      const parsed = parse(`Subject: ${value}\r\n\r\n`);
      expect(parsed.headerValue('subject')).toBe(value);
      expect(parsed.hasDefects).toBe(true);
      expect(parsed.headerDecodingDefects[0]).toMatchObject({
        raw: value,
        occurrence: 0,
        part: 0,
      });
    },
  );

  it.each([128, 512, 2048])(
    'test_mixed_header_decoder_work_is_bounded (%i)',
    count => {
      const value = '日本語 =?UTF-8*en?q?test?= '.repeat(count);
      const parsed = parse(`Subject: ${value}\r\n\r\n`);
      expect(parsed.headerValue('subject')).toBe(
        '日本語 test '.repeat(count).trim(),
      );
      expect(parsed.hasDefects).toBe(false);
    },
  );

  it.each(['utf-8', 'ascii', 'no-such-charset', 'utf\0-8'])(
    'test_damaged_word_keeps_literal_and_context (%j)',
    charset => {
      const word = `=?${charset}?b?YWJj/2RlZg==?=`;
      const damaged = `prefix =?utf-8?q?valid?= ${word} suffix`;
      const parsed = parse(
        `Subject: valid\r\nSubject: ${damaged}\r\nTo: good@example.com\r\n\r\nneighbor`,
      );
      expect(parsed.headerValue('subject')).toEqual(['valid', damaged]);
      expect(parsed.headerValue('to')).toEqual([['', 'good@example.com']]);
      expect(parsed.body).toBe('neighbor');
      expect(parsed.hasDefects).toBe(true);
      expect(parsed.defectsCategories.has('HeaderDecodeDefect')).toBe(true);
      expect(parsed.headerDecodingDefects).toEqual([
        {
          reason: 'invalid-encoded-word',
          raw: damaged,
          header: 'subject',
          occurrence: 1,
          part: 0,
          recovered: true,
        },
      ]);
      expect(parsed.mail.header_decoding_defects).toEqual(
        parsed.headerDecodingDefects,
      );
    },
  );

  it.each(['utf-8', 'ascii', 'no-such-charset'])(
    'test_charset_failure_with_readable_bytes_is_still_diagnosed (%s)',
    charset => {
      const word = `=?${charset}?b?YWJjZGVm?=`;
      const parsed = parse(`Subject: ${word}\r\n\r\n`);
      if (charset === 'no-such-charset') {
        expect(parsed.headerValue('subject')).toBe(word);
        expect(parsed.hasDefects).toBe(true);
      } else {
        expect(parsed.headerValue('subject')).toBe('abcdef');
        expect(parsed.hasDefects).toBe(false);
        expect(parsed.headerDecodingDefects).toEqual([]);
      }
    },
  );

  it.each([
    ['=?iso-8859-1?q?caf=E9?=\r\n \t=?utf-8?q?_ok?=', 'café ok'],
    ['one\r\n \r\n two', 'one\r\n \r\n two'],
  ])(
    'test_valid_and_obsolete_header_folding_remains_readable (%j)',
    (value, expected) => {
      const parsed = parse(`Subject: ${value}\r\n\r\n`);
      expect(parsed.headerValue('subject')).toBe(expected);
      expect(parsed.hasDefects).toBe(false);
    },
  );

  it('test_wire_names_cannot_shadow_new_diagnostics', () => {
    const parsed = parse(
      'Header_Decoding_Defects: attacker\r\nResource_Limit_Defects: attacker\r\n\r\n',
    );
    expect(parsed.headerDecodingDefects).toEqual([]);
    expect(parsed.resourceLimitDefects).toEqual([]);
    expect(parsed.headers.Header_Decoding_Defects).toBe('attacker');
    expect(parsed.headers.Resource_Limit_Defects).toBe('attacker');
    expect(parsed.mail).not.toHaveProperty('header_decoding_defects');
    expect(parsed.mail).not.toHaveProperty('resource_limit_defects');
  });
});

describe('MIME metadata (mail-parser 4.9.0)', () => {
  it.each([
    'Content-Type: text/plain; charset="utf\0-8"',
    "Content-Type: text/plain; charset*=utf\0-8''utf-8",
    "Content-Disposition: attachment; filename*=utf\0-8''literal.bin",
    'Content-Disposition: attachment; filename="=?utf\0-8?b?YWJj?="',
  ])('test_nul_charset_in_mime_recovers_payload (%j)', metadata => {
    const parsed = parse(
      'Content-Type: multipart/mixed; boundary="x"\r\n\r\n' +
        `--x\r\n${metadata}\r\n` +
        'Content-Transfer-Encoding: base64\r\n\r\nREFUQQ==\r\n' +
        '--x\r\nContent-Type: text/plain\r\n\r\nneighbor\r\n--x--\r\n',
    );
    expect(parsed.hasDefects).toBe(true);
    expect(parsed.body).toContain('neighbor');
    if (metadata.startsWith('Content-Disposition')) {
      expect(
        Buffer.from(parsed.attachments[0]?.payload ?? '', 'base64').toString(),
      ).toBe('DATA');
    } else {
      expect(parsed.body).toContain('DATA');
    }
  });

  it('test_bad_filename_and_nested_header_keep_part_context', () => {
    const word = '=?utf-8?b?YWJj/2RlZg==?=';
    const parsed = parse(
      'Content-Type: multipart/mixed; boundary="x"\r\n\r\n' +
        `--x\r\nContent-Disposition: attachment; filename="${word}"\r\n` +
        `Subject: ${word}\r\n\r\nDATA\r\n` +
        '--x\r\nContent-Disposition: attachment; filename="good.bin"\r\n' +
        '\r\nGOOD\r\n--x--\r\n',
    );
    expect(parsed.attachments.map(({ filename }) => filename)).toEqual([
      word,
      'good.bin',
    ]);
    expect(
      parsed.attachments.map(({ payload }) =>
        Buffer.from(payload, 'base64').toString(),
      ),
    ).toEqual(['DATA', 'GOOD']);
    expect(parsed.headerDecodingDefects.every(({ part }) => part === 1)).toBe(
      true,
    );
    expect(parsed.defectsCategories.has('MimeHeaderDefect')).toBe(true);
  });
});

/** `_nested()` of the mail-parser test: attachments around a leaf. */
function nestedAttachments(depth: number, leaf = 'x'): string {
  let raw = `Content-Disposition: attachment; filename="leaf.bin"\r\n\r\n${leaf}`;
  for (let index = 0; index < depth; index += 1) {
    const boundary = `b${String(index).padStart(4, '0')}`;
    raw =
      `Content-Type: multipart/mixed; boundary="${boundary}"\r\n` +
      `Content-Disposition: attachment; filename="a${index}.eml"\r\n` +
      `\r\n--${boundary}\r\n${raw}\r\n--${boundary}--\r\n`;
  }
  return raw;
}

describe('serialization budget (mail-parser 4.9.0)', () => {
  it.each([40, 80, 160])(
    'test_container_budget_recovers_leaf_and_neighbors (%i)',
    depth => {
      const parsed = parse(
        'Content-Type: multipart/mixed; boundary="outer"\r\n\r\n' +
          `--outer\r\n${nestedAttachments(depth)}\r\n` +
          '--outer\r\nContent-Type: text/plain\r\n\r\nneighbor\r\n' +
          '--outer\r\nContent-Disposition: attachment; filename="good.bin"\r\n' +
          '\r\nGOOD\r\n--outer--\r\n',
      );
      expect(parsed.hasDefects).toBe(true);
      expect(parsed.defectsCategories.has('ResourceLimitDefect')).toBe(true);
      expect(parsed.resourceLimitDefects.length).toBeGreaterThan(0);
      for (const defect of parsed.resourceLimitDefects) {
        expect(defect.reason).toBe('container-serialization-limit');
        expect(defect.recovered).toBe(false);
      }
      expect(parsed.body).toBe('neighbor');
      const selected = new Map(
        parsed.attachments.map(attachment => [attachment.filename, attachment]),
      );
      const decode = (name: string): string =>
        Buffer.from(selected.get(name)?.payload ?? '', 'base64').toString();
      expect(decode('leaf.bin')).toBe('x');
      expect(decode('good.bin')).toBe('GOOD');
      expect(parsed.attachments.every(({ payload }) => payload)).toBe(true);
      const originalParts = [...parsed.message.walk()];
      expect(originalParts).toHaveLength(depth + 4);
      for (const defect of parsed.resourceLimitDefects) {
        expect(originalParts[defect.part]?.isMultipart()).toBe(true);
        expect(selected.has(defect.filename)).toBe(false);
      }
    },
  );

  it('test_shallow_container_and_child_are_both_complete', () => {
    const parsed = parse(nestedAttachments(2));
    expect(parsed.hasDefects).toBe(false);
    expect(parsed.resourceLimitDefects).toEqual([]);
    expect(parsed.attachments.map(({ filename }) => filename)).toEqual([
      'a1.eml',
      'a0.eml',
      'leaf.bin',
    ]);
    const parts = [...parsed.message.walk()];
    for (const [index, attachment] of parsed.attachments.entries()) {
      const part = parts[index];
      if (part?.isMultipart()) {
        const children = part.getPayload() as (typeof part)[];
        expect(attachment.payload).toBe(
          children.map(child => child.asString()).join(''),
        );
      }
    }
  });

  it('test_internal_generator_buffers_fail_before_excess_write', () => {
    const parsed = parse(nestedAttachments(3, 'x'.repeat(100)));
    const budget = new SerializationBudget([...parsed.message.walk()]);
    budget.characters = 10;
    expect(() => boundedAsString(parsed.message, budget)).toThrow(
      SerializationLimitError,
    );
    expect(budget.characters).toBeGreaterThanOrEqual(0);
    expect(budget.characters).toBeLessThanOrEqual(10);
  });
});
