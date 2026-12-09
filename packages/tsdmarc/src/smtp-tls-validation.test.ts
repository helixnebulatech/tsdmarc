// Ports of parsedmarc 11.3.0's tests/test_init.py classes for SMTP TLS
// report validation: TestSmtpTlsReportTypeValidation, TestSmtpTlsMxHostKey,
// the SMTP TLS parts of TestValuesTypedOutputsReject, TestReportDateInTheFuture
// and TestAggregateReportXMLLimits (size cap).

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { MAX_MESSAGE_COUNT } from './constants';
import { InvalidSMTPTLSReport } from './errors';
import { MAX_DECOMPRESSED_REPORT_SIZE } from './extract';
import { captureLogs, logger, WARNING } from './log';
import { parseReportFile } from './report-file';
import { parsedSmtpTlsReportsToCsv, parseSmtpTlsReportJson } from './smtp-tls';
import { cpuMsSince, cpuStart } from './test/cpu-time';
import { samplePath } from './test/fixtures';
import type { SMTPTLSReport } from './types';
import { readCsvDicts } from './utils/csv-reader';
import { isIpAddressWithoutScope } from './utils/py-ipaddress';

type Json = Record<string, unknown>;

/** A minimal valid RFC 8460 §4.4 report (`_smtp_tls_report_dict`). */
function smtpTlsReportDict(): Json {
  return {
    'organization-name': 'Reporter Example',
    'date-range': {
      'start-datetime': '2024-01-01T00:00:00Z',
      'end-datetime': '2024-01-01T23:59:59Z',
    },
    'contact-info': 'tls@reporter.example',
    'report-id': 'report-1',
    policies: [
      {
        policy: {
          'policy-type': 'sts',
          'policy-string': ['version: STSv1', 'mode: enforce'],
          'policy-domain': 'example.com',
        },
        summary: {
          'total-successful-session-count': 10,
          'total-failure-session-count': 1,
        },
        'failure-details': [
          {
            'result-type': 'certificate-expired',
            'sending-mta-ip': '192.0.2.1',
            'receiving-mx-hostname': 'mx.example.com',
            'failed-session-count': 1,
          },
        ],
      },
    ],
  };
}

const firstPolicy = (report: Json): Json =>
  (report.policies as Json[])[0] as Json;

/** The object of `report` that holds `field` (`_smtp_tls_field_container`). */
function fieldContainer(report: Json, field: string): Json {
  const policy = firstPolicy(report);
  if (
    ['policy-domain', 'policy-type', 'policy-string', 'mx-host'].includes(field)
  ) {
    return policy.policy as Json;
  }
  if (field.startsWith('total-')) {
    return policy.summary as Json;
  }
  if (['organization-name', 'report-id', 'contact-info'].includes(field)) {
    return report;
  }
  return (policy['failure-details'] as Json[])[0] as Json;
}

const parse = (report: Json): SMTPTLSReport =>
  parseSmtpTlsReportJson(JSON.stringify(report));

function expectRejected(report: Json, label: string): void {
  expect(() => parse(report), label).toThrow(InvalidSMTPTLSReport);
}

