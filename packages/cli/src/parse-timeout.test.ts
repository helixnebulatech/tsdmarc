// parsedmarc 11.3.0's `[general] parse_timeout` and `[mailbox]
// attempts_file` in the CLI (tests/test_cli.py: TestParseTimeoutOption,
// test_mailbox_attempts_file_*, TestSecondCtrlCKillsTheWorkers and the
// standard output cases of TestOutputDestinationExceptionsMarkTheBatchUnsaved),
// and the reports from files saved when a mailbox run ends in a ParserError.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { IMAPConnection } from '@tsdmarc/imap';
import * as tsdmarc from 'tsdmarc';
import {
  captureLogs,
  fileTimeoutResult,
  logger,
  ParserError,
  type ParsedReport,
} from 'tsdmarc';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as config from './config';
import { loadConfig, parseConfig } from './config';
import { ConfigParser } from './configparser';
import * as core from './core';
import { ConfigurationError } from './errors';
import { cliProcess, main } from './main';
import { type CliOptions, createOptions } from './options';
import * as outputs from './outputs';
import { processReports, stdout } from './process-reports';

const SAMPLE = fileURLToPath(
  new URL(
    '../../../samples/aggregate/!example.com!1538204542!1538463818.xml',
    import.meta.url,
  ),
);
const TWILIGHT = fileURLToPath(
  new URL('../../../samples/aggregate/twilight.eml', import.meta.url),
);

type Signal = 'SIGHUP' | 'SIGTERM' | 'SIGINT';
const SIGNALS: readonly Signal[] = ['SIGHUP', 'SIGTERM', 'SIGINT'];
let baselineListeners = new Map<Signal, Set<unknown>>();
let tmpDir = '';

/** Deliver `signal` to the listeners main() installed (not vitest's own). */
function sendSignal(signal: Signal): void {
  const baseline = baselineListeners.get(signal) ?? new Set();
  for (const listener of process.listeners(signal)) {
    if (!baseline.has(listener)) {
      (listener as (name: Signal) => void)(signal);
    }
  }
}

function emptyReports(): tsdmarc.ParsingResults {
  return { aggregateReports: [], failureReports: [], smtpTlsReports: [] };
}

function writeConfig(text: string): string {
  const cfgPath = path.join(
    tmpDir,
    `config-${Math.random().toString(36).slice(2)}.ini`,
  );
  writeFileSync(cfgPath, text);
  return cfgPath;
}

function configWith(
  section: string,
  settings: Record<string, string>,
): ConfigParser {
  const parser = new ConfigParser();
  parser.addSection(section);
  for (const [key, value] of Object.entries(settings)) {
    parser.set(section, key, value);
  }
  return parser;
}

async function parsed(parser: ConfigParser): Promise<CliOptions> {
  const options = createOptions();
  await parseConfig(parser, options);
  return options;
}

function mockImap(): void {
  vi.spyOn(IMAPConnection, 'connect').mockResolvedValue({
    close: vi.fn(async () => undefined),
  } as unknown as IMAPConnection);
}

const IMAP_SECTIONS =
  '\n[imap]\nhost = imap.example.com\nuser = user\npassword = pass\n';

