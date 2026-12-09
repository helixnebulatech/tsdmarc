// Ports of parsedmarc 11.3.0's tests/test_init.py classes for the aggregate
// report limits and the schema projection: TestAggregateReportXMLLimits,
// TestAggregateReportSpanLimit, TestReportDateInTheFuture (aggregate part),
// TestAggregateReportXMLAttributesDropped, TestAggregateReportScalarFields,
// TestPolicyOverrideReasonTypeNormalization and
// testAggregateRecordProjectsSchemaFields. Tests that measure Python memory
// (tracemalloc, reference cycles, gc) are replaced by CPU-time bounds or
// left out; see contributing/backport-11.3/area-a.md.

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  checkAttributeCount,
  checkTagLengths,
  parseAggregateReportXml,
  parsedAggregateReportsToCsv,
} from './aggregate';
import {
  MAX_NORMALIZED_RECORDS,
  MAX_REPORT_SPAN_DAYS,
  MAX_XML_DEPTH,
  MAX_XML_NODES,
  MAX_XML_TAG_LENGTH,
} from './constants';
import { InvalidAggregateReport } from './errors';
import { MAX_DECOMPRESSED_REPORT_SIZE } from './extract';
import { captureLogs, logger, WARNING } from './log';
import { exceedsSizeCap } from './report-limits';
import { toSnakeCaseKeys } from './serialize';
import { cpuMsSince, cpuStart } from './test/cpu-time';
import { asJson, samplePath } from './test/fixtures';
import type { AggregateReport } from './types';
import { readCsvDicts } from './utils/csv-reader';
import { PyDateTime } from './utils/datetime';
import { parseXmlToDict } from './xml/xmltodict';

const OFFLINE = { offline: true } as const;
const SAMPLE = samplePath('aggregate/!example.com!1538204542!1538463818.xml');
const MALFORMED_DECLARATION = '<?xml version="1.0" foo?>';

async function rejection(fn: () => Promise<unknown>): Promise<Error> {
  try {
    await fn();
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected a rejection');
}

async function withWarnings<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; messages: string[] }> {
  const capture = captureLogs(logger, WARNING);
  try {
    const result = await fn();
    return {
      result,
      messages: capture.records.map(record => record.message),
    };
  } finally {
    capture.restore();
  }
}

/** parsedmarc's tests/test_init.py `_minimal_aggregate_xml()`. */
function minimalAggregateXml(
  options: {
    policyPublished?: string;
    orgName?: string;
    email?: string;
    reason?: string;
  } = {},
): string {
  const {
    policyPublished = '<policy_published><domain>example.com</domain><p>none</p></policy_published>',
    orgName = 'TestOrg',
    email = 'test@example.com',
    reason = '',
  } = options;
  return `<?xml version="1.0"?>
    <feedback>
        <report_metadata>
            <org_name>${orgName}</org_name>
            <email>${email}</email>
            <report_id>edge-case</report_id>
            <date_range><begin>1704067200</begin><end>1704153599</end></date_range>
        </report_metadata>
        ${policyPublished}
        <record>
            <row>
                <source_ip>192.0.2.1</source_ip>
                <count>1</count>
                <policy_evaluated>
                    <disposition>none</disposition>
                    <dkim>pass</dkim>
                    <spf>pass</spf>
                    ${reason}
                </policy_evaluated>
            </row>
            <identifiers><header_from>example.com</header_from></identifiers>
            <auth_results>
                <spf><domain>example.com</domain><result>pass</result></spf>
            </auth_results>
        </record>
    </feedback>`;
}