describe('TestSmtpTlsReportTypeValidation', () => {
  it('testValidReportStillParses', () => {
    const parsed = parse(smtpTlsReportDict());
    expect(parsed.beginDate).toBe('2024-01-01T00:00:00Z');
    const [policy] = parsed.policies;
    expect(policy?.policyStrings).toEqual(['version: STSv1', 'mode: enforce']);
    expect(policy?.failureDetails?.[0]?.failedSessionCount).toBe(1);
  });

  it('testPolicyStringOfIntegersIsRejectedBeforeTheCsvWriter', () => {
    const report = smtpTlsReportDict();
    (firstPolicy(report).policy as Json)['policy-string'] = [1];
    expect(() => parse(report)).toThrow('policy-string');
  });

  it('testPolicyStringMustBeAListOfStrings', () => {
    for (const value of [
      'version: STSv1',
      { version: 'STSv1' },
      [['nested']],
    ]) {
      const report = smtpTlsReportDict();
      (firstPolicy(report).policy as Json)['policy-string'] = value;
      expectRejected(report, JSON.stringify(value));
    }
  });

  it('testNullPolicyStringIsTreatedAsAbsent', () => {
    const report = smtpTlsReportDict();
    (firstPolicy(report).policy as Json)['policy-string'] = null;
    expect(parse(report).policies[0]).not.toHaveProperty('policyStrings');
  });

  it('testMxHostPatternListOfIntegersIsRejected', () => {
    const report = smtpTlsReportDict();
    (firstPolicy(report).policy as Json)['mx-host-pattern'] = [1];
    expectRejected(report, 'mx-host-pattern=[1]');
  });

  it('testStringFieldsMustBeStrings', () => {
    for (const field of [
      'organization-name',
      'report-id',
      'policy-domain',
      'policy-type',
      'result-type',
      'receiving-mx-hostname',
      'additional-information',
    ]) {
      for (const value of [5, ['sts'], { '#text': 'sts' }]) {
        const report = smtpTlsReportDict();
        fieldContainer(report, field)[field] = value;
        expectRejected(report, `${field}=${JSON.stringify(value)}`);
      }
    }
  });

  it('testContactInfoIsAStringOrAListOfStrings', () => {
    for (const value of [
      'tls@reporter.example',
      ['a@reporter.example', 'b@x.example'],
    ]) {
      const report = smtpTlsReportDict();
      report['contact-info'] = value;
      expect(parse(report).contactInfo).toEqual(value);
    }
    for (const value of [5, [1], { email: 'a@reporter.example' }]) {
      const report = smtpTlsReportDict();
      report['contact-info'] = value;
      expectRejected(report, JSON.stringify(value));
    }
  });

  it('testDatesMustBeParseableStrings', () => {
    for (const field of ['start-datetime', 'end-datetime']) {
      for (const value of [
        5,
        null,
        ['2024-01-01T00:00:00Z'],
        'not a date',
        '',
      ]) {
        const report = smtpTlsReportDict();
        (report['date-range'] as Json)[field] = value;
        expectRejected(report, `${field}=${JSON.stringify(value)}`);
      }
    }
  });

  it('testStartDatetimeIntegerIsRejected', () => {
    const report = smtpTlsReportDict();
    (report['date-range'] as Json)['start-datetime'] = 5;
    expect(() => parse(report)).toThrow('start-datetime');
  });

  it('testUnparseableDateIsSanitizedInTheErrorMessage', () => {
    const report = smtpTlsReportDict();
    (report['date-range'] as Json)['start-datetime'] = 'bad\r\nforged log line';
    expect(() => parse(report)).toThrow(
      new InvalidSMTPTLSReport(
        'start-datetime is not a valid date-time: bad\\r\\nforged log line',
      ),
    );
  });

  it('testOverlongDateIsRejectedQuickly', () => {
    const report = smtpTlsReportDict();
    (report['date-range'] as Json)['start-datetime'] = '1'.repeat(1_000_000);
    const start = cpuStart();
    expect(() => parse(report)).toThrow('longer than');
    expect(cpuMsSince(start)).toBeLessThan(2000);
  });

  it('measures the date length in code points', () => {
    const report = smtpTlsReportDict();
    // 64 astral characters: 128 UTF-16 code units, 64 code points.
    (report['date-range'] as Json)['start-datetime'] = '\u{1F600}'.repeat(64);
    expect(() => parse(report)).toThrow('is not a valid date-time');
  });

  it('testOtherDateFormatsStillParse', () => {
    for (const value of ['2024-01-01', '2024-01-01T00:00:00.123456789+00:00']) {
      const report = smtpTlsReportDict();
      (report['date-range'] as Json)['start-datetime'] = value;
      expect(parse(report).beginDate).toBe(value);
    }
  });

  it('testCountersAreIntegersOrNull', () => {
    for (const field of [
      'total-successful-session-count',
      'total-failure-session-count',
      'failed-session-count',
    ]) {
      const report = smtpTlsReportDict();
      fieldContainer(report, field)[field] = null;
      expect(parse(report).reportId).toBe('report-1');
      for (const value of ['5', 1.5, true, [1], { count: 1 }]) {
        const bad = smtpTlsReportDict();
        fieldContainer(bad, field)[field] = value;
        expectRejected(bad, `${field}=${JSON.stringify(value)}`);
      }
    }
  });

  it('testFailureDetailsMustBeAListOfObjects', () => {
    for (const value of [
      'certificate-expired',
      { 'result-type': 'x' },
      [1],
      ['x'],
    ]) {
      const report = smtpTlsReportDict();
      firstPolicy(report)['failure-details'] = value;
      expect(() => parse(report), JSON.stringify(value)).toThrow(
        new InvalidSMTPTLSReport('failure-details must be a list of objects'),
      );
    }
  });

  it('test_lone_surrogate_is_rejected', () => {
    const cases: [string, unknown][] = [
      ['organization-name', 'Comp\uD800any'],
      ['policy-string', ['version: STSv1', 'mode: \uD800']],
      ['contact-info', ['tls@example.com', '\uDFFF']],
      ['contact-info', 'tls\uD800@example.com'],
      ['mx-host', '\uD800.example.com'],
      ['mx-host', ['mx.example.com', '\uD800.example.com']],
    ];
    for (const [field, value] of cases) {
      const report = smtpTlsReportDict();
      fieldContainer(report, field)[field] = value;
      // JSON.stringify writes a lone surrogate as a \u escape, as Python does.
      expect(() => parse(report), field).toThrow(
        `${field} is not valid UTF-8 text`,
      );
    }
  });
});

