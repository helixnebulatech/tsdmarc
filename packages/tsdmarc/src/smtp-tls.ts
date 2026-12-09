// SMTP TLS (RFC 8460) report parsing and CSV output, ported from
// parsedmarc/__init__.py.

import { type ParserOptions } from './config';
import { MAX_MESSAGE_COUNT } from './constants';
import { csvSafe, rowsToCsv, type CsvOptions, type CsvRow } from './csv';
import { InvalidSMTPTLSReport } from './errors';
import {
  errorText,
  excOrigin,
  getItem,
  getOptional,
  isDict,
  KeyError,
  pyContains,
  pyStrJoin,
  pyTypeName,
  PyValueError,
} from './internal/py';
import { PyJsonFloat, pyJsonLoads } from './internal/py-json-loads';
import { setOwn } from './internal/set-own';
import { logger } from './log';
import { checkNotFuture, exceedsSizeCap, sizeCapText } from './report-limits';
import { camelToSnake, MAX_REPORT_DEPTH } from './serialize';
import type {
  SMTPTLSFailureDetails,
  SMTPTLSPolicy,
  SMTPTLSReport,
} from './types';
import type { PyDateTime } from './utils/datetime';
import { isIpAddressWithoutScope } from './utils/py-ipaddress';
import { pyLen } from './utils/py-str';
import { pyStr } from './utils/python';
import { sanitizeForLog } from './utils/sanitize';
import { decodeUtf8 } from './utils/text';
import {
  DateParseError,
  humanTimestampToDatetime,
  humanTimestampToUnixTimestamp,
} from './utils/timestamps';

const POLICY_TYPES: readonly string[] = ['tlsa', 'sts', 'no-policy-found'];

const REQUIRED_FIELDS: readonly string[] = [
  'organization-name',
  'date-range',
  'contact-info',
  'report-id',
  'policies',
];

const OPTIONAL_FAILURE_FIELDS: readonly [
  string,
  keyof SMTPTLSFailureDetails,
][] = [
  ['sending-mta-ip', 'sendingMtaIp'],
  ['receiving-ip', 'receivingIp'],
  ['receiving-mx-hostname', 'receivingMxHostname'],
  ['receiving-mx-helo', 'receivingMxHelo'],
  ['failure-reason-code', 'failureReasonCode'],
];

/** RFC 8460 §4.4 defines both as the IP address of an MTA. */
const IP_FAILURE_FIELDS: readonly [string, keyof SMTPTLSFailureDetails][] = [
  ['sending-mta-ip', 'sendingMtaIp'],
  ['receiving-ip', 'receivingIp'],
];

/** Fields of `parsedSmtpTlsReportsToCsv()`, in column order. */
export const SMTP_TLS_CSV_FIELDS: readonly string[] = [
  'organization_name',
  'begin_date',
  'end_date',
  'report_id',
  'result_type',
  'successful_session_count',
  'failed_session_count',
  'policy_domain',
  'policy_type',
  'policy_strings',
  'mx_host_patterns',
  'sending_mta_ip',
  'receiving_ip',
  'receiving_mx_hostname',
  'receiving_mx_helo',
  'additional_info_uri',
  'failure_reason_code',
];

/**
 * Treat `null`/`undefined` or a blank string as absent: some reporters send
 * `""` for optional failure-details fields, which is not a valid IP and
 * broke INET/Ip() columns downstream (parsedmarc issue #915).
 */
function nonBlank(value: unknown): unknown {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === 'string' && value.trim() === '') {
    return null;
  }
  return value;
}

function wrap(error: unknown, keyErrorPrefix: string): InvalidSMTPTLSReport {
  if (error instanceof KeyError) {
    return new InvalidSMTPTLSReport(`${keyErrorPrefix}: ${error.message}`, {
      cause: error,
    });
  }
  return new InvalidSMTPTLSReport(errorText(error) + excOrigin(error), {
    cause: error,
  });
}

/**
 * RFC 8460 §4.4 gives every date as an RFC 3339 date-time, at most about 35
 * characters; a longer value is rejected unparsed
 * (`_SMTP_TLS_MAX_DATETIME_LENGTH`).
 */
const MAX_DATETIME_LENGTH = 64;

/** Python's `type(value).__name__` for a value from `json.loads()`. */
function jsonTypeName(value: unknown): string {
  return value instanceof PyJsonFloat ? 'float' : pyTypeName(value);
}

/** Whether `text` holds a lone surrogate (`"\ud800"` in JSON). */
function hasLoneSurrogate(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd8_00 && code <= 0xdb_ff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc_00 && next <= 0xdf_ff) {
        index += 1;
        continue;
      }
      return true;
    }
    if (code >= 0xdc_00 && code <= 0xdf_ff) {
      return true;
    }
  }
  return false;
}

