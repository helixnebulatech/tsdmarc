// Ported from parsedmarc tests/test_cli.py: TestPostgreSQLCliWiring. A
// [postgresql] config reaches PostgreSQLClient.create() and createTables(),
// and reports reach the client's save methods; save errors are logged, not
// fatal.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { IMAPConnection } from '@tsdmarc/imap';
import {
  AlreadySaved,
  PostgreSQLClient,
  PostgreSQLError,
  PostgreSQLRejectedReport,
} from '@tsdmarc/postgres';
import {
  type AggregateReport,
  captureLogs,
  type FailureReport,
  type ParsingResults,
  type SMTPTLSReport,
  WARNING,
} from 'tsdmarc';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as core from './core';
import { main } from './main';
import { createOptions } from './options';
import { initOutputClients } from './outputs';

let tempDir = '';

beforeEach(() => {
  tempDir = mkdtempSync(path.join(tmpdir(), 'tsdmarc-cli-pg-'));
  vi.spyOn(IMAPConnection, 'connect').mockResolvedValue({
    close: vi.fn(async () => undefined),
  } as unknown as IMAPConnection);
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

function writeConfig(text: string): string {
  const configPath = path.join(tempDir, 'config.ini');
  writeFileSync(configPath, text);
  return configPath;
}

interface FakeClient {
  createTables: ReturnType<typeof vi.fn>;
  saveAggregateReportToPostgresql: ReturnType<typeof vi.fn>;
  saveFailureReportToPostgresql: ReturnType<typeof vi.fn>;
  saveSmtpTlsReportToPostgresql: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
}

/** Mock PostgreSQLClient.create() at the SDK boundary. */
function mockPostgres(saveError?: Error): {
  client: FakeClient;
  create: ReturnType<typeof vi.spyOn>;
} {
  const save = (): ReturnType<typeof vi.fn> =>
    vi.fn(async () => {
      if (saveError) {
        throw saveError;
      }
    });
  const client: FakeClient = {
    createTables: vi.fn(async () => undefined),
    saveAggregateReportToPostgresql: save(),
    saveFailureReportToPostgresql: save(),
    saveSmtpTlsReportToPostgresql: save(),
    close: vi.fn(async () => undefined),
  };
  const create = vi
    .spyOn(PostgreSQLClient, 'create')
    .mockResolvedValue(client as unknown as PostgreSQLClient);
  return { client, create };
}

/**
 * getDmarcReportsFromMailbox honoring the contract: batches go to
 * saveCallback first. Returns the callback's verdicts (saved or not).
 */
function fetchInvokingSaveCallback(reports: ParsingResults): unknown[] {
  const verdicts: unknown[] = [];
  vi.mocked(core.getDmarcReportsFromMailbox).mockImplementation(
    async (_connection, options) => {
      verdicts.push(await options.saveCallback?.(reports));
      return reports;
    },
  );
  return verdicts;
}

const IMAP = `[imap]
host = imap.example.com
user = test-user
password = test-password
`;

const ALL_TYPES = `[general]
save_aggregate = true
save_failure = true
save_smtp_tls = true
silent = true

${IMAP}
[postgresql]
host = db.example.com
`;

describe('TestPostgreSQLCliWiring', () => {
  it('test_postgresql_config_constructs_client_and_creates_tables', async () => {
    const { client, create } = mockPostgres();
    vi.mocked(core.getDmarcReportsFromMailbox).mockResolvedValue({
      aggregateReports: [],
      failureReports: [],
      smtpTlsReports: [],
    });
    const configPath = writeConfig(`[general]
save_aggregate = true
silent = true

${IMAP}
[postgresql]
host = db.example.com
port = 6543
user = pmarc
password = secret
database = dmarc
`);

    await main(['-c', configPath]);

    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]?.[0]).toMatchObject({
      host: 'db.example.com',
      port: 6543,
      user: 'pmarc',
      password: 'secret',
      database: 'dmarc',
    });
    expect(client.createTables).toHaveBeenCalledTimes(1);
    // Closed on the way out, like Python's atexit handler.
    expect(client.close).toHaveBeenCalledTimes(1);
  });

  // An aggregate report reaches the client's save method via the loop.
  it('test_postgresql_aggregate_report_is_saved', async () => {
    const { client } = mockPostgres();
    const report = {
      policyPublished: { domain: 'example.com' },
      records: [],
    } as unknown as AggregateReport;
    fetchInvokingSaveCallback({
      aggregateReports: [report],
      failureReports: [],
      smtpTlsReports: [],
    });
    const configPath = writeConfig(`[general]
save_aggregate = true
silent = true

${IMAP}
[postgresql]
host = db.example.com
`);

    await main(['-c', configPath]);

    expect(client.saveAggregateReportToPostgresql).toHaveBeenCalledTimes(1);
    expect(client.saveAggregateReportToPostgresql).toHaveBeenCalledWith(report);
  });

  function reports(tlsPolicies: unknown[]): {
    agg: AggregateReport;
    fail: FailureReport;
    tls: SMTPTLSReport;
    results: ParsingResults;
  } {
    const agg = {
      policyPublished: { domain: 'example.com' },
      records: [],
    } as unknown as AggregateReport;
    const fail = {
      reportedDomain: 'example.com',
      parsedSample: {},
    } as unknown as FailureReport;
    const tls = {
      organizationName: 'Org',
      policies: tlsPolicies,
    } as unknown as SMTPTLSReport;
    return {
      agg,
      fail,
      tls,
      results: {
        aggregateReports: [agg],
        failureReports: [fail],
        smtpTlsReports: [tls],
      },
    };
  }

  // Failure and SMTP TLS reports also reach their save methods.
  it('test_postgresql_all_report_types_saved', async () => {
    const { client } = mockPostgres();
    const { agg, fail, tls, results } = reports([{ policyDomain: 'd' }]);
    fetchInvokingSaveCallback(results);

    await main(['-c', writeConfig(ALL_TYPES)]);

    expect(client.saveAggregateReportToPostgresql).toHaveBeenCalledTimes(1);
    expect(client.saveAggregateReportToPostgresql).toHaveBeenCalledWith(agg);
    expect(client.saveFailureReportToPostgresql).toHaveBeenCalledTimes(1);
    expect(client.saveFailureReportToPostgresql).toHaveBeenCalledWith(fail);
    expect(client.saveSmtpTlsReportToPostgresql).toHaveBeenCalledTimes(1);
    expect(client.saveSmtpTlsReportToPostgresql).toHaveBeenCalledWith(tls);
  });

  // AlreadySaved from any save is logged as a warning, not propagated.
  it('test_postgresql_already_saved_is_warned_not_fatal', async () => {
    const { client } = mockPostgres(new AlreadySaved('dup'));
    fetchInvokingSaveCallback(reports([]).results);

    const logs = captureLogs('tsdmarc', WARNING);
    try {
      // `warnings` so the level the CLI sets lets the warnings through.
      await main([
        '-c',
        writeConfig(
          ALL_TYPES.replace('silent = true', 'silent = true\nwarnings = true'),
        ),
      ]);
    } finally {
      logs.restore();
    }

    expect(client.saveSmtpTlsReportToPostgresql).toHaveBeenCalledTimes(1);
    expect(
      logs.output.filter(line => line === 'WARNING:tsdmarc:dup'),
    ).toHaveLength(3);
    expect(logs.output.some(line => line.startsWith('ERROR:'))).toBe(false);
  });

  // PostgreSQLError from any save is logged as an output error, not fatal.
  it('passes the TLS options and query_timeout to the client', async () => {
    const { create } = mockPostgres();
    vi.mocked(core.getDmarcReportsFromMailbox).mockResolvedValue({
      aggregateReports: [],
      failureReports: [],
      smtpTlsReports: [],
    });
    const configPath = writeConfig(`[general]
silent = true

${IMAP}
[postgresql]
host = db.example.com
sslmode = verify-full
sslrootcert = system
sslcert = /etc/ssl/client.crt
sslkey = /etc/ssl/client.key
query_timeout = 30
`);

    await main(['-c', configPath]);

    expect(create.mock.calls[0]?.[0]).toMatchObject({
      sslmode: 'verify-full',
      sslrootcert: 'system',
      sslcert: '/etc/ssl/client.crt',
      sslkey: '/etc/ssl/client.key',
      queryTimeout: 30,
    });
  });

  it('keeps the client defaults for the options left out', async () => {
    const { create } = mockPostgres();
    vi.mocked(core.getDmarcReportsFromMailbox).mockResolvedValue({
      aggregateReports: [],
      failureReports: [],
      smtpTlsReports: [],
    });
    const configPath = writeConfig(`[general]
silent = true

${IMAP}
[postgresql]
host = db.example.com
`);

    await main(['-c', configPath]);

    expect(create.mock.calls[0]?.[0]).not.toHaveProperty('queryTimeout');
  });

  it('test_postgresql_error_is_logged_not_fatal', async () => {
    const { client } = mockPostgres(new PostgreSQLError('boom'));
    fetchInvokingSaveCallback(reports([]).results);

    const logs = captureLogs('tsdmarc', WARNING);
    try {
      await main(['-c', writeConfig(ALL_TYPES)]);
    } finally {
      logs.restore();
    }

    expect(client.saveSmtpTlsReportToPostgresql).toHaveBeenCalledTimes(1);
    expect(
      logs.output.filter(
        line => line === 'ERROR:tsdmarc:PostgreSQL Error: boom',
      ),
    ).toHaveLength(3);
  });
});

