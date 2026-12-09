// Tests of checkMessageLimits(), ported from mailsuite 2.3.7's
// tests/test_utils.py (TestCheckMessageLimits), plus a differential corpus
// of mailsuite's own counts (tools/fixtures/generate_message_limits.py).

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { MessageLimitExceeded } from '../errors';
import { cpuMsSince, cpuStart } from '../test/cpu-time';
import { parseEmail } from './email';
import {
  checkMessageLimits,
  type MessageLimits,
  parseWithinMessageLimits,
} from './message-limits';
import { messageFromString } from './py-email/parser';

const MAX_MIME_PARTS = 10_000;
const MAX_PART_DEPTH = 100;
const MAX_HEADER_FIELD_LENGTH = 65_536;
const MAX_HEADER_LINES = 100_000;

const HEAD =
  'From: sender@example.net\r\n' +
  'To: dmarc@example.com\r\n' +
  'Subject: x\r\n' +
  'Date: Thu, 1 Jan 2026 00:00:00 +0000\r\n' +
  'MIME-Version: 1.0\r\n';

/** A multipart/mixed message whose body is `body`. */
function multipart(body: string, boundary = 'L'): string {
  return `${HEAD}Content-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n${body}`;
}

/** A message nested `depth` parts deep, with `parts` parts innermost. */
function nested(depth: number, parts = 1): string {
  let opening = '';
  for (let index = 0; index < depth - 2; index += 1) {
    opening += `Content-Type: multipart/mixed; boundary=b${index}\n\n--b${index}\n`;
  }
  const inner = `Content-Type: multipart/mixed; boundary=L\n\n${'--L\n\nx\n'.repeat(parts)}--L--\n`;
  let closing = '';
  for (let index = depth - 3; index >= 0; index -= 1) {
    closing += `--b${index}--\n`;
  }
  return HEAD + opening + inner + closing;
}

function partCount(message: string): number {
  return [...messageFromString(message).walk()].length;
}

function check(message: string | Uint8Array, limits: MessageLimits = {}): void {
  checkMessageLimits(message, limits);
}

async function rejectedQuickly(message: string, limit: string): Promise<void> {
  const start = cpuStart();
  await expect(parseEmail(message)).rejects.toThrow(
    expect.objectContaining({
      name: 'MessageLimitExceeded',
      message: expect.stringContaining(limit),
    }),
  );
  expect(cpuMsSince(start)).toBeLessThan(4000);
}

