// Header decoding, MIME metadata recovery and the serialization budget,
// ported from mail-parser's tests/test_security_recovery.py (4.14.0; the
// `string` factory: tsdmarc parses decoded text, never surrogateescaped
// bytes).

import { describe, expect, it } from 'vitest';

import { boundedAsString } from '../py-email/generator';
import type { Message } from '../py-email/message';
import { messageFromString } from '../py-email/parser';
import { MailParser } from './core';
import { SerializationBudget, SerializationLimitError } from './serialization';

const parse = (text: string): MailParser => MailParser.fromString(text);

describe('header decoding (mail-parser 4.14.0)', () => {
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
    ['one\r\n \r\n two', 'one  two'],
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

describe('address headers with lone surrogates (mail-parser 4.14.0)', () => {
  // Only a string handed to the parser can hold one (parsedmarc decodes
  // with replacement). Python's _escape_surrogates() shows it as \uXXXX in
  // the display name and in the evidence; outputs from Python 3.14.
  it('escapes a surrogate in the display name and the raw item', () => {
    const parsed = parse(
      'From: a@b.c\nTo: \ud800 <c@d.e>, x@y\ud801.z\nReply-To: =?utf-8?q?a?= \udcff <q@r.s>\n\nbody\n',
    );
    expect(parsed.mail.to).toEqual([[String.raw`\ud800`, 'c@d.e']]);
    expect(parsed.mail['reply-to']).toEqual([[String.raw`a \udcff`, 'q@r.s']]);
    expect(parsed.headers.To).toEqual([[String.raw`\ud800`, 'c@d.e']]);
    expect(parsed.mail.address_header_defects).toEqual([
      {
        reason: 'invalid-utf8',
        raw: String.raw`=?utf-8?q?a?= \udcff <q@r.s>`,
        recovered: true,
        candidates: [{ display_name: String.raw`a \udcff`, address: 'q@r.s' }],
        header: 'reply-to',
        occurrence: 0,
      },
      {
        reason: 'invalid-utf8',
        raw: String.raw`\ud800 <c@d.e>`,
        recovered: true,
        candidates: [{ display_name: String.raw`\ud800`, address: 'c@d.e' }],
        header: 'to',
        occurrence: 0,
      },
      {
        reason: 'invalid-utf8',
        raw: String.raw` x@y\ud801.z`,
        recovered: false,
        candidates: [],
        header: 'to',
        occurrence: 0,
      },
    ]);
  });
});

describe('MIME metadata (mail-parser 4.14.0)', () => {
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

describe('serialization budget (mail-parser 4.14.0)', () => {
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

/**
 * A 1 MB text part, so that the serialization budget allows a deep copy,
 * then an attached container (`c.eml`) holding `depth - 1` more levels of
 * `kind` down to `leaf`: the copy writes `depth` nested messages.
 */
function deepContainer(
  depth: number,
  kind: 'multipart' | 'rfc822' | 'signed',
  leaf = 'Content-Type: text/plain\n\nx\n',
): string {
  let text =
    'From: a@b.c\nContent-Type: multipart/mixed; boundary="R"\n\n' +
    `--R\nContent-Type: text/plain\n\n${`${'y'.repeat(999)}\n`.repeat(1000)}\n--R\n`;
  const closes: string[] = [];
  for (let level = 0; level < depth; level += 1) {
    const disposition =
      level === 0 ? 'Content-Disposition: attachment; filename=c.eml\n' : '';
    if (kind === 'rfc822') {
      text += `Content-Type: message/rfc822\n${disposition}\n`;
      closes.push('');
    } else {
      const subtype = kind === 'signed' ? 'signed' : 'mixed';
      text += `Content-Type: multipart/${subtype}; boundary="b${level}"\n${disposition}\n--b${level}\n`;
      closes.push(`\n--b${level}--\n`);
    }
  }
  return `${text}${leaf}${closes.toReversed().join('')}\n--R--\n`;
}

describe('container copies past the recursion limit (mail-parser 4.14.0)', () => {
  // Python's generator recurses five frames per level (six through
  // multipart/signed), so as_string_safe() of a deep container raises
  // RecursionError, which _parse_part() handles like a spent budget.
  // Thresholds measured with Python 3.14 from a top-level
  // parse_from_string() call.
  it.each([
    ['multipart', 196, 'Content-Type: text/plain\n\nx\n'],
    ['rfc822', 196, 'Content-Type: text/plain\n\nx\n'],
    ['rfc822', 196, '\nx\n'],
    // Reading the Content-Transfer-Encoding goes one frame deeper.
    [
      'multipart',
      195,
      'Content-Type: text/plain\nContent-Transfer-Encoding: 7bit\n\nx\n',
    ],
    ['rfc822', 195, 'Content-Type: text/plain; charset=utf-8\n\né\n'],
    ['signed', 163, 'Content-Type: text/plain\n\nx\n'],
  ] as const)(
    'copies %s containers %i levels deep and leaves out a deeper one (leaf %j)',
    (kind, depth, leaf) => {
      const kept = parse(deepContainer(depth, kind, leaf));
      expect(kept.attachments.map(({ filename }) => filename)).toEqual([
        'c.eml',
      ]);
      expect(kept.resourceLimitDefects).toEqual([]);
      expect(kept.defectsCategories.has('ResourceLimitDefect')).toBe(false);

      const omitted = parse(deepContainer(depth + 1, kind, leaf));
      expect(omitted.attachments).toEqual([]);
      expect(omitted.resourceLimitDefects).toEqual([
        {
          reason: 'container-serialization-limit',
          part: 2,
          filename: 'c.eml',
          recovered: false,
        },
      ]);
      expect(omitted.defects).toContainEqual({
        'mime-resources': [
          'ResourceLimitDefect: part 2; container representation omitted; original MIME part and child recovery retained',
        ],
      });
      expect(omitted.defects).toHaveLength(kept.defects.length + 1);
      expect(omitted.hasDefects).toBe(true);
      expect(omitted.defectsCategories.has('ResourceLimitDefect')).toBe(true);
      expect(omitted.body).toBe(kept.body);
    },
  );
});

describe('RFC 2231 sections (Python 3.14 decode_params)', () => {
  const withParams = (params: string): string =>
    [
      'Content-Type: multipart/mixed; boundary="B"',
      '',
      '--B',
      'Content-Type: text/plain',
      '',
      'hi',
      '--B',
      'Content-Type: application/octet-stream',
      `Content-Disposition: attachment; ${params}`,
      '',
      'data',
      '--B--',
      '',
    ].join('\n');

  it.each([
    // Section numbers past 2^53 keep their order, as Python's int() does.
    [
      'filename*9007199254740993=.txt; filename*9007199254740992=report',
      'report.txt',
    ],
    ['filename*0002=c; filename*1=b; filename*00=a', 'abc'],
    ['filename*10=b; filename*9=a', 'ab'],
  ])('orders %s numerically', (params, expected) => {
    const text = withParams(params);
    expect(parse(text).attachments.map(({ filename }) => filename)).toEqual([
      expected,
    ]);
    const attachment = messageFromString(text).getPayload() as Message[];
    expect(attachment[1]?.getFilename()).toBe(expected);
  });
});

describe('re-encoding an attached 8-bit part (RecoveringMessage.set_payload)', () => {
  it('resolves an RFC 2231 charset to the codec it names', () => {
    // A str given to the parser can carry surrogate escapes, as bytes
    // decoded with surrogateescape do (parseEmail() never passes them).
    const inner =
      "From: x@y\nSubject: in\nContent-Type: text/plain; charset*=us-ascii''utf-8\nContent-Transfer-Encoding: 8bit\n\ncaf\udcc3\udca9\n";
    const parsed = parse(
      `From: a@b\nSubject: x\nMIME-Version: 1.0\nContent-Type: multipart/mixed; boundary="B"\n\n--B\nContent-Type: text/plain\n\nhi\n--B\nContent-Type: message/rfc822\nContent-Disposition: attachment; filename=m.eml\n\n${inner}--B--\n`,
    );
    // mailparser.parse_from_string() 4.14.0 on Python 3.14.
    expect(parsed.attachments).toEqual([
      {
        filename: 'm.eml',
        safe_filename: 'm.eml',
        payload:
          'From: x@y\nSubject: in\nContent-Type: text/plain; charset="utf-8"\nContent-Transfer-Encoding: base64\n\nY2Fmw6k=\n',
        binary: false,
        mail_content_type: 'message/rfc822',
        'content-id': '',
        'content-disposition': 'attachment; filename=m.eml',
        charset: null,
        content_transfer_encoding: '',
      },
    ]);
    expect(parsed.parserErrorDefects).toEqual([]);
    expect(parsed.hasDefects).toBe(false);
  });
});