// Ported from TestPostgreSQLCliWiring / TestOptionalIntegrationExtras
// (GHSA-xvp7-7762-gx9g): sslmode and sslrootcert reach the client with
// either connection style, and stay unset (the client's default) when left
// out.
describe('PostgreSQL TLS settings', () => {
  it.each([
    ['host = db.example.com', { host: 'db.example.com' }],
    [
      'connection_string = host=db.example.com',
      { connectionString: 'host=db.example.com' },
    ],
  ])(
    'test_postgresql_tls_options_reach_the_client (%s)',
    async (line, expected) => {
      const { create } = mockPostgres();
      vi.mocked(core.getDmarcReportsFromMailbox).mockResolvedValue({
        aggregateReports: [],
        failureReports: [],
        smtpTlsReports: [],
      });
      await main([
        '-c',
        writeConfig(`[general]
silent = true

${IMAP}
[postgresql]
${line}
sslmode = verify-ca
sslrootcert = /etc/ssl/db-ca.pem
`),
      ]);
      expect(create.mock.calls[0]?.[0]).toMatchObject({
        ...expected,
        sslmode: 'verify-ca',
        sslrootcert: '/etc/ssl/db-ca.pem',
      });
    },
  );

  it('passes null for both when they are unset', async () => {
    const { create } = mockPostgres();
    await initOutputClients({
      ...createOptions(),
      postgresqlHost: 'db.example.com',
    });
    expect(create.mock.calls[0]?.[0]).toMatchObject({
      sslmode: null,
      sslrootcert: null,
    });
  });
});

