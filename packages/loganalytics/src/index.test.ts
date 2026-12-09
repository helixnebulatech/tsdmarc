// Port of tests/test_loganalytics.py. ClientSecretCredential and
// LogsIngestionClient are the SDK boundary; the SDK's error types are real.

import { Buffer } from 'node:buffer';

import { AggregateLogsUploadError } from '@azure/monitor-ingestion';
import {
  type AggregateReport,
  captureLogs,
  type FailureReport,
  pyJsonDumps,
  type SMTPTLSReport,
} from 'tsdmarc';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  LogAnalyticsClient,
  LogAnalyticsConfig,
  LogAnalyticsException,
  type LogAnalyticsResults,
  type LogAnalyticsSettings,
  type LogsUploader,
  MAX_UPLOAD_ITEM_BYTES,
} from './index';

const azure = vi.hoisted(() => {
  const credentials: unknown[][] = [];
  const clients: FakeLogsClient[] = [];
  const state: {
    uploadError: Error | null;
    upload: ((stream: string) => Promise<void>) | null;
  } = { uploadError: null, upload: null };
  class FakeCredential {
    constructor(...args: unknown[]) {
      credentials.push(args);
    }
  }
  class FakeLogsClient {
    readonly endpoint: string;
    readonly credential: unknown;
    readonly upload = vi.fn(
      (_ruleId: string, stream: string, _logs: unknown[]) =>
        state.upload?.(stream) ??
        (state.uploadError
          ? Promise.reject(state.uploadError)
          : Promise.resolve()),
    );
    readonly options: unknown;
    constructor(endpoint: string, credential: unknown, options?: unknown) {
      this.endpoint = endpoint;
      this.credential = credential;
      this.options = options;
      clients.push(this);
    }
  }
  return { clients, credentials, FakeCredential, FakeLogsClient, state };
});

type FakeLogsClient = InstanceType<typeof azure.FakeLogsClient>;

vi.mock('@azure/identity', () => ({
  ClientSecretCredential: azure.FakeCredential,
}));
vi.mock('@azure/monitor-ingestion', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  LogsIngestionClient: azure.FakeLogsClient,
}));

function validSettings(
  overrides: Partial<LogAnalyticsSettings> = {},
): LogAnalyticsSettings {
  return {
    clientId: 'cid',
    clientSecret: 'csec',
    tenantId: 'tid',
    dce: 'https://dce.example.com',
    dcrImmutableId: 'dcr-123',
    dcrAggregateStream: 'agg-stream',
    dcrFailureStream: 'fail-stream',
    dcrSmtpTlsStream: 'tls-stream',
    ...overrides,
  };
}

function results(
  overrides: Partial<Record<keyof LogAnalyticsResults, object[]>> = {},
): LogAnalyticsResults {
  return {
    aggregateReports: [],
    failureReports: [],
    smtpTlsReports: [],
    ...overrides,
  } as LogAnalyticsResults;
}

function lastLogsClient(): FakeLogsClient {
  const logsClient = azure.clients.at(-1);
  if (!logsClient) {
    throw new Error('no LogsIngestionClient created');
  }
  return logsClient;
}

async function publishWith(
  reports: LogAnalyticsResults,
  flags: { aggregate?: boolean; failure?: boolean; smtpTls?: boolean } = {},
  settings: LogAnalyticsSettings = validSettings(),
): Promise<FakeLogsClient> {
  await new LogAnalyticsClient(settings).publishResults(
    reports,
    flags.aggregate ?? true,
    flags.failure ?? true,
    flags.smtpTls ?? true,
  );
  return lastLogsClient();
}

beforeEach(() => {
  azure.clients.length = 0;
  azure.credentials.length = 0;
  azure.state.uploadError = null;
});

describe('LogAnalyticsConfig', () => {
  // A typo on any attribute would silently drop data into the wrong stream.
  it('stores every field', () => {
    const config = new LogAnalyticsConfig(validSettings());
    expect({ ...config }).toEqual(validSettings());
  });
});

