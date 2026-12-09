---
title: Using the library
description: Parse report files, emails, mbox files and mailboxes from TypeScript, configure enrichment and save the results.
---

Everything the `tsdmarc` command does is available as a library. The main entry points are exported by the `tsdmarc` package:

| Function | Parses |
| --- | --- |
| `parseReportFile(input, options?)` | Any report: a path, `URL`, bytes or stream; zip/gzip, XML, JSON or an email |
| `parseReportEmail(input, options?)` | An RFC 822 email (bytes or text) with a report attached |
| `parseAggregateReportXml(xml, options?)` | Aggregate report XML text |
| `parseAggregateReportFile(content, options?)` | Aggregate report content (bytes, base64 or XML, compressed or not) |
| `parseAggregateReportFromFilePath(path, options?)` | An aggregate report file |
| `parseFailureReport(...)` | A failure report's parts (used by `parseReportEmail()`) |
| `parseSmtpTlsReportJson(json)` | SMTP TLS report JSON |
| `getDmarcReportsFromMbox(path, options?)` | Every report in an mbox file |
| `getDmarcReportsFromMailbox(connection, options?)` | Every report in a mailbox folder |
| `watchInbox(connection, callback, options?)` | New reports as they arrive in a mailbox |

Python's `snake_case` names became `camelCase`, and keyword arguments became an options object: parsedmarc's `parse_report_file(path, offline=True)` is `parseReportFile(path, { offline: true })`. Anything that touches the network, DNS or the disk returns a `Promise`.

## Parsing a file

`parseReportFile()` accepts a file path, a `file:` `URL`, a `Uint8Array`, an `ArrayBuffer` or an async iterable of bytes (such as a Node.js readable stream). It decompresses zip and gzip content, then tries, in order, an aggregate report, an SMTP TLS report and a report email:

```ts
import { parseReportFile } from 'tsdmarc';
import type { ParsedReport } from 'tsdmarc';

const parsed: ParsedReport = await parseReportFile('report.xml.zip');

switch (parsed.reportType) {
  case 'aggregate':
    console.log(parsed.report.policyPublished.domain);
    break;
  case 'failure':
    console.log(parsed.report.reportedDomain, parsed.report.authFailure);
    break;
  case 'smtp_tls':
    console.log(parsed.report.organizationName, parsed.report.policies.length);
    break;
}
```

The result is a discriminated union: `reportType` is `'aggregate'`, `'failure'` or `'smtp_tls'` (the same strings as parsedmarc), and `report` is an `AggregateReport`, `FailureReport` or `SMTPTLSReport`.

When nothing matches, a `ParserError` is thrown whose message explains why, based on what the content looks like. Every error class parsedmarc raises is exported:

```ts
import {
  InvalidAggregateReport,
  InvalidDMARCReport,
  InvalidSMTPTLSReport,
  ParserError,
  parseReportFile,
} from 'tsdmarc';

try {
  await parseReportFile('maybe-a-report.bin');
} catch (error) {
  if (error instanceof ParserError) {
    console.warn(`Not a report: ${error.message}`);
  } else {
    throw error;
  }
}
```

The hierarchy is the same as parsedmarc's: `ParserError` → `InvalidDMARCReport` → `InvalidAggregateReport` / `InvalidFailureReport`, plus `InvalidSMTPTLSReport`. As in parsedmarc 11.3, `ParseTimeoutError` (an `InvalidDMARCReport`) marks input that ran past `parseTimeout`, and `MessageLimitExceeded` is thrown by `parseEmail()` for an email over mailsuite's structure limits (`parseReportEmail()` wraps it as `InvalidDMARCReport('Message rejected: …')`). tsdmarc adds `EmailTooLargeError` (a `ParserError`), thrown when an email exceeds the size limits described below. The legacy aliases `InvalidForensicReport`, `parseForensicReport` and `parsedForensicReportsToCsv` are kept.

## Parsing emails and raw content

```ts
import { readFile } from 'node:fs/promises';

import {
  extractReport,
  parseAggregateReportXml,
  parseReportEmail,
  parseSmtpTlsReportJson,
} from 'tsdmarc';

// An email with a report attached (aggregate, failure or SMTP TLS)
const email = await readFile('report.eml');
const fromEmail = await parseReportEmail(email);

// Decompress zip/gzip/plain report content to text, then parse it
const xml = extractReport(await readFile('report.xml.gz'));
const aggregate = await parseAggregateReportXml(xml);

// SMTP TLS JSON (synchronous: no enrichment)
const tls = parseSmtpTlsReportJson(await readFile('tls.json', 'utf8'));
```