/**
 * Reject a lone surrogate (`_smtp_tls_check_utf8`): RFC 8460 reports are
 * I-JSON, which forbids them, and the outputs can't encode one.
 */
function checkUtf8(value: string, field: string): void {
  if (hasLoneSurrogate(value)) {
    throw new InvalidSMTPTLSReport(`${field} is not valid UTF-8 text`);
  }
}

/** `value` if it is a string (`_smtp_tls_string`). */
function smtpTlsString(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new InvalidSMTPTLSReport(
      `${field} must be a string, not ${jsonTypeName(value)}`,
    );
  }
  checkUtf8(value, field);
  return value;
}

/** `value` if it is a list of strings (`_smtp_tls_string_list`). */
function smtpTlsStringList(value: unknown, field: string): string[] {
  if (!(
    Array.isArray(value) && value.every(item => typeof item === 'string')
  )) {
    throw new InvalidSMTPTLSReport(`${field} must be a list of strings`);
  }
  for (const item of value as string[]) {
    checkUtf8(item, field);
  }
  return value as string[];
}

/**
 * A policy's MX host patterns as a list (`_smtp_tls_mx_host_patterns`):
 * RFC 8460's Appendix B gives one pattern as a plain string, which becomes
 * a one-element list; `null` and `""` give an empty list.
 */
function mxHostPatterns(value: unknown, field: string): string[] {
  if (value === null || value === undefined || value === '') {
    return [];
  }
  if (typeof value === 'string') {
    return [smtpTlsString(value, field)];
  }
  return smtpTlsStringList(value, field);
}

/**
 * `value` if it is `null` or an integer from 0 to {@link MAX_MESSAGE_COUNT}
 * (`_smtp_tls_count`); a JSON `true`/`false` or float (`5.0`) is rejected.
 */
function smtpTlsCount(value: unknown, field: string): number | null {
  if (value === null) {
    return null;
  }
  const isInteger =
    typeof value === 'bigint' ||
    (typeof value === 'number' && Number.isInteger(value));
  if (!isInteger) {
    throw new InvalidSMTPTLSReport(
      `${field} must be an integer, not ${jsonTypeName(value)}`,
    );
  }
  if (
    (value as number | bigint) < 0 ||
    (value as number | bigint) > MAX_MESSAGE_COUNT
  ) {
    throw new InvalidSMTPTLSReport(
      `${field} must be between 0 and ${MAX_MESSAGE_COUNT}`,
    );
  }
  return Number(value);
}

/** The errors Python's `except (ValueError, OverflowError)` catches here. */
function isDateError(error: unknown): boolean {
  return (
    error instanceof DateParseError ||
    error instanceof PyValueError ||
    error instanceof RangeError
  );
}

/**
 * `value` if it is a date-time string every output can convert
 * (`_smtp_tls_datetime`): at most 64 characters, readable by
 * `humanTimestampToDatetime()` and `humanTimestampToUnixTimestamp()`, and a
 * `start-datetime` at most two days in the future (it names the dated
 * index). Kept as the reporter wrote it.
 */
function smtpTlsDatetime(value: unknown, field: string): string {
  const text = smtpTlsString(value, field);
  if (pyLen(text) > MAX_DATETIME_LENGTH) {
    throw new InvalidSMTPTLSReport(
      `${field} is longer than ${MAX_DATETIME_LENGTH} characters`,
    );
  }
  let moment: PyDateTime;
  try {
    moment = humanTimestampToDatetime(text, { toUtc: true });
    humanTimestampToUnixTimestamp(text);
  } catch (error) {
    if (!isDateError(error)) {
      throw error;
    }
    throw new InvalidSMTPTLSReport(
      `${field} is not a valid date-time: ${sanitizeForLog(text)}`,
      { cause: error },
    );
  }
  if (field === 'start-datetime') {
    try {
      checkNotFuture(moment, field);
    } catch (error) {
      throw new InvalidSMTPTLSReport(errorText(error), { cause: error });
    }
  }
  return text;
}

