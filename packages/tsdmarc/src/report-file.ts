// Report file parsing, ported from parsedmarc/__init__.py:
// `parse_report_file()`, `_looks_like_email()`, `_describe_parse_failure()`
// and `get_dmarc_reports_from_mbox()`.

import { open, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { parseAggregateReportXml } from './aggregate';
import {
  resolveParserConfig,
  type ParserConfig,
  type ParserConfigInput,
} from './config';
import {
  type EmailTooLargeError,
  emailTooLargeError,
  findEnrichmentError,
  InvalidAggregateReport,
  InvalidDMARCReport,
  InvalidSMTPTLSReport,
  ParserError,
} from './errors';
import {
  extractReport,
  MAX_DECOMPRESSED_REPORT_SIZE,
  type ReportStream,
} from './extract';
import { MAGIC_GZIP, MAGIC_ZIP, startsWith } from './internal/magic';
import { errorText, excOrigin } from './internal/py';
import { logger } from './log';
import {
  checkParseTimeout,
  emailTimeoutResult,
  parallelMap,
  parseReportEmailTask,
} from './parallel';
import { classifyParsedEmail, parseReportEmail } from './report-email';
import { exceedsSizeCap, sizeCapText } from './report-limits';
import { parseSmtpTlsReportJson } from './smtp-tls';
import type {
  AggregateReport,
  FailureReport,
  ParsedReport,
  ParsingResults,
  SMTPTLSReport,
} from './types';
import { MboxReader } from './utils/mbox';
import { pyLStrip } from './utils/py-str';
import { sanitizeForLog } from './utils/sanitize';
import { decodeUtf8 } from './utils/text';

/**
 * An RFC 5322 header field name (printable ASCII except the colon) followed
 * by a colon at the start of the text, or an mbox `From ` separator.
 */
const EMAIL_HEADER_REGEX = /^(?:From |[\x21-\x39\x3b-\x7e]+:)/u;

const SNIFF_LENGTH = 512;

/**
 * True if the first line looks like an email header (parsedmarc's
 * `_looks_like_email`). Callers pass already left-stripped text.
 */
export function looksLikeEmail(text: string): boolean {
  const newline = text.indexOf('\n');
  const firstLine = newline === -1 ? text : text.slice(0, newline);
  return EMAIL_HEADER_REGEX.test(firstLine);
}

/** The first `count` code points of `text` (Python's `text[:count]`). */
function codePointPrefix(text: string, count: number): string {
  let result = '';
  let taken = 0;
  for (const char of text) {
    if (taken === count) {
      break;
    }
    result += char;
    taken += 1;
  }
  return result;
}

/**
 * The start of `content` (512 characters at most) without leading
 * whitespace, to sniff its format (parsedmarc's `_leading_text`).
 */
function leadingText(content: string | Uint8Array): string {
  return pyLStrip(
    typeof content === 'string'
      ? codePointPrefix(content, SNIFF_LENGTH)
      : decodeUtf8(content.subarray(0, SNIFF_LENGTH), 'replace'),
  );
}

const messageOf = (error: Error | string): string =>
  typeof error === 'string' ? error : error.message;

/**
 * The reason a `parseReportFile()` call failed: only the parser for the
 * format the content resembles produced a meaningful error, so sniff the
 * leading non-whitespace text (parsedmarc's `_describe_parse_failure`).
 */
export function describeParseFailure(
  content: string | Uint8Array,
  aggregateError: Error | string,
  smtpTlsError: Error | string,
  emailError: Error | string,
): string {
  const sniff = leadingText(content);
  if (sniff.startsWith('<')) {
    return `Invalid aggregate report: ${messageOf(aggregateError)}`;
  }
  if (sniff.startsWith('{')) {
    return `Invalid SMTP TLS report: ${messageOf(smtpTlsError)}`;
  }
  if (looksLikeEmail(sniff)) {
    return `Invalid report email: ${messageOf(emailError)}`;
  }
  return 'Not a recognized report format (not a DMARC aggregate XML report, an SMTP TLS JSON report, or a DMARC report email)';
}

/** Input of {@link parseReportFile}: a path, bytes, or a binary stream. */
export type ReportFileInput =
  | string
  | URL
  | Uint8Array
  | ArrayBuffer
  | ReportStream;

/** Options of {@link parseReportFile}. */
export interface ParseReportFileOptions extends ParserConfigInput {
  /** Keep-alive callback for large aggregate reports (not part of `config`). */
  keepAlive?: (() => unknown) | null;
}

/** An input over {@link MAX_DECOMPRESSED_REPORT_SIZE}, with the content check's message. */
function tooLarge(): ParserError {
  return new ParserError(sizeCapText(new Uint8Array()));
}

/**
 * Read a file up to `limit` bytes (`_read_up_to`): a file that grows after
 * its size was checked is still read no further than `limit`. The first
 * buffer is sized from the file (one byte more, to see growth), so a small
 * report doesn't allocate the whole cap.
 */
async function readFileUpTo(
  filePath: string,
  limit: number,
): Promise<Uint8Array> {
  const handle = await open(filePath, 'r');
  try {
    const { size: fileSize } = await handle.stat();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let chunkSize = Math.min(limit, fileSize + 1);
    while (total < limit) {
      const chunk = new Uint8Array(Math.min(chunkSize, limit - total));
      let filled = 0;
      while (filled < chunk.length) {
        // oxlint-disable-next-line no-await-in-loop -- one read after another
        const { bytesRead } = await handle.read(
          chunk,
          filled,
          chunk.length - filled,
          null,
        );
        if (bytesRead === 0) {
          break;
        }
        filled += bytesRead;
      }
      if (filled > 0) {
        chunks.push(chunk.subarray(0, filled));
        total += filled;
      }
      if (filled < chunk.length) {
        break;
      }
      // The file grew since stat(): keep reading in larger chunks.
      chunkSize = Math.max(chunkSize, 64 * 1024);
    }
    if (chunks.length === 1) {
      return chunks[0] as Uint8Array;
    }
    const result = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.length;
    }
    return result;
  } finally {
    await handle.close();
  }
}

