// Ported from tests/test_postgres.py:
// TestPostgreSQLTLS.test_real_psycopg_sends_nothing_after_tls_is_declined,
// with the real pg driver against a loopback server that declines TLS.

import { mkdtempSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { PostgreSQLClient, PostgreSQLError } from './index';

/** PostgreSQL protocol request codes ("Message Formats"). */
const SSL_REQUEST_CODE = 80_877_103;
const GSSENC_REQUEST_CODE = 80_877_104;
const REQUEST_LENGTH = 8;
const IDLE_MS = 1000;
const PASSWORD = 's3c/r?t#pw';

interface Observed {
  sslRequested: boolean;
  afterRefusal: Buffer;
  startup: Buffer;
}

/**
 * A one-connection loopback server that declines encryption: it answers an
 * SSLRequest (or a GSSENCRequest) with "N", then records every byte the
 * client sends until the client closes or 1 s passes. A first message that is
 * not such a request is a startup packet, recorded the same way. No
 * authentication request is ever sent, so the client fails.
 */
async function tlsDecliningServer(): Promise<{
  port: number;
  observed: Promise<Observed>;
  server: Server;
}> {
  let resolveObserved: (observed: Observed) => void = () => undefined;
  const observed = new Promise<Observed>(resolve => {
    resolveObserved = resolve;
  });
  const server = createServer((socket: Socket) => {
    const result: Observed = {
      sslRequested: false,
      afterRefusal: Buffer.alloc(0),
      startup: Buffer.alloc(0),
    };
    let buffered = Buffer.alloc(0);
    let recording: 'afterRefusal' | 'startup' | null = null;
    let idle: NodeJS.Timeout | undefined;
    const finish = (): void => {
      clearTimeout(idle);
      socket.destroy();
      resolveObserved(result);
    };
    const restartIdle = (): void => {
      clearTimeout(idle);
      idle = setTimeout(finish, IDLE_MS);
    };
    socket.on('data', (chunk: Buffer) => {
      if (recording !== null) {
        result[recording] = Buffer.concat([result[recording], chunk]);
        restartIdle();
        return;
      }
      buffered = Buffer.concat([buffered, chunk]);
      while (recording === null && buffered.length >= REQUEST_LENGTH) {
        const length = buffered.readInt32BE(0);
        const code = buffered.readInt32BE(4);
        if (length === REQUEST_LENGTH && code === GSSENC_REQUEST_CODE) {
          socket.write('N');
          buffered = buffered.subarray(REQUEST_LENGTH);
        } else if (length === REQUEST_LENGTH && code === SSL_REQUEST_CODE) {
          result.sslRequested = true;
          socket.write('N');
          recording = 'afterRefusal';
          result.afterRefusal = buffered.subarray(REQUEST_LENGTH);
        } else {
          recording = 'startup';
          result.startup = buffered;
        }
      }
      if (recording !== null) {
        restartIdle();
      }
    });
    socket.on('close', finish);
    socket.on('error', () => undefined);
  });
  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('no port');
  }
  return { port: address.port, observed, server };
}

beforeEach(() => {
  // Keep the developer's ~/.postgresql and PG* variables out of the test.
  vi.stubEnv('HOME', mkdtempSync(path.join(tmpdir(), 'tsdmarc-pg-home-')));
  for (const name of [
    'PGHOST',
    'PGPORT',
    'PGSSLMODE',
    'PGSSLROOTCERT',
    'PGSSLCERT',
    'PGSSLKEY',
    'PGCONNECT_TIMEOUT',
  ]) {
    vi.stubEnv(name, undefined);
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
});

it('test_real_pg_sends_nothing_after_tls_is_declined', async () => {
  // With the default sslmode, the client gives up when the server answers
  // the SSLRequest with "N": no startup packet (which names the user), let
  // alone a password, follows.
  let { port, observed, server } = await tlsDecliningServer();
  const error: unknown = await PostgreSQLClient.create({
    host: '127.0.0.1',
    port,
    user: 'u',
    password: PASSWORD,
    database: 'd',
  }).catch((caught: unknown) => caught);
  let result = await observed;
  server.close();
  expect(error).toBeInstanceOf(PostgreSQLError);
  const { message } = error as Error;
  expect(message).toContain('SSL');
  expect(message).not.toContain(PASSWORD);
  expect(message).not.toContain('s3c');
  expect(result.sslRequested).toBe(true);
  expect(result.afterRefusal).toEqual(Buffer.alloc(0));

  // The same server with sslmode=disable receives the startup packet, so
  // the server does observe what it claims to.
  ({ port, observed, server } = await tlsDecliningServer());
  const client = new PostgreSQLClient({
    host: '127.0.0.1',
    port,
    user: 'u',
    password: PASSWORD,
    database: 'd',
    sslmode: 'disable',
    connectTimeout: 2,
  });
  await client.connect().catch(() => undefined);
  result = await observed;
  server.close();
  expect(result.sslRequested).toBe(false);
  expect(result.startup.includes(Buffer.from('user\u0000u\u0000'))).toBe(true);
}, 20_000);