## Parsing an mbox file

```ts
import { getDmarcReportsFromMbox } from 'tsdmarc';

const results = await getDmarcReportsFromMbox('/var/mail/dmarc', {
  nProcs: 4, // parse messages in 4 worker threads
  parseTimeout: 300, // optional: stop a message after 5 minutes, as invalid
});
console.log(results.aggregateReports.length);
```

Messages that are not valid reports, or that ran past `parseTimeout`, are logged as warnings and skipped. With `parseTimeout` set, messages are always parsed in worker threads, even with `nProcs: 1`. Duplicate aggregate reports (same organization and report ID) are dropped.

## Options

Every parsing function takes the same parser options, with parsedmarc's defaults:

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `offline` | `boolean` | `false` | No network: no DNS lookups and no downloads (IP database, reverse DNS map) |
| `ipDbPath` | `string \| null` | `null` | Path to an MMDB database from IPinfo, MaxMind or DB-IP |
| `alwaysUseLocalFiles` | `boolean` | `false` | Don't download the reverse DNS map; use the bundled or local copy |
| `reverseDnsMapPath` | `string \| null` | `null` | A local reverse DNS map CSV file |
| `reverseDnsMapUrl` | `string \| null` | `null` | URL to download the reverse DNS map from |
| `nameservers` | `string[] \| null` | `null` | DNS resolvers: IP addresses, `https://` URLs (DoH) or `tls://ip[:port][#hostname]` (DoT). Default: Cloudflare |
| `dnsTimeout` | `number` | `2` | DNS timeout, in seconds |
| `dnsRetries` | `number` | `0` | Retries after a DNS timeout or transient error |
| `stripAttachmentPayloads` | `boolean` | `false` | Remove attachment payloads from failure report samples |
| `normalizeTimespanThresholdHours` | `number` | `24` | Aggregate reports spanning more hours are split into per-day records |
| `maxEmailSize` | `number` | 50 MiB | Largest email accepted, in bytes (tsdmarc only) |
| `maxMimeParts` | `number` | `10000` | Most parts in an email: the message, MIME parts, `message/*` bodies and delivery-status blocks (mailsuite's `max_parts`) |
| `maxPartDepth` | `number` | `100` | Deepest nesting of parts in an email, the message being 1 (mailsuite's `max_depth`) |
| `maxBoundaryTests` | `number` | `20000000` | Most tests of a line against an open multipart boundary while parsing an email (mailsuite's `max_boundary_tests`) |
| `maxHeaderLines` | `number` | `100000` | Most header lines in an email, over all its parts, counted per header block (mailsuite's `max_header_lines`) |
| `maxHeaderFieldLength` | `number` | `65536` | Longest header field, in characters of its name, colon and raw value (mailsuite's `max_header_field_length`) |
| `maxAddressHeaderChars` | `number` | `262144` | Most characters in the `From`, `Reply-To`, `To`, `Cc`, `Bcc`, `Delivered-To` and `Sender` values of an email (mailsuite's `max_address_header_chars`) |
| `maxExpandedEmailSize` | `number` | 512 MiB | Most text, in characters (twice for text beyond Latin-1), that `parseReportEmail()` may re-serialize from an email's parts (tsdmarc only) |
| `maxNormalizedRecords` | `number` | `250000` | Most daily records normalization may make from one aggregate report; a report over it is not normalized, with a warning (parsedmarc's `MAX_NORMALIZED_RECORDS`; tsdmarc also counts a large record as several) |
| `maxXmlDepth` | `number` | `100` | Deepest element nesting in an aggregate report's XML (parsedmarc's `MAX_XML_DEPTH`) |
| `maxXmlNodes` | `number` | `1000000` | Most elements and attributes in an aggregate report's XML, also checked as the number of `=` and while recovering malformed XML (parsedmarc's `MAX_XML_NODES`) |
| `maxXmlTagLength` | `number` | `65536` | Longest text between a `<` and the next `>` in an aggregate report's XML (parsedmarc's `MAX_XML_TAG_LENGTH`) |
| `maxSmtpTlsReportSize` | `number` | `0` | Deprecated. Largest SMTP TLS report, in bytes of JSON, on top of the 32 MiB cap; `0` adds no limit |
| `maxLookupsPerReport` | `number` | `100000` | Most source IPs of one aggregate report looked up online; later ones are enriched from the local IP database and reverse DNS map only (tsdmarc only) |
| `maxFailedLookupTimePerReport` | `number` | `120` | Seconds of reverse DNS lookups per aggregate report that find no PTR record or take at least 1 s, before the rest are skipped (parsedmarc's `MAX_FAILED_REVERSE_DNS_SECONDS_PER_REPORT`) |
| `maxLookupTimePerReport` | `number` | `600` | Seconds of all reverse DNS lookups per aggregate report before the rest are skipped (parsedmarc's `MAX_REVERSE_DNS_SECONDS_PER_REPORT`) |
| `maxFailedLookupsPerReport` | `number` | `256` | Deprecated and ignored; use `maxFailedLookupTimePerReport` |
| `jobTimeout` | `number` | `3600` | Seconds one email or file may take to parse in a worker or a mailbox (tsdmarc only) |
| `maxWorkerHeapMb` | `number` | `2048` | Heap limit of each parsing worker, in MiB; Bun ignores it (tsdmarc only) |
| `config` | `ParserConfig` |  | A config object; when given, the options above are ignored |

For every limit, `0` disables the check (parsedmarc's limits are fixed constants; tsdmarc makes them options). The defaults are exported as `DEFAULT_MAX_HEADER_LINES`, `DEFAULT_MAX_PART_DEPTH`, `DEFAULT_JOB_TIMEOUT` and so on.

```ts
await parseReportFile('report.xml', {
  offline: true,
  stripAttachmentPayloads: true,
});
```

### Reusing a configuration

Pass `config` to share one set of options **and caches** between calls, exactly like parsedmarc's `ParserConfig`:

```ts
import { createParserConfig, parseReportFile } from 'tsdmarc';

const config = createParserConfig({
  nameservers: ['1.1.1.1', '1.0.0.1'],
  dnsTimeout: 5,
});

const first = await parseReportFile('a.xml.gz', { config });
const second = await parseReportFile('b.xml.gz', { config });
```

- When `config` is given, the individual options are ignored.
- Each config created with `createParserConfig()` owns isolated caches: IP address information (4 hours), seen aggregate report IDs (1 hour, used to drop duplicates) and the reverse DNS map. Calls without `config` share the module-wide caches.
- `nProcs`, `keepAlive`, `parseTimeout` and `attemptsFile` are not part of the config, as in parsedmarc; pass them separately.

### Enrichment data

The CLI refreshes enrichment data at startup. In the library, do it yourself when you need current data:

```ts
import { configureIpinfoApi, loadIpDb, loadPslOverrides } from 'tsdmarc';

// Download (and cache) the current IPinfo Lite database
await loadIpDb();
// Optional: query the IPinfo Lite API first, falling back to the database
await configureIpinfoApi(process.env.IPINFO_TOKEN ?? null);
// Download the current public suffix list overrides
await loadPslOverrides();
```

The reverse DNS map is downloaded on first use unless `offline` or `alwaysUseLocalFiles` is set. Lower-level helpers are exported too: `getIpAddressInfo()`, `getReverseDns()`, `queryDns()`, `getBaseDomain()`.

## Results

Report objects use **camelCase** keys; each maps 1:1 to parsedmarc's snake_case key (`ipAddress` ↔ `ip_address`). The main types:

```ts
import type {
  AggregateReport, // xmlSchema, reportMetadata, policyPublished, records[]
  AggregateRecord, // source, count, alignment, policyEvaluated, identifiers, authResults, ...
  FailureReport, // feedbackType, arrivalDate, source, authFailure, sample, parsedSample, ...
  IPSourceInfo, // ipAddress, country, reverseDns, baseDomain, name, type, asn, asName, asDomain
  ParsedReport, // { reportType, report }
  ParsingResults, // { aggregateReports, failureReports, smtpTlsReports }
  SMTPTLSReport, // organizationName, beginDate, endDate, contactInfo, reportId, policies[]
} from 'tsdmarc';
```

Some details carried over from Python:

- Dates are strings formatted like parsedmarc's (`2018-06-19 00:00:00`), in the machine's local time zone where parsedmarc uses local time. Set `TZ` (for example `TZ=UTC`) for reproducible output.
- Counts are bounded as in parsedmarc 11.3 (aggregate `count` and SMTP TLS session counts to 0..2,147,483,647), so parsed reports hold plain numbers; the outputs still keep a `bigint` exact in a report you build yourself. Serialize reports with `pyJsonDumps()`, not `JSON.stringify()`, which throws on `bigint`.

### Converting to parsedmarc's JSON

Outputs use parsedmarc's snake_case names. Convert a report (or whole results) with `toSnakeCaseKeys()` and serialize with `pyJsonDumps()`:

```ts
import { pyJsonDumps, toSnakeCaseKeys } from 'tsdmarc';

const json = pyJsonDumps(toSnakeCaseKeys(parsed.report), {
  indent: 2,
  ensureAscii: false,
});
```

`toCamelCaseKeys()` goes the other way, for reading parsedmarc JSON back in. Email header names under `headers` are never renamed.

## Saving the results

```ts
import { getReportZip, parsedAggregateReportsToCsv, saveOutput } from 'tsdmarc';

// JSON + CSV files and failure samples, appended to existing files
await saveOutput(results, {
  outputDirectory: 'output',
  aggregateJsonFilename: 'aggregate.json', // the default
});

// CSV text in memory (also parsedFailureReportsToCsv, parsedSmtpTlsReportsToCsv)
const csv = parsedAggregateReportsToCsv(results.aggregateReports);

// The zip file the CLI attaches to its summary email
const zip: Uint8Array = await getReportZip(results);
```

`saveOutput()` options: `outputDirectory` (default `output`), `aggregateJsonFilename`, `failureJsonFilename`, `smtpTlsJsonFilename`, `aggregateCsvFilename`, `failureCsvFilename`, `smtpTlsCsvFilename` and `csvFormulaEscape`. JSON files are kept as one valid JSON array, and new reports are appended to it.

Text cells that start with `=`, `+`, `-`, `@`, a tab or a carriage return are written with a leading `'` so spreadsheet applications don't run them as formulas ([CSV injection](https://owasp.org/www-community/attacks/CSV_Injection)). tsdmarc lets you turn this off with `csvFormulaEscape: false` (or `{ formulaEscape: false }` in the `parsed*ReportsToCsv()` functions).

To send results elsewhere, see [Outputs and integrations](../outputs/).

## Reading mailboxes

Mailbox connections come from the integration packages (`MaildirConnection` is in the core). They all extend `MailboxConnection`, expose `kind` (`'imap' | 'gmail' | 'msgraph' | 'maildir'`) and must be closed with `close()`:

```ts
import { IMAPConnection } from '@tsdmarc/imap';
import { getDmarcReportsFromMailbox, saveOutput } from 'tsdmarc';

const connection = await IMAPConnection.connect(
  'imap.example.com',
  'dmarc@example.com',
  {
    password: process.env.IMAP_PASSWORD,
  },
);
try {
  const results = await getDmarcReportsFromMailbox(connection, {
    reportsFolder: 'INBOX',
    archiveFolder: 'Archive',
    // Called for each batch before its messages are archived or deleted
    saveCallback: async batch => {
      await saveOutput(batch, { outputDirectory: 'output' });
      return true; // false (or throwing) leaves the batch in the mailbox
    },
  });
  console.log(results.aggregateReports.length);
} finally {
  await connection.close();
}
```

`getDmarcReportsFromMailbox()` and `watchInbox()` take the parser options plus:

| Option | Default | Description |
| --- | --- | --- |
| `reportsFolder` | `'INBOX'` | Folder (or Gmail label) holding the reports |
| `archiveFolder` | `'Archive'` | Folder to move processed messages to (`Aggregate`, `Failure`, `SMTP-TLS`, `Invalid`, `Unsaved` subfolders) |
| `delete` | `false` | Delete processed messages instead of archiving them |
| `deleteAggregate`, `deleteFailure`, `deleteSmtpTls`, `deleteInvalid` | `null` | Per-type override of `delete`; `null` inherits it |
| `test` | `false` | Don't move or delete anything |
| `batchSize` | `10` | Messages per batch; `0` for no limit |
| `since` | `null` | Only messages newer than `5m`, `3h`, `2d`, `1w`, … |
| `nProcs` | `1` | Worker threads used for parsing |
| `maxUnsavedRetries` | `2` | Retries of an unsaved batch before its messages move to `Archive/Unsaved` |
| `parseTimeout` | `0` | Seconds a message may take to parse before it is stopped and treated as invalid; with it, messages are always parsed in worker threads. `0`: no limit |
| `attemptsFile` | `null` | Path of the attempts file that sets aside a message whose parse never finished twice (see [Mailboxes](../mailboxes/#messages-that-crash-tsdmarc-are-not-retried-forever)) |
| `results` | `null` | (`getDmarcReportsFromMailbox`) results of a previous run to add to |
| `createFolders` | `true` | (`getDmarcReportsFromMailbox`) create the archive folders |
| `saveCallback` | `null` | (`getDmarcReportsFromMailbox`) called once per batch; see above |
| `checkTimeout` | `30` | (`watchInbox`) seconds to wait for IMAP IDLE, or between checks |
| `signal` | — | (`watchInbox`) an `AbortSignal` that stops watching |

To process reports as they arrive:

```ts
import { MaildirConnection, watchInbox } from 'tsdmarc';

const connection = new MaildirConnection('/home/dmarc/Maildir');
const controller = new AbortController();
process.once('SIGTERM', () => controller.abort());

await watchInbox(
  connection,
  async results => {
    console.log(`${results.aggregateReports.length} new aggregate reports`);
    return true;
  },
  { signal: controller.signal, checkTimeout: 60 },
);
await connection.close();
```

See [Mailboxes](../mailboxes/) for each backend's connection options and authentication modes.

A message over `parseTimeout` is invalid, as in parsedmarc. A message that times out (`jobTimeout`) or whose worker crashes (without `attemptsFile`) is not treated as invalid: it stays in the reports folder for a retry and then moves to `Archive/Unsaved`, even with `delete` or `deleteInvalid`. When enrichment can't work at all (a revoked IPinfo token, no readable IP database), `getDmarcReportsFromMailbox()` throws the `EnrichmentError` (`InvalidIPinfoAPIKey`, `IPDatabaseError`) and nothing more is saved, moved or deleted, so the next run retries; parsedmarc files those reports as invalid or empty.

## Parallel parsing

`nProcs` (in `getDmarcReportsFromMbox()`, `getDmarcReportsFromMailbox()` and `watchInbox()`) parses messages in `worker_threads`. Only parsing is parallel; fetching, deduplication, archiving and saving stay in the calling thread. For your own jobs, `parallelMap(task, jobs, nProcs, options?)` runs the tasks built by `parseReportFileTask(config)` or `parseReportEmailTask(config)` in a worker pool and yields the results. A worker that crashes fails only its job (`WorkerCrashedError`), and `jobTimeout` fails a stuck job with `JobTimeoutError`. With `parseTimeout` (and a `timeoutResult(job, seconds)` function, such as the exported `emailTimeoutResult` or `fileTimeoutResult`), a job past it yields that result in its place and only its worker is stopped; the earlier of the two deadlines applies. `jobTimeout` and `maxWorkerHeapMb` default to the task's config (one hour and 2 GiB); pass them to `parallelMap()` to override. A worker over its heap limit normally dies alone, but V8 can still abort the whole process when a single allocation crosses it.

## Logging

tsdmarc logs through a Python-style logger named `tsdmarc` that has no handler by default, so the library is silent. To see its messages on stderr (and optionally in a file):

```ts
import { configureLogging, INFO } from 'tsdmarc';

configureLogging(INFO, '/var/log/tsdmarc.log');
```

`logger`, `getLogger()`, the level constants (`DEBUG`, `INFO`, `WARNING`, `ERROR`, `CRITICAL`), handlers and `captureLogs()` (handy in tests) are exported. Log messages match parsedmarc's.

## Limits

To protect against hostile input (see [Security](../security/)):

- A report may be at most 32 MiB (`MAX_DECOMPRESSED_REPORT_SIZE`), as in parsedmarc 11.3; tsdmarc caps bzip2, LZMA and Zstandard zip members at 10 MiB. `parseReportFile()` refuses larger input before reading it, with `ParserError('the report is larger than 32 MiB')` (earlier releases threw `EmailTooLargeError` there).
- Emails over `maxEmailSize` (50 MiB) throw `EmailTooLargeError` before parsing; mailbox backends move such messages to the `Invalid` folder, without downloading them when the server reports the size first. `maxExpandedEmailSize` throws the same error while parsing.
- An email over one of mailsuite's structure limits (`maxMimeParts`, `maxPartDepth`, `maxBoundaryTests`, `maxHeaderLines`, `maxHeaderFieldLength`, `maxAddressHeaderChars`) throws `InvalidDMARCReport('Message rejected: Message exceeds <limit> (<value>)')` from `parseReportEmail()`, `InvalidFailureReport('Sample message rejected: …')` for a failure report's sample, and `MessageLimitExceeded` from `parseEmail()`; `checkMessageLimits()` runs the check alone.
- Aggregate reports over `maxXmlDepth`, `maxXmlNodes` or `maxXmlTagLength`, with counts outside 0..2,147,483,647, a date range over 366 days, or dates more than 2 days in the future throw `InvalidAggregateReport`; a report over `maxNormalizedRecords` is kept unnormalized. Invalid SMTP TLS reports throw `InvalidSMTPTLSReport`.
- XML entities are never expanded.