describe('TestSmtpTlsMxHostKey', () => {
  const parsePolicy = (policyKeys: Json) => {
    const report = smtpTlsReportDict();
    Object.assign(firstPolicy(report).policy as Json, policyKeys);
    return parse(report).policies[0];
  };

  it('testMxHostList', () => {
    expect(
      parsePolicy({ 'mx-host': ['*.mail.example.com', 'mx.example.com'] })
        ?.mxHostPatterns,
    ).toEqual(['*.mail.example.com', 'mx.example.com']);
  });

  it('testMxHostStringBecomesAOneElementList', () => {
    expect(
      parsePolicy({ 'mx-host': '*.mail.company-y.example' })?.mxHostPatterns,
    ).toEqual(['*.mail.company-y.example']);
  });

  it('testMxHostPatternIsAFallback', () => {
    expect(
      parsePolicy({ 'mx-host-pattern': ['*.legacy.example'] })?.mxHostPatterns,
    ).toEqual(['*.legacy.example']);
    expect(
      parsePolicy({ 'mx-host-pattern': '*.legacy.example' })?.mxHostPatterns,
    ).toEqual(['*.legacy.example']);
  });

  it('testMxHostWinsOverMxHostPattern', () => {
    expect(
      parsePolicy({
        'mx-host': ['*.rfc.example'],
        'mx-host-pattern': ['*.legacy.example'],
      })?.mxHostPatterns,
    ).toEqual(['*.rfc.example']);
  });

  it('testEmptyMxHostFallsBackThenOmits', () => {
    for (const value of [null, '', []]) {
      expect(
        parsePolicy({
          'mx-host': value,
          'mx-host-pattern': ['*.legacy.example'],
        })?.mxHostPatterns,
      ).toEqual(['*.legacy.example']);
      expect(parsePolicy({ 'mx-host': value })).not.toHaveProperty(
        'mxHostPatterns',
      );
    }
  });

  it('testWrongTypedMxHostIsRejected', () => {
    for (const key of ['mx-host', 'mx-host-pattern']) {
      for (const value of [5, [1], { pattern: '*.example.com' }]) {
        const report = smtpTlsReportDict();
        (firstPolicy(report).policy as Json)[key] = value;
        expectRejected(report, `${key}=${JSON.stringify(value)}`);
      }
    }
  });

  it('testRfc8460AppendixBSampleKeepsItsMxHost', async () => {
    const parsed = await parseReportFile(samplePath('smtp_tls/rfc8460.json'), {
      offline: true,
    });
    expect(parsed.reportType).toBe('smtp_tls');
    const report = parsed.report as SMTPTLSReport;
    expect(report.policies[0]?.mxHostPatterns).toEqual([
      '*.mail.company-y.example',
    ]);
    const rows = [...readCsvDicts(parsedSmtpTlsReportsToCsv(report))];
    expect(rows.length).toBeGreaterThan(0);
    expect(new Set(rows.map(row => row.get('mx_host_patterns')))).toEqual(
      new Set(['*.mail.company-y.example']),
    );
  });
});

