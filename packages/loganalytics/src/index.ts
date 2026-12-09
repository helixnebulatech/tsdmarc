// Port of parsedmarc/loganalytics.py: push reports to Azure Log Analytics
// via Data Collection Rules (DCR).

import { ClientSecretCredential } from '@azure/identity';
import {
  isAggregateLogsUploadError,
  LogsIngestionClient,
} from '@azure/monitor-ingestion';
import {
  type AggregateReport,
  type FailureReport,
  logger,
  pyJsonDumps,
  pyStr,
  rawJsonIntegers,
  sanitizeForLog,
  type SMTPTLSReport,
  toSnakeCaseKeys,
} from 'tsdmarc';

/** Raised when a Log Analytics error occurs. */
export class LogAnalyticsException extends Error {
  override name = 'LogAnalyticsException';
}

/** The settings of a {@link LogAnalyticsClient}. */
export interface LogAnalyticsSettings {
  /** The client ID of the service principal. */
  clientId: string;
  /** The client secret of the service principal. */
  clientSecret: string;
  /** The tenant ID where the service principal resides. */
  tenantId: string;
  /** The Data Collection Endpoint (DCE) used by the DCR. */
  dce: string;
  /** The immutable ID of the Data Collection Rule (DCR). */
  dcrImmutableId: string;
  /** The stream for aggregate DMARC reports. */
  dcrAggregateStream: string;
  /** The stream for failure DMARC reports. */
  dcrFailureStream: string;
  /** The stream for SMTP TLS reports. */
  dcrSmtpTlsStream: string;
}

/** The configuration of the Log Analytics client. */
export class LogAnalyticsConfig implements LogAnalyticsSettings {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly tenantId: string;
  readonly dce: string;
  readonly dcrImmutableId: string;
  readonly dcrAggregateStream: string;
  readonly dcrFailureStream: string;
  readonly dcrSmtpTlsStream: string;

  constructor(settings: LogAnalyticsSettings) {
    this.clientId = settings.clientId;
    this.clientSecret = settings.clientSecret;
    this.tenantId = settings.tenantId;
    this.dce = settings.dce;
    this.dcrImmutableId = settings.dcrImmutableId;
    this.dcrAggregateStream = settings.dcrAggregateStream;
    this.dcrFailureStream = settings.dcrFailureStream;
    this.dcrSmtpTlsStream = settings.dcrSmtpTlsStream;
  }
}

/** The reports to publish (parsedmarc's parsing results). */
export interface LogAnalyticsResults {
  aggregateReports: AggregateReport[];
  failureReports: FailureReport[];
  smtpTlsReports: SMTPTLSReport[];
}

/** The part of `LogsIngestionClient` {@link LogAnalyticsClient.publishJson} uses. */
export interface LogsUploader {
  upload: (
    ruleId: string,
    streamName: string,
    logs: Record<string, unknown>[],
  ) => Promise<void>;
}

/**
 * azure-core's default timeout (Python `ConnectionConfiguration`: 300 s to
 * connect, 300 s to read). The JS pipeline has no default, so a stalled
 * endpoint would hang the upload forever.
 */
const REQUEST_TIMEOUT_MS = 300_000;

type IngestionClientOptions = NonNullable<
  ConstructorParameters<typeof LogsIngestionClient>[2]
>;
type AdditionalPolicy = NonNullable<
  IngestionClientOptions['additionalPolicies']
>[number];

/**
 * A pipeline policy that gives every HTTP attempt (each chunk, each retry,
 * each token request) azure-core's default timeout, like Python's per-request
 * transport timeouts. `LogsIngestionClient.upload()` doesn't forward
 * per-request options, so this is the way to set it.
 */
const requestTimeoutPolicy: AdditionalPolicy = {
  position: 'perRetry',
  policy: {
    name: 'tsdmarcRequestTimeout',
    sendRequest: (request, next) => {
      if (!request.timeout) {
        request.timeout = REQUEST_TIMEOUT_MS;
      }
      return next(request);
    },
  },
};

