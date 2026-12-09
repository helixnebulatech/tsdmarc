// Differential corpus: every message mail-parser's own 4.14.0 test suite
// parses (decoded from UTF-8 with replacement where a test gives bytes, as
// parsedmarc decodes an email), with `json.loads(mail_json)` and
// `json.loads(headers_json)` of `mailparser.parse_from_string()`. Generated
// by tools/fixtures/capture_mailparser_inputs.py and generate_mailparser.py.

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { MailParser } from './core';

interface Entry {
  origin: string;
  input: string;
  result?: { mail: Record<string, unknown>; headers: Record<string, unknown> };
  error?: { type: string; message: string };
}

const corpus = JSON.parse(
  readFileSync(
    new URL('../__fixtures__/mailparser/corpus.json', import.meta.url),
    'utf8',
  ),
) as { 'mail-parser': string; entries: Entry[] };

/**
 * Entries that need a codec tsdmarc doesn't have (`unicode_escape` and
 * `idna` are unknown here, so a value Python decodes stays literal; see
 * "Differences from parsedmarc", item 19).
 */
const UNKNOWN_CODEC_ORIGINS: ReadonlySet<string> = new Set([
  'bytes:tests/test_boundary_bchars.py::test_surrogates_of_a_decoded_value_are_shown_escaped[bytes]',
  "str:tests/test_message_structure.py::test_boundary_decoded_to_a_surrogate_stays_serializable[string-unicode_escape''%5Cud800]",
  'bytes:tests/test_mime_unicode_metadata.py::test_encoded_filename_cannot_produce_surrogate[filename-unicode_escape]',
  'bytes:tests/test_mime_unicode_metadata.py::test_encoded_filename_cannot_produce_surrogate[name-unicode_escape]',
  'str:tests/test_punycode_decoding.py::test_idna_still_decodes',
  'bytes:tests/test_rfc2231_parameter_recovery.py::test_undecodable_boundary_is_read_as_latin_1[idna-bytes]',
  "str:tests/test_rfc2231_parameter_recovery.py::test_one_header_line_cannot_stop_the_parse[boundary*=idna''q-True-string]",
]);

const entries = corpus.entries.filter(
  entry => !UNKNOWN_CODEC_ORIGINS.has(entry.origin),
);

// `random_string()`: the name of an attachment that declares none.
const RANDOM_NAME = /^[a-z]{10}\.(?:txt|rtf)$/u;

/**
 * Replace the random names Python and tsdmarc each made up. A name of the
 * same shape that the message declares (`attachment.txt`) is in its text
 * and stays, so a declared name that became a random one still differs.
 */
function withoutRandomNames(
  mail: Record<string, unknown>,
  input: string,
): Record<string, unknown> {
  const copy = structuredClone(mail);
  for (const key of ['attachments', 'resource_limit_defects']) {
    const list = copy[key];
    if (!Array.isArray(list)) {
      continue;
    }
    for (const item of list as Record<string, unknown>[]) {
      for (const field of ['filename', 'safe_filename']) {
        const value = item[field];
        if (
          typeof value === 'string' &&
          RANDOM_NAME.test(value) &&
          !input.includes(value)
        ) {
          item[field] = value.replace(/^[a-z]{10}/u, 'random');
        }
      }
    }
  }
  for (const key of ['to_domains', 'defects_categories']) {
    const list = copy[key];
    if (Array.isArray(list)) {
      copy[key] = (list as string[]).toSorted();
    }
  }
  return copy;
}

describe(`mail-parser ${corpus['mail-parser']} differential corpus`, () => {
  it('leaves out only the entries that need an unknown codec', () => {
    expect(corpus.entries.length - entries.length).toBe(
      UNKNOWN_CODEC_ORIGINS.size,
    );
  });

  it('keeps a declared name that looks like a random one', () => {
    const input =
      'Content-Type: multipart/mixed; boundary="B"\n\n--B\nContent-Type: text/plain\nContent-Disposition: attachment; filename=attachment.txt\n\nx\n--B--\n';
    const declared = { attachments: [{ filename: 'attachment.txt' }] };
    const generated = { attachments: [{ filename: 'qwertyuiop.txt' }] };
    expect(withoutRandomNames(generated, input)).not.toEqual(
      withoutRandomNames(declared, input),
    );
    expect(
      withoutRandomNames(
        { attachments: [{ filename: 'asdfghjklz.txt' }] },
        input,
      ),
    ).toEqual(withoutRandomNames(generated, input));
  });

  it.each(entries.map(entry => [entry.origin, entry] as const))(
    '%s',
    (_origin, entry) => {
      if (entry.error !== undefined) {
        let thrown: unknown;
        try {
          MailParser.fromString(entry.input);
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(Error);
        expect((thrown as Error).name).toBe(entry.error.type);
        expect((thrown as Error).message).toBe(entry.error.message);
        return;
      }
      const parsed = MailParser.fromString(entry.input);
      const result = entry.result as NonNullable<Entry['result']>;
      expect(withoutRandomNames(parsed.mail, entry.input)).toEqual(
        withoutRandomNames(result.mail, entry.input),
      );
      expect(parsed.headers).toEqual(result.headers);
    },
  );
});
