// The nets for unexpected failures, ported from mail-parser 4.14.0's
// tests/test_parser_error_guards.py: an inner net per unit (a header
// occurrence, a Received hop, a MIME part) that turns the failure into a
// `ParserErrorDefect`, and an outer one that keeps every other failure
// inside `MailParserError`. Python monkeypatches module helpers; here the
// failures are injected through prototype methods.
//
// A deliberate exception to "mock only at SDK/network boundaries": the
// nets exist for failures nobody has found yet, and every input known to
// reach one was fixed, so no real message can exercise them. The spies are
// restored after each test, and the assertions are on the parser's output.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { RecursionError } from '../py-email/errors';
import { Message } from '../py-email/message';
import { MailParser } from './core';
import {
  MailParserError,
  MailParserRecursionError,
  MailParserUnexpectedError,
} from './exceptions';
import {
  boundedLines,
  PARSER_ERROR_DETAIL_LIMIT,
  PARSER_ERROR_RAW_LIMIT,
  type ParserErrorDiagnostic,
  runUnit,
} from './guard';
import { RecoveringMessage } from './recovering';

const MULTIPART = [
  'From: alice@x.example',
  'To: bob@y.example',
  'Subject: hello',
  'Content-Type: multipart/mixed; boundary="BND"',
  '',
  '--BND',
  'Content-Type: text/plain',
  '',
  'first text',
  '--BND',
  'Content-Type: application/octet-stream; name=poison.bin',
  'Content-Disposition: attachment; filename=poison.bin',
  '',
  'data',
  '--BND',
  'Content-Type: application/octet-stream; name=good.bin',
  'Content-Disposition: attachment; filename=good.bin',
  '',
  'data',
  '--BND--',
  '',
].join('\r\n');

afterEach(() => {
  vi.restoreAllMocks();
});

describe('boundedLines (bounded_lines)', () => {
  it.each([
    ['😀', 505],
    ['a', 505],
  ])(
    'keeps an escape that fits after %j x %i, counting code points',
    (char, count) => {
      // Python: bounded_lines(["😀" * 505 + "\ud800z"], 511) ends in the
      // whole escape `\ud800`, as after 505 ASCII characters.
      const shown = boundedLines([`${char.repeat(count)}\ud800z`], 511);
      expect(shown).toEqual({
        text: `${char.repeat(count)}\\ud800`,
        truncated: true,
      });
    },
  );

  it('drops an escape the cut would split', () => {
    const shown = boundedLines([`${'😀'.repeat(507)}\ud800z`], 511);
    expect(shown).toEqual({ text: '😀'.repeat(507), truncated: true });
  });
});

describe('runUnit', () => {
  it('reports a failure with bounded evidence and swallows it', () => {
    const defects: ParserErrorDiagnostic[] = [];
    const failed = runUnit(
      'address-header',
      defect => defects.push(defect),
      { header: 'from', occurrence: 0, raw: 'p'.repeat(5000) },
      () => {
        throw new TypeError('d'.repeat(500));
      },
    );
    expect(failed).toBe(true);
    expect(defects).toEqual([
      {
        reason: 'unexpected-parser-error',
        unit: 'address-header',
        header: 'from',
        occurrence: 0,
        part: null,
        raw: 'p'.repeat(PARSER_ERROR_RAW_LIMIT),
        truncated: true,
        recovered: false,
        exception: 'TypeError',
        detail: 'd'.repeat(PARSER_ERROR_DETAIL_LIMIT),
      },
    ]);
  });

  it('shows lone surrogates in the raw text as escapes', () => {
    const defects: ParserErrorDiagnostic[] = [];
    runUnit(
      'header-decoding',
      defect => defects.push(defect),
      {
        raw: 'a\udce9b',
      },
      () => {
        throw new TypeError('boom');
      },
    );
    expect(defects[0]?.raw).toBe('a\\xe9b');
  });

  it.each([
    new MailParserError('x'),
    new RecursionError('maximum recursion depth exceeded'),
  ])('lets %o through', error => {
    expect(() =>
      runUnit(
        'mime-part',
        () => undefined,
        {},
        () => {
          throw error;
        },
      ),
    ).toThrow(error);
  });

  it.each([
    ['undefined', () => undefined],
    ['a number', () => 42],
    [
      'a throwing getter',
      () => {
        throw new Error('getter');
      },
    ],
  ])('reports an error whose message is %s without throwing', (_kind, get) => {
    for (const ErrorClass of [TypeError, RangeError]) {
      const error = new ErrorClass('x');
      Object.defineProperty(error, 'message', { get });
      const defects: ParserErrorDiagnostic[] = [];
      expect(
        runUnit(
          'mime-part',
          defect => defects.push(defect),
          { part: 1 },
          () => {
            throw error;
          },
        ),
      ).toBe(true);
      expect(defects).toEqual([
        expect.objectContaining({
          exception: ErrorClass.name,
          detail: '',
        }),
      ]);
    }
  });

  it('propagates every error without a sink', () => {
    expect(() =>
      runUnit('mime-part', null, {}, () => {
        throw new TypeError('boom');
      }),
    ).toThrow(TypeError);
  });
});