/** `_smtp_tls_report_json(summary, failure_details)`. */
function smtpTlsReportJson(
  options: { summary?: Json; failureDetails?: Json[] } = {},
): string {
  return JSON.stringify({
    'organization-name': 'Org',
    'date-range': {
      'start-datetime': '2024-01-01T00:00:00Z',
      'end-datetime': '2024-01-02T00:00:00Z',
    },
    'contact-info': 'a@b.example',
    'report-id': 'r1',
    policies: [
      {
        policy: { 'policy-type': 'sts', 'policy-domain': 'example.com' },
        summary: options.summary ?? {
          'total-successful-session-count': 10,
          'total-failure-session-count': 1,
        },
        'failure-details': options.failureDetails ?? [],
      },
    ],
  });
}

describe('TestValuesTypedOutputsReject (SMTP TLS)', () => {
  it('test_smtp_tls_session_count_outside_32_bit_range_is_rejected', () => {
    const cases: [string, string][] = [
      [
        'total-successful-session-count',
        smtpTlsReportJson({
          summary: {
            'total-successful-session-count': MAX_MESSAGE_COUNT + 1,
            'total-failure-session-count': 0,
          },
        }),
      ],
      [
        'total-failure-session-count',
        smtpTlsReportJson({
          summary: {
            'total-successful-session-count': 0,
            'total-failure-session-count': -1,
          },
        }),
      ],
      [
        'failed-session-count',
        smtpTlsReportJson({
          failureDetails: [
            {
              'result-type': 'certificate-expired',
              'failed-session-count': 3_000_000_000,
            },
          ],
        }),
      ],
    ];
    for (const [field, report] of cases) {
      expect(() => parseSmtpTlsReportJson(report), field).toThrow(
        `${field} must be between 0 and ${MAX_MESSAGE_COUNT}`,
      );
    }
  });

  it('test_smtp_tls_session_count_at_the_bound_is_kept', () => {
    const parsed = parseSmtpTlsReportJson(
      smtpTlsReportJson({
        summary: {
          'total-successful-session-count': MAX_MESSAGE_COUNT,
          'total-failure-session-count': 0,
        },
      }),
    );
    expect(parsed.policies[0]?.successfulSessionCount).toBe(MAX_MESSAGE_COUNT);
  });

  it('test_smtp_tls_ip_that_is_not_an_ip_address_is_dropped', () => {
    const capture = captureLogs(logger, WARNING);
    let parsed: SMTPTLSReport;
    try {
      parsed = parseSmtpTlsReportJson(
        smtpTlsReportJson({
          failureDetails: [
            {
              'result-type': 'certificate-expired',
              'failed-session-count': 1,
              'sending-mta-ip': 'not-an-ip\r\nFAKE',
              'receiving-ip': '2001:db8::1',
            },
            {
              'result-type': 'certificate-expired',
              'failed-session-count': 1,
              'sending-mta-ip': '203.0.113.5',
              'receiving-ip': 'fe80::1%eth0',
            },
          ],
        }),
      );
    } finally {
      capture.restore();
    }
    const [first, second] = parsed.policies[0]?.failureDetails ?? [];
    expect(first).not.toHaveProperty('sendingMtaIp');
    expect(first?.receivingIp).toBe('2001:db8::1');
    expect(second?.sendingMtaIp).toBe('203.0.113.5');
    expect(second).not.toHaveProperty('receivingIp');
    const messages = capture.records.map(record => record.message);
    expect(messages).toEqual([
      'Ignoring sending-mta-ip that is not an IP address: not-an-ip\\r\\nFAKE',
      'Ignoring receiving-ip that is not an IP address: fe80::1%eth0',
    ]);
  });
});