// Ported from TestPostgreSQLClientBuildErrorsDoNotLeakCredentials: the
// construction error is never chained, and an error that is not a
// PostgreSQLError gets a fixed message.
describe('TestPostgreSQLClientBuildErrorsDoNotLeakCredentials', () => {
  async function initError(
    overrides: Partial<ReturnType<typeof createOptions>>,
  ): Promise<{ error: Error; output: string }> {
    const logs = captureLogs();
    let error: unknown;
    try {
      await initOutputClients({ ...createOptions(), ...overrides });
    } catch (caught) {
      error = caught;
    } finally {
      logs.restore();
    }
    expect(error).toBeInstanceOf(Error);
    return { error: error as Error, output: logs.output.join('\n') };
  }

  function assertClean(error: Error, output: string): void {
    expect(error.cause).toBeUndefined();
    for (const text of [error.message, String(error.stack), output]) {
      expect(text).not.toContain('SECRETX');
    }
  }

  // A value the socket layer can't take (here a port out of range, refused
  // before any network I/O) surfaces as the client's fixed text, unchained.
  it('test_driver_boundary_error_is_not_chained', async () => {
    const { error, output } = await initError({
      postgresqlHost: '127.0.0.1',
      postgresqlPort: 70_000,
      postgresqlUser: 'u',
      postgresqlPassword: 'SECRETX',
      postgresqlSslmode: 'disable',
    });
    expect(error.message).toBe(
      'PostgreSQL: PostgreSQL connection failed: a connection setting could not be passed to the driver (details withheld because they may include the password)',
    );
    assertClean(error, output);
  });

  it('test_other_errors_get_a_fixed_message', async () => {
    vi.spyOn(PostgreSQLClient, 'create').mockRejectedValue(
      new TypeError('SECRETX'),
    );
    const { error, output } = await initError({ postgresqlHost: 'db.invalid' });
    expect(error.message).toBe(
      'PostgreSQL: the client could not be created (details withheld because they may include the password)',
    );
    assertClean(error, output);
  });

  it.each([[undefined], [new Error('close failed SECRETX')]])(
    'test_client_is_closed_when_create_tables_fails (%s)',
    async closeError => {
      const { client } = mockPostgres();
      client.createTables.mockRejectedValue(
        new PostgreSQLError('PostgreSQL table creation failed'),
      );
      if (closeError) {
        client.close.mockRejectedValue(closeError);
      }
      const { error, output } = await initError({
        postgresqlHost: 'db.invalid',
      });
      expect(client.close).toHaveBeenCalledOnce();
      expect(error.message).toBe(
        'PostgreSQL: PostgreSQL table creation failed',
      );
      assertClean(error, output);
    },
  );
});