beforeEach(() => {
  baselineListeners = new Map(
    SIGNALS.map(signal => [signal, new Set(process.listeners(signal))]),
  );
  logger.disabled = true;
  tmpDir = mkdtempSync(path.join(tmpdir(), 'tsdmarc-parse-timeout-'));
  vi.spyOn(stdout, 'write').mockImplementation(() => undefined);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('TestParseTimeoutOption', () => {
  it.each([
    ['2.5', 2.5],
    ['300', 300],
    ['0', 0],
    [' 1_0 ', 10],
    ['1e1', 10],
  ])('test_parse_timeout_is_read_as_seconds: %s', async (value, expected) => {
    const options = await parsed(
      configWith('general', { parse_timeout: value }),
    );
    expect(options.parseTimeout).toBe(expected);
  });

  it.each(['-1', 'abc', '', 'nan', 'inf', '-inf', '0x10'])(
    'test_parse_timeout_rejects_negative_and_non_numeric_values: %j',
    async value => {
      const error = await parsed(
        configWith('general', { parse_timeout: value }),
      ).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ConfigurationError);
      expect((error as Error).message).toBe(
        `parse_timeout must be a number of seconds, 0 or greater, got ${tsdmarc.pyRepr(value)}`,
      );
    },
  );

  it('defaults to 0', () => {
    expect(createOptions().parseTimeout).toBe(0);
  });

  async function oneShotMailboxOptions(
    generalLines: string[],
  ): Promise<core.GetDmarcReportsFromMailboxOptions> {
    mockImap();
    vi.mocked(core.getDmarcReportsFromMailbox).mockResolvedValue(
      emptyReports(),
    );
    const cfgPath = writeConfig(
      `${['[general]', 'silent = true', 'offline = true', ...generalLines].join('\n')}\n${IMAP_SECTIONS}`,
    );
    await main(['-c', cfgPath]);
    const call = vi.mocked(core.getDmarcReportsFromMailbox).mock.calls.at(-1);
    return call?.[1] as core.GetDmarcReportsFromMailboxOptions;
  }

  it('test_mailbox_run_gets_zero_by_default_and_the_configured_value', async () => {
    expect((await oneShotMailboxOptions([])).parseTimeout).toBe(0);
    expect(
      (await oneShotMailboxOptions(['parse_timeout = 45'])).parseTimeout,
    ).toBe(45);
  });

  it('test_report_files_and_mbox_are_parsed_with_the_timeout', async () => {
    const outputDir = path.join(tmpDir, 'output');
    const mboxPath = path.join(tmpDir, 'reports.mbox');
    writeFileSync(
      mboxPath,
      `From MAILER-DAEMON Thu Jan  1 00:00:00 2026\n${readFileSync(TWILIGHT, 'utf8')}\n`,
    );
    vi.mocked(tsdmarc.getDmarcReportsFromMbox).mockResolvedValue(
      emptyReports(),
    );
    const cfgPath = writeConfig(
      `[general]\noffline = True\nsilent = True\noutput = ${outputDir}\nparse_timeout = 30\n`,
    );

    await main(['-c', cfgPath, SAMPLE, mboxPath]);

    const fileCalls = vi.mocked(core.parseReportFiles).mock.calls;
    expect(fileCalls).toHaveLength(1);
    expect(fileCalls[0]?.[1].parseTimeout).toBe(30);
    const mboxCalls = vi.mocked(tsdmarc.getDmarcReportsFromMbox).mock.calls;
    expect(mboxCalls[0]?.[1]?.parseTimeout).toBe(30);
    const aggregate = JSON.parse(
      readFileSync(path.join(outputDir, 'aggregate.json'), 'utf8'),
    ) as unknown[];
    expect(aggregate).toHaveLength(1);
  });

  it('a file that times out is logged and moved to Invalid/', async () => {
    const reportPath = path.join(tmpDir, 'slow.xml');
    writeFileSync(reportPath, readFileSync(SAMPLE));
    const archive = path.join(tmpDir, 'archive');
    vi.mocked(core.parseReportFiles).mockImplementation(async function* () {
      yield fileTimeoutResult(reportPath, 30) as [string, ParsedReport | Error];
    });
    const cfgPath = writeConfig(
      `[general]\noffline = True\nsilent = True\nparse_timeout = 30\narchive_directory = ${archive}\n`,
    );
    logger.disabled = false;
    const capture = captureLogs(undefined, tsdmarc.ERROR);
    try {
      await main(['-c', cfgPath, reportPath]);
    } finally {
      capture.restore();
    }
    expect(capture.output).toContain(
      `ERROR:tsdmarc:Failed to parse ${reportPath} - Parsing took longer than parse_timeout (30 seconds) and was stopped`,
    );
    expect(existsSync(reportPath)).toBe(false);
    expect(existsSync(path.join(archive, 'Invalid', 'slow.xml'))).toBe(true);
  });

  it.skipIf(process.platform === 'win32')(
    'test_watch_gets_the_reloaded_value_after_sighup',
    async () => {
      const iniWith = (parseTimeout: string): ConfigParser => {
        const parser = new ConfigParser();
        parser.readString(
          `[general]\nsilent = true\noffline = true\nparse_timeout = ${parseTimeout}\n${IMAP_SECTIONS}\n[mailbox]\nwatch = true\nattempts_file = ${tmpDir}/attempts-${parseTimeout}.json\n`,
        );
        return parser;
      };
      vi.mocked(config.loadConfig)
        .mockReturnValueOnce(iniWith('5'))
        .mockReturnValueOnce(iniWith('7.5'));
      vi.mocked(outputs.initOutputClients).mockResolvedValue(new Map());
      mockImap();
      vi.mocked(core.getDmarcReportsFromMailbox).mockResolvedValue(
        emptyReports(),
      );
      const seen: [number | undefined, string | null | undefined][] = [];
      vi.mocked(core.watchInbox).mockImplementation(async options => {
        seen.push([options.parseTimeout, options.attemptsFile]);
        if (seen.length === 1) {
          sendSignal('SIGHUP');
          return;
        }
        throw Object.assign(new Error('stop-watch-loop'), { code: 'EEXIST' });
      });

      await expect(
        main(['-c', writeConfig('[general]\n')]),
      ).rejects.toMatchObject({ code: 1 });

      expect(seen).toEqual([
        [5, `${tmpDir}/attempts-5.json`],
        [7.5, `${tmpDir}/attempts-7.5.json`],
      ]);
    },
  );
});

describe('attempts_file', () => {
  it('test_mailbox_attempts_file_expands_the_path', async () => {
    process.env.STATE_DIR = '/srv/state';
    const options = await parsed(
      configWith('mailbox', {
        // oxlint-disable-next-line no-template-curly-in-string -- an INI value.
        attempts_file: '$STATE_DIR/attempts.json',
      }),
    );
    expect(options.mailboxAttemptsFile).toBe('/srv/state/attempts.json');
  });

  it('test_mailbox_attempts_file_absent_is_not_set', async () => {
    const options = await parsed(configWith('mailbox', { watch: 'true' }));
    expect(options.mailboxAttemptsFile).toBeNull();
  });

  it.each(['TSDMARC', 'PARSEDMARC'])(
    'reads %s_MAILBOX_ATTEMPTS_FILE as the path itself',
    async prefix => {
      process.env[`${prefix}_MAILBOX_ATTEMPTS_FILE`] =
        '/var/lib/tsdmarc/a.json';
      const options = await parsed(loadConfig(null));
      expect(options.mailboxAttemptsFile).toBe('/var/lib/tsdmarc/a.json');
    },
  );

  it('reads the Docker-secret form ..._MAILBOX_ATTEMPTS_FILE_FILE', async () => {
    const secret = path.join(tmpDir, 'secret');
    writeFileSync(secret, '/var/lib/tsdmarc/from-secret.json\n');
    process.env.TSDMARC_MAILBOX_ATTEMPTS_FILE_FILE = secret;
    const options = await parsed(loadConfig(null));
    expect(options.mailboxAttemptsFile).toBe(
      '/var/lib/tsdmarc/from-secret.json',
    );
  });

  it('is passed to the one-shot mailbox run', async () => {
    mockImap();
    vi.mocked(core.getDmarcReportsFromMailbox).mockResolvedValue(
      emptyReports(),
    );
    const attemptsFile = path.join(tmpDir, 'attempts.json');
    const cfgPath = writeConfig(
      `[general]\nsilent = true\noffline = true\n${IMAP_SECTIONS}\n[mailbox]\nattempts_file = ${attemptsFile}\n`,
    );
    await main(['-c', cfgPath]);
    const call = vi.mocked(core.getDmarcReportsFromMailbox).mock.calls.at(-1);
    expect(call?.[1].attemptsFile).toBe(attemptsFile);
  });
});

describe('TestSecondCtrlCKillsTheWorkers', () => {
  it('kills the child processes before the hard exit', async () => {
    mockImap();
    vi.mocked(config.loadConfig).mockReturnValue(new ConfigParser());
    vi.mocked(config.parseConfig).mockImplementation(async (_config, opts) => {
      opts.imapHost = 'imap.example.com';
      opts.imapUser = 'user';
      opts.imapPassword = 'pass';
      opts.mailboxWatch = true;
      return null;
    });
    vi.mocked(core.getDmarcReportsFromMailbox).mockResolvedValue(
      emptyReports(),
    );
    vi.mocked(outputs.initOutputClients).mockResolvedValue(new Map());
    const order: string[] = [];
    vi.spyOn(cliProcess, 'killChildProcesses').mockImplementation(() => {
      order.push('kill');
    });
    const sentinel = new Error('process.exit was reached');
    vi.spyOn(cliProcess, 'hardExit').mockImplementation(code => {
      order.push(`exit ${code}`);
      throw sentinel;
    });
    vi.mocked(core.watchInbox).mockImplementation(async () => {
      sendSignal('SIGINT');
      expect(order).toEqual([]);
      sendSignal('SIGINT');
    });

    await expect(main(['-c', writeConfig('[general]\n')])).rejects.toBe(
      sentinel,
    );
    expect(order).toEqual(['kill', 'exit 130']);
  });
});

describe('a mailbox ParserError', () => {
  it('saves the reports from files, archives them and exits 1', async () => {
    const reportPath = path.join(tmpDir, 'report.xml');
    writeFileSync(reportPath, readFileSync(SAMPLE));
    const outputDir = path.join(tmpDir, 'output');
    const archive = path.join(tmpDir, 'archive');
    mkdirSync(archive);
    mockImap();
    vi.mocked(core.getDmarcReportsFromMailbox).mockRejectedValue(
      new ParserError('Elasticsearch Error: down'),
    );
    const cfgPath = writeConfig(
      `[general]\nsilent = true\noffline = true\noutput = ${outputDir}\narchive_directory = ${archive}\n${IMAP_SECTIONS}`,
    );

    await expect(main(['-c', cfgPath, reportPath])).rejects.toMatchObject({
      code: 1,
    });

    const aggregate = JSON.parse(
      readFileSync(path.join(outputDir, 'aggregate.json'), 'utf8'),
    ) as unknown[];
    expect(aggregate).toHaveLength(1);
    expect(existsSync(reportPath)).toBe(false);
    // Archived: every output took its reports.
    expect(
      existsSync(path.join(archive, '2018', '10', 'Aggregate', 'report.xml')),
    ).toBe(true);
  });
});

describe('TestOutputDestinationExceptionsMarkTheBatchUnsaved (standard output)', () => {
  it('testStandardOutputClosedPipeIsRecorded', async () => {
    vi.mocked(stdout.write).mockImplementation(() => {
      throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    });
    const opts = createOptions();
    opts.silent = false;
    const errors = await processReports(
      { opts, clients: new Map(), indexPrefixDomainMap: null },
      emptyReports(),
    );
    expect(errors).toEqual(['Standard output exception Error: write EPIPE']);
  });

  it('keeps the JSON output label for JSON that cannot be built', async () => {
    const opts = createOptions();
    opts.silent = false;
    const reports = emptyReports();
    // A value pyJsonDumps can't serialize.
    (reports.failureReports as unknown[]).push({ bad: Symbol('x') });
    const errors = await processReports(
      { opts, clients: new Map(), indexPrefixDomainMap: null },
      reports,
    );
    expect(errors[0]).toMatch(/^JSON output Error: /u);
    expect(stdout.write).not.toHaveBeenCalled();
  });
});

// parsedmarc's TestWorkerDeathEndsTheRun, adapted to tsdmarc's model
// (difference 48): a worker that dies fails only its own file, which stays
// in place to be retried (parsedmarc doesn't archive it either); the run goes
// on, saves the other reports and exits 0.
describe('TestWorkerDeathEndsTheRun (adapted: only the file fails)', () => {
  it('logs the file, leaves it in place and saves the others', async () => {
    const dead = path.join(tmpDir, 'dead.xml');
    const good = path.join(tmpDir, 'good.xml');
    writeFileSync(dead, readFileSync(SAMPLE));
    writeFileSync(good, readFileSync(SAMPLE));
    const outputDir = path.join(tmpDir, 'output');
    const archive = path.join(tmpDir, 'archive');
    const real = await tsdmarc.parseReportFile(SAMPLE, { offline: true });
    vi.mocked(core.parseReportFiles).mockImplementation(async function* () {
      yield [
        dead,
        new tsdmarc.WorkerCrashedError(
          'A worker thread terminated abruptly while running this job',
        ),
      ];
      yield [good, real];
    });
    const cfgPath = writeConfig(
      `[general]\noffline = True\nsilent = True\noutput = ${outputDir}\narchive_directory = ${archive}\n`,
    );
    logger.disabled = false;
    const capture = captureLogs(undefined, tsdmarc.ERROR);
    try {
      await main(['-c', cfgPath, dead, good]);
    } finally {
      capture.restore();
    }
    expect(capture.output).toContain(
      `ERROR:tsdmarc:Failed to parse ${dead} - A worker thread terminated abruptly while running this job`,
    );
    expect(existsSync(dead)).toBe(true);
    expect(existsSync(good)).toBe(false);
    const aggregate = JSON.parse(
      readFileSync(path.join(outputDir, 'aggregate.json'), 'utf8'),
    ) as unknown[];
    expect(aggregate).toHaveLength(1);
  });
});