/**
 * Read the content, refusing an input over
 * {@link MAX_DECOMPRESSED_REPORT_SIZE} before holding it in memory: a path
 * by its size, bytes by their length, a stream as soon as it passes the cap
 * (left open for the caller). A text stream fails like Python's `bytes`
 * check.
 */
async function readContent(input: ReportFileInput): Promise<Uint8Array> {
  const cap = MAX_DECOMPRESSED_REPORT_SIZE;
  if (typeof input === 'string' || input instanceof URL) {
    const filePath = typeof input === 'string' ? input : fileURLToPath(input);
    logger.debug(`Parsing ${filePath}`);
    if ((await stat(filePath)).size > cap) {
      throw tooLarge();
    }
    return readFileUpTo(filePath, cap + 1);
  }
  if (input instanceof Uint8Array || input instanceof ArrayBuffer) {
    if (input.byteLength > cap) {
      throw tooLarge();
    }
    return input instanceof Uint8Array ? input : new Uint8Array(input);
  }
  // A caller-supplied stream is read but never closed or cancelled, not even
  // when over the cap: `for await` would call the iterator's `return()`.
  const stream = input as AsyncIterable<Uint8Array | string>;
  const iterator = stream[Symbol.asyncIterator]();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size <= cap) {
    const { done, value: chunk } = await iterator.next();
    if (done) {
      break;
    }
    if (typeof chunk === 'string') {
      // Python: `str.startswith(bytes)` on a text-mode file's content.
      throw new TypeError(
        'startswith first arg must be str or a tuple of str, not bytes',
      );
    }
    size += chunk.byteLength;
    chunks.push(chunk);
  }
  if (size > cap) {
    throw tooLarge();
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/**
 * A report error caused by an unusable IP database or IPinfo token: not the
 * input's fault, so it is rethrown with its cause chain instead of becoming
 * the input's parse failure (the CLI stops on it; not in parsedmarc).
 */
function isEnrichmentFailure(error: unknown): boolean {
  return findEnrichmentError(error) !== null;
}

/** parsedmarc's `parse_aggregate_report_file()` on already-read content. */
async function parseAggregateContent(
  content: string | Uint8Array,
  config: ParserConfig,
  keepAlive: (() => unknown) | null,
): Promise<AggregateReport> {
  let xml: string;
  try {
    xml = extractReport(content);
  } catch (error) {
    throw new InvalidAggregateReport(errorText(error) + excOrigin(error), {
      cause: error,
    });
  }
  return parseAggregateReportXml(xml, { config, keepAlive });
}

/**
 * Parses a DMARC aggregate report, DMARC failure report or SMTP TLS report
 * from a file path, bytes or a binary stream (compressed or not, report
 * email or bare report).
 *
 * A path is opened and closed here; a caller-supplied stream is read but
 * left for the caller to close. An input over 32 MiB is refused before it
 * is read into memory (`ParserError: the report is larger than 32 MiB`).
 * Only the parsers the content's first character allows are tried (`<`: no
 * SMTP TLS or email parser, `{`: no email parser); when none matches, the
 * {@link ParserError} explains why, and its cause is a fresh error of the
 * format the content resembles.
 */
export async function parseReportFile(
  input: ReportFileInput,
  options: ParseReportFileOptions = {},
): Promise<ParsedReport> {
  const { keepAlive = null, ...configOptions } = options;
  const config = resolveParserConfig(configOptions);
  const raw = await readContent(input);
  if (raw.byteLength > MAX_DECOMPRESSED_REPORT_SIZE) {
    throw tooLarge();
  }
  const content: string | Uint8Array =
    startsWith(raw, MAGIC_ZIP) || startsWith(raw, MAGIC_GZIP)
      ? extractReport(raw)
      : raw;

  // Only each parser's message is kept, so the final error can explain why
  // the input is invalid.
  let aggregateMessage = '';
  let smtpTlsMessage = '';
  let emailMessage = '';
  try {
    return {
      reportType: 'aggregate',
      report: await parseAggregateContent(content, config, keepAlive),
    };
  } catch (error) {
    if (
      !(error instanceof InvalidAggregateReport) ||
      isEnrichmentFailure(error)
    ) {
      throw error;
    }
    aggregateMessage = error.message;
  }
  const leading = leadingText(content);
  if (leading.startsWith('<')) {
    // JSON never begins with "<".
    smtpTlsMessage = 'not JSON';
  } else {
    try {
      return {
        reportType: 'smtp_tls',
        report: parseSmtpTlsReportJson(content, config),
      };
    } catch (error) {
      if (!(error instanceof InvalidSMTPTLSReport)) {
        throw error;
      }
      smtpTlsMessage = error.message;
    }
  }
  // An RFC 822 message begins with a header line, never "<" or "{".
  if (!(leading.startsWith('<') || leading.startsWith('{'))) {
    if (exceedsSizeCap(content)) {
      // The email parser has no size cap of its own.
      emailMessage = sizeCapText(content);
    } else {
      try {
        return await parseReportEmail(content, { config, keepAlive });
      } catch (error) {
        if (
          !(error instanceof InvalidDMARCReport) ||
          isEnrichmentFailure(error)
        ) {
          throw error;
        }
        emailMessage = error.message;
      }
    }
  }
  const message = describeParseFailure(
    content,
    aggregateMessage,
    smtpTlsMessage,
    emailMessage,
  );
  let cause: Error;
  if (leading.startsWith('<')) {
    cause = new InvalidAggregateReport(aggregateMessage);
  } else if (leading.startsWith('{')) {
    cause = new InvalidSMTPTLSReport(smtpTlsMessage);
  } else {
    cause = new InvalidDMARCReport(emailMessage);
  }
  throw new ParserError(message, { cause });
}

/**
 * Worker job that parses one report file (parsedmarc's
 * `parallel._parse_report_file_job`). Any error is returned with the path
 * instead of being thrown, so the caller can log it and move on.
 */
export async function parseReportFileJob(
  filePath: string,
  options: { config: ParserConfig },
): Promise<[string, ParsedReport | Error]> {
  try {
    return [
      filePath,
      await parseReportFile(filePath, { config: options.config }),
    ];
  } catch (error) {
    return [
      filePath,
      error instanceof Error ? error : new Error(String(error)),
    ];
  }
}

/** The error for an mbox message over `maxEmailSize`, or `null`. */
function mboxMessageTooLarge(
  mbox: MboxReader,
  key: number,
  config: ParserConfig,
): EmailTooLargeError | null {
  const size = mbox.size(key);
  if (config.maxEmailSize > 0 && size > config.maxEmailSize) {
    return emailTooLargeError(size, config.maxEmailSize);
  }
  return null;
}

/**
 * An mbox message that failed to parse is logged and skipped. parsedmarc
 * skips only `InvalidDMARCReport` and `InvalidSMTPTLSReport` (their message
 * is logged as is, here too), and any other `ParserError` ends the run and
 * loses the reports already parsed; tsdmarc skips every error, with its
 * type. A message that ran past `parseTimeout` is a `ParseTimeoutError`, an
 * `InvalidDMARCReport`. A worker that crashed or ran past `jobTimeout` on a
 * message is skipped the same way. An {@link EnrichmentError} (an unusable
 * IP database, a revoked IPinfo token) ends the run instead: it would skip
 * every message.
 */
function handleMboxError(error: unknown, index: number): void {
  // Not the message's fault: every other one would fail too.
  const enrichmentError = findEnrichmentError(error);
  if (enrichmentError !== null) {
    throw enrichmentError;
  }
  if (
    error instanceof InvalidDMARCReport ||
    error instanceof InvalidSMTPTLSReport
  ) {
    logger.warning(sanitizeForLog(error.message));
    return;
  }
  const name = error instanceof Error ? error.name : 'Error';
  logger.warning(
    sanitizeForLog(
      `Skipping message ${index + 1}: ${name}: ${errorText(error)}`,
    ),
  );
}

/** Options of {@link getDmarcReportsFromMbox}. */
export interface GetDmarcReportsFromMboxOptions extends ParserConfigInput {
  /**
   * Worker threads used to parse messages in parallel (not part of
   * `config`). Reading, dedup and result assembly stay in the caller.
   */
  nProcs?: number;
  /**
   * Stop parsing a message after this many seconds and skip it with a
   * warning, as an invalid message (`0`, the default: no limit). When set,
   * messages are parsed in worker threads even with `nProcs` 1. A negative
   * or non-finite value throws `ValueError`. Not part of `config`.
   */
  parseTimeout?: number;
}

/**
 * Parses an mbox file containing emails with attached DMARC and SMTP TLS
 * reports. Each message's stored bytes are parsed. A message that can't be
 * parsed or is over `maxEmailSize` is logged as a warning and skipped.
 * Duplicate aggregate reports are dropped using the config's seen-report
 * cache.
 */
export async function getDmarcReportsFromMbox(
  input: string,
  options: GetDmarcReportsFromMboxOptions = {},
): Promise<ParsingResults> {
  const { nProcs = 1, parseTimeout = 0, ...configOptions } = options;
  checkParseTimeout(parseTimeout);
  const config = resolveParserConfig(configOptions);
  const aggregateReports: AggregateReport[] = [];
  const failureReports: FailureReport[] = [];
  const smtpTlsReports: SMTPTLSReport[] = [];
  const classify = (parsedEmail: ParsedReport): void => {
    classifyParsedEmail(
      parsedEmail,
      aggregateReports,
      failureReports,
      smtpTlsReports,
      { seenAggregateReportIds: config.seenAggregateReportIds },
    );
  };

  const mbox = await MboxReader.open(input);
  try {
    const messageKeys = mbox.keys();
    const totalMessages = messageKeys.length;
    logger.debug(`Found ${totalMessages} messages in ${input}`);

    if (parseTimeout > 0 || (nProcs > 1 && totalMessages > 1)) {
      // Positions of the messages sent to workers, oldest first.
      const positions: number[] = [];
      async function* jobs(): AsyncGenerator<Uint8Array> {
        for (const [index, key] of messageKeys.entries()) {
          logger.info(`Processing message ${index + 1} of ${totalMessages}`);
          const tooLarge = mboxMessageTooLarge(mbox, key, config);
          if (tooLarge !== null) {
            handleMboxError(tooLarge, index);
            continue;
          }
          const content = await mbox.getBytes(key);
          positions.push(index);
          yield content;
        }
      }
      for await (const result of parallelMap<
        Uint8Array,
        ParsedReport | ParserError | Error
      >(parseReportEmailTask(config), jobs(), nProcs, {
        onJobError: error =>
          error instanceof Error ? error : new Error(String(error)),
        parseTimeout,
        timeoutResult: emailTimeoutResult,
      })) {
        const index = positions.shift() ?? 0;
        if (result instanceof Error) {
          handleMboxError(result, index);
        } else {
          classify(result);
        }
      }
    } else {
      for (const [index, key] of messageKeys.entries()) {
        logger.info(`Processing message ${index + 1} of ${totalMessages}`);
        const tooLarge = mboxMessageTooLarge(mbox, key, config);
        if (tooLarge !== null) {
          handleMboxError(tooLarge, index);
          continue;
        }
        const messageContent = await mbox.getBytes(key);
        let parsedEmail: ParsedReport;
        try {
          parsedEmail = await parseReportEmail(messageContent, { config });
        } catch (error) {
          handleMboxError(error, index);
          continue;
        }
        classify(parsedEmail);
      }
    }
  } finally {
    await mbox.close();
  }
  // parsedmarc maps mailbox.NoSuchMailboxError to InvalidDMARCReport, but
  // mailbox.mbox() creates missing files, so that branch never runs.
  return { aggregateReports, failureReports, smtpTlsReports };
}