describe('TestCheckMessageLimits (mailsuite 2.3.7)', () => {
  it('test_exception_is_value_error', () => {
    // A ValueError in Python; its own class here.
    expect(new MessageLimitExceeded('x')).toBeInstanceOf(Error);
    expect(new MessageLimitExceeded('x').name).toBe('MessageLimitExceeded');
  });

  it('test_simple_message_passes', () => {
    const message = `${HEAD}\r\nbody\r\n`;
    expect(check(message)).toBeUndefined();
    expect(check(new TextEncoder().encode(message))).toBeUndefined();
  });

  it('test_bytes_input_is_checked', () => {
    const message = new TextEncoder().encode(
      `${HEAD}${'X-A: b\r\n'.repeat(4)}\r\nbody\r\n`,
    );
    expect(() => check(message, { maxHeaderLines: 8 })).toThrow(
      'Message exceeds max_header_lines (8)',
    );
    expect(() => check(message, { maxHeaderLines: 9 })).not.toThrow();
  });

  it('test_parts_at_limit_parse', async () => {
    const message = multipart(
      `${'--L\r\n\r\nx\r\n'.repeat(MAX_MIME_PARTS - 1)}--L--\r\n`,
    );
    expect(partCount(message)).toBe(MAX_MIME_PARTS);
    expect((await parseEmail(message)).subject).toBe('x');
  });

  it('test_parts_over_limit_rejected', () => {
    const message = multipart(
      `${'--L\r\n\r\nx\r\n'.repeat(MAX_MIME_PARTS)}--L--\r\n`,
    );
    expect(() => check(message)).toThrow(
      new MessageLimitExceeded(`Message exceeds max_parts (${MAX_MIME_PARTS})`),
    );
  });

  it('test_delivery_status_blocks_are_parts', () => {
    const report = multipart(
      '--L\r\nContent-Type: message/delivery-status\r\n\r\n' +
        `Reporting-MTA: dns; mx.example.com\r\n${'\r\n'.repeat(10)}--L--\r\n`,
    );
    const parts = partCount(report);
    expect(parts).toBeGreaterThan(10);
    check(report, { maxParts: parts });
    expect(() => check(report, { maxParts: parts - 1 })).toThrow('max_parts');
    const plain = report.replace('message/delivery-status', 'text/plain');
    check(plain, { maxParts: 3 });
  });

  it('test_delivery_status_blank_lines_rejected_quickly', async () => {
    for (const blank of ['\n', '\r']) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await rejectedQuickly(
        `${HEAD}Content-Type: message/delivery-status\r\n\r\n${blank.repeat(512 * 1024)}`,
        'max_parts',
      );
    }
  });

  it('test_swallowed_closing_delimiter', async () => {
    const message = `${HEAD}Content-Type: multipart/mixed; boundary=B\n\n--B\n--B--\nContent-Type: message/delivery-status\n\n${'\n'.repeat(2_000_000)}`;
    await rejectedQuickly(message, 'max_parts');
    const head = `${HEAD}Content-Type: multipart/mixed; boundary=B\n\n--B\n--B--\n`;
    await rejectedQuickly(
      head + nested(900, 100_000).slice(HEAD.length),
      'max_depth',
    );
  });

  it('test_boundary_of_two_open_multiparts', async () => {
    const message =
      `${HEAD}Content-Type: multipart/mixed; boundary="X--"\n\n--X--\n` +
      'Content-Type: multipart/mixed; boundary="X"\n\n' +
      '--X\nContent-Type: text/plain\n\nhi\n--X--\n' +
      `Content-Type: message/delivery-status\n\nReporting-MTA: dns; mx\n${'\n'.repeat(2_000_000)}`;
    await rejectedQuickly(message, 'max_parts');
  });

  it('test_closed_or_undeclared_boundary_does_not_end_delivery_status', async () => {
    const head = `${HEAD}Content-Type: multipart/report; boundary="B"\r\n\r\n`;
    const deliveryStatus =
      '--B\r\nContent-Type: message/delivery-status\r\n\r\n' +
      'Reporting-MTA: dns; mx\r\n\r\n--X\r\n';
    const closed =
      '--B\r\nContent-Type: multipart/alternative; boundary="X"\r\n\r\n' +
      '--X\r\nContent-Type: text/plain\r\n\r\nhi\r\n--X--\r\n';
    const undeclared =
      '--B\r\nzz\r\nContent-Type: multipart/mixed; boundary="X"\r\n\r\n';
    for (const firstPart of [closed, undeclared]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await rejectedQuickly(
        head + firstPart + deliveryStatus + '\r\n'.repeat(1_500_000),
        'max_parts',
      );
    }
  });

  it('test_delivery_status_block_declaring_a_multipart', async () => {
    const block = `Content-Type: multipart/mixed; boundary="Q"\r\n${'--Q\r\nContent-Type: text/plain\r\nx\r\n'.repeat(33_000)}--Q--\r\n`;
    await rejectedQuickly(
      `${HEAD}Content-Type: message/delivery-status\r\n\r\n${block}`,
      'max_parts',
    );
  });

  it('test_epilogue_parsed_again_by_mail_parser', async () => {
    const message = (blanks: number): string =>
      `${HEAD}Content-Type: multipart/mixed; boundary=B\n\n` +
      '--B\nContent-Type: multipart/mixed; boundary=Z\n\nno start here\n' +
      '--B--\n--B\nContent-Type: message/delivery-status\n\n' +
      `${'\n'.repeat(blanks)}x: y\n--B--\n`;
    expect(partCount(message(20))).toBeLessThan(10);
    check(message(20));
    expect(() => check(message(20), { maxParts: 10 })).toThrow('max_parts');
    await rejectedQuickly(message(2_000_000), 'max_parts');
  });

  it('test_epilogue_not_parsed_again_without_a_closing_delimiter', () => {
    const missingStart =
      '--B\nContent-Type: multipart/mixed; boundary=Z\n\nno start here\n';
    const blanks = `Content-Type: message/delivery-status\n\n${'\n'.repeat(20)}`;
    const top = `${HEAD}Content-Type: multipart/mixed; boundary=B\n\n`;
    for (const message of [
      top + missingStart,
      `${top}no parts at all\n`,
      `${top}${missingStart}--B--\n${blanks}`,
      `${top}${missingStart}--B--\n--B\n${blanks}`,
    ]) {
      check(message, { maxParts: 10 });
    }
  });

  it('test_depth_at_limit_parses', async () => {
    expect((await parseEmail(nested(MAX_PART_DEPTH))).subject).toBe('x');
  });

  it('test_depth_over_limit_rejected', () => {
    expect(() => check(nested(MAX_PART_DEPTH + 1))).toThrow(
      `Message exceeds max_depth (${MAX_PART_DEPTH})`,
    );
  });

  it('test_embedded_messages_count_toward_depth', () => {
    const message = `${HEAD}${'Content-Type: message/rfc822\r\n\r\n'.repeat(5)}From: a@b\r\n\r\nx\r\n`;
    check(message, { maxDepth: 6 });
    expect(() => check(message, { maxDepth: 5 })).toThrow('max_depth');
  });

  it('test_nested_multiparts_rejected_quickly', async () => {
    await rejectedQuickly(nested(901, 30_000), 'max_depth');
  });

  it('test_address_header_chars_at_and_over_limit', () => {
    const to = `To: ${Array.from({ length: 500 }, (_, index) => `u${index}@example.com`).join(', ')}\r\n`;
    const cc = `Cc: ${Array.from({ length: 500 }, (_, index) => `c${index}@example.com`).join(', ')}\r\n`;
    const message = `${HEAD}${to}${cc}Resent-To: r@example.com\r\n\r\nbody\r\n`;
    const names = new Set([
      'from',
      'reply-to',
      'to',
      'cc',
      'bcc',
      'delivered-to',
      'sender',
    ]);
    let chars = 0;
    for (const [name, value] of messageFromString(message).rawItems()) {
      if (names.has(name.toLowerCase())) {
        chars += value.length;
      }
    }
    check(message, { maxAddressHeaderChars: chars });
    expect(() => check(message, { maxAddressHeaderChars: chars - 1 })).toThrow(
      'max_address_header_chars',
    );
  });

  it('test_address_headers_counted_in_every_part_and_only_those', () => {
    const flood = ';'.repeat(60_000);
    const notCounted = HEAD + `Return-Path: ${flood}\r\n`.repeat(8);
    check(`${notCounted}\r\nbody\r\n`);
    const embedded = `To: ${flood}\r\n`.repeat(5);
    const message = `${HEAD}Content-Type: message/rfc822\r\n\r\n${embedded}\r\nx\r\n`;
    expect(() => check(message)).toThrow('max_address_header_chars');
  });

  it('test_malformed_address_flood_rejected_quickly', async () => {
    const fields = `To: ${';'.repeat(64_000)}\r\n`.repeat(64);
    await rejectedQuickly(`From: a@b\r\n${fields}\r\nbody\r\n`, 'max_address');
  });

  it('test_boundary_tests_at_and_over_limit', () => {
    const message = nested(4, 20);
    // Found with mailsuite 2.3.7: _BoundedFeedParser(...)._input.test_count.
    const tests = 277;
    check(message, { maxBoundaryTests: tests });
    expect(() => check(message, { maxBoundaryTests: tests - 1 })).toThrow(
      'max_boundary_tests',
    );
  });

  it('test_deep_nesting_around_many_lines_rejected_quickly', async () => {
    let opening = '';
    for (let index = 0; index < 99; index += 1) {
      opening += `Content-Type: multipart/mixed; boundary=b${index}\n\n--b${index}\n`;
    }
    await rejectedQuickly(
      `${HEAD}${opening}Content-Type: text/plain\n\n${'a\n'.repeat(2_097_152)}`,
      'max_boundary_tests',
    );
  });

  it('test_header_field_at_limit_passes', () => {
    const line = `X-Long: ${'a'.repeat(MAX_HEADER_FIELD_LENGTH - 7)}\r\n`;
    check(`${HEAD}${line}\r\nbody\r\n`);
  });

  it('test_header_field_over_limit_rejected', () => {
    const line = `X-Long: ${'a'.repeat(MAX_HEADER_FIELD_LENGTH - 6)}\r\n`;
    expect(() => check(`${HEAD}${line}\r\nbody\r\n`)).toThrow(
      `Message exceeds max_header_field_length (${MAX_HEADER_FIELD_LENGTH})`,
    );
  });

  it('counts header fields in code points, like Python', () => {
    const line = `X-Long: ${'\u{1F600}'.repeat(MAX_HEADER_FIELD_LENGTH - 7)}\r\n`;
    check(`${HEAD}${line}\r\nbody\r\n`);
  });

  it('test_folded_header_field_counts_continuation_lines', () => {
    const folded = `To: a@x${',\r\n a@x'.repeat(5)}`;
    const rawLength = folded.length - 'To: '.length + 'To:'.length;
    check(`${folded}\r\n\r\nbody`, { maxHeaderFieldLength: rawLength });
    expect(() =>
      check(`${folded}\r\n\r\nbody`, { maxHeaderFieldLength: rawLength - 1 }),
    ).toThrow('max_header_field_length');
  });

  it('test_header_fields_at_limit_parse', async () => {
    const flood = 'X-A: b\r\n'.repeat(MAX_HEADER_LINES - 5);
    expect((await parseEmail(`${HEAD}${flood}\r\nbody\r\n`)).subject).toBe('x');
  });

  it('test_header_fields_over_limit_rejected', () => {
    const flood = 'X-A: b\r\n'.repeat(MAX_HEADER_LINES - 4);
    expect(() => check(`${HEAD}${flood}\r\nbody\r\n`)).toThrow(
      `Message exceeds max_header_lines (${MAX_HEADER_LINES})`,
    );
  });

  it('test_header_fields_of_every_part_are_counted', () => {
    const message = multipart(
      `--L\r\n${'X-A: b\r\n'.repeat(10)}\r\nx\r\n--L--\r\n`,
    );
    check(message, { maxHeaderLines: 16 });
    expect(() => check(message, { maxHeaderLines: 15 })).toThrow(
      'max_header_lines',
    );
  });

  it('test_header_lines_kept_as_defects_are_counted', async () => {
    for (const line of [':x', 'From x', ' x']) {
      const message = `${HEAD}${`${line}\r\n`.repeat(10)}\r\nbody\r\n`;
      check(message, { maxHeaderLines: 15 });
      expect(() => check(message, { maxHeaderLines: 14 })).toThrow(
        'max_header_lines',
      );
    }
    for (const line of [':x', 'From x']) {
      const flood =
        HEAD + `${line}\r\n`.repeat((4 * 1024 * 1024) / (line.length + 2));
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await rejectedQuickly(`${flood}\r\nbody\r\n`, 'max_header_lines');
    }
  });

  it('test_header_flood_rejected_quickly', async () => {
    await rejectedQuickly(
      `${HEAD}${'X-A: b\r\n'.repeat((4 * 1024 * 1024) / 8)}\r\nbody\r\n`,
      'max_header_lines',
    );
  });

  it('test_large_address_group_rejected_quickly', async () => {
    // Unfolded, and folded after every member.
    for (const [separator, limit] of [
      [',', 'max_header_field_length'],
      [',\r\n ', 'max_header_lines'],
    ] as const) {
      const group = `g:${Array.from({ length: 250_000 }, () => 'a@x').join(separator)}`;
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await rejectedQuickly(
        `From: a@b\r\nTo: ${group};\r\nSubject: s\r\n\r\nbody\r\n`,
        limit,
      );
    }
  });
});