/**
 * The Logs Ingestion API rejects a call larger than 1 MB, compressed or not
 * ("Maximum size of API call: 1 MB", Logs Ingestion API section of
 * https://learn.microsoft.com/en-us/azure/azure-monitor/fundamentals/service-limits).
 * `LogsIngestionClient.upload()` packs whole reports into chunks of up to
 * 1 MiB of JSON and never splits a report, so a report larger than that is
 * sent as a call of its own and rejected. The documented decimal limit is
 * used here because it is the smaller of the two.
 */
export const MAX_UPLOAD_ITEM_BYTES = 1_000_000;

/** Python's `sanitize_for_log(str(value))`. */
function logText(value: unknown): string {
  return sanitizeForLog(pyStr(value ?? null));
}

/**
 * Names a parsed report (snake_case keys of an aggregate, SMTP TLS or failure
 * report) for a log line: its sender and ID, or the arrival date of a failure
 * report, with non-printable characters escaped. Port of
 * `_describe_report()`.
 */
function describeReport(report: Record<string, unknown>): string {
  if (Object.hasOwn(report, 'report_metadata')) {
    const metadata = (report.report_metadata || {}) as Record<string, unknown>;
    return `org_name ${logText(metadata.org_name)}, report_id ${logText(metadata.report_id)}`;
  }
  if (Object.hasOwn(report, 'organization_name')) {
    return `organization_name ${logText(report.organization_name)}, report_id ${logText(report.report_id)}`;
  }
  return `reported_domain ${logText(report.reported_domain)}, arrival_date_utc ${logText(report.arrival_date_utc)}`;
}

/**
 * The size `LogsIngestionClient.upload()` measures a report at in Python
 * (`len(json.dumps(report).encode("utf-8"))`: ASCII-only text with `", "`
 * and `": "` separators, so its length is its size in bytes).
 */
function pythonJsonSize(report: Record<string, unknown>): number {
  return pyJsonDumps(report).length;
}

/** The names of azure-core's and azure-identity's errors (Python `AzureError`). */
const AZURE_ERROR_NAMES: ReadonlySet<string> = new Set([
  'AbortError',
  'AggregateAuthenticationError',
  'AuthenticationError',
  'AuthenticationRequiredError',
  'CredentialUnavailableError',
  'RestError',
]);