/** Parse one `failure-details` entry (parsedmarc's `_parse_smtp_tls_failure_details`). */
export function parseSmtpTlsFailureDetails(
  failureDetails: unknown,
): SMTPTLSFailureDetails {
  try {
    const details: SMTPTLSFailureDetails = {
      resultType: smtpTlsString(
        getItem(failureDetails, 'result-type'),
        'result-type',
      ),
      failedSessionCount: smtpTlsCount(
        getItem(failureDetails, 'failed-session-count'),
        'failed-session-count',
      ) as number,
    };
    const fields = details as unknown as Record<string, unknown>;
    for (const [sourceKey, destinationKey] of OPTIONAL_FAILURE_FIELDS) {
      const value = nonBlank(getOptional(failureDetails, sourceKey));
      if (value !== null) {
        setOwn(fields, destinationKey, smtpTlsString(value, sourceKey));
      }
    }
    // A value that is not an IP address (or holds a zone ID, local to the
    // reporting host) is dropped: these fields are optional.
    for (const [sourceKey, destinationKey] of IP_FAILURE_FIELDS) {
      const value = fields[destinationKey];
      if (typeof value === 'string' && !isIpAddressWithoutScope(value)) {
        logger.warning(
          `Ignoring ${sourceKey} that is not an IP address: ${sanitizeForLog(value)}`,
        );
        delete fields[destinationKey];
      }
    }
    // RFC 8460 §4.4 names the key "additional-information"; some reporters
    // send the non-RFC "additional-info-uri" instead.
    let additionalInfoUri = nonBlank(
      getOptional(failureDetails, 'additional-information'),
    );
    if (additionalInfoUri === null) {
      additionalInfoUri = nonBlank(
        getOptional(failureDetails, 'additional-info-uri'),
      );
    }
    if (additionalInfoUri !== null) {
      details.additionalInfoUri = smtpTlsString(
        additionalInfoUri,
        'additional-information',
      );
    }
    return details;
  } catch (error) {
    throw wrap(error, 'Missing required failure details field');
  }
}

/** Parse one policy entry (parsedmarc's `_parse_smtp_tls_report_policy`). */
export function parseSmtpTlsReportPolicy(policy: unknown): SMTPTLSPolicy {
  try {
    const policyInfo = getItem(policy, 'policy');
    const policyDomain = smtpTlsString(
      getItem(policyInfo, 'policy-domain'),
      'policy-domain',
    );
    const policyType = smtpTlsString(
      getItem(policyInfo, 'policy-type'),
      'policy-type',
    );
    if (!POLICY_TYPES.includes(policyType)) {
      throw new InvalidSMTPTLSReport(
        `Invalid policy type ${sanitizeForLog(pyStr(policyType))}`,
      );
    }
    const newPolicy = { policyDomain, policyType } as SMTPTLSPolicy;
    const policyString = getOptional(policyInfo, 'policy-string');
    if (policyString !== null && policyString !== undefined) {
      const policyStrings = smtpTlsStringList(policyString, 'policy-string');
      if (policyStrings.length > 0) {
        newPolicy.policyStrings = policyStrings;
      }
    }
    // RFC 8460 §4.4 keys the patterns "mx-host"; "mx-host-pattern" names
    // their type but was read as the key before, so it stays a fallback.
    let patterns = mxHostPatterns(
      getOptional(policyInfo, 'mx-host'),
      'mx-host',
    );
    if (patterns.length === 0) {
      patterns = mxHostPatterns(
        getOptional(policyInfo, 'mx-host-pattern'),
        'mx-host-pattern',
      );
    }
    if (patterns.length > 0) {
      newPolicy.mxHostPatterns = patterns;
    }
    newPolicy.successfulSessionCount = smtpTlsCount(
      getItem(getItem(policy, 'summary'), 'total-successful-session-count'),
      'total-successful-session-count',
    ) as number;
    newPolicy.failedSessionCount = smtpTlsCount(
      getItem(getItem(policy, 'summary'), 'total-failure-session-count'),
      'total-failure-session-count',
    ) as number;
    if (pyContains(policy, 'failure-details')) {
      const failureDetails = getItem(policy, 'failure-details');
      if (!(Array.isArray(failureDetails) && failureDetails.every(isDict))) {
        throw new InvalidSMTPTLSReport(
          'failure-details must be a list of objects',
        );
      }
      newPolicy.failureDetails = failureDetails.map(details =>
        parseSmtpTlsFailureDetails(details),
      );
    }
    return newPolicy;
  } catch (error) {
    throw wrap(error, 'Missing required policy field');
  }
}

/**
 * Parse and validate an SMTP TLS report (RFC 8460 JSON). Every field must
 * have the type RFC 8460 §4.4 gives it; a report over 32 MiB (of UTF-8, for
 * text) is rejected before it is decoded.
 */