describe('inner net (test_parser_error_guards.TestInnerNet)', () => {
  it('test_attachment_part: only the failing part is left out', () => {
    const getFilename = RecoveringMessage.prototype.getFilename;
    vi.spyOn(RecoveringMessage.prototype, 'getFilename').mockImplementation(
      function (this: RecoveringMessage) {
        if (this.get('content-type')?.includes('poison')) {
          throw new TypeError('boom');
        }
        return getFilename.call(this);
      },
    );
    const parsed = MailParser.fromString(MULTIPART);
    expect(parsed.attachments.map(item => item.filename)).toEqual(['good.bin']);
    expect(parsed.textPlain).toEqual(['first text']);
    expect(parsed.parserErrorDefects).toEqual([
      {
        reason: 'unexpected-parser-error',
        unit: 'mime-part',
        header: null,
        occurrence: null,
        part: 2,
        raw: 'application/octet-stream; name=poison.bin\nContent-Disposition: attachment; filename=poison.bin',
        truncated: false,
        recovered: false,
        exception: 'TypeError',
        detail: 'boom',
      },
    ]);
    const { mail } = parsed;
    expect(mail.parser_error_defects).toEqual(parsed.parserErrorDefects);
    expect(mail.has_defects).toBe(true);
    expect(mail.defects_categories).toContain('ParserErrorDefect');
    expect(mail.defects).toContainEqual({
      'parser-errors': ['ParserErrorDefect: mime-part part 2: TypeError'],
    });
  });

  it('test_clean_message_has_no_parser_error', () => {
    const { mail } = MailParser.fromString(MULTIPART);
    expect(mail).not.toHaveProperty('parser_error_defects');
    expect(mail.has_defects).toBe(false);
  });

  it('test_wire_header_cannot_shadow_the_defects', () => {
    const parsed = MailParser.fromString(
      'Parser_Error_Defects: attacker\r\n\r\nbody',
    );
    expect(parsed.mail).not.toHaveProperty('parser_error_defects');
    expect(parsed.headers.Parser_Error_Defects).toBe('attacker');
  });
});

describe('outer net (test_parser_error_guards.TestOuterNet)', () => {
  it('test_parse_failure', () => {
    vi.spyOn(Message.prototype, 'keys').mockImplementation(() => {
      throw new TypeError('boom');
    });
    let caught: unknown;
    try {
      MailParser.fromString(MULTIPART);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(MailParserUnexpectedError);
    expect(caught).toBeInstanceOf(MailParserError);
    expect((caught as Error).message).toBe(
      'Unexpected TypeError in parse: boom',
    );
    expect((caught as Error).cause).toBeInstanceOf(TypeError);
  });

  it('test_message_builder_failure', () => {
    vi.spyOn(Message.prototype, 'setRaw').mockImplementation(() => {
      throw new RangeError('x');
    });
    expect(() => MailParser.fromString(MULTIPART)).toThrow(
      new MailParserUnexpectedError('Unexpected RangeError in parsing: x'),
    );
  });

  it('test_message_is_bounded', () => {
    vi.spyOn(Message.prototype, 'keys').mockImplementation(() => {
      throw new TypeError('d'.repeat(5000));
    });
    expect(() => MailParser.fromString(MULTIPART)).toThrow(
      expect.objectContaining({
        message: expect.stringMatching(/^.{1,299}$/su) as string,
      }),
    );
  });

  it('test_pass_through', () => {
    const error = new MailParserError('x');
    vi.spyOn(Message.prototype, 'keys').mockImplementation(() => {
      throw error;
    });
    expect(() => MailParser.fromString(MULTIPART)).toThrow(error);
  });

  it('test_recursion_error_keeps_its_mapping', () => {
    vi.spyOn(Message.prototype, 'keys').mockImplementation(() => {
      throw new RecursionError('maximum recursion depth exceeded');
    });
    expect(() => MailParser.fromString(MULTIPART)).toThrow(
      new MailParserRecursionError(
        'Message nesting too deep to parse (possible malicious multipart structure)',
      ),
    );
  });
});