describe('LogAnalyticsClient init', () => {
  // Validation guards against a half-configured deployment that would fail
  // late inside the Azure SDK with confusing errors.
  it('accepts a complete config', () => {
    const client = new LogAnalyticsClient(validSettings());
    expect(client.conf.clientId).toBe('cid');
    expect(client.conf.dcrImmutableId).toBe('dcr-123');
  });

  it.each([
    'clientId',
    'clientSecret',
    'tenantId',
    'dce',
    'dcrImmutableId',
  ] as const)('raises when %s is missing', key => {
    expect(() => new LogAnalyticsClient(validSettings({ [key]: '' }))).toThrow(
      new LogAnalyticsException(
        'Invalid configuration. One or more required settings are missing.',
      ),
    );
  });

  it('accepts missing stream names', () => {
    expect(
      () =>
        new LogAnalyticsClient(
          validSettings({
            dcrAggregateStream: '',
            dcrFailureStream: '',
            dcrSmtpTlsStream: '',
          }),
        ),
    ).not.toThrow();
  });
});

describe('publishJson', () => {
  // Wraps upload and translates Azure upload errors to the module's own
  // exception type, so the CLI reports them uniformly.
  it('forwards to the logs client', async () => {
    const client = new LogAnalyticsClient(validSettings());
    const logsClient = new azure.FakeLogsClient('x', null);
    await client.publishJson([{ a: 1 }], logsClient, 'agg-stream');
    expect(logsClient.upload).toHaveBeenCalledExactlyOnceWith(
      'dcr-123',
      'agg-stream',
      [{ a: 1 }],
    );
  });

  it('translates an upload error with the first cause', async () => {
    const client = new LogAnalyticsClient(validSettings());
    const logsClient = new azure.FakeLogsClient('x', null);
    logsClient.upload.mockRejectedValue(
      new AggregateLogsUploadError([
        { failedLogs: [{ a: 1 }], cause: new Error('forbidden') },
        { failedLogs: [{ a: 2 }], cause: new Error('later') },
      ]),
    );
    await expect(
      client.publishJson([{ a: 1 }], logsClient, 'stream'),
    ).rejects.toThrow(new LogAnalyticsException('Upload failed: forbidden'));
  });

  it('translates an HTTP RestError', async () => {
    const client = new LogAnalyticsClient(validSettings());
    const logsClient = new azure.FakeLogsClient('x', null);
    const restError = Object.assign(new Error('Status code 403'), {
      name: 'RestError',
    });
    logsClient.upload.mockRejectedValue(restError);
    await expect(
      client.publishJson([{ a: 1 }], logsClient, 'stream'),
    ).rejects.toThrow(
      new LogAnalyticsException('Upload failed: Status code 403'),
    );
  });

  it('lets other errors through', async () => {
    const client = new LogAnalyticsClient(validSettings());
    const logsClient = new azure.FakeLogsClient('x', null);
    const error = new TypeError('bad input');
    logsClient.upload.mockRejectedValue(error);
    await expect(
      client.publishJson([{ a: 1 }], logsClient, 'stream'),
    ).rejects.toBe(error);
  });
});