describe('isIpAddressWithoutScope (Python ipaddress.ip_address)', () => {
  // Expected values from CPython 3.14's ipaddress.ip_address().
  it.each([
    ['1.2.3.4', true],
    ['01.2.3.4', false],
    ['1.2.3', false],
    ['256.1.1.1', false],
    ['١.2.3.4', false],
    [' 1.2.3.4', false],
    ['1.2.3.4 ', false],
    ['::ffff:1.2.3.4', true],
    ['::ffff:01.2.3.4', false],
    ['1::', true],
    ['::', true],
    [':::', false],
    ['1:2:3:4:5:6:7:8', true],
    ['1:2:3:4:5:6:7:8:9', false],
    ['1:2:3:4:5:6:7::8', false],
    ['1::2::3', false],
    ['12345::', false],
    ['::1/64', false],
    ['fe80::1%eth0', false],
    ['2001:db8::1%', false],
    ['', false],
  ])('%j → %s', (value, expected) => {
    expect(isIpAddressWithoutScope(value)).toBe(expected);
  });
});

describe('TestReportDateInTheFuture (SMTP TLS)', () => {
  const tls = (start: string, end: string): string => {
    const report = JSON.parse(
      readFileSync(samplePath('smtp_tls/rfc8460.json'), 'utf-8'),
    ) as Json;
    report['date-range'] = { 'start-datetime': start, 'end-datetime': end };
    return JSON.stringify(report);
  };

  it('testSmtpTlsInTheFutureIsRejected', () => {
    expect(() =>
      parseSmtpTlsReportJson(
        tls('2100-01-01T00:00:00Z', '2100-01-01T23:59:59Z'),
      ),
    ).toThrow(
      new InvalidSMTPTLSReport(
        'start-datetime 2100-01-01T00:00:00+00:00 is more than 2 days in the future',
      ),
    );
  });

  it('testSmtpTlsTomorrowIsAccepted', () => {
    const tomorrow = new Date(Math.floor(Date.now() / 1000 + 86_400) * 1000)
      .toISOString()
      .replace('.000Z', '+00:00');
    expect(parseSmtpTlsReportJson(tls(tomorrow, tomorrow)).beginDate).toBe(
      tomorrow,
    );
  });

  it('testSmtpTlsSampleStillParses', () => {
    const report = parseSmtpTlsReportJson(
      readFileSync(samplePath('smtp_tls/rfc8460.json'), 'utf-8'),
    );
    expect(report.beginDate).toBe('2016-04-01T00:00:00Z');
  });

  it('testSmtpTlsEndDatetimeInTheFutureIsAccepted', () => {
    const report = parseSmtpTlsReportJson(
      tls('2016-04-01T00:00:00Z', '2100-01-01T00:00:00Z'),
    );
    expect(report.endDate).toBe('2100-01-01T00:00:00Z');
  });
});

describe('TestAggregateReportXMLLimits (SMTP TLS size cap)', () => {
  it('test_smtp_tls_report_over_the_size_cap_is_rejected_before_parsing', () => {
    const cap = MAX_DECOMPRESSED_REPORT_SIZE;
    const text = `[${'[],'.repeat(Math.floor(cap / 3) + 1)}[]]`;
    const content = new TextEncoder().encode(text);
    const start = cpuStart();
    expect(() => parseSmtpTlsReportJson(content)).toThrow(
      new InvalidSMTPTLSReport('the report is larger than 32 MiB'),
    );
    expect(cpuMsSince(start)).toBeLessThan(100);
    expect(() => parseSmtpTlsReportJson(text)).toThrow(
      new InvalidSMTPTLSReport('the report is larger than 32 MiB of UTF-8'),
    );
    expect(
      parseSmtpTlsReportJson(readFileSync(samplePath('smtp_tls/rfc8460.json')))
        .policies.length,
    ).toBeGreaterThan(0);
  });
});