// Ported from TestPostgreSQLRejectedReportKeepsTheBatch (GHSA-fxr7-7h9q-v949):
// a value PostgreSQL rejected in one report is logged and skips only that
// report in the PostgreSQL output, unless fail_on_output_error is set.
describe('TestPostgreSQLRejectedReportKeepsTheBatch', () => {
  const REPORTS = [
    [
      'aggregate',
      'aggregateReports',
      'saveAggregateReportToPostgresql',
      { policyPublished: { domain: 'a' } },
    ],
    [
      'failure',
      'failureReports',
      'saveFailureReportToPostgresql',
      { reportedDomain: 'example.com' },
    ],
    [
      'smtp_tls',
      'smtpTlsReports',
      'saveSmtpTlsReportToPostgresql',
      { policies: [] },
    ],
  ] as const;

  async function runWithSaveError(
    batchKey: (typeof REPORTS)[number][1],
    saver: (typeof REPORTS)[number][2],
    batch: unknown[],
    error: Error,
    general = '',
  ): Promise<{
    verdicts: unknown[];
    output: string[];
    exitCode: unknown;
    save: ReturnType<typeof vi.fn>;
  }> {
    const { client } = mockPostgres();
    client[saver].mockRejectedValueOnce(error);
    const verdicts = fetchInvokingSaveCallback({
      aggregateReports: [],
      failureReports: [],
      smtpTlsReports: [],
      [batchKey]: batch,
    } as unknown as ParsingResults);
    const logs = captureLogs('tsdmarc', WARNING);
    let exitCode: unknown = null;
    try {
      await main([
        '-c',
        writeConfig(
          ALL_TYPES.replace('silent = true', `silent = true\n${general}`),
        ),
      ]);
    } catch (caught) {
      exitCode = (caught as { code?: unknown }).code;
    } finally {
      logs.restore();
    }
    return { verdicts, output: logs.output, exitCode, save: client[saver] };
  }

  it.each(REPORTS)(
    'test_rejected_report_is_logged_and_the_batch_is_saved (%s)',
    async (reportType, batchKey, saver, report) => {
      const message = `PostgreSQL rejected a value of the ${reportType} report`;
      const other = { ...report, marker: 'second' };
      const { verdicts, output, exitCode, save } = await runWithSaveError(
        batchKey,
        saver,
        [report, other],
        new PostgreSQLRejectedReport(message),
      );
      expect(exitCode).toBeNull();
      expect(verdicts).toEqual([true]);
      // The next report of the batch is still saved.
      expect(save.mock.calls.map(call => call[0])).toEqual([report, other]);
      expect(output).toContain(`ERROR:tsdmarc:${message}`);
      expect(output.some(line => line.includes('PostgreSQL Error:'))).toBe(
        false,
      );
    },
  );

  it.each(REPORTS)(
    'test_other_postgresql_error_still_marks_the_batch_unsaved (%s)',
    async (_reportType, batchKey, saver, report) => {
      const { verdicts, output, exitCode } = await runWithSaveError(
        batchKey,
        saver,
        [report],
        new PostgreSQLError('server closed the connection'),
      );
      expect(exitCode).toBeNull();
      expect(verdicts).toEqual([false]);
      expect(output).toContain(
        'ERROR:tsdmarc:PostgreSQL Error: server closed the connection',
      );
    },
  );

  it.each(REPORTS)(
    'test_rejected_report_is_an_output_error_with_fail_on_output_error (%s)',
    async (reportType, batchKey, saver, report) => {
      const message = `PostgreSQL rejected a value of the ${reportType} report`;
      const { verdicts, output, exitCode } = await runWithSaveError(
        batchKey,
        saver,
        [report],
        new PostgreSQLRejectedReport(message),
        'fail_on_output_error = true',
      );
      expect(exitCode).toBe(1);
      expect(verdicts).toEqual([]);
      expect(
        output.some(
          line =>
            line.includes('Output destination failures detected') &&
            line.includes(`PostgreSQL Error: ${message}`),
        ),
      ).toBe(true);
    },
  );
});
