// The feed parser's nesting limit and boundary matching, against Python's
// email.message_from_string() and mail-parser 4.14.0 (Python 3.14 venv).

import { describe, expect, it } from 'vitest';

import {
  CLOSE_CLASH_MAX_NESTING,
  EPILOGUE_MAX_NESTING,
  MAIL_PARSER_MAX_NESTING,
  MailParser,
} from '../mailparser/core';
import {
  MailParserError,
  MailParserRecursionError,
} from '../mailparser/exceptions';
import { RecursionError } from './errors';
import type { Message } from './message';
import { MESSAGE_FROM_STRING_MAX_NESTING, messageFromString } from './parser';

/** CPU milliseconds since `start`: a loaded machine doesn't make bounds flaky. */
function cpuMsSince(start: NodeJS.CpuUsage): number {
  const { user, system } = process.cpuUsage(start);
  return (user + system) / 1000;
}

/** A message nested `depth` levels deep (multipart, or message/rfc822). */
function nested(
  depth: number,
  kind: 'multipart' | 'rfc822' = 'multipart',
): string {
  const parts = ['From: a@b.c\n'];
  for (let level = 0; level < depth; level += 1) {
    parts.push(
      kind === 'multipart'
        ? `Content-Type: multipart/mixed; boundary=B${level}\n\n--B${level}\n`
        : 'Content-Type: message/rfc822\n\n',
    );
  }
  parts.push('Content-Type: text/plain\n\nx\n');
  return parts.join('');
}

/** `depth` nested multiparts whose deepest has a boundary but no parts. */
function nestedMultipartLast(depth: number): string {
  const parts = ['From: a@b.c\n'];
  for (let level = 0; level < depth; level += 1) {
    parts.push(
      `Content-Type: multipart/mixed; boundary=B${level}\n\n--B${level}\n`,
    );
  }
  parts.push('Content-Type: multipart/mixed; boundary=Z\n\nno parts\n');
  return parts.join('');
}

/**
 * A part for an epilogue: `depth` levels of `kind` below it (multiparts
 * nest `depth + 1` deep, all closed) around a text part.
 */
function hiddenChain(depth: number, kind: 'multipart' | 'rfc822'): string {
  if (kind === 'rfc822') {
    return `${'Content-Type: message/rfc822\n\n'.repeat(depth)}Content-Type: text/plain\n\nhidden\n`;
  }
  const parts = ['Content-Type: multipart/mixed; boundary="e0"\n\n'];
  for (let level = 0; level < depth; level += 1) {
    parts.push(
      `--e${level}\nContent-Type: multipart/mixed; boundary="e${level + 1}"\n\n`,
    );
  }
  parts.push(`--e${depth}\nContent-Type: text/plain\n\nhidden\n`);
  for (let level = depth; level >= 0; level -= 1) {
    parts.push(`--e${level}--\n`);
  }
  return parts.join('');
}

/** A message whose root epilogue holds `hidden` after a delimiter. */
function hiddenInEpilogue(hidden: string): string {
  return `From: a@b.c\nContent-Type: multipart/mixed; boundary="B"\n\n--B\nContent-Type: multipart/alternative; boundary="Z"\n\nno start\n--B--\n--B\n${hidden}\n--B--\n`;
}

/** A message whose inner boundary `B--` closes the root: `hidden` stays in its epilogue. */
function hiddenInClash(hidden: string): string {
  return `From: a@b.c\nContent-Type: multipart/mixed; boundary="B"\n\n--B\nContent-Type: multipart/mixed; boundary="B--"\n\n--B--\n${hidden}\n--B----\n`;
}

function depthOf(text: string): number {
  let depth = 0;
  let message = messageFromString(text);
  for (;;) {
    const payload = message.getPayload();
    const child = Array.isArray(payload) ? payload[0] : undefined;
    if (child === undefined) {
      return depth;
    }
    depth += 1;
    message = child;
  }
}

