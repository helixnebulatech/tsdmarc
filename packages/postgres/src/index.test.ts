// Port of tests/test_postgres.py. pg's Client is the SDK boundary: the
// assertions check the SQL and bound parameters a real server would get.
//
// Not ported: TestPsycopgImportFallback and
// test_missing_psycopg_raises_install_hint. pg is a hard dependency of
// @tsdmarc/postgres, so there is no optional-import fallback to test.

import { EventEmitter } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  type AggregateReport,
  captureLogs,
  type FailureReport,
  type SMTPTLSReport,
  toCamelCaseKeys,
  ValueError,
} from 'tsdmarc';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as DsnModule from './dsn';
import {
  AlreadySaved,
  DDL_STATEMENTS,
  type PostgreSQLClientOptions,
  PostgreSQLClient,
  PostgreSQLError,
  PostgreSQLRejectedReport,
} from './index';

interface Executed {
  text: string;
  values: unknown[];
}

/** What a RETURNING / SELECT query yields next: an id, or `null` (no row). */
type QueuedResult = number | null | Error;

const pg = vi.hoisted(() => {
  const state = {
    clients: [] as FakeClient[],
    queue: [] as QueuedResult[],
    connectError: null as Error | null,
    /** Errors for the next connect() calls, in order. */
    connectErrors: [] as Error[],
    queryError: null as Error | null,
    /** What end() rejects with, if anything. */
    endError: null as Error | null,
    nextId: 1000,
  };
  const TRANSACTION = new Set(['BEGIN', 'COMMIT', 'ROLLBACK']);
  // A real EventEmitter is needed for on('error'/'end'); import lazily.
  let EmitterClass: typeof EventEmitter | undefined;
  class FakeClient {
    readonly config: Record<string, unknown>;
    readonly log: string[] = [];
    readonly executed: Executed[] = [];
    readonly emitter: EventEmitter;
    readonly connect = vi.fn(() => {
      const error = state.connectErrors.shift() ?? state.connectError;
      return error ? Promise.reject(error) : Promise.resolve();
    });
    readonly end = vi.fn(() => {
      this.emitter.emit('end');
      return state.endError
        ? Promise.reject(state.endError)
        : Promise.resolve();
    });
    readonly query = vi.fn((text: string, values?: unknown[]) => {
      this.log.push(TRANSACTION.has(text) ? text : 'SQL');
      if (TRANSACTION.has(text)) {
        return Promise.resolve({ rows: [] });
      }
      this.executed.push({ text, values: values ?? [] });
      if (state.queryError) {
        return Promise.reject(state.queryError);
      }
      if (!/\bRETURNING\b|^\s*SELECT\b/u.test(text)) {
        return Promise.resolve({ rows: [] });
      }
      const next =
        state.queue.length > 0
          ? state.queue.shift()
          : text.includes('RETURNING')
            ? (state.nextId += 1)
            : null;
      if (next instanceof Error) {
        return Promise.reject(next);
      }
      return Promise.resolve({
        rows: next === null || next === undefined ? [] : [{ id: next }],
      });
    });
    constructor(config: Record<string, unknown>) {
      if (!EmitterClass) {
        throw new Error('EventEmitter not set');
      }
      this.config = config;
      this.emitter = new EmitterClass();
      state.clients.push(this);
    }
    on(event: string, listener: (...args: unknown[]) => void): this {
      this.emitter.on(event, listener);
      return this;
    }
  }
  return {
    FakeClient,
    setEmitter(emitter: typeof EventEmitter): void {
      EmitterClass = emitter;
    },
    state,
  };
});

type FakeClient = InstanceType<typeof pg.FakeClient>;

vi.mock('pg', () => ({ Client: pg.FakeClient }));
pg.setEmitter(EventEmitter);

/** Turns parsedmarc's early refusal off, like its `_without_early_refusal()`. */
const earlyRefusal = vi.hoisted(() => ({ enabled: true }));
vi.mock('./dsn', async importOriginal => {
  const actual = await importOriginal<typeof DsnModule>();
  return {
    ...actual,
    hasUnencodedAt: (connectionString: string): boolean =>
      earlyRefusal.enabled && actual.hasUnencodedAt(connectionString),
  };
});

const FIXTURES = new URL('../../../fixtures/', import.meta.url);
const PG_ENV = [
  'PGHOST',
  'PGHOSTADDR',
  'PGPORT',
  'PGSSLMODE',
  'PGSSLROOTCERT',
  'PGSSLCERT',
  'PGSSLKEY',
  'PGCONNECT_TIMEOUT',
];

function lastConnection(): FakeClient {
  const connection = pg.state.clients.at(-1);
  if (!connection) {
    throw new Error('no pg Client created');
  }
  return connection;
}

async function makeClient(): Promise<{
  client: PostgreSQLClient;
  connection: FakeClient;
}> {
  const client = await PostgreSQLClient.create({
    host: 'localhost',
    database: 'test',
    user: 'test',
    password: 'test',
  });
  return { client, connection: lastConnection() };
}

function sqlOf(connection: FakeClient): string[] {
  return connection.executed.map(call => call.text);
}

/**
 * Map an INSERT's column names to the bound values, so tests assert by
 * column name instead of fragile positional indices.
 */
function namedParams(call: Executed | undefined): Record<string, unknown> {
  if (!call) {
    throw new Error('statement not executed');
  }
  const match = /\(([^)]*?)\)\s*VALUES/su.exec(call.text);
  if (!match?.[1]) {
    throw new Error(`not an INSERT: ${call.text}`);
  }
  const columns = match[1]
    .split(',')
    .map(column => column.trim())
    .filter(Boolean);
  expect(columns).toHaveLength(call.values.length);
  return Object.fromEntries(
    columns.map((column, index) => [column, call.values[index]]),
  );
}

function placeholdersMatchValues(call: Executed): void {
  const placeholders = new Set(call.text.match(/\$\d+/gu));
  expect(placeholders.size).toBe(call.values.length);
}

function loadFixtures(directory: string): Record<string, unknown>[] {
  const url = new URL(`${directory}/`, FIXTURES);
  return readdirSync(url)
    .filter(name => name.endsWith('.json'))
    .map(name => {
      const fixture = JSON.parse(readFileSync(new URL(name, url), 'utf8')) as {
        result?: { report: unknown };
      };
      return fixture.result?.report;
    })
    .filter(report => report !== undefined)
    .flatMap(report => (Array.isArray(report) ? report : [report]))
    .map(report => toCamelCaseKeys(report) as Record<string, unknown>);
}