export function parseSmtpTlsReportJson(
  report: string | Uint8Array,
  options: Partial<Pick<ParserOptions, 'maxSmtpTlsReportSize'>> = {},
): SMTPTLSReport {
  // json.loads() holds the whole document at several times its size.
  if (exceedsSizeCap(report)) {
    throw new InvalidSMTPTLSReport(sizeCapText(report));
  }
  const maxSize = options.maxSmtpTlsReportSize ?? 0;
  try {
    if (maxSize > 0 && report.length > maxSize) {
      throw new InvalidSMTPTLSReport(
        `SMTP TLS report of ${report.length} bytes exceeds the ${maxSize} byte limit (max_smtp_tls_report_size)`,
      );
    }
    // Like Python's `decode("utf-8", errors="replace")`, a BOM is kept (and
    // then rejected by json.loads).
    const text =
      typeof report === 'string' ? report : decodeUtf8(report, 'replace');
    // The depth is checked while scanning: the tree of a report full of "["
    // would not fit in the heap (not in parsedmarc, whose json.loads()
    // raises RecursionError past about 2,000 levels).
    const reportDict: unknown = pyJsonLoads(text, {
      markFloats: true,
      maxDepth: MAX_REPORT_DEPTH,
    });
    for (const requiredField of REQUIRED_FIELDS) {
      if (!pyContains(reportDict, requiredField)) {
        throw new Error(`Missing required field: ${requiredField}]`);
      }
    }
    const policiesValue = getItem(reportDict, 'policies');
    if (!Array.isArray(policiesValue)) {
      throw new InvalidSMTPTLSReport(
        `policies must be a list, not <class '${jsonTypeName(policiesValue)}'>`,
      );
    }
    const policies = policiesValue.map(policy =>
      parseSmtpTlsReportPolicy(policy),
    );
    // RFC 8460 §4.4 gives contact-info as one string; some reporters send a
    // list of them, which is kept as it is.
    const rawContactInfo = getItem(reportDict, 'contact-info');
    const contactInfo =
      typeof rawContactInfo === 'string'
        ? smtpTlsString(rawContactInfo, 'contact-info')
        : smtpTlsStringList(rawContactInfo, 'contact-info');
    const organizationName = smtpTlsString(
      getItem(reportDict, 'organization-name'),
      'organization-name',
    );
    const beginDate = smtpTlsDatetime(
      getItem(getItem(reportDict, 'date-range'), 'start-datetime'),
      'start-datetime',
    );
    const endDate = smtpTlsDatetime(
      getItem(getItem(reportDict, 'date-range'), 'end-datetime'),
      'end-datetime',
    );
    return {
      organizationName,
      beginDate,
      endDate,
      contactInfo,
      reportId: smtpTlsString(getItem(reportDict, 'report-id'), 'report-id'),
      policies,
    };
  } catch (error) {
    throw wrap(error, 'Missing required field');
  }
}

/**
 * Flatten SMTP TLS reports into CSV rows (snake_case keys): one row per
 * policy, plus one per failure-details entry.
 */
export function parsedSmtpTlsReportsToCsvRows(
  reports: SMTPTLSReport | SMTPTLSReport[],
): CsvRow[] {
  const reportList = Array.isArray(reports) ? reports : [reports];
  const rows: CsvRow[] = [];
  for (const report of reportList) {
    const record: CsvRow = {
      organization_name: report.organizationName,
      begin_date: report.beginDate,
      end_date: report.endDate,
      report_id: report.reportId,
    };
    for (const policy of report.policies) {
      // Deviation: parsedmarc reuses one dict, so a policy without these
      // fields shows the previous policy's values.
      const policyRecord: CsvRow = { ...record };
      if (policy.policyStrings !== undefined) {
        policyRecord.policy_strings = pyStrJoin('|', policy.policyStrings);
      }
      if (policy.mxHostPatterns !== undefined) {
        policyRecord.mx_host_patterns = pyStrJoin('|', policy.mxHostPatterns);
      }
      rows.push({
        ...policyRecord,
        policy_domain: policy.policyDomain,
        policy_type: policy.policyType,
        successful_session_count: policy.successfulSessionCount,
        failed_session_count: policy.failedSessionCount,
      });
      for (const failureDetails of policy.failureDetails ?? []) {
        const failureRecord: CsvRow = { ...policyRecord };
        for (const [key, value] of Object.entries(failureDetails)) {
          setOwn(failureRecord, camelToSnake(key), value);
        }
        rows.push(failureRecord);
      }
    }
  }
  return rows;
}

/** SMTP TLS reports as flat CSV, with headers. */
export function parsedSmtpTlsReportsToCsv(
  reports: SMTPTLSReport | SMTPTLSReport[],
  options: CsvOptions = {},
): string {
  const rows = parsedSmtpTlsReportsToCsvRows(reports).map(row =>
    Object.fromEntries(
      Object.entries(row).map(([key, value]) => [key, csvSafe(value)]),
    ),
  );
  return rowsToCsv(SMTP_TLS_CSV_FIELDS, rows, options);
}