describe('publishResults', () => {
  // Each report type is gated by its save flag and a configured stream.
  it('publishes aggregate reports to the aggregate stream in snake_case', async () => {
    const logs = captureLogs();
    try {
      const logsClient = await publishWith(
        results({
          aggregateReports: [
            { reportMetadata: { orgName: 'a' } } as unknown as AggregateReport,
          ],
        }),
      );
      expect(logsClient.upload).toHaveBeenCalledExactlyOnceWith(
        'dcr-123',
        'agg-stream',
        [{ report_metadata: { org_name: 'a' } }],
      );
      expect(logs.output).toEqual([
        'INFO:tsdmarc:Publishing aggregate reports.',
        'INFO:tsdmarc:Successfully pushed aggregate reports.',
      ]);
    } finally {
      logs.restore();
    }
  });

  it('publishes failure reports to the failure stream', async () => {
    const logsClient = await publishWith(
      results({
        failureReports: [{ reportedDomain: 'f' } as unknown as FailureReport],
      }),
    );
    expect(logsClient.upload).toHaveBeenCalledExactlyOnceWith(
      'dcr-123',
      'fail-stream',
      [{ reported_domain: 'f' }],
    );
  });

  it('publishes SMTP TLS reports to the SMTP TLS stream', async () => {
    const logsClient = await publishWith(
      results({
        smtpTlsReports: [{ organizationName: 't' } as unknown as SMTPTLSReport],
      }),
    );
    expect(logsClient.upload).toHaveBeenCalledExactlyOnceWith(
      'dcr-123',
      'tls-stream',
      [{ organization_name: 't' }],
    );
  });

  it('publishes all three together', async () => {
    const logsClient = await publishWith(
      results({
        aggregateReports: [{}],
        failureReports: [{}],
        smtpTlsReports: [{}],
      }),
    );
    expect(logsClient.upload).toHaveBeenCalledTimes(3);
    expect(logsClient.upload.mock.calls.map(call => call[1])).toEqual([
      'agg-stream',
      'fail-stream',
      'tls-stream',
    ]);
  });

  it('skips aggregate reports with saveAggregate false', async () => {
    const logsClient = await publishWith(results({ aggregateReports: [{}] }), {
      aggregate: false,
    });
    expect(logsClient.upload).not.toHaveBeenCalled();
  });

  it('skips failure reports with saveFailure false', async () => {
    const logsClient = await publishWith(results({ failureReports: [{}] }), {
      failure: false,
    });
    expect(logsClient.upload).not.toHaveBeenCalled();
  });

  it('skips SMTP TLS reports with saveSmtpTls false', async () => {
    const logsClient = await publishWith(results({ smtpTlsReports: [{}] }), {
      smtpTls: false,
    });
    expect(logsClient.upload).not.toHaveBeenCalled();
  });

  it('publishes nothing for empty results', async () => {
    const logsClient = await publishWith(results());
    expect(logsClient.upload).not.toHaveBeenCalled();
  });

  it('skips a report type whose stream is not configured', async () => {
    // A single client handles whatever streams are set.
    const logsClient = await publishWith(
      results({ aggregateReports: [{}] }),
      {},
      validSettings({ dcrAggregateStream: '' }),
    );
    expect(logsClient.upload).not.toHaveBeenCalled();
  });

  it('builds the credential from the config', async () => {
    // A rename or order shuffle would authenticate as the wrong principal.
    await publishWith(results());
    expect(azure.credentials).toEqual([
      ['tid', 'cid', 'csec', { additionalPolicies: [expect.any(Object)] }],
    ]);
  });

  // azure-core (Python) times requests out after 300 s; the JS pipeline has
  // no default, so a stalled DCE or token endpoint would hang forever.
  it("gives every request azure-core's 300 s timeout", async () => {
    const logsClient = await publishWith(results());
    type Policy = {
      position: string;
      policy: {
        sendRequest: (
          request: { timeout: number },
          next: (request: { timeout: number }) => Promise<unknown>,
        ) => Promise<unknown>;
      };
    };
    const clientPolicies = (
      logsClient.options as { additionalPolicies: Policy[] }
    ).additionalPolicies;
    const credentialOptions = azure.credentials[0]?.[3] as
      | { additionalPolicies: Policy[] }
      | undefined;
    const credentialPolicies = credentialOptions?.additionalPolicies ?? [];
    for (const policies of [clientPolicies, credentialPolicies]) {
      expect(policies).toHaveLength(1);
      const [entry] = policies;
      // perRetry: each retry attempt gets its own timeout.
      expect(entry?.position).toBe('perRetry');
      const sent: number[] = [];
      const next = (request: { timeout: number }): Promise<unknown> => {
        sent.push(request.timeout);
        return Promise.resolve({});
      };
      await entry?.policy.sendRequest({ timeout: 0 }, next);
      // An explicit per-request timeout is kept.
      await entry?.policy.sendRequest({ timeout: 5000 }, next);
      expect(sent).toEqual([300_000, 5000]);
    }
  });

  it('builds the logs client from the DCE and the credential', async () => {
    const logsClient = await publishWith(results());
    expect(azure.clients).toHaveLength(1);
    expect(logsClient.endpoint).toBe('https://dce.example.com');
    expect(logsClient.credential).toBeInstanceOf(azure.FakeCredential);
  });

  it('raises LogAnalyticsException when an upload fails', async () => {
    azure.state.uploadError = new AggregateLogsUploadError([
      { failedLogs: [], cause: new Error('denied') },
    ]);
    await expect(
      publishWith(results({ aggregateReports: [{}] })),
    ).rejects.toThrow(
      new LogAnalyticsException('aggregate reports: Upload failed: denied'),
    );
  });
});