beforeEach(() => {
  pg.state.clients.length = 0;
  pg.state.queue = [];
  pg.state.connectError = null;
  pg.state.connectErrors = [];
  pg.state.endError = null;
  pg.state.queryError = null;
  earlyRefusal.enabled = true;
  // Keep the developer's ~/.postgresql and PG* variables out of the tests.
  vi.stubEnv('HOME', mkdtempSync(path.join(tmpdir(), 'tsdmarc-pg-home-')));
  for (const name of PG_ENV) {
    vi.stubEnv(name, undefined);
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('PostgreSQL client construction', () => {
  it('connects with the individual parameters', async () => {
    const { connection } = await makeClient();
    // parsedmarc's default sslmode=require: TLS without verification.
    expect(connection.config).toEqual({
      connectionTimeoutMillis: 130_000,
      query_timeout: 300_000,
      keepAlive: true,
      host: 'localhost',
      port: 5432,
      user: 'test',
      password: 'test',
      database: 'test',
      ssl: { rejectUnauthorized: false },
    });
    expect(pg.state.clients).toHaveLength(1);
    expect(connection.connect).toHaveBeenCalledTimes(1);
  });

  it('leaves missing parameters to the PG* environment defaults', async () => {
    await PostgreSQLClient.create({ connectTimeout: 5 });
    const { config } = lastConnection();
    expect(config).toMatchObject({
      connectionTimeoutMillis: 5000,
      query_timeout: 300_000,
      port: 5432,
      user: undefined,
      password: undefined,
      database: undefined,
      ssl: false,
    });
    // Like libpq: the Unix socket directory, not TCP localhost.
    expect(config.host).toMatch(/^\//u);
  });

  it('takes the host and TLS settings from PG* variables', async () => {
    vi.stubEnv('PGHOST', 'db.example');
    vi.stubEnv('PGSSLMODE', 'require');
    await PostgreSQLClient.create();
    expect(pg.state.clients).toHaveLength(1);
    expect(lastConnection().config).toMatchObject({
      host: 'db.example',
      ssl: { rejectUnauthorized: false },
    });
  });

  it('accepts sslmode and sslrootcert options', async () => {
    await expect(
      PostgreSQLClient.create({ host: 'db', sslmode: 'verify-full' }),
    ).rejects.toThrow(/^root certificate file ".*root\.crt" does not exist/u);
    await PostgreSQLClient.create({ host: 'db', sslmode: 'disable' });
    expect(lastConnection().config.ssl).toBe(false);
  });

  it('falls back to plain when the server refuses TLS (prefer)', async () => {
    pg.state.connectErrors = [
      new Error('The server does not support SSL connections'),
    ];
    const client = await PostgreSQLClient.create({
      host: 'db',
      sslmode: 'prefer',
    });
    expect(client.closed).toBe(false);
    expect(pg.state.clients.map(connection => connection.config.ssl)).toEqual([
      { rejectUnauthorized: false },
      false,
    ]);
  });

  it('does not retry without TLS when the server is unreachable', async () => {
    pg.state.connectErrors = [
      Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:5432'), {
        syscall: 'connect',
      }),
    ];
    await expect(PostgreSQLClient.create({ host: 'db' })).rejects.toThrow(
      new PostgreSQLError('connect ECONNREFUSED 10.0.0.1:5432'),
    );
    expect(pg.state.clients).toHaveLength(1);
  });

  it('closes an open connection and is a no-op once closed', async () => {
    const { client, connection } = await makeClient();
    expect(client.closed).toBe(false);
    await client.close();
    expect(connection.end).toHaveBeenCalledTimes(1);
    expect(client.closed).toBe(true);
    await client.close();
    expect(connection.end).toHaveBeenCalledTimes(1);
  });

  it('reconnects when the connection was lost', async () => {
    const { client, connection } = await makeClient();
    // pg emits 'error' then 'end' when the server drops the connection.
    connection.emitter.emit('error', new Error('terminating connection'));
    expect(client.closed).toBe(true);
    const logs = captureLogs();
    try {
      await client.saveSmtpTlsReportToPostgresql({
        policies: [],
      } as unknown as SMTPTLSReport);
      expect(logs.output).toContain(
        'WARNING:tsdmarc:PostgreSQL connection lost — attempting to reconnect',
      );
    } finally {
      logs.restore();
    }
    expect(pg.state.clients).toHaveLength(2);
    expect(lastConnection().executed).toHaveLength(1);
    expect(connection.executed).toHaveLength(0);
  });

  it('connects on first use without the reconnect warning', async () => {
    const client = new PostgreSQLClient({ host: 'h' });
    expect(pg.state.clients).toHaveLength(0);
    const logs = captureLogs();
    try {
      await client.createTables();
      expect(logs.output.some(line => line.includes('connection lost'))).toBe(
        false,
      );
    } finally {
      logs.restore();
    }
    expect(pg.state.clients).toHaveLength(1);
  });

  it('uses a URI connection string instead of the options', async () => {
    await PostgreSQLClient.create({
      connectionString: 'postgresql://u:p@h/db?sslmode=disable',
      host: 'ignored',
    });
    expect(lastConnection().config).toEqual({
      connectionTimeoutMillis: 130_000,
      query_timeout: 300_000,
      keepAlive: true,
      host: 'h',
      port: 5432,
      user: 'u',
      password: 'p',
      database: 'db',
      ssl: false,
    });
  });

  it('applies libpq semantics to a key=value connection string', async () => {
    await PostgreSQLClient.create({
      connectionString:
        "host=db.example port=5433 user=dmarc password='p w\\'d' dbname=reports sslmode=require connect_timeout=5",
      connectTimeout: 60,
    });
    // pg-connection-string would verify the certificate for
    // sslmode=require; libpq only encrypts.
    expect(lastConnection().config).toEqual({
      connectionTimeoutMillis: 5000,
      query_timeout: 300_000,
      keepAlive: true,
      host: 'db.example',
      port: 5433,
      user: 'dmarc',
      password: "p w'd",
      database: 'reports',
      ssl: { rejectUnauthorized: false },
    });
  });

  // parsedmarc's test_malformed_connection_string_detail_withheld and
  // test_real_psycopg_malformed_connection_string_withheld: libpq quotes the
  // string, or the fragment it could not parse, so the detail is withheld.
  it.each([
    'host',
    'postgresql://u:PGSECRET@[::1/db',
    'postgresql://u:PG%ZZSECRET@h/db',
    'postgresql://u:PGSECRET@[::1]x/db',
    "host=h password='PGSECRET",
  ])('withholds the detail of a malformed connection string: %s', async dsn => {
    const error: unknown = await PostgreSQLClient.create({
      connectionString: dsn,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PostgreSQLError);
    expect((error as PostgreSQLError).message).toBe(
      'Invalid PostgreSQL connection_string (details withheld because they may include the password)',
    );
    expect((error as PostgreSQLError).cause).toBeUndefined();
    expect(String((error as PostgreSQLError).stack)).not.toContain('SECRET');
    expect(pg.state.clients).toHaveLength(0);
  });

  it('wraps a connection failure in PostgreSQLError', async () => {
    pg.state.connectError = new Error('refused');
    await expect(
      PostgreSQLClient.create({ host: 'localhost' }),
    ).rejects.toThrow(new PostgreSQLError('refused'));
  });

  it('closes every pg client whose connect() failed', async () => {
    pg.state.connectErrors = [
      new Error('The server does not support SSL connections'),
      new Error('password authentication failed for user "test"'),
    ];
    // `prefer` retries without TLS after the refusal: two pg clients.
    await expect(
      PostgreSQLClient.create({ host: 'db', sslmode: 'prefer' }),
    ).rejects.toThrow(
      new PostgreSQLError('password authentication failed for user "test"'),
    );
    expect(pg.state.clients).toHaveLength(2);
    for (const connection of pg.state.clients) {
      expect(connection.end).toHaveBeenCalledOnce();
    }
  });

  it('reports the connect error when closing the failed client fails too', async () => {
    pg.state.connectError = new Error('refused');
    pg.state.endError = new Error('Client was never connected');
    await expect(
      PostgreSQLClient.create({ host: 'localhost', sslmode: 'disable' }),
    ).rejects.toThrow(new PostgreSQLError('refused'));
    expect(lastConnection().end).toHaveBeenCalledOnce();
  });

  it('test_connect_failure_detail_is_url_redacted', async () => {
    // With the separate settings, a driver error keeps its detail, with URL
    // credentials masked.
    pg.state.connectError = new Error(
      'connection to "postgresql://u:PGSECRET@db.example/x" failed',
    );
    const error: unknown = await PostgreSQLClient.create({
      host: 'h',
      user: 'u',
      password: 'PGSECRET',
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PostgreSQLError);
    expect((error as PostgreSQLError).message).toBe(
      'connection to "postgresql://u:***@db.example/x" failed',
    );
  });

  it('test_connect_failure_is_not_chained_to_the_driver_error', async () => {
    pg.state.connectError = new Error(
      "failed to resolve host 'pw@db.example': [Errno -2] Name or service not known",
    );
    const error = (await PostgreSQLClient.create({
      host: 'pw@db.example',
      password: 's3c',
      sslmode: 'verify-full',
      sslrootcert: 'system',
    }).catch((caught: unknown) => caught)) as PostgreSQLError;
    for (const secret of ['s3c', 'pw@']) {
      expect(error.message).not.toContain(secret);
      expect(String(error.stack)).not.toContain(secret);
    }
    expect(error.message).toContain('***@db.example');
    expect(error.cause).toBeUndefined();
    // The real host and password still reach the driver.
    expect(lastConnection().config).toMatchObject({
      host: 'pw@db.example',
      password: 's3c',
    });
  });

  it('AlreadySaved is a ValueError, like Python', () => {
    expect(new AlreadySaved('x')).toBeInstanceOf(ValueError);
  });
});

describe('PostgreSQL TLS fallback', () => {
  it('warns when sslmode=prefer falls back to plain text', async () => {
    pg.state.connectErrors = [new Error('The server does not support SSL')];
    const logs = captureLogs();
    try {
      await PostgreSQLClient.create({
        host: 'db',
        password: 'S3cret',
        sslmode: 'prefer',
      });
    } finally {
      logs.restore();
    }
    expect(pg.state.clients.map(client => client.config.ssl)).toEqual([
      { rejectUnauthorized: false },
      false,
    ]);
    expect(logs.output).toContain(
      'WARNING:tsdmarc:PostgreSQL connection failed (The server does not support SSL); retrying without TLS: credentials and reports will travel unencrypted (sslmode=verify-full refuses this and verifies the server)',
    );
  });
});

describe('PostgreSQL concurrency', () => {
  const smtpTls = (reportId: string): SMTPTLSReport =>
    ({
      organizationName: 'org',
      reportId,
      policies: [{ policyDomain: 'example.com', failureDetails: [] }],
    }) as unknown as SMTPTLSReport;

  it('runs concurrent saves one transaction at a time', async () => {
    const { client, connection } = await makeClient();
    await Promise.all([
      client.saveSmtpTlsReportToPostgresql(smtpTls('a')),
      client.saveSmtpTlsReportToPostgresql(smtpTls('b')),
      client.createTables(),
    ]);
    const log = connection.log.join(' ');
    const ddl = Array.from(DDL_STATEMENTS, () => 'SQL').join(' ');
    expect(log).toBe(
      `BEGIN SQL SQL COMMIT BEGIN SQL SQL COMMIT BEGIN ${ddl} COMMIT`,
    );
  });

  it("a failed save's ROLLBACK doesn't undo a concurrent save", async () => {
    const { client, connection } = await makeClient();
    // The first report's INSERT finds a duplicate (no row returned).
    pg.state.queue = [null];
    const results = await Promise.allSettled([
      client.saveSmtpTlsReportToPostgresql(smtpTls('dup')),
      client.saveSmtpTlsReportToPostgresql(smtpTls('new')),
    ]);
    expect(results[0]?.status).toBe('rejected');
    expect(results[1]?.status).toBe('fulfilled');
    expect(connection.log).toEqual([
      'BEGIN',
      'SQL',
      'ROLLBACK',
      'BEGIN',
      'SQL',
      'SQL',
      'COMMIT',
    ]);
  });

  it('opens one connection for concurrent saves on a closed client', async () => {
    const client = new PostgreSQLClient({ host: 'h', sslmode: 'disable' });
    await Promise.all([
      client.saveSmtpTlsReportToPostgresql(smtpTls('a')),
      client.saveSmtpTlsReportToPostgresql(smtpTls('b')),
    ]);
    expect(pg.state.clients).toHaveLength(1);
  });

  it('createTables issues every CREATE TABLE and the indexes', async () => {
    const { client, connection } = await makeClient();
    await client.createTables();
    const executed = sqlOf(connection).join(' ');
    for (const table of [
      'dmarc_aggregate_report',
      'dmarc_aggregate_record',
      'dmarc_aggregate_record_dkim',
      'dmarc_aggregate_record_spf',
      'dmarc_aggregate_record_policy_override',
      'dmarc_failure_report',
      'dmarc_failure_sample_address',
      'smtp_tls_report',
      'smtp_tls_policy',
      'smtp_tls_failure_detail',
    ]) {
      expect(executed).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
    }
    expect(executed).toContain('CREATE INDEX IF NOT EXISTS');
    expect(sqlOf(connection)).toEqual(DDL_STATEMENTS);
    // All DDL runs in one transaction.
    expect(connection.log[0]).toBe('BEGIN');
    expect(connection.log.at(-1)).toBe('COMMIT');
  });

  it('createTables indexes every foreign key', async () => {
    // PostgreSQL does not index the referencing column of a foreign key
    // (PostgreSQL docs, "Foreign Keys"), so without an index a per-record
    // lookup scans the whole child table.
    const { client, connection } = await makeClient();
    await client.createTables();
    const statements = sqlOf(connection);
    const foreignKeys = new Set<string>();
    for (const statement of statements) {
      const table = /CREATE TABLE IF NOT EXISTS (\w+)/u.exec(statement);
      if (table) {
        for (const match of statement.matchAll(
          /^\s*(\w+)[^\n]*\n?\s*REFERENCES/gimu,
        )) {
          foreignKeys.add(`${table[1]}.${match[1]}`);
        }
      }
    }
    const indexed = new Set(
      statements
        .map(statement => /ON (\w+) \((\w+)\)/u.exec(statement))
        .filter(match => match !== null)
        .map(match => `${match[1]}.${match[2]}`),
    );
    // Every REFERENCES must be attributed to a column, so a layout the
    // column regex misses fails here instead of passing.
    const references = statements.reduce(
      (total, statement) =>
        total + (statement.match(/\bREFERENCES\b/giu)?.length ?? 0),
      0,
    );
    expect(foreignKeys.size).toBe(references);
    expect([...foreignKeys].filter(key => !indexed.has(key))).toEqual([]);
  });

  it('createTables wraps a driver error and rolls back', async () => {
    const { client, connection } = await makeClient();
    pg.state.queryError = new Error('ddl boom');
    const error = await client
      .createTables()
      .catch((caught: unknown) => caught);
    expect(error).toEqual(new PostgreSQLError('ddl boom'));
    expect((error as Error).cause).toBeUndefined();
    expect(connection.log).toEqual(['BEGIN', 'SQL', 'ROLLBACK']);
  });
});

describe('PostgreSQL saves', () => {
  it('saves an aggregate report with its records and auth results', async () => {
    const { client, connection } = await makeClient();
    pg.state.queue = [1, 10];
    const report = {
      xmlSchema: '1.0',
      xmlNamespace: 'urn:ietf:params:xml:ns:dmarc-2.0',
      reportMetadata: {
        orgName: 'Example Inc.',
        orgEmail: 'dmarc@example.com',
        orgExtraContactInfo: null,
        reportId: 'rpt-123',
        beginDate: '2024-01-15 00:00:00',
        endDate: '2024-01-15 23:59:59',
        errors: [],
        generator: 'ExampleReporter/2.0',
      },
      policyPublished: {
        domain: 'example.com',
        adkim: 'r',
        aspf: 'r',
        p: 'none',
        sp: 'none',
        pct: '100',
        fo: '0',
        np: 'reject',
        testing: 'y',
        discoveryMethod: 'treewalk',
      },
      records: [
        {
          source: {
            ipAddress: '203.0.113.1',
            country: 'US',
            reverseDns: 'mail.example.com',
            baseDomain: 'example.com',
            name: null,
            type: null,
          },
          count: 5,
          alignment: { spf: true, dkim: true, dmarc: true },
          policyEvaluated: {
            disposition: 'none',
            dkim: 'pass',
            spf: 'pass',
            policyOverrideReasons: [
              { type: 'local_policy', comment: 'forwarded' },
            ],
          },
          identifiers: {
            headerFrom: 'example.com',
            envelopeFrom: 'example.com',
            envelopeTo: null,
          },
          intervalBegin: '2024-01-15 00:00:00',
          intervalEnd: '2024-01-15 23:59:59',
          authResults: {
            dkim: [
              {
                domain: 'example.com',
                selector: 's1',
                result: 'pass',
                humanResult: 'valid signature',
              },
            ],
            spf: [
              {
                domain: 'example.com',
                scope: 'mfrom',
                result: 'pass',
                humanResult: null,
              },
            ],
          },
        },
      ],
    } as unknown as AggregateReport;

    await client.saveAggregateReportToPostgresql(report);

    const sqls = sqlOf(connection);
    expect(sqls[0]).toContain('dmarc_aggregate_report');
    expect(sqls[1]).toContain('dmarc_aggregate_record');
    for (const call of connection.executed) {
      placeholdersMatchValues(call);
    }
    expect(connection.log).toEqual([
      'BEGIN',
      'SQL',
      'SQL',
      'SQL',
      'SQL',
      'SQL',
      'COMMIT',
    ]);

    // Every report column, including the RFC 9990 fields.
    expect(namedParams(connection.executed[0])).toEqual({
      xml_schema: '1.0',
      xml_namespace: 'urn:ietf:params:xml:ns:dmarc-2.0',
      org_name: 'Example Inc.',
      org_email: 'dmarc@example.com',
      org_extra_contact_info: null,
      generator: 'ExampleReporter/2.0',
      report_id: 'rpt-123',
      begin_date: '2024-01-15T00:00:00+00:00',
      end_date: '2024-01-15T23:59:59+00:00',
      errors: [],
      domain: 'example.com',
      adkim: 'r',
      aspf: 'r',
      policy: 'none',
      subdomain_policy: 'none',
      pct: '100',
      fo: '0',
      np: 'reject',
      testing: 'y',
      discovery_method: 'treewalk',
    });
    expect(connection.executed[0]?.text).toMatch(
      /ON CONFLICT \(org_name, report_id, domain,\s+begin_date, end_date\)\s+DO NOTHING\s+RETURNING id/u,
    );

    expect(namedParams(connection.executed[1])).toEqual({
      report_id: 1,
      interval_begin: '2024-01-15 00:00:00+00',
      interval_end: '2024-01-15 23:59:59+00',
      source_ip_address: '203.0.113.1',
      source_country: 'US',
      source_reverse_dns: 'mail.example.com',
      source_base_domain: 'example.com',
      source_name: null,
      source_type: null,
      message_count: 5,
      spf_aligned: true,
      dkim_aligned: true,
      dmarc_passed: true,
      disposition: 'none',
      policy_dkim: 'pass',
      policy_spf: 'pass',
      header_from: 'example.com',
      envelope_from: 'example.com',
      envelope_to: null,
    });

    const dkim = connection.executed.find(call =>
      call.text.includes('dmarc_aggregate_record_dkim'),
    );
    expect(namedParams(dkim)).toEqual({
      record_id: 10,
      domain: 'example.com',
      selector: 's1',
      result: 'pass',
      human_result: 'valid signature',
    });
    const spf = connection.executed.find(call =>
      call.text.includes('dmarc_aggregate_record_spf'),
    );
    expect(namedParams(spf)).toEqual({
      record_id: 10,
      domain: 'example.com',
      scope: 'mfrom',
      result: 'pass',
      human_result: null,
    });
    const override = connection.executed.find(call =>
      call.text.includes('dmarc_aggregate_record_policy_override'),
    );
    expect(namedParams(override)).toEqual({
      record_id: 10,
      override_type: 'local_policy',
      comment: 'forwarded',
    });
  });

  it('raises AlreadySaved when ON CONFLICT returns no row', async () => {
    const { client, connection } = await makeClient();
    pg.state.queue = [null];
    const report = {
      reportMetadata: {
        orgName: 'Dup Inc.',
        reportId: 'dup-001',
        beginDate: '2024-01-01 00:00:00',
        endDate: '2024-01-01 23:59:59',
      },
      policyPublished: { domain: 'example.com' },
      records: [],
    } as unknown as AggregateReport;
    await expect(
      client.saveAggregateReportToPostgresql(report),
    ).rejects.toThrow(
      new AlreadySaved(
        'Aggregate report dup-001 from Dup Inc. has already been saved',
      ),
    );
    expect(connection.log).toEqual(['BEGIN', 'SQL', 'ROLLBACK']);
  });

  it('normalizes report and record timestamps', async () => {
    // Report dates get the local offset; record intervals get +00.
    const previous = process.env.TZ;
    process.env.TZ = 'Europe/Warsaw';
    const { client, connection } = await makeClient();
    try {
      await client.saveAggregateReportToPostgresql({
        reportMetadata: {
          orgName: 'TZ Test',
          reportId: 'tz-001',
          beginDate: '2024-01-15 00:00:00',
          endDate: '2024-07-15 23:59:59',
        },
        policyPublished: { domain: 'example.com' },
        records: [
          {
            source: {},
            count: 1,
            alignment: {},
            policyEvaluated: {},
            identifiers: { headerFrom: 'example.com' },
            intervalBegin: '2024-01-15 00:00:00',
            intervalEnd: '2024-01-15 23:59:59',
            authResults: { dkim: [], spf: [] },
          },
        ],
      } as unknown as AggregateReport);
    } finally {
      process.env.TZ = previous;
    }
    const reportParams = namedParams(connection.executed[0]);
    expect(reportParams.begin_date).toBe('2024-01-15T00:00:00+01:00');
    expect(reportParams.end_date).toBe('2024-07-15T23:59:59+02:00');
    const recordParams = namedParams(connection.executed[1]);
    expect(recordParams.interval_begin).toBe('2024-01-15 00:00:00+00');
    expect(recordParams.interval_end).toBe('2024-01-15 23:59:59+00');
  });

  it('saves a failure report after the dedup check', async () => {
    const { client, connection } = await makeClient();
    // Dedup SELECT finds nothing, then the INSERT returns id 1.
    pg.state.queue = [null, 1];
    const report = {
      feedbackType: 'auth-failure',
      userAgent: 'test/1.0',
      version: '1',
      originalEnvelopeId: null,
      originalMailFrom: 'sender@example.com',
      originalRcptTo: 'receiver@example.com',
      arrivalDate: 'Mon, 15 Jan 2024 10:30:00 +0000',
      arrivalDateUtc: '2024-01-15 10:30:00',
      authenticationResults: 'spf=pass',
      deliveryResult: null,
      authFailure: ['dkim'],
      authenticationMechanisms: [],
      dkimDomain: 'example.com',
      reportedDomain: 'example.com',
      sampleHeadersOnly: false,
      source: {
        ipAddress: '203.0.113.1',
        country: 'US',
        reverseDns: 'mail.example.com',
        baseDomain: 'example.com',
        name: null,
        type: null,
      },
      sample: 'raw email content',
      parsedSample: {
        date: '2024-01-15',
        subject: 'Test',
        body: 'Hello',
        hasDefects: false,
        headers: { From: 'sender@example.com', 'X-Mailer_Name': 'x' },
        from: { displayName: 'Sender', address: 'sender@example.com' },
        to: [{ displayName: 'Receiver', address: 'receiver@example.com' }],
        cc: [],
        bcc: [],
        replyTo: [],
      },
    } as unknown as FailureReport;

    await client.saveFailureReportToPostgresql(report);

    const sqls = sqlOf(connection);
    expect(sqls[0]).toContain('SELECT');
    expect(sqls[0]).toContain('dmarc_failure_report');
    expect(connection.executed[0]?.values).toEqual([
      '2024-01-15 10:30:00+00',
      'Test',
      // psycopg's Jsonb dumps with json.dumps() (default separators).
      '{"display_name": "Sender", "address": "sender@example.com"}',
      '[{"display_name": "Receiver", "address": "receiver@example.com"}]',
    ]);
    const insert = connection.executed.find(call =>
      call.text.includes('INSERT INTO dmarc_failure_report'),
    );
    expect(insert).toBeDefined();
    if (insert) {
      placeholdersMatchValues(insert);
    }
    expect(namedParams(insert)).toEqual({
      feedback_type: 'auth-failure',
      user_agent: 'test/1.0',
      version: '1',
      original_envelope_id: null,
      original_mail_from: 'sender@example.com',
      original_rcpt_to: 'receiver@example.com',
      arrival_date: '2024-01-15 10:30:00+00',
      arrival_date_utc: '2024-01-15 10:30:00+00',
      authentication_results: 'spf=pass',
      delivery_result: null,
      auth_failure: ['dkim'],
      authentication_mechanisms: [],
      dkim_domain: 'example.com',
      reported_domain: 'example.com',
      sample_headers_only: false,
      source_ip_address: '203.0.113.1',
      source_country: 'US',
      source_reverse_dns: 'mail.example.com',
      source_base_domain: 'example.com',
      source_name: null,
      source_type: null,
      sample: 'raw email content',
      sample_date: '2024-01-15',
      sample_subject: 'Test',
      sample_body: 'Hello',
      sample_has_defects: false,
      // Header names are data and keep their case and punctuation.
      sample_headers: '{"From": "sender@example.com", "X-Mailer_Name": "x"}',
      sample_from:
        '{"display_name": "Sender", "address": "sender@example.com"}',
      sample_to:
        '[{"display_name": "Receiver", "address": "receiver@example.com"}]',
    });
    const addresses = connection.executed.filter(call =>
      call.text.includes('dmarc_failure_sample_address'),
    );
    expect(addresses.map(call => namedParams(call))).toEqual([
      {
        report_id: 1,
        address_type: 'to',
        display_name: 'Receiver',
        address: 'receiver@example.com',
      },
    ]);
  });

  it('raises AlreadySaved for a duplicate failure report', async () => {
    const { client, connection } = await makeClient();
    // The dedup SELECT returns a row.
    pg.state.queue = [1];
    await expect(
      client.saveFailureReportToPostgresql({
        arrivalDateUtc: '2024-01-15 10:30:00',
        reportedDomain: 'example.com',
        source: { ipAddress: '203.0.113.1' },
        parsedSample: { subject: "It's a test" },
      } as unknown as FailureReport),
    ).rejects.toThrow(
      new AlreadySaved(
        `A failure report with subject "It's a test" arriving at 2024-01-15 10:30:00+00 has already been saved`,
      ),
    );
    expect(connection.executed).toHaveLength(1);
    expect(connection.executed[0]?.values).toEqual([
      '2024-01-15 10:30:00+00',
      "It's a test",
      null,
      null,
    ]);
  });

  it('uses None in the duplicate message for a missing subject', async () => {
    const { client } = await makeClient();
    pg.state.queue = [1];
    await expect(
      client.saveFailureReportToPostgresql({
        parsedSample: {},
      } as unknown as FailureReport),
    ).rejects.toThrow(
      new AlreadySaved(
        'A failure report with subject None arriving at None has already been saved',
      ),
    );
  });

  it('saves an SMTP TLS report with policies and failure details', async () => {
    const { client, connection } = await makeClient();
    pg.state.queue = [1, 10];
    const report = {
      organizationName: 'Example Inc.',
      beginDate: '2024-01-15T00:00:00Z',
      endDate: '2024-01-16T00:00:00Z',
      contactInfo: 'admin@example.com',
      reportId: 'tls-001',
      policies: [
        {
          policyDomain: 'example.com',
          policyType: 'sts',
          policyStrings: ['version: STSv1'],
          mxHostPatterns: ['*.example.com'],
          successfulSessionCount: 100,
          failedSessionCount: 2,
          failureDetails: [
            {
              resultType: 'certificate-expired',
              failedSessionCount: 2,
              sendingMtaIp: '203.0.113.1',
              receivingIp: '198.51.100.1',
              receivingMxHostname: 'mx.example.com',
              receivingMxHelo: 'mx.example.com',
              additionalInfoUri: null,
              failureReasonCode: null,
            },
          ],
        },
      ],
    } as unknown as SMTPTLSReport;

    await client.saveSmtpTlsReportToPostgresql(report);

    const sqls = sqlOf(connection);
    expect(sqls[0]).toContain('smtp_tls_report');
    expect(sqls[1]).toContain('smtp_tls_policy');
    expect(sqls[2]).toContain('smtp_tls_failure_detail');
    expect(namedParams(connection.executed[0])).toEqual({
      organization_name: 'Example Inc.',
      begin_date: '2024-01-15T00:00:00Z',
      end_date: '2024-01-16T00:00:00Z',
      contact_info: 'admin@example.com',
      report_id: 'tls-001',
    });
    // Policy field mapping must reach the INSERT (regression guard).
    expect(namedParams(connection.executed[1])).toEqual({
      report_id: 1,
      policy_domain: 'example.com',
      policy_type: 'sts',
      policy_strings: ['version: STSv1'],
      mx_host_patterns: ['*.example.com'],
      successful_session_count: 100,
      failed_session_count: 2,
    });
    expect(namedParams(connection.executed[2])).toEqual({
      policy_id: 10,
      result_type: 'certificate-expired',
      failed_session_count: 2,
      sending_mta_ip: '203.0.113.1',
      receiving_ip: '198.51.100.1',
      receiving_mx_hostname: 'mx.example.com',
      receiving_mx_helo: 'mx.example.com',
      additional_info_uri: null,
      failure_reason_code: null,
    });
  });

  it('sends blank failure-detail fields as NULL (parsedmarc #915)', async () => {
    // samples/smtp_tls/empty_failure_detail_fields.json has sending-mta-ip,
    // receiving-ip, ... sent as "": not a valid INET value. The parser turns
    // them into null; this goes through parsedmarc's own parsed output.
    const { client, connection } = await makeClient();
    pg.state.queue = [1, 10];
    const fixture = JSON.parse(
      readFileSync(
        new URL('smtp_tls/empty_failure_detail_fields.json.json', FIXTURES),
        'utf8',
      ),
    ) as { result: { report: unknown } };
    await client.saveSmtpTlsReportToPostgresql(
      toCamelCaseKeys(fixture.result.report) as SMTPTLSReport,
    );
    expect(sqlOf(connection)[2]).toContain('smtp_tls_failure_detail');
    const detail = namedParams(connection.executed[2]);
    expect(detail.sending_mta_ip).toBeNull();
    expect(detail.receiving_ip).toBeNull();
    expect(detail.receiving_mx_hostname).toBeNull();
    expect(detail.additional_info_uri).toBeNull();
    // A non-blank optional field is preserved.
    expect(detail.failure_reason_code).toBe('no-policy-served');
    // Required fields are preserved.
    expect(detail.result_type).toBe('sts-policy-fetch-error');
    expect(detail.failed_session_count).toBe(1);
  });

  it('raises AlreadySaved for a duplicate SMTP TLS report', async () => {
    const { client } = await makeClient();
    pg.state.queue = [null];
    await expect(
      client.saveSmtpTlsReportToPostgresql({
        organizationName: 'Dup Inc.',
        beginDate: '2024-01-01T00:00:00Z',
        endDate: '2024-01-02T00:00:00Z',
        contactInfo: 'admin@dup.com',
        reportId: 'dup-tls-001',
        policies: [],
      }),
    ).rejects.toThrow(
      new AlreadySaved(
        'SMTP TLS report dup-tls-001 from Dup Inc. has already been saved',
      ),
    );
  });

  it('joins a contact_info list before the insert', async () => {
    const { client, connection } = await makeClient();
    pg.state.queue = [1];
    await client.saveSmtpTlsReportToPostgresql({
      organizationName: 'Multi Inc.',
      beginDate: '2024-01-15T00:00:00Z',
      endDate: '2024-01-16T00:00:00Z',
      contactInfo: ['admin@multi.com', 'abuse@multi.com'],
      reportId: 'multi-001',
      policies: [],
    });
    expect(connection.executed[0]?.values[3]).toBe(
      'admin@multi.com, abuse@multi.com',
    );
  });

  it('wraps a recipient parsed as a single address', async () => {
    const { client, connection } = await makeClient();
    pg.state.queue = [null, 1];
    await client.saveFailureReportToPostgresql({
      arrivalDateUtc: '2024-01-15 10:30:00',
      reportedDomain: 'example.com',
      source: { ipAddress: '203.0.113.1' },
      parsedSample: {
        subject: 'Single',
        // 'to' as a lone object rather than a list.
        to: { displayName: 'Solo', address: 'solo@example.com' },
      },
    } as unknown as FailureReport);
    const addresses = connection.executed.filter(call =>
      call.text.includes('dmarc_failure_sample_address'),
    );
    expect(addresses).toHaveLength(1);
    expect(addresses[0]?.values).toContain('solo@example.com');
  });

  it('indexes the Reply-To address', async () => {
    // The Grafana PostgreSQL failure panel aggregates these rows for its
    // 'Reply To' column.
    const { client, connection } = await makeClient();
    pg.state.queue = [null, 1];
    await client.saveFailureReportToPostgresql({
      arrivalDateUtc: '2024-01-15 10:30:00',
      reportedDomain: 'example.com',
      source: { ipAddress: '203.0.113.1' },
      parsedSample: {
        subject: 'Test',
        replyTo: [{ displayName: 'Real One', address: 'real@phish.example' }],
      },
    } as unknown as FailureReport);
    const replyTo = connection.executed
      .filter(
        call =>
          call.text.includes('dmarc_failure_sample_address') &&
          call.values[1] === 'reply_to',
      )
      .map(call => namedParams(call));
    expect(replyTo).toEqual([
      {
        report_id: 1,
        address_type: 'reply_to',
        display_name: 'Real One',
        address: 'real@phish.example',
      },
    ]);
  });

  it('keeps the backward-compatible forensic alias', async () => {
    const { client, connection } = await makeClient();
    pg.state.queue = [null, 1];
    await client.saveForensicReportToPostgresql({
      parsedSample: { subject: 'x' },
    } as unknown as FailureReport);
    expect(
      sqlOf(connection).some(sql =>
        sql.includes('INSERT INTO dmarc_failure_report'),
      ),
    ).toBe(true);
  });
});

describe('PostgreSQL save errors', () => {
  // Driver errors raised mid-save are wrapped in PostgreSQLError, and the
  // transaction is rolled back.
  async function expectWrapped(
    save: (client: PostgreSQLClient) => Promise<void>,
  ): Promise<void> {
    const { client, connection } = await makeClient();
    pg.state.queryError = new Error('db boom');
    await expect(save(client)).rejects.toThrow(new PostgreSQLError('db boom'));
    expect(connection.log.at(-1)).toBe('ROLLBACK');
  }

  it('wraps aggregate save errors', async () => {
    await expectWrapped(client =>
      client.saveAggregateReportToPostgresql({
        reportMetadata: {},
        policyPublished: {},
        records: [],
      } as unknown as AggregateReport),
    );
  });

  it('wraps failure save errors', async () => {
    await expectWrapped(client =>
      client.saveFailureReportToPostgresql({
        parsedSample: {},
        source: {},
      } as unknown as FailureReport),
    );
  });

  it('wraps SMTP TLS save errors', async () => {
    await expectWrapped(client =>
      client.saveSmtpTlsReportToPostgresql({
        policies: [],
      } as unknown as SMTPTLSReport),
    );
  });
});

describe('PostgreSQL values from the report', () => {
  function smtpTlsReport(
    detail: Record<string, unknown>,
    policy: Record<string, unknown> = {},
  ): SMTPTLSReport {
    return {
      organizationName: 'o',
      beginDate: '2024-09-03T00:00:00+16:00',
      endDate: 'Jan 5 2024',
      contactInfo: 'c',
      reportId: 'r',
      policies: [{ policyDomain: 'd', failureDetails: [detail], ...policy }],
    } as unknown as SMTPTLSReport;
  }

  it('binds no NUL, which PostgreSQL rejects in text and JSONB', async () => {
    const { client, connection } = await makeClient();
    await client.saveFailureReportToPostgresql({
      feedbackType: 'auth-failure',
      arrivalDateUtc: '2024-01-01 00:00:00',
      reportedDomain: 'example.com',
      source: { ipAddress: '192.0.2.1' },
      authenticationResults: 'a\u0000b',
      sample: 'sample\u0000',
      parsedSample: {
        subject: 'a\u0000b',
        from: { address: 'x\u0000@example.com' },
        to: [],
        // An escaped backslash before `u0000` is not a NUL.
        headers: { 'x-text': 'c\u0000d\\u0000' },
      },
    } as unknown as FailureReport);

    const bound = connection.executed.flatMap(({ values }) => values);
    for (const value of bound) {
      if (typeof value === 'string') {
        expect(value).not.toContain('\u0000');
        expect(value.replaceAll('\\\\', '')).not.toContain(String.raw`\u0000`);
      }
    }
    expect(bound).toContain('a�b');
    expect(
      bound.some(
        value => typeof value === 'string' && value.includes('\\\\u0000'),
      ),
    ).toBe(true);
  });

  // parsedmarc 11.2.2 rejects such values at parse time; PostgreSQL gets
  // them unchanged (a rejection is a PostgreSQLRejectedReport).
  it('binds the report values unchanged', async () => {
    const { client, connection } = await makeClient();
    const logs = captureLogs();
    try {
      await client.saveSmtpTlsReportToPostgresql(
        smtpTlsReport({
          sendingMtaIp: 'mx.example.com',
          receivingIp: '192.0.2.1',
          failedSessionCount: 2_147_483_648,
        }),
      );
    } finally {
      logs.restore();
    }
    const report = namedParams(connection.executed[0]);
    expect(report.begin_date).toBe('2024-09-03T00:00:00+16:00');
    expect(report.end_date).toBe('Jan 5 2024+00');
    const detail = namedParams(connection.executed[2]);
    expect(detail.sending_mta_ip).toBe('mx.example.com');
    expect(detail.receiving_ip).toBe('192.0.2.1');
    expect(detail.failed_session_count).toBe(2_147_483_648);
    expect(connection.log.at(-1)).toBe('COMMIT');
    expect(logs.output).toEqual([]);
  });

  it('replaces NUL in the items of TEXT[] values', async () => {
    const { client, connection } = await makeClient();
    pg.state.queue = [null, 1];
    await client.saveFailureReportToPostgresql({
      arrivalDateUtc: '2024-01-15 10:30:00',
      authFailure: ['dmarc\u0000x'],
      authenticationMechanisms: ['dkim\u0000'],
      source: {},
      parsedSample: {},
    } as unknown as FailureReport);
    const insert = namedParams(
      connection.executed.find(call =>
        call.text.includes('INSERT INTO dmarc_failure_report'),
      ),
    );
    expect(insert.auth_failure).toEqual(['dmarc\uFFFDx']);
    expect(insert.authentication_mechanisms).toEqual(['dkim\uFFFD']);
  });

  // Ported from test_failure_report_jsonb_values_have_nul_replaced.
  it('replaces NUL in JSONB keys and values', async () => {
    const { client, connection } = await makeClient();
    pg.state.queue = [null, 1];
    const report = {
      arrivalDateUtc: '2024-01-15 10:30:00',
      reportedDomain: 'example.com',
      source: { ipAddress: '203.0.113.1' },
      parsedSample: {
        subject: 'a\u0000b',
        headers: { 'Sub\u0000ject': 'a\u0000b' },
        from: { displayName: 'N\u0000', address: 'x@example.com' },
        to: [{ displayName: null, address: 'y\u0000@example.com' }],
      },
    };
    await client.saveFailureReportToPostgresql(
      report as unknown as FailureReport,
    );
    const insert = namedParams(
      connection.executed.find(call =>
        call.text.includes('INSERT INTO dmarc_failure_report'),
      ),
    );
    expect(JSON.parse(insert.sample_headers as string)).toEqual({
      'Sub\uFFFDject': 'a\uFFFDb',
    });
    expect(JSON.parse(insert.sample_from as string)).toEqual({
      display_name: 'N\uFFFD',
      address: 'x@example.com',
    });
    expect(JSON.parse(insert.sample_to as string)).toEqual([
      { display_name: null, address: 'y\uFFFD@example.com' },
    ]);
    // The input report is not modified.
    expect(report.parsedSample.headers).toEqual({
      'Sub\u0000ject': 'a\u0000b',
    });
  });

  it('turns an unexpected error while saving into PostgreSQLError', async () => {
    const { client, connection } = await makeClient();
    await expect(
      client.saveAggregateReportToPostgresql({
        reportMetadata: { beginDate: 'not-a-date' },
        policyPublished: {},
        records: [],
      } as unknown as AggregateReport),
    ).rejects.toBeInstanceOf(PostgreSQLError);
    expect(connection.log.at(-1)).toBe('ROLLBACK');
  });

  it('does not throw TypeError on values of the wrong type', async () => {
    const { client } = await makeClient();
    await client.saveSmtpTlsReportToPostgresql({
      ...smtpTlsReport({}),
      beginDate: 5,
      contactInfo: { toString: 1 },
    } as unknown as SMTPTLSReport);
  });

  it('sanitizes server errors quoting a reported value', async () => {
    const { client } = await makeClient();
    pg.state.queryError = new Error(
      'invalid input syntax for type inet: "x\nFORGED\u001B[31m"',
    );
    const save = client.saveSmtpTlsReportToPostgresql(smtpTlsReport({}));
    await expect(save).rejects.toThrow(
      new PostgreSQLError(
        'invalid input syntax for type inet: "x\\nFORGED\\x1b[31m"',
      ),
    );
    await expect(save.catch((error: Error) => error.cause)).resolves.toBe(
      pg.state.queryError,
    );
  });

  it('sanitizes the IDs in AlreadySaved', async () => {
    const { client } = await makeClient();
    pg.state.queue = [null, null];
    await expect(
      client.saveSmtpTlsReportToPostgresql({
        ...smtpTlsReport({}),
        reportId: 'a\nb',
      }),
    ).rejects.toThrow(
      new AlreadySaved('SMTP TLS report a\\nb from o has already been saved'),
    );
    await expect(
      client.saveAggregateReportToPostgresql({
        reportMetadata: { reportId: 'a\nb', orgName: 'o\u001B' },
        policyPublished: {},
        records: [],
      } as unknown as AggregateReport),
    ).rejects.toThrow(
      new AlreadySaved(
        'Aggregate report a\\nb from o\\x1b has already been saved',
      ),
    );
  });
});

describe('PostgreSQL query timeout', () => {
  it('bounds each query by default, and 0 turns it off', async () => {
    const { connection } = await makeClient();
    expect(connection.config.query_timeout).toBe(300_000);
    await PostgreSQLClient.create({ host: 'h', queryTimeout: 2 });
    expect(lastConnection().config.query_timeout).toBe(2000);
    await PostgreSQLClient.create({ host: 'h', queryTimeout: 0 });
    expect(lastConnection().config.query_timeout).toBeUndefined();
  });

  it('drops the connection on timeout, and the next save reconnects', async () => {
    const { client, connection } = await makeClient();
    pg.state.queue = [new Error('Query read timeout')];
    const report = {
      organizationName: 'o',
      reportId: 'r',
      policies: [],
    } as unknown as SMTPTLSReport;
    await expect(client.saveSmtpTlsReportToPostgresql(report)).rejects.toThrow(
      new PostgreSQLError('Query read timeout'),
    );
    expect(connection.end).toHaveBeenCalledTimes(1);
    expect(client.closed).toBe(true);

    await client.saveSmtpTlsReportToPostgresql(report);
    expect(pg.state.clients).toHaveLength(2);
    expect(lastConnection().log.at(-1)).toBe('COMMIT');
  });

  it('keeps the connection after any other query error', async () => {
    const { client, connection } = await makeClient();
    pg.state.queue = [new Error('db boom')];
    await expect(
      client.saveSmtpTlsReportToPostgresql({
        policies: [],
      } as unknown as SMTPTLSReport),
    ).rejects.toThrow('db boom');
    expect(connection.end).not.toHaveBeenCalled();
    expect(client.closed).toBe(false);
  });
});

describe('PostgreSQL with real samples', () => {
  // parsedmarc's parsed samples (fixtures/) through the save methods.
  it('saves every aggregate sample', async () => {
    const { client, connection } = await makeClient();
    const reports = loadFixtures('aggregate');
    expect(reports.length).toBeGreaterThan(0);
    for (const report of reports) {
      connection.executed.length = 0;
      await client.saveAggregateReportToPostgresql(
        report as unknown as AggregateReport,
      );
      const records = (report as unknown as AggregateReport).records;
      const recordInserts = connection.executed.filter(call =>
        call.text.includes('INSERT INTO dmarc_aggregate_record ('),
      );
      expect(recordInserts).toHaveLength(records.length);
      for (const call of connection.executed) {
        placeholdersMatchValues(call);
      }
    }
  });

  it('saves every failure sample', async () => {
    const { client, connection } = await makeClient();
    const reports = loadFixtures('failure');
    expect(reports.length).toBeGreaterThan(0);
    for (const report of reports) {
      connection.executed.length = 0;
      pg.state.queue = [null];
      await client.saveFailureReportToPostgresql(
        report as unknown as FailureReport,
      );
      const insert = connection.executed.find(call =>
        call.text.includes('INSERT INTO dmarc_failure_report'),
      );
      const params = namedParams(insert);
      const failure = report as unknown as FailureReport;
      expect(params.reported_domain).toBe(failure.reportedDomain);
      expect(params.source_ip_address).toBe(failure.source.ipAddress);
      expect(params.sample_subject).toBe(failure.parsedSample.subject);
    }
  });

  it('saves every SMTP TLS sample', async () => {
    const { client, connection } = await makeClient();
    const reports = loadFixtures('smtp_tls');
    expect(reports.length).toBeGreaterThan(0);
    for (const report of reports) {
      connection.executed.length = 0;
      await client.saveSmtpTlsReportToPostgresql(
        report as unknown as SMTPTLSReport,
      );
      const { policies } = report as unknown as SMTPTLSReport;
      expect(
        connection.executed.filter(call =>
          call.text.includes('INSERT INTO smtp_tls_policy'),
        ),
      ).toHaveLength(policies.length);
    }
  });
});

describe('integers beyond 2^53', () => {
  // Exact integers reach PostgreSQL, which rejects a count past INTEGER
  // (PostgreSQLRejectedReport); parsedmarc rejects them at parse time.
  it('binds a record count past INTEGER unchanged', async () => {
    const { client, connection } = await makeClient();
    pg.state.queue = [1, 10];
    await client.saveAggregateReportToPostgresql({
      reportMetadata: { orgName: 'o', reportId: 'r' },
      policyPublished: {},
      records: [{ count: 99_999_999_999_999_999_999n }],
    } as unknown as AggregateReport);
    expect(namedParams(connection.executed[1]).message_count).toBe(
      99_999_999_999_999_999_999n,
    );
  });

  it('dumps JSONB values with exact integers', async () => {
    const { client, connection } = await makeClient();
    pg.state.queue = [null, 1];
    await client.saveFailureReportToPostgresql({
      feedbackType: 'auth-failure',
      arrivalDateUtc: '2024-01-15 10:30:00',
      source: { ipAddress: '203.0.113.1' },
      parsedSample: {
        subject: 'Test',
        headers: { 'X-Count': 99_999_999_999_999_999_999n },
        from: { address: 'a@example.com' },
        to: [],
        cc: [],
        bcc: [],
        replyTo: [],
      },
    } as unknown as FailureReport);
    const insert = connection.executed.find(call =>
      call.text.includes('INSERT INTO dmarc_failure_report'),
    );
    expect(insert?.values).toContain('{"X-Count": 99999999999999999999}');
  });
});

/**
 * An error the server sent (pg-protocol's `DatabaseError`): `name` is
 * `error` and it has a `severity`; `code` is the SQLSTATE.
 */
function databaseError(message: string, code?: string): Error {
  return Object.assign(new Error(message), {
    name: 'error',
    severity: 'ERROR',
    code,
  });
}

/** Everything a logged error shows: message, stack and cause chain. */
function rendered(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  while (current instanceof Error) {
    parts.push(current.message, String(current.stack));
    current = current.cause;
  }
  return parts.join('\n');
}

async function failure(promise: Promise<unknown>): Promise<PostgreSQLError> {
  // Two-argument then(): the fulfilled handler's own throw must not be
  // caught as the rejection under test.
  // oxlint-disable-next-line promise/prefer-catch
  const error = await promise.then(
    () => {
      throw new Error('expected a rejection');
    },
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(PostgreSQLError);
  return error as PostgreSQLError;
}

/** Connect a client, capturing the log; returns the log and any error. */
async function connectLogged(
  options: PostgreSQLClientOptions,
): Promise<{ output: string[]; error: unknown }> {
  const logs = captureLogs();
  let error: unknown;
  try {
    await PostgreSQLClient.create(options);
  } catch (caught) {
    error = caught;
  } finally {
    logs.restore();
  }
  return { output: logs.output, error };
}

/** The unverified-server warnings logged while connecting. */
async function tlsWarnings(
  options: PostgreSQLClientOptions,
  env: Record<string, string> = {},
): Promise<string[]> {
  for (const [name, value] of Object.entries(env)) {
    vi.stubEnv(name, value);
  }
  const { output } = await connectLogged(options);
  return output.filter(line => line.includes('does not verify the server'));
}

function caFile(): string {
  const file = path.join(
    mkdtempSync(path.join(tmpdir(), 'tsdmarc-pg-ca-')),
    'ca.pem',
  );
  writeFileSync(file, 'not parsed');
  return file;
}

// Ported from TestPostgreSQLRejectedReport (GHSA-fxr7-7h9q-v949): a value
// PostgreSQL rejects (SQLSTATE class 22, psycopg's DataError) raises
// PostgreSQLRejectedReport naming the report; any other driver error stays a
// plain PostgreSQLError.
describe('TestPostgreSQLRejectedReport', () => {
  const REPORTS = {
    saveAggregateReportToPostgresql: [
      {
        reportMetadata: { orgName: 'Example Inc.', reportId: 'agg-1' },
        policyPublished: {},
        records: [],
      },
      ['aggregate report from Example Inc.', 'agg-1'],
    ],
    saveFailureReportToPostgresql: [
      {
        reportedDomain: 'example.com',
        arrivalDateUtc: '2024-01-15 10:30:00',
        parsedSample: {},
        source: {},
      },
      ['failure report for example.com', '2024-01-15 10:30:00+00'],
    ],
    saveSmtpTlsReportToPostgresql: [
      { organizationName: 'TLS Org', reportId: 'tls-1', policies: [] },
      ['SMTP TLS report from TLS Org', 'tls-1'],
    ],
  } as const;
  type Method = keyof typeof REPORTS;
  const METHODS = Object.keys(REPORTS) as Method[];

  async function save(
    method: Method,
    report: unknown,
    error: Error,
  ): Promise<PostgreSQLError> {
    const { client, connection } = await makeClient();
    pg.state.queryError = error;
    const caught = await failure(
      (client[method] as (report: unknown) => Promise<void>)(report),
    );
    expect(connection.log.at(-1)).toBe('ROLLBACK');
    return caught;
  }

  it.each(METHODS)(
    'test_data_error_raises_rejected_report_naming_the_report (%s)',
    async method => {
      const [report, expected] = REPORTS[method];
      const driverError = databaseError(
        'invalid input syntax for type inet: "x"',
        '22P02',
      );
      const error = await save(method, report, driverError);
      expect(error).toBeInstanceOf(PostgreSQLRejectedReport);
      expect(error.name).toBe('PostgreSQLRejectedReport');
      expect(error.message.startsWith('PostgreSQL rejected a value')).toBe(
        true,
      );
      for (const part of expected) {
        expect(error.message).toContain(part);
      }
      expect(error.message).toContain('invalid input syntax for type inet');
      expect(error.cause).toBe(driverError);
    },
  );

  it('test_rejected_report_message_escapes_line_breaks', async () => {
    const error = await save(
      'saveAggregateReportToPostgresql',
      {
        reportMetadata: { orgName: 'Evil\r\nFAKE', reportId: '1' },
        policyPublished: {},
        records: [],
      },
      databaseError('bad value\nFAKE', '22023'),
    );
    expect(error.message).not.toContain('\n');
    expect(error.message).not.toContain('\r');
    expect(error.message).toContain('Evil\\r\\nFAKE');
    expect(error.message).toBe(
      'PostgreSQL rejected a value of the aggregate report from Evil\\r\\nFAKE with ID 1: bad value\\nFAKE',
    );
  });

  it.each(METHODS)(
    'test_rejected_report_message_truncates_long_driver_text (%s)',
    async method => {
      const [report, expected] = REPORTS[method];
      const driverText = `invalid input syntax for type inet: "${'A'.repeat(5000)}"`;
      const error = await save(
        method,
        report,
        databaseError(driverText, '22P02'),
      );
      expect(error).toBeInstanceOf(PostgreSQLRejectedReport);
      for (const part of expected) {
        expect(error.message).toContain(part);
      }
      expect(error.message.endsWith(`: ${driverText.slice(0, 200)}...`)).toBe(
        true,
      );
      expect(error.message).not.toContain('A'.repeat(201));
    },
  );

  it('test_rejected_report_message_truncates_before_escaping', async () => {
    const error = await save(
      'saveAggregateReportToPostgresql',
      REPORTS.saveAggregateReportToPostgresql[0],
      databaseError(`${'x'.repeat(199)}\n${'\r'.repeat(50)}`, '22P02'),
    );
    expect(error.message.endsWith(`: ${'x'.repeat(199)}\\n...`)).toBe(true);
    expect(error.message).not.toContain('\\r');
  });

  it('counts characters, not UTF-16 units, like Python', async () => {
    const error = await save(
      'saveAggregateReportToPostgresql',
      REPORTS.saveAggregateReportToPostgresql[0],
      databaseError('\u{1F600}'.repeat(200), '22P02'),
    );
    expect(error.message.endsWith(`: ${'\u{1F600}'.repeat(200)}`)).toBe(true);
  });

  it('test_rejected_report_message_keeps_short_driver_text_whole', async () => {
    const error = await save(
      'saveAggregateReportToPostgresql',
      REPORTS.saveAggregateReportToPostgresql[0],
      databaseError('x'.repeat(200), '22P02'),
    );
    expect(error.message.endsWith(`: ${'x'.repeat(200)}`)).toBe(true);
  });

  it.each(METHODS)(
    'test_other_driver_error_stays_plain_postgresql_error (%s)',
    async method => {
      const [report] = REPORTS[method];
      for (const driverError of [
        databaseError('server closed', '08006'),
        // Node's errno name is not a SQLSTATE class.
        Object.assign(new Error('server closed'), { code: '22ABC' }),
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- one case at a time
        const error = await save(method, report, driverError);
        expect(error).not.toBeInstanceOf(PostgreSQLRejectedReport);
        expect(error.message).toBe('server closed');
      }
    },
  );
});

/** Ported from `_SECRET_CONNECTION_STRINGS`. */
const SECRET_CONNECTION_STRINGS: readonly [string, readonly string[]][] = [
  ['postgresql://u:SECRETX/x@db.invalid/d', ['SECRETX']],
  ['postgresql://127.0.0.1:SECRETX/x@db.invalid/d', ['SECRETX']],
  ['postgresql://u:pa?sslmode=SECRETX/x@db.invalid/d', ['SECRETX']],
  ['postgresql://u:pa@ss-SECRETX,@db.invalid/d', ['SECRETX', 'ss-']],
  ['postgresql://u:s3c@pw@db.example/d', ['s3c', 'pw@']],
  [
    "host=db.invalid password='SEC RETX' port=notanumber",
    ['SEC RETX', 'SEC', 'RETX'],
  ],
];

const WITHHELD_FAILURE =
  "PostgreSQL connection failed (details withheld because the connection string may include the password; use the separate host, port, user, password and database settings to see the driver's message)";

// Ported from TestConnectionStringDetailsWithheld (GHSA-xvp7-7762-gx9g): with
// a connection string nothing derived from it is logged or raised.
describe('TestConnectionStringDetailsWithheld', () => {
  function assertNothingLeaks(
    dsn: string,
    secrets: readonly string[],
    error: PostgreSQLError,
    output: string[],
  ): void {
    const text = `${rendered(error)}\n${output.join('\n')}`;
    for (const secret of [dsn, ...secrets]) {
      expect(text).not.toContain(secret);
    }
    expect(error.cause).toBeUndefined();
  }

  it.each(SECRET_CONNECTION_STRINGS)(
    'test_secret_never_logged_or_raised_with_the_early_refusal: %s',
    async (dsn, secrets) => {
      pg.state.connectError = new Error(
        `invalid integer value "${secrets[0]}" for connection option "port"`,
      );
      const { output, error } = await connectLogged({ connectionString: dsn });
      assertNothingLeaks(dsn, secrets, error as PostgreSQLError, output);
    },
  );

  // With the shape check off, every string reaches the libpq rules or pg,
  // whose errors quote the secret, and the fixed message still holds.
  it.each(SECRET_CONNECTION_STRINGS)(
    'test_secret_never_logged_or_raised_without_the_early_refusal: %s',
    async (dsn, secrets) => {
      earlyRefusal.enabled = false;
      pg.state.connectError = new Error(
        `connection is bad: invalid integer value "${secrets[0]}" for connection option "port"`,
      );
      const { output, error } = await connectLogged({ connectionString: dsn });
      expect(error).toBeInstanceOf(PostgreSQLError);
      expect((error as Error).message).toBe(WITHHELD_FAILURE);
      assertNothingLeaks(dsn, secrets, error as PostgreSQLError, output);
    },
  );

  it.each([
    ['28P01', ' [SQLSTATE 28P01]'],
    [undefined, ''],
    ['', ''],
    ['28P01; DROP', ''],
    ['28p01', ''],
  ])(
    'test_sqlstate_is_appended_only_when_well_formed (%j)',
    async (code, suffix) => {
      pg.state.connectError = databaseError(
        'password authentication failed for user "SECRETX"',
        code,
      );
      const error = await failure(
        PostgreSQLClient.create({
          connectionString: 'host=db.example password=SECRETX',
        }),
      );
      expect(error.message).toBe(WITHHELD_FAILURE + suffix);
      expect(error.message).not.toContain('SECRETX');
      expect(error.message).not.toContain('DROP');
    },
  );

  it('takes a SQLSTATE only from a server error, not an errno name', async () => {
    pg.state.connectError = Object.assign(new Error('write EPIPE SECRETX'), {
      code: 'EPIPE',
      syscall: 'write',
    });
    const error = await failure(
      PostgreSQLClient.create({ connectionString: 'host=db.example' }),
    );
    expect(error.message).toBe(WITHHELD_FAILURE);
  });

  it('test_separate_arguments_keep_the_driver_message', async () => {
    pg.state.connectError = databaseError(
      'connection to "postgresql://u:PGSECRET@db.example/x" failed: Connection refused',
      '08001',
    );
    const error = await failure(
      PostgreSQLClient.create({ host: 'db.example', sslmode: 'require' }),
    );
    expect(error.message).toBe(
      'connection to "postgresql://u:***@db.example/x" failed: Connection refused',
    );
    expect(error.cause).toBeUndefined();
  });

  // Not the driver's own error: one JS raised for a value it could not
  // handle, which can quote that value.
  it.each([
    [
      { connectionString: 'host=db.invalid password=SECRETX' },
      WITHHELD_FAILURE,
    ],
    [
      { host: 'db.invalid', user: 'u', password: 'SECRETX' },
      'PostgreSQL connection failed: a connection setting could not be passed to the driver (details withheld because they may include the password)',
    ],
  ])(
    'test_non_driver_connect_errors_are_withheld (%j)',
    async (options, message) => {
      for (const thrown of [
        new TypeError('password=SECRETX'),
        new RangeError('SECRETX'),
        'SECRETX',
      ]) {
        pg.state.connectError = thrown as Error;
        // oxlint-disable-next-line no-await-in-loop -- one case at a time
        const { output, error } = await connectLogged({
          ...options,
          sslmode: 'require',
        });
        expect((error as Error).message).toBe(message);
        expect(`${rendered(error)}\n${output.join('\n')}`).not.toContain(
          'SECRETX',
        );
        expect((error as Error).cause).toBeUndefined();
      }
    },
  );

  it.each([
    ['42704', ' [SQLSTATE 42704]'],
    ['bad', ''],
  ])(
    'test_create_tables_error_withheld_with_a_connection_string (%s)',
    async (code, suffix) => {
      const client = await PostgreSQLClient.create({
        connectionString:
          "host=db.invalid password=pw options='-c default_tablespace=SECRETX'",
        sslmode: 'require',
      });
      pg.state.queryError = databaseError(
        'tablespace "SECRETX" does not exist',
        code,
      );
      const logs = captureLogs();
      const error = await failure(client.createTables()).finally(() =>
        logs.restore(),
      );
      expect(error.message).toBe(
        `PostgreSQL table creation failed (details withheld because the connection string may include the password; use the separate host, port, user, password and database settings to see the server's message)${suffix}`,
      );
      expect(`${rendered(error)}\n${logs.output.join('\n')}`).not.toContain(
        'SECRETX',
      );
      expect(error.cause).toBeUndefined();
      expect(lastConnection().log).toEqual(['BEGIN', 'SQL', 'ROLLBACK']);
    },
  );

  it('test_create_tables_error_kept_with_the_separate_settings', async () => {
    const client = await PostgreSQLClient.create({
      host: 'db.invalid',
      user: 'u',
      password: 'pw',
      sslmode: 'require',
    });
    pg.state.queryError = databaseError(
      'tablespace "t" does not exist (postgresql://u:SECRETX@db/d)',
      '42704',
    );
    const error = await failure(client.createTables());
    expect(error.message).toBe(
      'tablespace "t" does not exist (postgresql://u:***@db/d)',
    );
    expect(rendered(error)).not.toContain('SECRETX');
  });

  // test_real_psycopg_withholds_a_password_parsed_as_the_port: the libpq
  // rules fail on the port "SECRETX" before any network I/O.
  it('test_real_parser_withholds_a_password_parsed_as_the_port', async () => {
    earlyRefusal.enabled = false;
    const dsn = 'postgresql://127.0.0.1:SECRETX/x@db.invalid/d';
    const { output, error } = await connectLogged({ connectionString: dsn });
    expect((error as Error).message).toBe(WITHHELD_FAILURE);
    expect(`${rendered(error)}\n${output.join('\n')}`).not.toContain('SECRETX');
    expect(pg.state.clients).toHaveLength(0);
  });

  it('withholds the details in the prefer fallback line too', async () => {
    pg.state.connectErrors = [new Error('TLS error quoting SECRETX')];
    const { output } = await connectLogged({
      connectionString: 'host=db.example password=SECRETX sslmode=prefer',
    });
    expect(output.join('\n')).not.toContain('SECRETX');
    expect(output).toContain(
      'WARNING:tsdmarc:PostgreSQL connection failed (details withheld because the connection string may include the password); retrying without TLS: credentials and reports will travel unencrypted (sslmode=verify-full refuses this and verifies the server)',
    );
  });
});

/** A password with the characters that end a URL's authority early. */
const TLS_TEST_PASSWORD = 's3c/r?t#pw';

// Ported from TestPostgreSQLTLS (GHSA-xvp7-7762-gx9g).
describe('TestPostgreSQLTLS', () => {
  it('test_default_sslmode_is_require_with_host', async () => {
    await PostgreSQLClient.create({
      host: 'db.example',
      user: 'u',
      password: 'pw',
      database: 'd',
    });
    expect(pg.state.clients.map(client => client.config.ssl)).toEqual([
      { rejectUnauthorized: false },
    ]);
    expect(lastConnection().config).toMatchObject({
      host: 'db.example',
      password: 'pw',
    });
  });

  it('test_default_sslmode_is_require_with_connection_string', async () => {
    await PostgreSQLClient.create({
      connectionString: 'host=db.example user=u',
    });
    expect(pg.state.clients.map(client => client.config.ssl)).toEqual([
      { rejectUnauthorized: false },
    ]);
  });

  it('test_explicit_sslmode_and_sslrootcert_pass_through', async () => {
    const ca = caFile();
    await PostgreSQLClient.create({
      host: 'db.example',
      sslmode: 'verify-full',
      sslrootcert: ca,
    });
    const ssl = lastConnection().config.ssl as Record<string, unknown>;
    expect(ssl).toEqual({
      rejectUnauthorized: true,
      ca: Buffer.from('not parsed'),
    });
  });

  it('test_explicit_sslmode_overrides_connection_string_and_environment', async () => {
    vi.stubEnv('PGSSLMODE', 'disable');
    await PostgreSQLClient.create({
      connectionString: 'host=db.example sslmode=prefer',
      sslmode: 'verify-ca',
      sslrootcert: caFile(),
    });
    // One attempt, verifying the chain only (verify-ca).
    expect(pg.state.clients).toHaveLength(1);
    const ssl = lastConnection().config.ssl as Record<string, unknown>;
    expect(ssl.rejectUnauthorized).toBe(true);
    expect(ssl.checkServerIdentity).toBeTypeOf('function');
  });

  it('applies sslcert and sslkey over the connection string as well', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'tsdmarc-pg-cert-'));
    const cert = path.join(directory, 'client.crt');
    const key = path.join(directory, 'client.key');
    writeFileSync(cert, 'CERT');
    writeFileSync(key, 'KEY', { mode: 0o600 });
    await PostgreSQLClient.create({
      connectionString:
        'host=db.example sslcert=/nonexistent sslkey=/nonexistent',
      sslcert: cert,
      sslkey: key,
    });
    expect(lastConnection().config.ssl).toMatchObject({
      cert: Buffer.from('CERT'),
      key: Buffer.from('KEY'),
    });
  });

  it('test_connection_string_sslmode_is_left_to_libpq', async () => {
    await PostgreSQLClient.create({
      connectionString: 'host=db.example sslmode=verify-full user=u',
      sslrootcert: caFile(),
    });
    const ssl = lastConnection().config.ssl as Record<string, unknown>;
    expect(ssl.rejectUnauthorized).toBe(true);
    expect(ssl.checkServerIdentity).toBeUndefined();
  });

  it('test_pgsslmode_environment_is_left_to_libpq', async () => {
    vi.stubEnv('PGSSLMODE', 'disable');
    await PostgreSQLClient.create({ host: 'db.example' });
    expect(lastConnection().config.ssl).toBe(false);
  });

  it('test_malformed_connection_string_withheld_before_connecting', async () => {
    const dsn = `host=db.example ${TLS_TEST_PASSWORD}`;
    const error = await failure(
      PostgreSQLClient.create({ connectionString: dsn }),
    );
    expect(pg.state.clients).toHaveLength(0);
    expect(error.message).toContain('Invalid PostgreSQL connection_string');
    for (const secret of [dsn, TLS_TEST_PASSWORD, 's3c']) {
      expect(rendered(error)).not.toContain(secret);
    }
    expect(error.cause).toBeUndefined();
  });

  it.each([
    [{ host: 'db.example' }, 'require'],
    [{ host: 'db.example', sslmode: 'require' }, 'require'],
    [{ host: 'db.example', sslmode: 'prefer' }, 'prefer'],
    [{ connectionString: 'host=db.example' }, 'require'],
    [{ host: 'localhost,db.example' }, 'require'],
    [{ host: '192.0.2.10' }, 'require'],
  ] as const)(
    'test_warning_for_remote_host_without_verification (%j)',
    async (options, mode) => {
      const output = await tlsWarnings(options);
      expect(output).toHaveLength(1);
      if ('connectionString' in options) {
        expect(output[0]).toContain(
          `The PostgreSQL connection_string does not verify the server certificate (sslmode is ${mode});`,
        );
      } else {
        expect(output[0]).toContain(
          `uses sslmode=${mode}, which does not verify`,
        );
      }
      expect(output[0]).toContain('set [postgresql] sslmode = verify-full');
    },
  );

  // tsdmarc doesn't support hostaddr (it connects to host, with a warning),
  // so the host it checks is the one it connects to.
  it.each([['hostaddr=192.0.2.10'], ['host=localhost hostaddr=203.0.113.5']])(
    'checks host, not the unsupported hostaddr (%s)',
    async dsn => {
      expect(await tlsWarnings({ connectionString: dsn })).toEqual([]);
    },
  );

  it('test_warning_names_the_host_but_no_credential', async () => {
    const output = (
      await tlsWarnings({
        host: 'db.example',
        user: 'dmarcuser',
        password: TLS_TEST_PASSWORD,
      })
    ).join('\n');
    expect(output).toContain('PostgreSQL connection to db.example uses');
    for (const secret of [TLS_TEST_PASSWORD, 's3c', 'dmarcuser']) {
      expect(output).not.toContain(secret);
    }
  });

  it.each([[{}], [{ PGHOST: 'pghost.example' }]])(
    'test_connection_string_warning_names_no_value_from_the_string (%j)',
    async env => {
      const dsn = `host=db.example user=dmarcuser password='${TLS_TEST_PASSWORD}'`;
      const output = (await tlsWarnings({ connectionString: dsn }, env)).join(
        '\n',
      );
      expect(output).toContain(
        'The PostgreSQL connection_string does not verify the server certificate (sslmode is require)',
      );
      for (const value of [
        'db.example',
        'pghost.example',
        TLS_TEST_PASSWORD,
        's3c',
        'dmarcuser',
        dsn,
      ]) {
        expect(output).not.toContain(value);
      }
    },
  );

  it.each([
    ['host=db.example sslmode=verfy-full', ['db.example', 'verfy']],
    [
      'postgresql://u:pa?sslmode=SECRETX/x@db.invalid/d',
      ['SECRETX', 'db.invalid', 'x@'],
    ],
  ])(
    'test_connection_string_warning_prints_only_a_recognized_mode (%s)',
    async (dsn, secrets) => {
      earlyRefusal.enabled = false;
      const output = (await tlsWarnings({ connectionString: dsn })).join('\n');
      expect(output).toContain('(sslmode is not a recognized value)');
      for (const secret of secrets) {
        expect(output).not.toContain(secret);
      }
    },
  );

  it.each([
    [{ host: 'pw@db.example' }, {}],
    [{ host: 'pw@db.example,h2.example' }, {}],
    [{}, { PGHOST: 'pw@db.example' }],
  ])(
    'test_warning_masks_a_host_with_an_at_sign (%j %j)',
    async (options, env) => {
      const output = (await tlsWarnings(options, env)).join('\n');
      expect(output).toContain('PostgreSQL connection to ***@db.example');
      expect(output).not.toContain('pw@');
    },
  );

  const UNENCODED: readonly [string, readonly string[]][] = [
    ['postgresql://u:s3c@pw:x@db.example/d', ['s3c', 'pw', 'x@db']],
    ['postgresql://u:s3c@pw/x@db.example/d', ['s3c', 'pw', 'x@db']],
    ['postgresql://u:s3c@p,w@db.example/d', ['s3c', 'p,w']],
    ['postgresql://u:s3c@pw@db.example/d', ['s3c', 'pw']],
    // An "@" at the start of a host-list entry names an abstract socket.
    ['postgresql://u:pa@ss-SECRETX,@db.invalid/d', ['SECRETX', 'ss-', 'pa@ss']],
    // The fragment lands in a query parameter.
    ['postgresql://u:a@b?sslmode=require@db/d', ['a@b', 'sslmode=require']],
    ['postgresql://u:a@b?sslrootcert=SECRET@db', ['SECRET', 'a@b']],
    // An unencoded "/" in the password ends the authority.
    ['postgresql://u:SECRETX/x@db.invalid/d', ['SECRETX']],
    ['postgresql://127.0.0.1:SECRETX/x@db.invalid/d', ['SECRETX']],
    ['postgresql://u:pa?sslmode=SECRETX/x@db.invalid/d', ['SECRETX']],
    ['postgresql://u:SECRETX/x?sslrootcert=a@b', ['SECRETX']],
    ['postgresql://u/x:SECRETX@db.invalid/d', ['SECRETX']],
    ['postgresql://u:/SECRETX@db.invalid/d', ['SECRETX']],
    ['postgresql://u:12345/x@db.invalid/d', ['12345']],
    // Case and leading whitespace do not hide the URI form.
    [' PostgreSQL://u:s3c@pw@db.example/d', ['s3c', 'pw']],
  ];

  it.each(
    UNENCODED.flatMap(([dsn, secrets]) =>
      [undefined, 'verify-full'].map(
        sslmode => [dsn, secrets, sslmode] as const,
      ),
    ),
  )(
    'test_unencoded_at_in_connection_string_is_refused (%s, %s)',
    async (dsn, secrets, sslmode) => {
      const { output, error } = await connectLogged({
        connectionString: dsn,
        sslmode,
      });
      expect(output).toEqual([]);
      expect(pg.state.clients).toHaveLength(0);
      expect(error).toBeInstanceOf(PostgreSQLError);
      const { message } = error as Error;
      expect(message).toBe(
        'PostgreSQL connection_string appears to have an unencoded "@" or "/" in its user name, password or database name (details withheld because they may include the password); percent-encode "@" as %40 and "/" as %2F, or use the separate host, port, user, password and database settings',
      );
      for (const secret of [dsn, ...secrets]) {
        expect(rendered(error)).not.toContain(secret);
      }
      expect((error as Error).cause).toBeUndefined();
    },
  );

  it('test_unencoded_at_is_refused_on_reconnect', async () => {
    const client = new PostgreSQLClient({
      connectionString: 'postgresql://u:s3c@pw@db.example/d',
      sslmode: 'verify-full',
    });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one attempt at a time
      const error = await failure(client.connect());
      expect(error.message).toContain('unencoded "@"');
    }
    expect(pg.state.clients).toHaveLength(0);
  });

  it('test_percent_encoded_at_in_password_connects', async () => {
    await PostgreSQLClient.create({
      connectionString: 'postgresql://u:s3c%40pw@db.example/d',
      sslmode: 'disable',
    });
    expect(lastConnection().config).toMatchObject({
      host: 'db.example',
      password: 's3c@pw',
    });
  });

  it.each([
    // test_percent_encoded_at_elsewhere_in_uri_connects
    'postgresql://u@%40pgsock/d',
    'postgresql://u:pw@/d?host=%40pgsock',
    'postgresql://u:pw@db.example/d?sslrootcert=a%40b',
    'postgresql://u:p%2Fw@db.example/d',
    // test_legitimate_connection_strings_are_not_refused
    'postgresql://u:p%40w@db.invalid/d',
    'postgresql://u@db.invalid/d',
    'postgresql://db.invalid/d?sslrootcert=/home/a@b/ca.pem',
    'postgresql://db.invalid:5432/d?sslrootcert=/home/a@b/ca.pem',
    'postgresql://u:p@db.invalid/d?sslrootcert=/home/a@b/ca.pem',
    'postgresql://u:p@db.invalid?sslrootcert=/home/a@b/ca.pem',
    'postgresql:///d?host=/tmp',
    'postgresql://u:pw@%40sock/d',
    'postgresql://u:p@db.invalid/d%40x',
    'postgresql://[::1]:5432/d',
    'postgresql://u:p@[::1]:5432/d',
    'postgresql://u:pa?x@db.invalid/d',
    'dbname=a@b host=db.invalid',
    'hostaddr=pw@db.invalid',
    // test_abstract_socket_host_in_connection_string_is_allowed
    'host=@pgsock dbname=d',
  ])('connects with a legitimate connection string: %s', async dsn => {
    await PostgreSQLClient.create({
      connectionString: dsn,
      sslmode: 'disable',
    });
    expect(pg.state.clients).toHaveLength(1);
  });

  // Host lists are not refused as unencoded, but tsdmarc doesn't support
  // several hosts.
  it.each([
    'postgresql://u:p@h1.invalid:5432,h2.invalid:5433/d',
    'host=pw@db.invalid,h2.invalid',
    'host=db.example,@pgsock dbname=d',
  ])('refuses a host list, not as unencoded: %s', async dsn => {
    const error = await failure(
      PostgreSQLClient.create({ connectionString: dsn, sslmode: 'disable' }),
    );
    expect(error.message).toBe(WITHHELD_FAILURE);
  });

  it('test_warning_host_and_mode_come_from_the_environment', async () => {
    let output = await tlsWarnings(
      {},
      { PGHOST: 'db.example', PGSSLMODE: 'allow' },
    );
    expect(output[0]).toContain('connection to db.example uses sslmode=allow');
    vi.unstubAllEnvs();
    output = await tlsWarnings(
      { connectionString: 'host=db.example sslmode=disable' },
      { PGSSLMODE: 'prefer' },
    );
    expect(output[0]).toContain('(sslmode is disable)');
    vi.unstubAllEnvs();
    // PGHOST decides that a connection string without a host is remote, but
    // is not named.
    output = await tlsWarnings(
      { connectionString: 'dbname=d' },
      { PGHOST: 'pghost.example' },
    );
    expect(output[0]).toContain('(sslmode is require)');
    expect(output[0]).not.toContain('pghost.example');
  });

  it('test_warning_host_is_escaped', async () => {
    const output = await tlsWarnings({ host: 'db.example\nforged' });
    expect(output[0]).toContain('db.example\\nforged');
    expect(output[0]).not.toContain('\nforged');
  });

  it.each([
    [{ host: '127.0.0.1' }],
    [{ host: '127.0.0.53' }],
    [{ host: '::1' }],
    [{ host: '::ffff:127.0.0.1' }],
    [{ host: 'localhost' }],
    [{ host: 'LocalHost' }],
    [{ host: '/var/run/postgresql' }],
    [{ host: '@abstract' }],
    [{ host: 'localhost,::1,/tmp' }],
    [{ host: null }],
    [{ connectionString: 'dbname=dmarc' }],
    [{ connectionString: 'postgresql:///dmarc' }],
    [{ host: 'db.example', sslmode: 'verify-full' }],
    [{ host: 'db.example', sslmode: 'verify-ca' }],
    [{ host: 'db.example', sslrootcert: 'system' }],
    [{ connectionString: 'host=db.example sslmode=verify-full' }],
  ])(
    'test_no_warning_for_local_or_verified_connections (%j)',
    async options => {
      expect(await tlsWarnings(options)).toEqual([]);
    },
  );

  it('test_no_warning_for_local_or_verified_connections (PGSSLMODE)', async () => {
    expect(
      await tlsWarnings({ host: 'db.example' }, { PGSSLMODE: 'verify-full' }),
    ).toEqual([]);
  });

  it('test_no_warning_for_require_with_an_existing_root_certificate', async () => {
    const ca = caFile();
    expect(await tlsWarnings({ host: 'db.example', sslrootcert: ca })).toEqual(
      [],
    );
    expect(
      await tlsWarnings({
        host: 'db.example',
        sslmode: 'require',
        sslrootcert: ca,
      }),
    ).toEqual([]);
    expect(
      await tlsWarnings({
        connectionString: `host=db.example sslrootcert=${ca}`,
      }),
    ).toEqual([]);
    expect(
      await tlsWarnings({ host: 'db.example' }, { PGSSLROOTCERT: ca }),
    ).toEqual([]);
    vi.unstubAllEnvs();
    const missing = path.join(path.dirname(ca), 'missing.pem');
    let output = await tlsWarnings({
      host: 'db.example',
      sslrootcert: missing,
    });
    expect(output[0]).toContain('uses sslmode=require');
    output = await tlsWarnings({
      host: 'db.example',
      sslmode: 'prefer',
      sslrootcert: ca,
    });
    expect(output[0]).toContain('uses sslmode=prefer');
  });

  it('test_warning_is_logged_once_not_on_reconnect', async () => {
    const logs = captureLogs();
    try {
      const client = await PostgreSQLClient.create({ host: 'db.example' });
      lastConnection().emitter.emit('error', new Error('terminating'));
      await client.saveSmtpTlsReportToPostgresql({
        policies: [],
      } as unknown as SMTPTLSReport);
    } finally {
      logs.restore();
    }
    expect(pg.state.clients).toHaveLength(2);
    expect(lastConnection().config.ssl).toEqual({ rejectUnauthorized: false });
    expect(
      logs.output.filter(line => line.includes('does not verify the server')),
    ).toHaveLength(1);
  });

  it("words pg's TLS refusal like libpq", async () => {
    pg.state.connectError = new Error(
      'The server does not support SSL connections',
    );
    const error = await failure(
      PostgreSQLClient.create({ host: 'db.example' }),
    );
    expect(error.message).toBe(
      'server does not support SSL, but SSL was required',
    );
    expect(pg.state.clients).toHaveLength(1);
  });
});