describe('nesting limit', () => {
  it.each(['multipart', 'rfc822'] as const)(
    'message_from_string parses 987 %s levels and raises RecursionError at 988',
    kind => {
      // Python 3.14, top-level call: 987 ok, 988 RecursionError.
      expect(MESSAGE_FROM_STRING_MAX_NESTING).toEqual({
        parts: 987,
        multiparts: 986,
      });
      expect(depthOf(nested(987, kind))).toBe(987);
      expect(() => messageFromString(nested(988, kind))).toThrow(
        RecursionError,
      );
      expect(() => messageFromString(nested(988, kind))).toThrow(
        'maximum recursion depth exceeded',
      );
    },
  );

  it('message_from_string raises RecursionError for a multipart at level 987', () => {
    // get_boundary() reads the boundary one frame deeper than
    // _new_message() reads the content type.
    expect(depthOf(nestedMultipartLast(986))).toBe(986);
    expect(() => messageFromString(nestedMultipartLast(987))).toThrow(
      RecursionError,
    );
  });

  it.each([
    // mailparser.parse_from_string() (4.14.0), top-level call: the
    // multipart at level 980 already fails reading its boundary.
    ['multipart', 980, (depth: number) => nested(depth, 'multipart')],
    ['rfc822', 981, (depth: number) => nested(depth, 'rfc822')],
    ['multipart-last', 979, nestedMultipartLast],
  ] as const)(
    'mail-parser parses %s nesting to level %i and raises MailParserRecursionError deeper',
    (_kind, depth, build) => {
      expect(MAIL_PARSER_MAX_NESTING).toEqual({ parts: 981, multiparts: 979 });
      expect(MailParser.fromString(build(depth)).message).toBeDefined();
      let caught: unknown;
      try {
        MailParser.fromString(build(depth + 1));
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(MailParserRecursionError);
      expect(caught).toBeInstanceOf(MailParserError);
      expect((caught as Error).message).toBe(
        'Message nesting too deep to parse (possible malicious multipart structure)',
      );
      expect((caught as Error).cause).toBeInstanceOf(RecursionError);
    },
  );

  it.each([
    // _recover_part() from the root's epilogue parses six frames deeper,
    // _recover_close_clashes() seven: the chain is the hidden part. (A
    // multipart chain in a clash costs seconds to recover, in Python too.)
    ['the root epilogue', 'multipart', 973, 2, hiddenInEpilogue],
    ['the root epilogue', 'rfc822', 975, 2, hiddenInEpilogue],
    ['a close-delimiter clash', 'rfc822', 973, 3, hiddenInClash],
  ] as const)(
    'mail-parser recovers a part hidden in %s nested %s to %i levels',
    (_where, kind, depth, part, hide) => {
      expect(EPILOGUE_MAX_NESTING).toEqual({ parts: 975, multiparts: 973 });
      expect(CLOSE_CLASH_MAX_NESTING).toEqual({ parts: 974, multiparts: 972 });
      // The hidden part's own header has an encoded word that does not
      // decode: its defect shows that the recovered part was processed.
      const subject = 'Subject: =?utf-8?b?YWJj/2RlZg==?=\n';
      const parsed = MailParser.fromString(
        hide(`${subject}${hiddenChain(depth, kind)}`),
      );
      expect(parsed.headerDecodingDefects).toEqual([
        {
          reason: 'invalid-encoded-word',
          raw: '=?utf-8?b?YWJj/2RlZg==?=',
          header: 'subject',
          occurrence: 0,
          part,
          recovered: true,
        },
      ]);
      expect(() =>
        MailParser.fromString(
          hide(`${subject}${hiddenChain(depth + 1, kind)}`),
        ),
      ).toThrow(MailParserRecursionError);
    },
  );

  it('rejects a 20,000-level multipart bomb quickly', () => {
    // Before the limit, 10,000 levels took ~8 s and then overflowed the
    // stack (RangeError); Python rejects 20,000 levels in ~0.3 s.
    const text = nested(20_000);
    const start = process.cpuUsage();
    expect(() => MailParser.fromString(text)).toThrow(MailParserRecursionError);
    expect(() => messageFromString(text)).toThrow(RecursionError);
    expect(cpuMsSince(start)).toBeLessThan(2000);
  });

  it('checks boundaries in constant time per line', () => {
    // 900 open boundaries over a 100,000-line body: every line used to be
    // tried against every boundary (33 s here, 32 s in Python).
    const text = `${nested(900).slice(0, -'x\n'.length)}${'--line\n'.repeat(100_000)}`;
    const start = process.cpuUsage();
    expect(depthOf(text)).toBe(900);
    expect(cpuMsSince(start)).toBeLessThan(3000);
  });
});

// [input, msg.as_string() (random boundary normalized), defects, content types]
const BOUNDARY_CASES: [string, string, string[], string[]][] = [
  [
    'Content-Type: multipart/mixed; boundary="B--"\n\npre\n--B--\nContent-Type: text/plain\n\na\n--B----\nepi\n',
    'Content-Type: multipart/mixed; boundary="B--"\n\npre\n--B--\nContent-Type: text/plain\n\na\n--B----\nepi\n',
    [],
    ['multipart/mixed', 'text/plain'],
  ],
  [
    'Content-Type: multipart/mixed; boundary="B"\n\n--B \t\nContent-Type: text/plain\n\na\n--B-- \t\r\nepi\n',
    'Content-Type: multipart/mixed; boundary="B"\n\n--B\nContent-Type: text/plain\n\na\n--B--\nepi\n',
    [],
    ['multipart/mixed', 'text/plain'],
  ],
  [
    'Content-Type: multipart/mixed; boundary="O"\n\n--O\nContent-Type: multipart/mixed; boundary="I"\n\n--I\n\nin\n--O\n\nnext\n--I--\n--O--\n',
    'Content-Type: multipart/mixed; boundary="O"\n\n--O\nContent-Type: multipart/mixed; boundary="I"\n\n--I\n\nin\n--I--\n\n--O\n\nnext\n--I--\n--O--\n',
    ['CloseBoundaryNotFoundDefect'],
    ['multipart/mixed', 'multipart/mixed', 'text/plain', 'text/plain'],
  ],
  [
    'Content-Type: multipart/mixed; boundary=""\n\n--\n\na\n----\n',
    'Content-Type: multipart/mixed; boundary="BOUNDARY"\n\n--BOUNDARY\n\na\n--BOUNDARY--\n',
    [],
    ['multipart/mixed', 'text/plain'],
  ],
  [
    'Content-Type: multipart/mixed; boundary="X"\n\n--X\n\na\n--Xy\nb\n--X--x\n--X--\n',
    'Content-Type: multipart/mixed; boundary="X"\n\n--X\n\na\n--Xy\nb\n--X--x\n--X--\n',
    [],
    ['multipart/mixed', 'text/plain'],
  ],
  [
    'Content-Type: multipart/report; boundary="R"\n\n--R\nContent-Type: message/delivery-status\n\nA: 1\n\nB: 2\n--R\n\nz\n--R--\n',
    'Content-Type: multipart/report; boundary="R"\n\n--R\nContent-Type: message/delivery-status\n\nA: 1\n\nB: 2\n\n--R\n\nz\n--R--\n',
    [],
    [
      'multipart/report',
      'message/delivery-status',
      'text/plain',
      'text/plain',
      'text/plain',
    ],
  ],
];

describe('boundary matching', () => {
  it.each(BOUNDARY_CASES)(
    'matches Python for %j',
    (input, expected, defects, types) => {
      const message = messageFromString(input);
      const parts = [...message.walk()];
      expect(parts.map(part => part.getContentType())).toEqual(types);
      expect(
        parts.flatMap(part => part.defects.map(defect => defect.name)),
      ).toEqual(defects);
      expect(message.asString().replaceAll(/={15}\d{19}==/gu, 'BOUNDARY')).toBe(
        expected,
      );
    },
  );
});

describe('generator errors', () => {
  it('quotes the folded header with repr() like Python', () => {
    const message = messageFromString('From: a@b.c\n\nbody\n');
    message.set('X', 'a\nb\u001B');
    expect(() => message.asString()).toThrow(
      String.raw`folded header contains newline: 'X: a\nb\x1b\n'`,
    );
  });
});

describe('encoded-word charsets', () => {
  it.each(['ut\0f-8', 'utf-8\0', '\0'])(
    'keeps a header whose charset name has a NUL (%j) literal, like mail-parser 4.14',
    charset => {
      // mail-parser 4.14.0 refuses the name before any codec lookup (RFC
      // 2978 section 2.3), keeps the whole value and records the defect
      // (4.9.0 named Python's ValueError, 4.8.0 failed the parse).
      const subject = `=?${charset}?q?abc?= tail`;
      const parser = MailParser.fromString(
        `From: a@b.c\nSubject: ${subject}\n\nbody\n`,
      );
      expect(parser.headers.Subject).toBe(subject);
      expect(parser.mail.header_decoding_defects).toEqual([
        {
          reason: 'invalid-encoded-word',
          raw: subject,
          header: 'subject',
          occurrence: 0,
          part: 0,
          recovered: true,
        },
      ]);
      expect(parser.mail.defects).toEqual([
        {
          'header-decoding': [
            `HeaderDecodeDefect: part 0, subject[0]: invalid-encoded-word: invalid-charset-name; raw='${subject.replace('\0', '\\x00')}'`,
          ],
        },
      ]);
    },
  );
});

describe('large inputs', () => {
  it('reads an epilogue of any number of lines', () => {
    // `push(...lines)` overflowed the call stack, on a valid message.
    const lines = 500_000;
    const message = messageFromString(
      `Content-Type: multipart/mixed; boundary=x\n\n--x\n\nb\n--x--\n${'\n'.repeat(lines)}`,
    );
    expect(message.epilogue).toBe('\n'.repeat(lines));
  });

  it('keeps every line ending of a body read without its lines', () => {
    const body = 'a\r\nb\rc\n\r\n--y\n--\n-\nend';
    const multipart = `Content-Type: multipart/mixed; boundary=x\n\n--x\n\n${body}\n--x\n\nz\n--x--\n--tail`;
    const parts = messageFromString(multipart).getPayload() as Message[];
    expect(parts.map(part => part.getPayload())).toEqual([body, 'z']);
    expect(messageFromString(multipart).epilogue).toBe('--tail');
    expect(messageFromString(`a: b\n\n${body}`).getPayload()).toBe(body);
    // No line ending after the close boundary, so no epilogue.
    expect(
      messageFromString(
        'Content-Type: multipart/mixed; boundary=x\n\n--x\n\nb\n--x--',
      ).epilogue,
    ).toBe('');
  });

  it('walks a wide part at the bottom of a deep chain in linear time', () => {
    // Every message used to pass through a generator per ancestor.
    const depth = 900;
    const blanks = 300_000;
    const text = `${'Content-Type: message/rfc822\n\n'.repeat(depth)}Content-Type: message/delivery-status\n\n${'\n'.repeat(blanks)}`;
    const message = messageFromString(text, depth + 1);
    const start = process.cpuUsage();
    let count = 0;
    for (const _part of message.walk()) {
      count += 1;
    }
    expect(cpuMsSince(start)).toBeLessThan(1500);
    expect(count).toBe(depth + 1 + blanks);
  });
});