describe('TestAggregateReportXMLLimits', () => {
  /**
   * The sample with `inner` at the start of its `<report_metadata>` (depth
   * 2), and its XML declaration replaced by `declaration` when given.
   */
  const sample = (inner = '', declaration?: string): string => {
    const original = readFileSync(SAMPLE, 'utf-8');
    const split = original.indexOf('?>');
    const header = original.slice(0, split);
    const body = original
      .slice(split + 2)
      .replace('<report_metadata>', `<report_metadata>${inner}`);
    return (declaration ?? `${header}?>`) + body;
  };
  const nested = (levels: number): string =>
    `${'<a>'.repeat(levels)}x${'</a>'.repeat(levels)}`;

  it('testUnclosedElementsAreRejectedQuickly', async () => {
    const head =
      '<?xml version="1.0"?><feedback><report_metadata><org_name>x</org_name>';
    const xml =
      head + '<a>'.repeat(Math.floor((2 * 2 ** 20 - head.length) / 3));
    const start = cpuStart();
    const error = await rejection(() => parseAggregateReportXml(xml, OFFLINE));
    expect(cpuMsSince(start)).toBeLessThan(1000);
    expect(error).toBeInstanceOf(InvalidAggregateReport);
    expect(error.message).toContain(`nested more than ${MAX_XML_DEPTH} levels`);
  });

  it('testDepthLimitBoundary', async () => {
    // <feedback> and <report_metadata> are the first two levels.
    const within = MAX_XML_DEPTH - 2;
    const report = await parseAggregateReportXml(
      sample(nested(within)),
      OFFLINE,
    );
    expect(report.records.length).toBeGreaterThan(0);
    const error = await rejection(() =>
      parseAggregateReportXml(sample(nested(within + 1)), OFFLINE),
    );
    expect(error).toBeInstanceOf(InvalidAggregateReport);
    expect(error.message).toContain('levels deep');
  });

  it('testSixtyLevelsDeepReportStillParses', async () => {
    const expected = await parseAggregateReportXml(sample(), OFFLINE);
    const report = await parseAggregateReportXml(sample(nested(60)), OFFLINE);
    expect(asJson(report.records)).toEqual(asJson(expected.records));
    expect(report.reportMetadata.errors).toEqual([]);
  });

  it('testWideDocumentIsRejectedOnTheNodeLimit', async () => {
    // Plus <feedback>: one node over.
    const xml = `<feedback>${'<a/>'.repeat(MAX_XML_NODES)}</feedback>`;
    const error = await rejection(() => parseAggregateReportXml(xml, OFFLINE));
    expect(error).toBeInstanceOf(InvalidAggregateReport);
    expect(error.message).toContain(
      'more than 1,000,000 elements and attributes',
    );
  });

  it('testAttributesCountAsNodes', async () => {
    // The sample's own node count: the smallest limit it parses within.
    const text = sample();
    const fits = (maxNodes: number): boolean => {
      try {
        parseXmlToDict(text, { maxNodes, xmlAttribs: false });
        return true;
      } catch {
        return false;
      }
    };
    let low = 1;
    let high = 100_000;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (fits(middle)) {
        high = middle;
      } else {
        low = middle + 1;
      }
    }
    const sampleNodes = low;
    // Three <a b=""/> siblings add three elements and three attributes.
    const widened = sample('<a b=""/>'.repeat(3));
    await parseAggregateReportXml(widened, {
      ...OFFLINE,
      maxXmlNodes: sampleNodes + 6,
    });
    const error = await rejection(() =>
      parseAggregateReportXml(widened, {
        ...OFFLINE,
        maxXmlNodes: sampleNodes + 5,
      }),
    );
    expect(error.message).toContain('elements and attributes');
  });

  it('testLimitsApplyOnTheRecoveryPath', async () => {
    const report = await parseAggregateReportXml(
      sample('', MALFORMED_DECLARATION),
      OFFLINE,
    );
    expect(
      report.reportMetadata.errors.some(error =>
        error.startsWith('Invalid XML'),
      ),
    ).toBe(true);
    for (const inner of [
      nested(150),
      // libxml2 stops at its own depth limit of 256 and recovers the
      // elements read so far, which are still over this one.
      '<a>'.repeat(Math.floor((2 * 2 ** 20) / 3)),
    ]) {
      const start = cpuStart();
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      const error = await rejection(() =>
        parseAggregateReportXml(sample(inner, MALFORMED_DECLARATION), OFFLINE),
      );
      expect(cpuMsSince(start)).toBeLessThan(1000);
      expect(error).toBeInstanceOf(InvalidAggregateReport);
      expect(error.message).toContain('levels deep');
    }
  });

  it('testWideDocumentIsRejectedBeforeTheRecoveryTree', async () => {
    const xml = `${MALFORMED_DECLARATION}<feedback>${'<a/>'.repeat(MAX_XML_NODES)}</feedback>`;
    const start = cpuStart();
    const error = await rejection(() => parseAggregateReportXml(xml, OFFLINE));
    expect(cpuMsSince(start)).toBeLessThan(10_000);
    expect(error.message).toBe(
      'Invalid XML: more than 1,000,000 elements and attributes',
    );
  });

  const expectTagLengthRejection = async (xml: string): Promise<void> => {
    const start = cpuStart();
    const error = await rejection(() => parseAggregateReportXml(xml, OFFLINE));
    expect(error.message).toBe(
      'Invalid XML: a tag is longer than 65,536 characters',
    );
    expect(cpuMsSince(start)).toBeLessThan(1000);
  };

  it('test_element_with_many_attributes_is_rejected_before_parsing', async () => {
    const attributes = Array.from(
      { length: 900_000 },
      (_, index) => `a${index}=''`,
    ).join(' ');
    await expectTagLengthRejection(sample(`<x ${attributes}/>`));
    await expectTagLengthRejection(
      sample(`<x ${attributes}/>`, MALFORMED_DECLARATION),
    );
  });

  it('test_tag_length_limit_is_exact', async () => {
    const limit = MAX_XML_TAG_LENGTH;
    const head = '<a b="';
    const atLimit = `${head}${'x'.repeat(limit - head.length - 2)}"/`;
    expect(atLimit).toHaveLength(limit);
    checkTagLengths(`<feedback>${atLimit}></feedback>`);
    const over = `${head}${'x'.repeat(limit - head.length - 1)}"/`;
    for (const xml of [`<feedback>${over}></feedback>`, `<feedback>${over}`]) {
      expect(() => checkTagLengths(xml)).toThrow(InvalidAggregateReport);
    }
    const report = await parseAggregateReportXml(
      sample(`${atLimit}>`),
      OFFLINE,
    );
    expect(report.records.length).toBeGreaterThan(0);
  });

  it('test_tag_scan_spans_chunks_and_stays_small', () => {
    const limit = MAX_XML_TAG_LENGTH;
    const filler = 'x'.repeat(2 ** 16 - 100);
    // From "<" to the "/" before ">": exactly the limit, then one more.
    const atLimit = `<a${'b'.repeat(limit - 3)}/>`;
    const over = `<a${'b'.repeat(limit - 2)}/>`;
    checkTagLengths(filler + atLimit);
    expect(() => checkTagLengths(filler + over)).toThrow(
      InvalidAggregateReport,
    );
    const start = cpuStart();
    checkTagLengths(`<feedback>${'<a/>'.repeat(4 * 2 ** 20)}</feedback>`);
    expect(cpuMsSince(start)).toBeLessThan(2000);
  });

  it('measures tags in code points and follows the chunked scan', () => {
    // An astral character is one code point but two UTF-16 units.
    const astral = `<a ${'\u{1F600}'.repeat(MAX_XML_TAG_LENGTH - 4)}/>`;
    checkTagLengths(astral);
    // parsedmarc checks an unfinished piece at every chunk end from its
    // last "<": a "<" followed by more than the limit before the next "<"
    // is rejected once a chunk boundary falls between them, even though
    // the finished piece is measured from its later "<".
    const longRun = `<${'x'.repeat(140_000)}<a>`;
    expect(() => checkTagLengths(longRun)).toThrow(InvalidAggregateReport);
    // A finished piece is measured from its last "<".
    const shortRun = `<${'x'.repeat(MAX_XML_TAG_LENGTH + 10)}<a>`;
    expect(() => checkTagLengths(shortRun)).not.toThrow();
    expect(() => checkTagLengths(`${'y'.repeat(10)}${shortRun}`)).not.toThrow();
  });

  it('test_attributes_hidden_by_a_raw_gt_are_counted_by_their_equals', async () => {
    const attributes = Array.from(
      { length: 2_000_000 },
      (_, index) => `x${index}=">"`,
    ).join(' ');
    const xml = `<feedback><report_metadata ${attributes}/></feedback>`;
    const start = cpuStart();
    const error = await rejection(() => parseAggregateReportXml(xml, OFFLINE));
    expect(cpuMsSince(start)).toBeLessThan(1000);
    expect(error.message).toContain('`=` characters');
  });

  it('test_equals_count_limit_is_exact', async () => {
    checkAttributeCount('='.repeat(MAX_XML_NODES));
    expect(() => checkAttributeCount('='.repeat(MAX_XML_NODES + 1))).toThrow(
      new InvalidAggregateReport(
        'Invalid XML: more than 1,000,000 `=` characters, so more attributes than the node limit allows',
      ),
    );
    // The "=" characters may sit in text, where they count all the same.
    const xml = minimalAggregateXml().replace(
      '<org_name>TestOrg</org_name>',
      `<org_name>TestOrg</org_name><extra_contact_info>${'='.repeat(MAX_XML_NODES - 10)}</extra_contact_info>`,
    );
    const report = await parseAggregateReportXml(xml, OFFLINE);
    expect(report.records.length).toBeGreaterThan(0);
  });

  it('test_report_over_32_mib_of_utf8_is_rejected_before_parsing', async () => {
    const cap = MAX_DECOMPRESSED_REPORT_SIZE;
    const frame = '<feedback></feedback>'.length;
    const expected = 'Invalid XML: the report is larger than 32 MiB of UTF-8';
    expect(
      exceedsSizeCap(`<feedback>${'x'.repeat(cap - frame)}</feedback>`),
    ).toBe(false);
    for (const xml of [
      `<feedback>${'x'.repeat(cap - frame + 1)}</feedback>`,
      `<feedback>${'\u{1F600}'.repeat(cap / 4)}</feedback>`,
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      const error = await rejection(() =>
        parseAggregateReportXml(xml, OFFLINE),
      );
      expect(error.message).toBe(expected);
    }
    // Under the cap in bytes, non-ASCII text passes the measure.
    expect(exceedsSizeCap('é'.repeat(cap / 2))).toBe(false);
    expect(exceedsSizeCap(new Uint8Array(cap + 1))).toBe(true);
    expect(exceedsSizeCap(new Uint8Array(cap))).toBe(false);
    // A lone surrogate is three bytes (surrogatepass).
    expect(exceedsSizeCap('\uD800'.repeat(cap / 3))).toBe(false);
    expect(exceedsSizeCap('\uD800'.repeat(cap / 3 + 1))).toBe(true);
    // Bytes over the cap are rejected before they are decoded.
    const bytes = new Uint8Array(cap + 3).fill(0x78);
    bytes.set([0x3c, 0x61, 0x3e]);
    const error = await rejection(() =>
      parseAggregateReportXml(bytes, OFFLINE),
    );
    expect(error.message).toBe('Invalid XML: the report is larger than 32 MiB');
  });

  it('test_attributes_still_count_toward_the_node_limit', () => {
    const attributes = Array.from(
      { length: 1000 },
      (_, index) => `a${index}=""`,
    ).join(' ');
    const xml = `<a ${attributes}/>`;
    expect(parseXmlToDict(xml, { maxNodes: 1001, xmlAttribs: false })).toEqual({
      a: null,
    });
    expect(() =>
      parseXmlToDict(xml, { maxNodes: 1000, xmlAttribs: false }),
    ).toThrow('more than 1,000 elements and attributes');
  });

  it('checks the size, then the = count, then the tag lengths, before the namespace', async () => {
    // A tag too long and too many "=": the "=" count is reported.
    const both = `<feedback ${'a="1" '.repeat(20)}${'x'.repeat(100)}/>`;
    const error = await rejection(() =>
      parseAggregateReportXml(both, {
        ...OFFLINE,
        maxXmlNodes: 10,
        maxXmlTagLength: 50,
      }),
    );
    expect(error.message).toContain('`=` characters');
    // 0 disables each check.
    const report = await parseAggregateReportXml(
      minimalAggregateXml().replace(
        '<org_name>TestOrg</org_name>',
        `<org_name>TestOrg</org_name><extra_contact_info x${'y'.repeat(100)}="1">c</extra_contact_info>`,
      ),
      { ...OFFLINE, maxXmlTagLength: 0 },
    );
    expect(report.reportMetadata.orgExtraContactInfo).toBe('c');
  });
});