/** The size Python's LogsIngestionClient.upload() measures a report at. */
function jsonSize(report: unknown): number {
  return Buffer.byteLength(pyJsonDumps(report));
}

/** An aggregate report (snake_case), padded with a record to `size` bytes of JSON. */
function aggregateReport(
  orgName: string,
  reportId: string,
  size?: number,
): Record<string, unknown> {
  const records: unknown[] = [];
  const report = {
    report_metadata: { org_name: orgName, report_id: reportId },
    policy_published: { domain: 'example.com' },
    records,
  };
  if (size !== undefined) {
    // One record of the required length: `"x"` is 3 bytes of JSON, and each
    // extra character of the string adds one
    records.push('x'.repeat(size - jsonSize(report) - 2));
  }
  return report;
}

function fakeUploader(): { upload: ReturnType<typeof vi.fn> } & LogsUploader {
  const upload = vi.fn(
    (_ruleId: string, _stream: string, _logs: unknown[]): Promise<void> =>
      Promise.resolve(),
  );
  return { upload };
}

// Port of TestPublishJsonSizeLimit. The Logs Ingestion API rejects a call over
// 1 MB, and the SDK sends a report larger than its 1 MiB chunk as a call of
// its own, so one oversize report used to fail the upload of every report in
// the batch (GHSA-rg4h-58fm-8pc9). Such a report is now left out with a
// warning.
describe('publishJson size limit', () => {
  it('skips an oversize report and uploads the rest', async () => {
    const client = new LogAnalyticsClient(validSettings());
    const logsClient = fakeUploader();
    const big = aggregateReport('Big Sender', 'big-1', 1_200_000);
    const small = aggregateReport('Small Sender', 'small-1');
    expect(jsonSize(big)).toBeGreaterThan(MAX_UPLOAD_ITEM_BYTES);
    const logs = captureLogs();
    let published: number;
    try {
      published = await client.publishJson(
        [big, small],
        logsClient,
        'agg-stream',
      );
    } finally {
      logs.restore();
    }
    expect(logsClient.upload).toHaveBeenCalledExactlyOnceWith(
      'dcr-123',
      'agg-stream',
      [small],
    );
    expect(published).toBe(1);
    expect(logs.output).toEqual([
      `WARNING:tsdmarc:Not publishing a report of ${jsonSize(big)} bytes to the agg-stream stream: larger than the 1,000,000-byte limit of one Logs Ingestion API call (org_name Big Sender, report_id big-1)`,
    ]);
  });

  it('uploads nothing when every report is oversize', async () => {
    const client = new LogAnalyticsClient(validSettings());
    const logsClient = fakeUploader();
    const reports = [
      aggregateReport('Sender A', 'a-1', 1_100_000),
      aggregateReport('Sender B', 'b-1', 1_100_000),
    ];
    const logs = captureLogs();
    let published: number;
    try {
      published = await client.publishJson(reports, logsClient, 'agg-stream');
    } finally {
      logs.restore();
    }
    expect(logsClient.upload).not.toHaveBeenCalled();
    expect(published).toBe(0);
    expect(logs.output).toHaveLength(2);
    expect(logs.output[0]).toContain('a-1');
    expect(logs.output[1]).toContain('b-1');
  });

  it('uploads a report just under the limit', async () => {
    const client = new LogAnalyticsClient(validSettings());
    const logsClient = fakeUploader();
    const report = aggregateReport('Sender', 'r-1', MAX_UPLOAD_ITEM_BYTES - 1);
    expect(jsonSize(report)).toBe(MAX_UPLOAD_ITEM_BYTES - 1);
    await client.publishJson([report], logsClient, 'agg-stream');
    expect(logsClient.upload).toHaveBeenCalledExactlyOnceWith(
      'dcr-123',
      'agg-stream',
      [report],
    );
  });

  it('skips a report one byte over the limit', async () => {
    const client = new LogAnalyticsClient(validSettings());
    const logsClient = fakeUploader();
    const report = aggregateReport('Sender', 'r-1', MAX_UPLOAD_ITEM_BYTES + 1);
    expect(jsonSize(report)).toBe(MAX_UPLOAD_ITEM_BYTES + 1);
    const logs = captureLogs();
    try {
      await client.publishJson([report], logsClient, 'agg-stream');
    } finally {
      logs.restore();
    }
    expect(logsClient.upload).not.toHaveBeenCalled();
    expect(logs.output).toHaveLength(1);
  });

  it("measures the size as Python's json.dumps (ensure_ascii, spaced separators)", async () => {
    // JSON.stringify() would measure 999,993 bytes here: without the spaces
    // after `,` and `:`, and with `é` as 2 bytes instead of `\u00e9` (6)
    const client = new LogAnalyticsClient(validSettings());
    const logsClient = fakeUploader();
    const report = {
      a: 'é'.repeat(166_666),
      b: 1,
    };
    expect(jsonSize(report)).toBeGreaterThan(MAX_UPLOAD_ITEM_BYTES);
    expect(Buffer.byteLength(JSON.stringify(report))).toBeLessThan(
      MAX_UPLOAD_ITEM_BYTES,
    );
    const logs = captureLogs();
    try {
      await client.publishJson([report], logsClient, 'agg-stream');
    } finally {
      logs.restore();
    }
    expect(logsClient.upload).not.toHaveBeenCalled();
  });

  it('names SMTP TLS and failure reports in the warning', async () => {
    // SMTP TLS reports are named by organization and report ID, and failure
    // reports by reported domain and arrival date; a CR/LF a sender planted
    // in a name is escaped so it cannot forge a line.
    const client = new LogAnalyticsClient(validSettings());
    const logsClient = fakeUploader();
    const padding = 'x'.repeat(1_100_000);
    const tls = {
      organization_name: 'TLS\r\nForged line',
      report_id: 'tls-1',
      policies: [padding],
    };
    const failure = {
      reported_domain: 'example.org',
      arrival_date_utc: '2026-11-10 12:00:00',
      sample: padding,
    };
    const logs = captureLogs();
    try {
      await client.publishJson([tls], logsClient, 'tls-stream');
      await client.publishJson([failure], logsClient, 'fail-stream');
    } finally {
      logs.restore();
    }
    expect(logsClient.upload).not.toHaveBeenCalled();
    expect(logs.output[0]).toContain('organization_name TLS\\r\\nForged line');
    expect(logs.output[0]).not.toContain('\n');
    expect(logs.output[0]).toContain('report_id tls-1');
    expect(logs.output[1]).toContain('reported_domain example.org');
    expect(logs.output[1]).toContain('arrival_date_utc 2026-11-10 12:00:00');
  });

  it('names a report without metadata values as None', async () => {
    const client = new LogAnalyticsClient(validSettings());
    const logs = captureLogs();
    try {
      await client.publishJson(
        [{ report_metadata: null, records: ['x'.repeat(1_100_000)] }],
        fakeUploader(),
        'agg-stream',
      );
    } finally {
      logs.restore();
    }
    expect(logs.output[0]).toMatch(/\(org_name None, report_id None\)$/u);
  });
});