function causeMessage(error: unknown): string {
  // The SDK collects every failed batch; Python raises the first error.
  if (isAggregateLogsUploadError(error)) {
    const [first] = error.errors;
    if (first) {
      return first.cause.message;
    }
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * Whether `error` is an `AzureError` in Python's terms. `upload()` collects
 * every failure of a chunk (HTTP status, connection, token request) into an
 * `AggregateLogsUploadError`.
 */
function isAzureError(error: unknown): boolean {
  return (
    isAggregateLogsUploadError(error) ||
    (error instanceof Error && AZURE_ERROR_NAMES.has(error.name))
  );
}

/**
 * Pushes the generated DMARC reports to Log Analytics via Data Collection
 * Rules.
 */
export class LogAnalyticsClient {
  readonly conf: LogAnalyticsConfig;

  /** @throws {LogAnalyticsException} When a required setting is missing. */
  constructor(settings: LogAnalyticsSettings) {
    this.conf = new LogAnalyticsConfig(settings);
    if (
      !this.conf.clientId ||
      !this.conf.clientSecret ||
      !this.conf.tenantId ||
      !this.conf.dce ||
      !this.conf.dcrImmutableId
    ) {
      throw new LogAnalyticsException(
        'Invalid configuration. One or more required settings are missing.',
      );
    }
  }

  /**
   * Publishes the given reports (already in snake_case) to a Data
   * Collection Rule stream.
   *
   * A report whose JSON is larger than {@link MAX_UPLOAD_ITEM_BYTES} would be
   * sent as an API call of its own and rejected by the service, so it is left
   * out with a warning and the other reports are uploaded.
   *
   * @returns The number of reports uploaded (0 when every report was left
   *   out, and then nothing is sent).
   * @throws {LogAnalyticsException} When the upload fails.
   */
  async publishJson(
    results: Record<string, unknown>[],
    logsClient: LogsUploader,
    dcrStream: string,
  ): Promise<number> {
    const reports: Record<string, unknown>[] = [];
    for (const report of results) {
      // Measured as Python's LogsIngestionClient.upload() measures it when it
      // splits the reports into chunks (json.dumps with its defaults)
      const size = pythonJsonSize(report);
      if (size > MAX_UPLOAD_ITEM_BYTES) {
        logger.warning(
          `Not publishing a report of ${size} bytes to the ${dcrStream} stream: larger than the 1,000,000-byte limit of one Logs Ingestion API call (${describeReport(report)})`,
        );
        continue;
      }
      reports.push(report);
    }
    if (reports.length === 0) {
      return 0;
    }
    try {
      // The SDK serializes with JSON.stringify(), which throws on the
      // bigints of counts beyond 2^53; Python's json sends them exactly.
      await logsClient.upload(
        this.conf.dcrImmutableId,
        dcrStream,
        rawJsonIntegers(reports) as Record<string, unknown>[],
      );
    } catch (error) {
      if (isAzureError(error)) {
        throw new LogAnalyticsException(
          `Upload failed: ${causeMessage(error)}`,
          { cause: error },
        );
      }
      throw error;
    }
    return reports.length;
  }

  /**
   * Publishes DMARC and/or SMTP TLS reports to Log Analytics via Data
   * Collection Rules (DCR). A report type is skipped when its stream is not
   * configured or its `save*` flag is false. Every stream is tried even when
   * another fails; the failures are then raised together in one
   * {@link LogAnalyticsException} (`aggregate reports: …; SMTP TLS reports:
   * …`). Errors other than `LogAnalyticsException` are raised at once.
   * See https://learn.microsoft.com/en-us/azure/azure-monitor/logs/logs-ingestion-api-overview
   */
  async publishResults(
    results: LogAnalyticsResults,
    saveAggregate: boolean,
    saveFailure: boolean,
    saveSmtpTls: boolean,
  ): Promise<void> {
    const { conf } = this;
    const credential = new ClientSecretCredential(
      conf.tenantId,
      conf.clientId,
      conf.clientSecret,
      { additionalPolicies: [requestTimeoutPolicy] },
    );
    const logsClient = new LogsIngestionClient(conf.dce, credential, {
      additionalPolicies: [requestTimeoutPolicy],
    });
    const streams = [
      {
        label: 'aggregate',
        reports: results.aggregateReports,
        stream: conf.dcrAggregateStream,
        save: saveAggregate,
      },
      {
        label: 'failure',
        reports: results.failureReports,
        stream: conf.dcrFailureStream,
        save: saveFailure,
      },
      {
        label: 'SMTP TLS',
        reports: results.smtpTlsReports,
        stream: conf.dcrSmtpTlsStream,
        save: saveSmtpTls,
      },
    ];
    const errors: string[] = [];
    for (const { label, reports, stream, save } of streams) {
      if (reports.length === 0 || !stream || !save) {
        continue;
      }
      logger.info(`Publishing ${label} reports.`);
      try {
        // oxlint-disable-next-line no-await-in-loop -- streams go in order
        const published = await this.publishJson(
          toSnakeCaseKeys(reports) as Record<string, unknown>[],
          logsClient,
          stream,
        );
        // Oversize reports were already warned about one by one
        if (published) {
          logger.info(`Successfully pushed ${label} reports.`);
        }
      } catch (error) {
        if (!(error instanceof LogAnalyticsException)) {
          throw error;
        }
        errors.push(`${label} reports: ${error.message}`);
      }
    }
    if (errors.length > 0) {
      throw new LogAnalyticsException(errors.join('; '));
    }
  }
}