describe('TestAggregateReportSpanLimit', () => {
  const BEGIN = 1_704_067_200; // 2024-01-01 00:00:00 UTC
  const xmlOf = (begin: number | string, end: number | string, count: number) =>
    minimalAggregateXml()
      .replace(
        '<begin>1704067200</begin><end>1704153599</end>',
        `<begin>${begin}</begin><end>${end}</end>`,
      )
      .replace('<count>1</count>', `<count>${count}</count>`);
  const withRecords = (xml: string, recordCount: number): string => {
    const start = xml.indexOf('<record>');
    const end = xml.indexOf('</record>') + '</record>'.length;
    return (
      xml.slice(0, start) +
      xml.slice(start, end).repeat(recordCount) +
      xml.slice(end)
    );
  };

  it('test_span_over_limit_is_rejected', async () => {
    const error = await rejection(() =>
      parseAggregateReportXml(xmlOf(BEGIN, BEGIN + 400 * 86_400, 400), OFFLINE),
    );
    expect(error).toBeInstanceOf(InvalidAggregateReport);
    expect(error.message).toBe(
      `Report date range spans more than ${MAX_REPORT_SPAN_DAYS} days`,
    );
  });

  it('test_span_of_a_year_parses_to_at_most_one_record_per_day', async () => {
    const start = cpuStart();
    const report = await parseAggregateReportXml(
      xmlOf(BEGIN, BEGIN + 365 * 86_400, 365),
      OFFLINE,
    );
    expect(cpuMsSince(start)).toBeLessThan(1000);
    expect(report.records.length).toBeLessThanOrEqual(365);
    expect(report.records.length).toBeGreaterThan(1);
  });

  it('test_span_too_large_for_a_float_is_rejected_with_its_message', async () => {
    const error = await rejection(() =>
      parseAggregateReportXml(xmlOf(BEGIN, `1${'0'.repeat(4000)}`, 1), OFFLINE),
    );
    expect(error.message).toBe(
      `Report date range spans more than ${MAX_REPORT_SPAN_DAYS} days`,
    );
  });

  it('test_many_records_over_many_days_are_kept_whole', async () => {
    const recordCount = 10_000;
    const xml = withRecords(
      xmlOf(BEGIN, BEGIN + 366 * 86_400, 1_000_000),
      recordCount,
    );
    const start = cpuStart();
    const { result: report, messages } = await withWarnings(() =>
      parseAggregateReportXml(xml, OFFLINE),
    );
    expect(cpuMsSince(start)).toBeLessThan(5000);
    expect(report.records).toHaveLength(recordCount);
    expect(report.records.some(record => record.normalizedTimespan)).toBe(
      false,
    );
    expect(report.reportMetadata.timespanRequiresNormalization).toBe(false);
    const warnings = messages.filter(message =>
      message.includes('not normalized'),
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(String(MAX_NORMALIZED_RECORDS));
    expect(warnings[0]).toContain(`${recordCount} records over 366 days`);
  });

  it('test_keep_alive_is_called_every_20_records', async () => {
    const xml = withRecords(xmlOf(BEGIN, BEGIN + 86_399, 1), 45);
    let calls = 0;
    const report = await parseAggregateReportXml(xml, {
      ...OFFLINE,
      keepAlive: () => {
        calls += 1;
      },
    });
    expect(report.records).toHaveLength(45);
    expect(calls).toBe(2);
  });

  const recordsTimesDays = (
    recordCount: number,
    days: number,
    beginOffset = 0,
  ): Promise<{ result: AggregateReport; messages: string[] }> => {
    const begin = BEGIN + beginOffset;
    return withWarnings(() =>
      parseAggregateReportXml(
        withRecords(xmlOf(begin, begin + days * 86_400, days), recordCount),
        OFFLINE,
      ),
    );
  };

  it('test_normalization_at_exactly_the_limit_is_split', async () => {
    expect(1000 * 250).toBe(MAX_NORMALIZED_RECORDS);
    const { result } = await recordsTimesDays(1000, 250);
    expect(result.reportMetadata.timespanRequiresNormalization).toBe(true);
    expect(result.records).toHaveLength(250_000);
  });

  it('test_normalization_just_under_and_over_the_limit', async () => {
    const under = await recordsTimesDays(683, 366);
    expect(under.result.reportMetadata.timespanRequiresNormalization).toBe(
      true,
    );
    expect(under.result.records).toHaveLength(683 * 366);
    const over = await recordsTimesDays(684, 366);
    expect(over.messages).toHaveLength(1);
    expect(over.result.reportMetadata.timespanRequiresNormalization).toBe(
      false,
    );
    expect(over.result.records).toHaveLength(684);
  });

  it('test_a_range_starting_after_midnight_counts_the_extra_day', async () => {
    const { result, messages } = await recordsTimesDays(682, 366, 1);
    expect(result.reportMetadata.timespanRequiresNormalization).toBe(false);
    expect(result.records).toHaveLength(682);
    expect(
      messages.some(message => message.includes('682 records over 367 days')),
    ).toBe(true);
  });

  it('test_small_multi_day_report_is_still_normalized', async () => {
    const report = await parseAggregateReportXml(
      withRecords(xmlOf(BEGIN, BEGIN + 3 * 86_400, 30), 2),
      OFFLINE,
    );
    expect(report.reportMetadata.timespanRequiresNormalization).toBe(true);
    expect(report.records).toHaveLength(6);
    expect(report.records.every(record => record.normalizedTimespan)).toBe(
      true,
    );
    expect(
      report.records.reduce((sum, record) => sum + Number(record.count), 0),
    ).toBe(60);
  });

  it('test_negative_span_is_rejected', async () => {
    const error = await rejection(() =>
      parseAggregateReportXml(xmlOf(BEGIN, BEGIN - 86_400, 1), OFFLINE),
    );
    expect(error.message).toBe('Report date range is negative');
  });
});

describe('TestReportDateInTheFuture (aggregate)', () => {
  const aggregate = (stamp: number | null): string => {
    const xml = readFileSync(SAMPLE, 'utf-8');
    if (stamp === null) {
      return xml;
    }
    return xml
      .replace(/<begin>\d+<\/begin>/u, `<begin>${stamp}</begin>`)
      .replace(/<end>\d+<\/end>/u, `<end>${stamp}</end>`);
  };
  const tomorrow = (): number => Math.floor(Date.now() / 1000) + 86_400;

  it('testAggregateInTheFutureIsRejected', async () => {
    const error = await rejection(() =>
      parseAggregateReportXml(aggregate(4_102_444_800), OFFLINE),
    );
    expect(error).toBeInstanceOf(InvalidAggregateReport);
    expect(error.message).toBe(
      'Report begin date 2100-01-01T00:00:00+00:00 is more than 2 days in the future',
    );
  });

  it('testAggregateTomorrowIsAccepted', async () => {
    const stamp = tomorrow();
    const report = await parseAggregateReportXml(aggregate(stamp), OFFLINE);
    expect(report.reportMetadata.beginDate).toBe(
      PyDateTime.fromTimestamp(stamp).strftime('%Y-%m-%d %H:%M:%S'),
    );
  });

  it('testAggregateEndingInTheFutureIsRejected', async () => {
    const now = Math.floor(Date.now() / 1000);
    const xml = aggregate(now).replace(
      /<end>\d+<\/end>/u,
      `<end>${now + 30 * 86_400}</end>`,
    );
    const error = await rejection(() => parseAggregateReportXml(xml, OFFLINE));
    expect(error.message).toContain('Report end date');
    expect(error.message).toContain('in the future');
  });

  it('testAggregateSampleStillParses', async () => {
    const report = await parseAggregateReportXml(aggregate(null), OFFLINE);
    expect(report.reportMetadata.beginDate.slice(0, 4)).toBe('2018');
  });

  it('reports timestamps out of range with Python messages', async () => {
    // datetime.fromtimestamp(ts, timezone.utc): ValueError as is, glibc's
    // gmtime() overflow (OSError) and time_t overflow as unexpected errors;
    // the year is C's int tm_year + 1900, which wraps.
    const cases: [string, string][] = [
      ['253402300800', 'year must be in 1..9999, not 10000'],
      ['-62135596801', 'year must be in 1..9999, not 0'],
      ['67767976233532800', 'year must be in 1..9999, not -2147483648'],
      ['67768036191676799', 'year must be in 1..9999, not -2147481749'],
      [
        '67768036191676800',
        'Unexpected error: [Errno 75] Value too large for defined data type',
      ],
      [
        '-67768040609740801',
        'Unexpected error: [Errno 75] Value too large for defined data type',
      ],
      [
        '9223372036854775808',
        'Unexpected error: timestamp out of range for platform time_t',
      ],
    ];
    for (const [stamp, message] of cases) {
      const xml = readFileSync(SAMPLE, 'utf-8')
        .replace(/<begin>\d+<\/begin>/u, `<begin>${stamp}</begin>`)
        .replace(/<end>\d+<\/end>/u, `<end>${stamp}</end>`);
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      const error = await rejection(() =>
        parseAggregateReportXml(xml, OFFLINE),
      );
      expect(error.message, stamp).toBe(message);
    }
  });
});

describe('TestAggregateReportXMLAttributesDropped', () => {
  const ATTRIBUTE = ' a="1"';
  const poisonedXml = (attribute = ATTRIBUTE): string =>
    minimalAggregateXml({
      policyPublished: `<policy_published><domain>example.com</domain><p${attribute}>none</p><fo${attribute}>1</fo></policy_published>`,
      reason:
        '<reason><type>other</type><comment lang="en">x</comment></reason>',
    })
      .replace('<feedback>', `<feedback><version${attribute}>1.0</version>`)
      .replace('<disposition>', `<disposition${attribute}>`)
      .replace(
        '<header_from>example.com</header_from>',
        `<header_from>example.com</header_from><envelope_to${attribute}>example.org</envelope_to>`,
      );

  it('test_attributes_on_scalar_elements_are_dropped', async () => {
    const report = await parseAggregateReportXml(poisonedXml(), OFFLINE);
    const [record] = report.records;
    expect(report.xmlSchema).toBe('1.0');
    expect(report.policyPublished.p).toBe('none');
    expect(report.policyPublished.fo).toBe('1');
    expect(record?.policyEvaluated.disposition).toBe('none');
    expect(record?.identifiers.envelopeTo).toBe('example.org');
    expect(record?.policyEvaluated.policyOverrideReasons).toEqual([
      { type: 'other', comment: 'x' },
    ]);
  });

  it('test_element_with_many_attributes_parses_to_its_text', async () => {
    const attributes = Array.from(
      { length: 500 },
      (_, index) => ` a${index}="v"`,
    ).join('');
    const report = await parseAggregateReportXml(
      poisonedXml(attributes),
      OFFLINE,
    );
    expect(report.policyPublished.p).toBe('none');
    expect(report.xmlSchema).toBe('1.0');
  });

  it('test_rfc_9990_is_still_detected_through_a_field_with_an_attribute', async () => {
    const xml = minimalAggregateXml({
      policyPublished: `<policy_published><domain>example.com</domain><p>none</p><np${ATTRIBUTE}>reject</np></policy_published>`,
    }).replace(
      '<auth_results>',
      '<auth_results><dkim><domain>example.com</domain><result>pass</result></dkim>',
    );
    const { result, messages } = await withWarnings(() =>
      parseAggregateReportXml(xml, OFFLINE),
    );
    expect(result.xmlNamespace).toBeNull();
    expect(result.policyPublished.np).toBe('reject');
    expect(messages.some(line => line.includes('REQUIRED by RFC 9990'))).toBe(
      true,
    );
  });
});

const SCALAR_FIELD_VALUES: Readonly<Record<string, string>> = {
  version: '1.0',
  org_name: 'reporter.example',
  email: 'dmarc@reporter.example',
  extra_contact_info: 'https://reporter.example/dmarc',
  report_id: 'scalar-test',
  generator: 'reporter/1.0',
  domain: 'example.com',
  adkim: 'r',
  aspf: 's',
  p: 'none',
  sp: 'quarantine',
  pct: '100',
  fo: '1',
  np: 'reject',
  testing: 'n',
  discovery_method: 'psl',
  source_ip: '192.0.2.1',
  count: '3',
  disposition: 'none',
  dkim: 'pass',
  spf: 'fail',
  header_from: 'example.com',
  envelope_from: 'bounce.example.com',
  envelope_to: 'example.org',
  dkim_domain: 'example.com',
  selector: 's1',
  dkim_result: 'pass',
  dkim_human_result: 'good signature',
  spf_domain: 'bounce.example.com',
  scope: 'mfrom',
  spf_result: 'fail',
  spf_human_result: 'not listed',
};

const SCALAR_FIELD_TEMPLATE =
  '<feedback><version>{version}</version><report_metadata>' +
  '<org_name>{org_name}</org_name><email>{email}</email>' +
  '<extra_contact_info>{extra_contact_info}</extra_contact_info>' +
  '<report_id>{report_id}</report_id><generator>{generator}</generator>' +
  '<date_range><begin>1704067200</begin><end>1704153599</end></date_range>' +
  '</report_metadata><policy_published><domain>{domain}</domain>' +
  '<adkim>{adkim}</adkim><aspf>{aspf}</aspf><p>{p}</p><sp>{sp}</sp>' +
  '<pct>{pct}</pct><fo>{fo}</fo><np>{np}</np><testing>{testing}</testing>' +
  '<discovery_method>{discovery_method}</discovery_method></policy_published>' +
  '<record><row><source_ip>{source_ip}</source_ip><count>{count}</count>' +
  '<policy_evaluated><disposition>{disposition}</disposition>' +
  '<dkim>{dkim}</dkim><spf>{spf}</spf>' +
  '<reason><type>other</type><comment>c</comment></reason>' +
  '</policy_evaluated></row><identifiers><header_from>{header_from}</header_from>' +
  '<envelope_from>{envelope_from}</envelope_from>' +
  '<envelope_to>{envelope_to}</envelope_to></identifiers><auth_results>' +
  '<dkim><domain>{dkim_domain}</domain><selector>{selector}</selector>' +
  '<result>{dkim_result}</result><human_result>{dkim_human_result}</human_result>' +
  '</dkim><spf><domain>{spf_domain}</domain><scope>{scope}</scope>' +
  '<result>{spf_result}</result><human_result>{spf_human_result}</human_result>' +
  '</spf></auth_results></record></feedback>';

const PLACEHOLDER = /\{(?<name>[a-z_]+)\}/gu;

function scalarFieldXml(variants: Record<string, string> = {}): string {
  const values = { ...SCALAR_FIELD_VALUES, ...variants };
  return SCALAR_FIELD_TEMPLATE.replaceAll(
    PLACEHOLDER,
    (_match, name: string) => values[name] ?? '',
  );
}

describe('TestAggregateReportScalarFields', () => {
  type Snake = {
    xml_schema: unknown;
    report_metadata: Record<string, unknown>;
    policy_published: Record<string, unknown>;
    records: {
      source: Record<string, unknown>;
      count: unknown;
      policy_evaluated: Record<string, unknown>;
      identifiers: Record<string, unknown>;
      auth_results: Record<string, Record<string, unknown>[]>;
    }[];
  };
  const record = (report: Snake) => report.records[0];
  const authResult = (report: Snake, kind: string) =>
    record(report)?.auth_results[kind]?.[0] ?? {};
  const GETTERS: Record<string, (report: Snake) => unknown> = {
    version: report => report.xml_schema,
    org_name: report => report.report_metadata.org_name,
    email: report => report.report_metadata.org_email,
    extra_contact_info: report => report.report_metadata.org_extra_contact_info,
    report_id: report => report.report_metadata.report_id,
    generator: report => report.report_metadata.generator,
    ...Object.fromEntries(
      [
        'domain',
        'adkim',
        'aspf',
        'p',
        'sp',
        'pct',
        'fo',
        'np',
        'testing',
        'discovery_method',
      ].map(name => [
        name,
        (report: Snake): unknown => report.policy_published[name],
      ]),
    ),
    source_ip: report => record(report)?.source.ip_address,
    count: report => record(report)?.count,
    disposition: report => record(report)?.policy_evaluated.disposition,
    dkim: report => record(report)?.policy_evaluated.dkim,
    spf: report => record(report)?.policy_evaluated.spf,
    header_from: report => record(report)?.identifiers.header_from,
    envelope_from: report => record(report)?.identifiers.envelope_from,
    envelope_to: report => record(report)?.identifiers.envelope_to,
    dkim_domain: report => authResult(report, 'dkim').domain ?? null,
    selector: report => authResult(report, 'dkim').selector ?? null,
    dkim_result: report => authResult(report, 'dkim').result ?? null,
    dkim_human_result: report =>
      authResult(report, 'dkim').human_result ?? null,
    spf_domain: report => authResult(report, 'spf').domain ?? null,
    scope: report => authResult(report, 'spf').scope ?? null,
    spf_result: report => authResult(report, 'spf').result ?? null,
    spf_human_result: report => authResult(report, 'spf').human_result ?? null,
  };
  const parse = async (variants: Record<string, string> = {}) =>
    toSnakeCaseKeys(
      await parseAggregateReportXml(scalarFieldXml(variants), OFFLINE),
    ) as Snake;

  it('test_every_scalar_field_has_a_getter', () => {
    expect(Object.keys(GETTERS).sort()).toEqual(
      Object.keys(SCALAR_FIELD_VALUES).sort(),
    );
  });

  it('test_mixed_content_keeps_the_text', async () => {
    const plain = await parse();
    for (const [name, getter] of Object.entries(GETTERS)) {
      const value = SCALAR_FIELD_VALUES[name] ?? '';
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      const report = await parse({ [name]: `${value}<x/>` });
      expect(getter(report), name).toEqual(getter(plain));
    }
  });

  it('test_child_element_gives_a_string_none_or_a_rejection', async () => {
    for (const [name, getter] of Object.entries(GETTERS)) {
      let report: Snake;
      try {
        // oxlint-disable-next-line no-await-in-loop -- one after the other
        report = await parse({ [name]: '<x>1</x>' });
      } catch (error) {
        expect(error, name).toBeInstanceOf(InvalidAggregateReport);
        continue;
      }
      const value = getter(report);
      expect(value === null || typeof value === 'string', name).toBe(true);
    }
  });

  it('test_repeated_policy_published_is_coerced_too', async () => {
    const report = await parse({
      p: '<x>1</x>',
      discovery_method:
        'psl</discovery_method></policy_published><policy_published>' +
        '<domain>example.com</domain><p>none</p><discovery_method>psl',
    });
    expect(report.policy_published.p).toBeNull();
    expect(report.policy_published.discovery_method).toBe('psl');
  });

  it('test_error_with_a_child_element_keeps_its_text', async () => {
    const xml = scalarFieldXml().replace(
      '<generator>',
      '<error>disk full<x/></error><error><x>1</x></error><generator>',
    );
    const report = await parseAggregateReportXml(xml, OFFLINE);
    expect(report.reportMetadata.errors).toEqual(['disk full']);
  });

  it('test_repeated_scalar_element_gives_none', async () => {
    const report = await parse({ fo: '1</fo><fo>0' });
    expect(report.policy_published.fo).toBeNull();
  });

  it('test_count_with_child_elements_takes_the_non_numeric_count_path', async () => {
    const error = await rejection(() => parse({ count: '<x>1</x>' }));
    expect(error).toBeInstanceOf(InvalidAggregateReport);
    expect(error.message).toContain('invalid literal for int()');
  });
});

describe('TestPolicyOverrideReasonTypeNormalization', () => {
  const reportXml = (
    reason: string,
  ): string => `<?xml version="1.0" encoding="UTF-8"?>
<feedback>
  <report_metadata><org_name>reporter.example</org_name>
    <email>dmarc@reporter.example</email><report_id>reason-test</report_id>
    <date_range><begin>1704067200</begin><end>1704153599</end></date_range>
  </report_metadata>
  <policy_published><domain>example.com</domain><adkim>r</adkim><aspf>r</aspf>
    <p>none</p><sp>none</sp><pct>100</pct></policy_published>
  <record><row><source_ip>192.0.2.1</source_ip><count>1</count>
    <policy_evaluated><disposition>none</disposition><dkim>fail</dkim>
      <spf>fail</spf>${reason}</policy_evaluated></row>
    <identifiers><header_from>example.com</header_from></identifiers>
    <auth_results><spf><domain>example.com</domain><result>fail</result></spf>
    </auth_results></record>
</feedback>
`;
  const csvRow = async (reason: string) => {
    const report = await parseAggregateReportXml(reportXml(reason), OFFLINE);
    const rows = [...readCsvDicts(parsedAggregateReportsToCsv(report))];
    expect(rows).toHaveLength(1);
    const override = report.records[0]?.policyEvaluated
      .policyOverrideReasons[0] ?? { type: 'missing', comment: 'missing' };
    return { override, row: rows[0] ?? new Map() };
  };

  it('testReasonWithoutTypeWritesNone', async () => {
    const { override, row } = await csvRow(
      '<reason><comment>x</comment></reason>',
    );
    expect(override.type).toBeNull();
    expect(row.get('policy_override_reasons')).toBe('none');
    expect(row.get('policy_override_comments')).toBe('x');
  });

  it('testTypeWithChildElementsWritesNone', async () => {
    const { override, row } = await csvRow(
      '<reason><type><x>local_policy</x></type><comment>x</comment></reason>',
    );
    expect(override.type).toBeNull();
    expect(row.get('policy_override_reasons')).toBe('none');
  });

  it('testTypeWithTextBesideChildElementsWritesTheText', async () => {
    const { override, row } = await csvRow(
      '<reason><type>forwarded<x/></type><comment>x</comment></reason>',
    );
    expect(override.type).toBe('forwarded');
    expect(row.get('policy_override_reasons')).toBe('forwarded');
  });

  it('testTypeWithLangAttributeWritesItsText', async () => {
    const { override, row } = await csvRow(
      '<reason><type lang="en">local_policy</type><comment>x</comment></reason>',
    );
    expect(override.type).toBe('local_policy');
    expect(row.get('policy_override_reasons')).toBe('local_policy');
  });

  it('testRepeatedTypeAndCommentAreNull', async () => {
    const { override, row } = await csvRow(
      '<reason><type>local_policy</type><type>other</type><comment>a</comment><comment>b</comment></reason>',
    );
    expect(override.type).toBeNull();
    expect(override.comment).toBeNull();
    expect(row.get('policy_override_reasons')).toBe('none');
    expect(row.get('policy_override_comments')).toBe('none');
  });

  it('testPlainTypeIsUnchanged', async () => {
    const { override, row } = await csvRow(
      '<reason><type>mailing_list</type><comment>list</comment></reason>',
    );
    expect(override).toEqual({ type: 'mailing_list', comment: 'list' });
    expect(row.get('policy_override_reasons')).toBe('mailing_list');
  });
});

describe('Test', () => {
  it('testAggregateRecordProjectsSchemaFields', async () => {
    const xml = readFileSync(SAMPLE, 'utf-8')
      .replace(
        '<identifiers>',
        '<identifiers><foo><x>1</x></foo><envelope_from>bounce.example.com</envelope_from><envelope_to>example.net</envelope_to>',
      )
      .replace(
        '</policy_evaluated>',
        '<reason><type>other</type><comment>test</comment><foo><x>1</x></foo></reason></policy_evaluated>',
      );
    const report = await parseAggregateReportXml(xml, OFFLINE);
    const snake = toSnakeCaseKeys(report.records[0]) as Record<
      string,
      Record<string, unknown>
    >;
    expect(snake.identifiers).toEqual({
      header_from: 'example.com',
      envelope_from: 'bounce.example.com',
      envelope_to: 'example.net',
    });
    expect(snake.policy_evaluated?.policy_override_reasons).toEqual([
      { type: 'other', comment: 'test' },
    ]);
  });

  it('removes the IPv6 zone ID from source_ip with a warning', async () => {
    const xml = minimalAggregateXml().replace(
      '<source_ip>192.0.2.1</source_ip>',
      '<source_ip>fe80::1%eth\n0</source_ip>',
    );
    const { result, messages } = await withWarnings(() =>
      parseAggregateReportXml(xml, OFFLINE),
    );
    expect(result.records[0]?.source.ipAddress).toBe('fe80::1');
    expect(messages).toEqual([
      'Removed the IPv6 zone ID from source_ip: fe80::1%eth\\n0',
    ]);
  });
});