describe('publishResults stream failures', () => {
  afterEach(() => {
    azure.state.upload = null;
  });

  it('logs no success for a stream whose reports are all oversize', async () => {
    // A stream whose every report is over the size limit uploads nothing, so
    // it must not log "Successfully pushed", while the other streams still
    // upload and log their success.
    const big = aggregateReport('Big Sender', 'big-1', 1_100_000);
    const logs = captureLogs();
    let logsClient: FakeLogsClient;
    try {
      logsClient = await publishWith(
        results({
          aggregateReports: [big],
          failureReports: [{ id: 'f' }],
          smtpTlsReports: [{ id: 't' }],
        }),
      );
    } finally {
      logs.restore();
    }
    expect(logsClient.upload.mock.calls.map(call => call[1])).toEqual([
      'fail-stream',
      'tls-stream',
    ]);
    expect(logs.output).not.toContain(
      'INFO:tsdmarc:Successfully pushed aggregate reports.',
    );
    expect(logs.output).toContain(
      'INFO:tsdmarc:Successfully pushed failure reports.',
    );
    expect(logs.output).toContain(
      'INFO:tsdmarc:Successfully pushed SMTP TLS reports.',
    );
    expect(logs.output.some(line => line.includes('big-1'))).toBe(true);
  });

  /**
   * Publishes one report of each kind with upload() failing with
   * `makeError(stream)` for the streams in `failing`.
   */
  async function publishFailing(
    failing: ReadonlySet<string>,
    makeError: (stream: string) => Error = stream =>
      new AggregateLogsUploadError([
        { failedLogs: [], cause: new Error(`rejected by ${stream}`) },
      ]),
  ): Promise<{ streams: string[]; error: unknown }> {
    const streams: string[] = [];
    azure.state.upload = (stream: string): Promise<void> => {
      streams.push(stream);
      return failing.has(stream)
        ? Promise.reject(makeError(stream))
        : Promise.resolve();
    };
    const error: unknown = await new LogAnalyticsClient(validSettings())
      .publishResults(
        results({
          aggregateReports: [{ id: 'a' }],
          failureReports: [{ id: 'f' }],
          smtpTlsReports: [{ id: 't' }],
        }),
        true,
        true,
        true,
      )
      .then(
        () => undefined,
        (reason: unknown) => reason,
      );
    return { error, streams };
  }

  it('does not stop the other streams after a failed aggregate upload', async () => {
    // GHSA-rg4h-58fm-8pc9: a failed aggregate upload returned before the
    // failure and SMTP TLS streams were sent.
    const { streams, error } = await publishFailing(new Set(['agg-stream']));
    expect(streams).toEqual(['agg-stream', 'fail-stream', 'tls-stream']);
    expect(error).toEqual(
      new LogAnalyticsException(
        'aggregate reports: Upload failed: rejected by agg-stream',
      ),
    );
  });

  it.each(['RestError', 'AuthenticationError', 'CredentialUnavailableError'])(
    'wraps a %s and goes on with the other streams',
    async name => {
      // Python wraps every AzureError (a connection reset or timeout is a
      // ServiceRequestError/ServiceResponseError, not an HttpResponseError).
      const { streams, error } = await publishFailing(
        new Set(['agg-stream']),
        stream =>
          Object.assign(new Error(`rejected by ${stream}`), {
            name,
          }),
      );
      expect(streams).toEqual(['agg-stream', 'fail-stream', 'tls-stream']);
      expect(error).toEqual(
        new LogAnalyticsException(
          'aggregate reports: Upload failed: rejected by agg-stream',
        ),
      );
    },
  );

  it('raises one exception naming both failed streams', async () => {
    const { streams, error } = await publishFailing(
      new Set(['agg-stream', 'tls-stream']),
    );
    expect(streams).toEqual(['agg-stream', 'fail-stream', 'tls-stream']);
    expect(error).toBeInstanceOf(LogAnalyticsException);
    expect((error as Error).message).toBe(
      'aggregate reports: Upload failed: rejected by agg-stream; SMTP TLS reports: Upload failed: rejected by tls-stream',
    );
  });

  it('does not stop the SMTP TLS stream after a failed failure upload', async () => {
    const { streams, error } = await publishFailing(new Set(['fail-stream']));
    expect(streams).toEqual(['agg-stream', 'fail-stream', 'tls-stream']);
    expect(error).toEqual(
      new LogAnalyticsException(
        'failure reports: Upload failed: rejected by fail-stream',
      ),
    );
  });

  it('raises an error that is not an Azure error at once', async () => {
    const failure = new TypeError('boom');
    const { streams, error } = await publishFailing(
      new Set(['agg-stream']),
      () => failure,
    );
    expect(streams).toEqual(['agg-stream']);
    expect(error).toBe(failure);
  });
});

describe('integers beyond 2^53', () => {
  it('uploads counts the SDK can serialize, exactly like Python', async () => {
    const logsClient = await publishWith(
      results({
        aggregateReports: [
          {
            records: [{ count: 99_999_999_999_999_999_999n }],
          } as unknown as AggregateReport,
        ],
      }),
    );
    const logs = logsClient.upload.mock.calls[0]?.[2];
    // The SDK serializes (and sizes its chunks) with JSON.stringify().
    expect(JSON.stringify(logs)).toBe(
      '[{"records":[{"count":99999999999999999999}]}]',
    );
  });
});
