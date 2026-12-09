// Port of the aggregate parts of parsedmarc 11.3.0's
// tests/test_init.py::TestValuesTypedOutputsReject: record counts outside
// 0..2147483647 are rejected, before the source IP is looked up. DNS is faked
// at node:dns/promises (the network boundary), and the queried names are
// recorded.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { parseAggregateReportXml } from './aggregate';
import { createParserConfig } from './config';
import { MAX_MESSAGE_COUNT } from './constants';
import { InvalidAggregateReport } from './errors';
import { captureLogs, logger, WARNING } from './log';

const dnsMock = vi.hoisted(() => ({ queried: [] as string[] }));

vi.mock('node:dns/promises', () => {
  class Resolver {
    setServers(): void {
      // servers are irrelevant to the fake
    }
    cancel(): void {
      // nothing in flight
    }
    async resolve(name: string): Promise<unknown> {
      dnsMock.queried.push(name);
      throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
    }
    async reverse(address: string): Promise<unknown> {
      dnsMock.queried.push(address);
      throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
    }
  }
  return { Resolver };
});

/** `_aggregate_xml_with_counts()`: one record per count. */
function aggregateXmlWithCounts(counts: string[]): string {
  const records = counts
    .map(
      (count, index) =>
        `<record><row><source_ip>192.0.2.${index + 1}</source_ip><count>${count}</count>` +
        '<policy_evaluated><disposition>none</disposition><dkim>pass</dkim>' +
        '<spf>pass</spf></policy_evaluated></row><identifiers>' +
        '<header_from>example.com</header_from></identifiers><auth_results>' +
        '<spf><domain>example.com</domain><result>pass</result></spf>' +
        '</auth_results></record>',
    )
    .join('');
  return (
    '<?xml version="1.0"?><feedback><report_metadata><org_name>T' +
    '</org_name><email>t@example.net</email><report_id>counts' +
    '</report_id><date_range><begin>1704067200</begin><end>1704153599' +
    '</end></date_range></report_metadata><policy_published><domain>' +
    `example.com</domain><p>none</p></policy_published>${records}` +
    '</feedback>'
  );
}

const OPTIONS = { alwaysUseLocalFiles: true, offline: true } as const;

afterEach(() => {
  dnsMock.queried.length = 0;
});

describe('TestValuesTypedOutputsReject (aggregate)', () => {
  it('test_record_count_outside_32_bit_range_is_skipped', async () => {
    for (const bad of ['3000000000', String(MAX_MESSAGE_COUNT + 1), '-1']) {
      const capture = captureLogs(logger, WARNING);
      let counts: unknown[];
      try {
        // oxlint-disable-next-line no-await-in-loop -- one after the other
        const report = await parseAggregateReportXml(
          aggregateXmlWithCounts(['5', bad, '7']),
          OPTIONS,
        );
        counts = report.records.map(record => record.count);
      } finally {
        capture.restore();
      }
      expect(counts, bad).toEqual([5, 7]);
      const warnings = capture.records
        .map(record => record.message)
        .filter(message => message.includes('Could not parse record'));
      expect(warnings).toEqual([
        `Could not parse record: count ${bad} is outside 0..2147483647`,
      ]);
    }
  });

  it('test_record_counts_at_the_bounds_are_kept', async () => {
    const report = await parseAggregateReportXml(
      aggregateXmlWithCounts(['0', String(MAX_MESSAGE_COUNT)]),
      OPTIONS,
    );
    expect(report.records.map(record => record.count)).toEqual([
      0,
      MAX_MESSAGE_COUNT,
    ]);
  });

  it('test_single_record_with_bad_count_invalidates_the_report', async () => {
    await expect(
      parseAggregateReportXml(aggregateXmlWithCounts(['3000000000']), OPTIONS),
    ).rejects.toThrow(InvalidAggregateReport);
  });

  it('test_record_with_bad_count_is_dropped_before_its_dns_lookup', async () => {
    const report = await parseAggregateReportXml(
      aggregateXmlWithCounts(['5', '3000000000', '7']),
      {
        config: createParserConfig({
          alwaysUseLocalFiles: true,
          nameservers: ['192.0.2.254'],
        }),
      },
    );
    expect(report.records.map(record => record.count)).toEqual([5, 7]);
    const queried = dnsMock.queried.join('\n');
    expect(queried).toContain('1.2.0.192.in-addr.arpa');
    expect(queried).toContain('3.2.0.192.in-addr.arpa');
    expect(queried).not.toContain('2.2.0.192.in-addr.arpa');
  });
});