describe('limits turned off (not in mailsuite)', () => {
  it('disables a limit set to 0', () => {
    const message = `${HEAD}Content-Type: message/delivery-status\r\n\r\n${'\n'.repeat(20_000)}`;
    expect(() => check(message)).toThrow('max_parts');
    check(message, { maxParts: 0 });
    expect(() => check(nested(150))).toThrow('max_depth');
    check(nested(150), { maxDepth: 0 });
  });

  it('returns the parsed message, as message_from_string() parses it', () => {
    const message = multipart('--L\r\n\r\nx\r\n--L--\r\n');
    expect(parseWithinMessageLimits(message).asString()).toBe(
      messageFromString(message).asString(),
    );
  });
});

interface LimitsCase {
  message: string;
  limits: Record<string, number>;
}

const OPTION_NAMES: Readonly<Record<string, keyof MessageLimits>> = {
  max_parts: 'maxParts',
  max_depth: 'maxDepth',
  max_boundary_tests: 'maxBoundaryTests',
  max_header_field_length: 'maxHeaderFieldLength',
  max_header_lines: 'maxHeaderLines',
  max_address_header_chars: 'maxAddressHeaderChars',
};

describe('counts exactly what mailsuite counts', () => {
  const cases = JSON.parse(
    readFileSync(
      path.join(
        import.meta.dirname,
        '__fixtures__',
        'message-limits',
        'cases.json',
      ),
      'utf8',
    ),
  ) as LimitsCase[];

  it('has cases', () => {
    expect(cases.length).toBeGreaterThan(100);
  });

  it.each(Object.entries(OPTION_NAMES))('%s', (name, option) => {
    for (const { message, limits } of cases) {
      const smallest = limits[name] ?? 0;
      expect(() => check(message, { [option]: smallest })).not.toThrow();
      if (smallest > 1) {
        expect(() => check(message, { [option]: smallest - 1 })).toThrow(
          `Message exceeds ${name} (${smallest - 1})`,
        );
      }
    }
  });
});
