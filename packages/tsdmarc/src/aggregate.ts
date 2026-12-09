// DMARC aggregate report parsing and CSV output, ported from
// parsedmarc/__init__.py (RFC 7489 and RFC 9990 in one code path).
//
// The parser walks xmltodict-shaped data from the reporter's XML, so every
// access goes through the Python-semantics helpers in ./internal/py: a
// missing element raises KeyError, a wrong type raises TypeError or
// AttributeError, and the final error mapping turns those into the same
// InvalidAggregateReport messages parsedmarc produces. Like parsedmarc
// 11.3.0, attributes are dropped (`xml_attribs=False`) and every field the
// schema types as a string becomes a string or null, so no reporter
// structure reaches the report.

import {
  type ParserConfig,
  type ParserConfigInput,
  resolveParserConfig,
} from './config';
import {
  MAX_MESSAGE_COUNT,
  MAX_REPORT_SPAN_DAYS,
  MAX_XML_NODES,
  MAX_XML_TAG_LENGTH,
} from './constants';
import { csvSafe, rowsToCsv, type CsvOptions, type CsvRow } from './csv';
import { EnrichmentError, InvalidAggregateReport } from './errors';
import {
  extractReport,
  extractReportFromFilePath,
  type ExtractOptions,
} from './extract';
import {
  dictCopy,
  errorText,
  excOrigin,
  getItem,
  getOptional,
  intValue,
  isDict,
  KeyError,
  noAttribute,
  PyAttributeError,
  pyContains,
  type PyDict,
  PyIndexError,
  pyIntExact,
  pyLower,
  PyOverflowError,
  pySplit,
  pyStrJoin,
  pyTruthy,
  PyTypeError,
  PyValueError,
} from './internal/py';
import { logger } from './log';
import { checkNotFuture, exceedsSizeCap, sizeCapText } from './report-limits';
import { estimatedSize } from './serialize';
import type {
  AggregateAuthResultDKIM,
  AggregateAuthResultSPF,
  AggregateIdentifiers,
  AggregatePolicyOverrideReason,
  AggregatePolicyPublished,
  AggregateRecord,
  AggregateReport,
  AggregateReportMetadata,
} from './types';
import { PyDateTime } from './utils/datetime';
import { getBaseDomain } from './utils/domains';
import { enrichRecordSource, ReverseDnsBudget } from './utils/ip-info';
import { PY_WS_CLASS } from './utils/py-str';
import { pyRepr, pyStr } from './utils/python';
import { sanitizeForLog } from './utils/sanitize';
import { decodeUtf8 } from './utils/text';
import { humanTimestampToDatetime, timestampToHuman } from './utils/timestamps';
import { stripZoneId } from './utils/zone-id';
import { ExpatError } from './xml/expat';
import { withThousands } from './xml/limits';
import { type RecoveredXml, recoverXml } from './xml/recover';
import {
  DOCTYPE_ERROR,
  parseXmlToDict,
  type ParseXmlOptions,
  XmlDoctypeFound,
  XmlLimitError,
} from './xml/xmltodict';

/** The XML namespace RFC 9990 assigns to DMARC aggregate reports. */
export const RFC_9990_NAMESPACE = 'urn:ietf:params:xml:ns:dmarc-2.0';

/**
 * RFC 9990's PolicyOverrideType enumeration: `policy_test_mode` was added
 * and `forwarded` / `sampled_out` were removed.
 */
export const RFC_9990_POLICY_OVERRIDE_TYPES: ReadonlySet<string> = new Set([
  'local_policy',
  'mailing_list',
  'other',
  'policy_test_mode',
  'trusted_forwarder',
]);
export const RFC_7489_REMOVED_POLICY_OVERRIDE_TYPES: ReadonlySet<string> =
  new Set(['forwarded', 'sampled_out']);

const RFC_9990_ONLY_POLICY_FIELDS = ['np', 'testing', 'discovery_method'];
const SORTED_RFC_9990_OVERRIDE_TYPES = pyRepr(
  [...RFC_9990_POLICY_OVERRIDE_TYPES].sort(),
);

// Each pattern runs on untrusted input and matches in linear time. They are
// Python `re` patterns translated literally: Python's `^` under MULTILINE
// matches only after `\n` (JS `m` also matches after `\r`, U+2028, U+2029),
// its `.` excludes only `\n`, `\w` is `[\p{L}\p{N}_]` and `\s` is
// `PY_WS_CLASS`.
const XML_HEADER = /(?<![^\n])<\?xml [^\n]*?>/gu;
const XML_SCHEMA = /<\/?xs:schema[^<>]*>/gu;
/** The value of any xmlns (default or prefixed) declaration. */
const XML_NAMESPACE = new RegExp(
  `xmlns(?::[a-zA-Z_][\\p{L}\\p{N}_.-]*)?[${PY_WS_CLASS}]*=[${PY_WS_CLASS}]*["']([^"']+)["']`,
  'u',
);

const SECONDS_PER_DAY = 86_400;

/**
 * Python's `str()` for xmltodict values. Elements with children are
 * prototype-less dicts, which `pyStr()` can't print, and `str(dict)` is
 * `repr(dict)` in Python.
 */
function str(value: unknown): string {
  return isDict(value) ? pyRepr(value) : pyStr(value);
}

/**
 * Unwrap a value parsed by xmltodict that may be a dict to its `#text`
 * (parsedmarc's `_text`). Attributes are dropped when a report is parsed,
 * so a dict only arises from child elements. `null` stays `null`; other
 * shapes pass through unchanged.
 */
export function unwrapText(value: unknown): unknown {
  if (value === null || value === undefined) {
    return null;
  }
  if (isDict(value)) {
    const text = value['#text'];
    return text === null || text === undefined ? null : str(text);
  }
  return value;
}

/** Lowercase a reporter-supplied enum word; non-strings pass through. */
function normalizeResultWord(value: unknown): unknown {
  return typeof value === 'string' ? value.toLowerCase() : value;
}

export interface DayBucket {
  begin: PyDateTime;
  end: PyDateTime;
  count: number | bigint;
}

/** Consecutive days of an interval that overlap it by the same seconds. */
interface DayGroup {
  /** Index of the group's first day within the interval. */
  firstDay: number;
  days: number;
  seconds: number;
}

/** The calendar days an interval touches, grouped by overlap length. */
interface DayLayout {
  intervalSeconds: number;
  /** Midnight of the first day. */
  firstMidnight: PyDateTime;
  dayCount: number;
  groups: DayGroup[];
}

/** Python's `datetime.max.date()`: adding a day to it overflows. */
const LAST_DATE = { year: 9999, month: 12, day: 31 } as const;

function layoutDays(begin: PyDateTime, end: PyDateTime): DayLayout {
  const intervalSeconds = end.secondsSince(begin);
  let firstMidnight = begin.startOfDay();
  if (firstMidnight.compare(begin) > 0) {
    firstMidnight = firstMidnight.addSeconds(-SECONDS_PER_DAY);
  }
  const dayCount = Math.ceil(end.secondsSince(firstMidnight) / SECONDS_PER_DAY);
  const lastMidnight = firstMidnight.addSeconds(
    (dayCount - 1) * SECONDS_PER_DAY,
  );
  // Python's loop computes `day_cursor + timedelta(days=1)` for every day,
  // which overflows on 9999-12-31.
  if (
    lastMidnight.year === LAST_DATE.year &&
    lastMidnight.month === LAST_DATE.month &&
    lastMidnight.day === LAST_DATE.day
  ) {
    throw new PyOverflowError('date value out of range');
  }
  if (dayCount === 1) {
    return {
      intervalSeconds,
      firstMidnight,
      dayCount,
      groups: [{ firstDay: 0, days: 1, seconds: intervalSeconds }],
    };
  }
  const groups: DayGroup[] = [
    {
      firstDay: 0,
      days: 1,
      seconds: firstMidnight.addSeconds(SECONDS_PER_DAY).secondsSince(begin),
    },
  ];
  if (dayCount > 2) {
    groups.push({ firstDay: 1, days: dayCount - 2, seconds: SECONDS_PER_DAY });
  }
  groups.push({
    firstDay: dayCount - 1,
    days: 1,
    seconds: end.secondsSince(lastMidnight),
  });
  return { intervalSeconds, firstMidnight, dayCount, groups };
}

/**
 * Splits a report interval into calendar-day buckets
 * (`_bucket_interval_by_day`), computing the day layout once for all of a
 * report's records.
 *
 * Python walks every day of the interval; a reporter-supplied `date_range`
 * can span thousands of years, so this works per group of days with the
 * same overlap (first day, full days, last day). Every day in a group gets
 * the same exact share, so floors, fractions and the largest-remainder
 * order (Python's stable `sorted(..., reverse=True)`: among equal
 * fractions, earlier days first) are computed per group, and only buckets
 * with a non-zero count are built. The result equals Python's.
 */
export class IntervalDays {
  readonly begin: PyDateTime;
  readonly end: PyDateTime;
  #layout: DayLayout | null = null;

  constructor(begin: PyDateTime, end: PyDateTime) {
    this.begin = begin;
    this.end = end;
  }

  /**
   * Distribute `totalCount` over the days, like Python, raising like it.
   * More than `maxBuckets` buckets raise `InvalidAggregateReport` before any
   * is built (not in parsedmarc).
   */
  buckets(
    totalCount: number | bigint,
    maxBuckets: number = Number.POSITIVE_INFINITY,
  ): DayBucket[] {
    const { begin, end } = this;
    if (begin.isNaive !== end.isNaive) {
      throw new PyTypeError(
        "can't compare offset-naive and offset-aware datetimes",
      );
    }
    if (begin.compare(end) > 0) {
      throw new PyValueError('begin must be earlier than end');
    }
    if (begin.isNaive) {
      throw new PyValueError('begin and end must be timezone-aware');
    }
    if (begin.utcOffsetMinutes !== end.utcOffsetMinutes) {
      throw new PyValueError('begin and end must have the same tzinfo');
    }
    if (totalCount < 0) {
      throw new PyValueError('total_count must be non-negative');
    }
    if (end.secondsSince(begin) <= 0 || totalCount === 0 || totalCount === 0n) {
      return [];
    }
    this.#layout ??= layoutDays(begin, end);
    return this.#distribute(this.#layout, totalCount, maxBuckets);
  }

  #distribute(
    layout: DayLayout,
    totalCount: number | bigint,
    maxBuckets: number,
  ): DayBucket[] {
    // `(seconds / interval) * total_count` converts the int to a float.
    const totalFloat = Number(totalCount);
    if (!Number.isFinite(totalFloat)) {
      throw new PyOverflowError('int too large to convert to float');
    }
    const shares = layout.groups.map(group => {
      const exact = (group.seconds / layout.intervalSeconds) * totalFloat;
      const floor = Math.trunc(exact);
      return { group, floor: BigInt(floor), fraction: exact - floor, plus: 0 };
    });
    let remainder = BigInt(totalCount);
    for (const share of shares) {
      remainder -= share.floor * BigInt(share.group.days);
    }
    // `indices_by_fraction[:remainder]`, including a negative slice end.
    const dayCount = BigInt(layout.dayCount);
    let extra =
      remainder >= 0n
        ? remainder < dayCount
          ? remainder
          : dayCount
        : dayCount + remainder > 0n
          ? dayCount + remainder
          : 0n;
    const byFraction = [...shares].sort(
      (a, b) => b.fraction - a.fraction || a.group.firstDay - b.group.firstDay,
    );
    for (const share of byFraction) {
      const days = BigInt(share.group.days);
      const given = extra < days ? extra : days;
      share.plus = Number(given);
      extra -= given;
    }

    // Each bucket holds a record: millions of days per <record> would fill
    // the heap, which ends the process instead of raising.
    let bucketCount = 0;
    for (const { group, floor, plus } of shares) {
      bucketCount += floor > 0n ? group.days : plus;
    }
    if (bucketCount > maxBuckets) {
      throw new InvalidAggregateReport(
        'Report needs too many records to normalize its timespan (max_normalized_records)',
      );
    }

    const buckets: DayBucket[] = [];
    for (const { group, floor, plus } of shares) {
      // Days that only get their floor share come after the `plus` ones.
      const lastDay =
        floor > 0n ? group.firstDay + group.days : group.firstDay + plus;
      for (let day = group.firstDay; day < lastDay; day += 1) {
        const count = floor + (day - group.firstDay < plus ? 1n : 0n);
        buckets.push({
          begin:
            day === 0
              ? this.begin
              : layout.firstMidnight.addSeconds(day * SECONDS_PER_DAY),
          end:
            day === layout.dayCount - 1
              ? this.end
              : layout.firstMidnight.addSeconds((day + 1) * SECONDS_PER_DAY),
          count: intValue(count),
        });
      }
    }
    return buckets;
  }
}

/**
 * Split [begin, end) into calendar-day buckets and distribute `totalCount`
 * across them in proportion to each day's overlap, using largest-remainder
 * rounding so the counts sum to `totalCount` (`_bucket_interval_by_day`).
 */
export function bucketIntervalByDay(
  begin: PyDateTime,
  end: PyDateTime,
  totalCount: number | bigint,
): DayBucket[] {
  return new IntervalDays(begin, end).buckets(totalCount);
}

const INTERVAL_FORMAT = '%Y-%m-%d %H:%M:%S';

/** A parsed record before its interval fields are added. */
type RecordWithoutInterval = Omit<
  AggregateRecord,
  'intervalBegin' | 'intervalEnd' | 'normalizedTimespan'
>;

/**
 * Characters of output that weigh as one record of `maxNormalizedRecords`.
 * An ordinary row stays within it: a record of the samples and the report
 * data its row repeats come to 1,550-1,910.
 */
const RECORD_WEIGHT_UNIT = 2048;

/**
 * What a report's normalized timespan may still expand to, in records of
 * ordinary size (`maxNormalizedRecords`; not in parsedmarc). Every day
 * bucket is a row of the CSV and a document of the search outputs, and
 * repeats its record's results and the report's data (reporter, errors,
 * published policy), so a record with thousands of `<dkim>` entries, or a
 * long `extra_contact_info`, weighs as many records as its rows take in the
 * output: the number of records alone doesn't bound the report.
 *
 * @deprecated `parseAggregateReportXml()` no longer uses it: like parsedmarc
 * 11.3.0, a report over `maxNormalizedRecords` (weighed the same way) is
 * left unnormalized before any record is parsed, instead of being rejected.
 */
export class NormalizedRecordBudget {
  #left: number;
  readonly #reportSize: number;

  /**
   * @param reportSize Estimated characters of the report data each row
   *   repeats ({@link estimatedSize}).
   */
  constructor(maxRecords: number, reportSize = 0) {
    this.#left = maxRecords;
    this.#reportSize = reportSize;
  }

  /** The records of ordinary size a row of `record` weighs, at least one. */
  weigh(record: RecordWithoutInterval): number {
    return Math.max(
      1,
      (estimatedSize(record) + this.#reportSize) / RECORD_WEIGHT_UNIT,
    );
  }

  /** The buckets of a record of `weight` that still fit. */
  room(weight: number): number {
    return Math.max(Math.floor(this.#left / weight), 0);
  }

  spend(weight: number): void {
    this.#left -= weight;
  }
}

/**
 * Append a parsed record unchanged, or split into daily buckets when the
 * report's timespan needs normalizing (`_append_parsed_record`).
 */
export function appendParsedRecord(
  parsedRecord: RecordWithoutInterval,
  records: AggregateRecord[],
  beginDt: PyDateTime,
  endDt: PyDateTime,
  normalize: boolean,
  /** The report's day layout, shared by its records (built if omitted). */
  interval: IntervalDays = new IntervalDays(beginDt, endDt),
  /**
   * `maxNormalizedRecords`, for all the report's `records` (`0`: no limit),
   * or the report's {@link NormalizedRecordBudget}, which weighs records by
   * size; past it, `InvalidAggregateReport`.
   *
   * @deprecated The parser decides whether to normalize before parsing any
   * record and no longer passes a limit.
   */
  maxRecords: number | NormalizedRecordBudget = 0,
): void {
  if (!normalize) {
    records.push({
      ...parsedRecord,
      normalizedTimespan: false,
      intervalBegin: beginDt.strftime(INTERVAL_FORMAT),
      intervalEnd: endDt.strftime(INTERVAL_FORMAT),
    });
    return;
  }
  const totalCount = pyIntExact(parsedRecord.count ?? 0);
  if (maxRecords instanceof NormalizedRecordBudget) {
    // Measured once per record: its buckets share the same objects.
    const weight = maxRecords.weigh(parsedRecord);
    const buckets = interval.buckets(totalCount, maxRecords.room(weight));
    maxRecords.spend(weight * buckets.length);
    pushBuckets(parsedRecord, records, buckets);
    return;
  }
  const room =
    maxRecords > 0
      ? Math.max(maxRecords - records.length, 0)
      : Number.POSITIVE_INFINITY;
  pushBuckets(parsedRecord, records, interval.buckets(totalCount, room));
}

function pushBuckets(
  parsedRecord: RecordWithoutInterval,
  records: AggregateRecord[],
  buckets: DayBucket[],
): void {
  for (const bucket of buckets) {
    records.push({
      ...parsedRecord,
      count: bucket.count,
      normalizedTimespan: true,
      intervalBegin: bucket.begin.strftime(INTERVAL_FORMAT),
      intervalEnd: bucket.end.strftime(INTERVAL_FORMAT),
    });
  }
}

/**
 * The string an element the schema types as a string holds (parsedmarc's
 * `_scalar`): a string as it is; an element with child elements (a dict),
 * possibly beside text, gives its `#text` or `null`; a repeated element (a
 * list) or anything else gives `null`. Without this a child element reached
 * Elasticsearch and OpenSearch as an object (GHSA-qpcg-29vr-jwm3).
 */
function scalar(value: unknown): string | null {
  if (typeof value === 'string') {
    return value;
  }
  if (isDict(value)) {
    const text = value['#text'];
    return typeof text === 'string' ? text : null;
  }
  return null;
}

/**
 * Replace each of `keys` present in `mapping` with its {@link scalar} value,
 * in place (`_scalar_fields`); a `mapping` that is not a dict is left to the
 * caller's own error handling.
 */
function scalarFields(mapping: unknown, keys: readonly string[]): void {
  if (!isDict(mapping)) {
    return;
  }
  for (const key of keys) {
    if (Object.hasOwn(mapping, key)) {
      mapping[key] = scalar(mapping[key]);
    }
  }
}

const REPORT_METADATA_SCALARS = [
  'org_name',
  'email',
  'extra_contact_info',
  'report_id',
  'generator',
] as const;
const POLICY_PUBLISHED_SCALARS = [
  'domain',
  'adkim',
  'aspf',
  'p',
  'sp',
  'pct',
  'fo',
  'np',
  'testing',
  'discovery_method',
] as const;

/**
 * Make the report-level string fields strings or `null`, in place
 * (`_scalarize_report`): `version`, the `report_metadata` strings and every
 * `policy_published` field. Records are handled by {@link parseReportRecord}.
 */
function scalarizeReport(report: unknown): void {
  if (!isDict(report)) {
    return;
  }
  scalarFields(report, ['version']);
  scalarFields(report.report_metadata, REPORT_METADATA_SCALARS);
  const policies = report.policy_published;
  for (const policy of Array.isArray(policies) ? policies : [policies]) {
    scalarFields(policy, POLICY_PUBLISHED_SCALARS);
  }
}

/** The RFC 9990 override-type warnings. */
function warnOverrideType(reasonType: string | null, isRfc9990: boolean): void {
  if (!isRfc9990 || reasonType === null) {
    return;
  }
  if (RFC_7489_REMOVED_POLICY_OVERRIDE_TYPES.has(reasonType)) {
    logger.warning(
      `Policy override reason type ${pyRepr(reasonType)} was removed in RFC 9990; expected one of ${SORTED_RFC_9990_OVERRIDE_TYPES}`,
    );
  } else if (!RFC_9990_POLICY_OVERRIDE_TYPES.has(reasonType)) {
    logger.warning(
      `Unknown policy override reason type ${pyRepr(reasonType)} per RFC 9990; expected one of ${SORTED_RFC_9990_OVERRIDE_TYPES}`,
    );
  }
}

/** A result word in lowercase, `"none"` when missing or empty. */
function resultWord(result: PyDict): string {
  const value = pyContains(result, 'result') ? result.result : null;
  return value === null || value === undefined
    ? 'none'
    : (normalizeResultWord(value) as string);
}

function parseDkimResults(
  results: unknown[],
  isRfc9990: boolean,
): AggregateAuthResultDKIM[] {
  const parsed: AggregateAuthResultDKIM[] = [];
  for (const result of results) {
    scalarFields(result, ['domain', 'selector', 'result', 'human_result']);
    if (!(pyContains(result, 'domain') && getItem(result, 'domain') !== null)) {
      continue;
    }
    const dict = result as PyDict;
    const domain = dict.domain as string;
    let selector = 'none';
    if (pyContains(dict, 'selector') && dict.selector !== null) {
      selector = dict.selector as string;
    } else if (isRfc9990) {
      logger.warning(
        `DKIM auth result for ${pyRepr(domain)} is missing the 'selector' element, which is REQUIRED by RFC 9990`,
      );
    }
    parsed.push({
      domain,
      selector,
      result: resultWord(dict),
      humanResult: (getOptional(dict, 'human_result') ?? null) as string | null,
    });
  }
  return parsed;
}

function parseSpfResults(results: unknown[]): AggregateAuthResultSPF[] {
  const parsed: AggregateAuthResultSPF[] = [];
  for (const result of results) {
    scalarFields(result, ['domain', 'scope', 'result', 'human_result']);
    if (!(pyContains(result, 'domain') && getItem(result, 'domain') !== null)) {
      continue;
    }
    const dict = result as PyDict;
    const scope =
      pyContains(dict, 'scope') && dict.scope !== null
        ? (dict.scope as string)
        : 'mfrom';
    parsed.push({
      domain: dict.domain as string,
      scope,
      result: resultWord(dict),
      humanResult: (getOptional(dict, 'human_result') ?? null) as string | null,
    });
  }
  return parsed;
}

/** parsedmarc's identifier keys and their camelCase names. */
const IDENTIFIER_FIELDS: ReadonlyMap<string, keyof AggregateIdentifiers> =
  new Map([
    ['header_from', 'headerFrom'],
    ['envelope_from', 'envelopeFrom'],
    ['envelope_to', 'envelopeTo'],
  ]);

/**
 * Convert one `<record>` into parsedmarc's consistent shape, enriching the
 * source IP (`_parse_report_record`). The source IP loses its IPv6 zone ID,
 * and the count must be an integer from 0 to {@link MAX_MESSAGE_COUNT}; both
 * are checked before the IP is looked up. Throws `ValueError` for an empty
 * source IP or a bad count.
 */
export async function parseReportRecord(
  record: unknown,
  config: ParserConfig,
  isRfc9990 = false,
  dnsBudget: ReverseDnsBudget | null = null,
): Promise<RecordWithoutInterval> {
  // Python starts with `record = record.copy()`, so a record that is not a
  // dict (`<record>text</record>`, `<record/>`) fails with AttributeError.
  const copied = dictCopy(record);
  const row = getItem(copied, 'row');
  // Fields the schema types as strings become strings or null.
  scalarFields(row, ['source_ip']);
  const rawSourceIp = getItem(row, 'source_ip');
  if (rawSourceIp === null) {
    throw new PyValueError('Source IP address is empty');
  }
  const sourceIp = stripZoneId(rawSourceIp as string, 'source_ip');
  // A <count> with no text of its own (child elements only, or repeated)
  // becomes "", so int() raises the ValueError of a non-numeric count.
  const count = pyIntExact(scalar(getItem(row, 'count')) || '');
  // Checked before the reverse DNS lookup, which a record that is dropped
  // anyway should not wait on.
  if (count < 0 || count > MAX_MESSAGE_COUNT) {
    throw new PyValueError(`count ${count} is outside 0..${MAX_MESSAGE_COUNT}`);
  }
  const source = await enrichRecordSource(
    sourceIp,
    config,
    dnsBudget ?? new ReverseDnsBudget(config),
  );

  const policyEvaluated = dictCopy(getItem(row, 'policy_evaluated'));
  scalarFields(policyEvaluated, ['disposition', 'dkim', 'spf']);
  let disposition: unknown = 'none';
  let dkim: unknown = 'fail';
  let spf: unknown = 'fail';
  if (pyContains(policyEvaluated, 'disposition')) {
    disposition = normalizeResultWord(getItem(policyEvaluated, 'disposition'));
  }
  if (pyContains(policyEvaluated, 'dkim')) {
    dkim = normalizeResultWord(getItem(policyEvaluated, 'dkim'));
  }
  if (pyContains(policyEvaluated, 'spf')) {
    spf = normalizeResultWord(getItem(policyEvaluated, 'spf'));
  }
  const rawSpf = getItem(policyEvaluated, 'spf');
  const spfAligned = rawSpf !== null && pyLower(rawSpf) === 'pass';
  const rawDkim = getItem(policyEvaluated, 'dkim');
  const dkimAligned = rawDkim !== null && pyLower(rawDkim) === 'pass';

  let reasons: unknown[] = [];
  if (pyContains(policyEvaluated, 'reason')) {
    const reason = getItem(policyEvaluated, 'reason');
    reasons = Array.isArray(reason) ? reason : [reason];
  }
  // Each reason is exactly {type, comment}, both strings or null: a sender
  // can give them child elements or repeat them (GHSA-4272-4r8g-6c5h).
  const policyOverrideReasons: AggregatePolicyOverrideReason[] = [];
  for (const reason of reasons) {
    const reasonType = scalar(getOptional(reason, 'type'));
    policyOverrideReasons.push({
      type: reasonType,
      comment: scalar(getOptional(reason, 'comment')),
    });
    warnOverrideType(reasonType, isRfc9990);
  }

  const rawIdentifiers = pyContains(copied, 'identities')
    ? getItem(copied, 'identities')
    : getItem(copied, 'identifiers');
  if (!isDict(rawIdentifiers)) {
    throw noAttribute(rawIdentifiers, 'items');
  }
  // Only the schema's identifiers, in the reporter's order.
  const identifiers: Record<string, string | null> = {};
  for (const [key, value] of Object.entries(rawIdentifiers)) {
    if (IDENTIFIER_FIELDS.has(key)) {
      identifiers[key] = scalar(value);
    }
  }
  const headerFrom = getItem(identifiers, 'header_from');
  identifiers.header_from =
    typeof headerFrom === 'string' ? headerFrom.toLowerCase() : '';

  const rawAuthResults = getItem(copied, 'auth_results');
  let authResults: PyDict;
  if (isDict(rawAuthResults)) {
    authResults = { ...rawAuthResults };
    if (!pyContains(authResults, 'spf')) {
      authResults.spf = [];
    }
    if (!pyContains(authResults, 'dkim')) {
      authResults.dkim = [];
    }
  } else {
    authResults = { dkim: [], spf: [] };
  }
  if (!Array.isArray(authResults.dkim)) {
    authResults.dkim = [authResults.dkim];
  }
  const dkimResults = parseDkimResults(
    authResults.dkim as unknown[],
    isRfc9990,
  );
  if (!Array.isArray(authResults.spf)) {
    authResults.spf = [authResults.spf];
  }
  const spfList = authResults.spf as unknown[];
  const spfResults = parseSpfResults(spfList);

  // Backfill envelope_from from the last SPF result's domain when the
  // reporter omitted it or sent it empty.
  if (
    identifiers.envelope_from === null ||
    identifiers.envelope_from === undefined
  ) {
    let envelopeFrom: string | null = null;
    if (spfList.length > 0) {
      const spfResult = spfList.at(-1);
      if (pyContains(spfResult, 'domain')) {
        const domain = getItem(spfResult, 'domain');
        envelopeFrom = domain === null ? null : pyStr(domain).toLowerCase();
      }
    }
    identifiers.envelope_from = envelopeFrom;
  }
  let envelopeTo: string | null = null;
  if (pyContains(identifiers, 'envelope_to')) {
    envelopeTo = identifiers.envelope_to ?? null;
    delete identifiers.envelope_to;
  }
  identifiers.envelope_to = envelopeTo;

  return {
    source,
    count,
    alignment: {
      spf: spfAligned,
      dkim: dkimAligned,
      dmarc: spfAligned || dkimAligned,
    },
    policyEvaluated: {
      disposition,
      dkim,
      spf,
      policyOverrideReasons,
    } as AggregateRecord['policyEvaluated'],
    identifiers: Object.fromEntries(
      Object.entries(identifiers).map(([key, value]) => [
        IDENTIFIER_FIELDS.get(key),
        value,
      ]),
    ) as unknown as AggregateIdentifiers,
    authResults: { dkim: dkimResults, spf: spfResults },
  } as RecordWithoutInterval;
}

export interface ParseAggregateReportOptions extends ParserConfigInput {
  /** DNS timeout in seconds (parsedmarc's `timeout`); same as `dnsTimeout`. */
  timeout?: number;
  /** DNS retries (parsedmarc's `retries`); same as `dnsRetries`. */
  retries?: number;
  /** Called every 20 records of large reports (not part of `config`). */
  keepAlive?: (() => unknown) | null;
}

function configFrom(options: ParseAggregateReportOptions): ParserConfig {
  const { timeout, retries, keepAlive: _keepAlive, ...rest } = options;
  return resolveParserConfig({
    ...rest,
    ...(timeout === undefined ? {} : { dnsTimeout: timeout }),
    ...(retries === undefined ? {} : { dnsRetries: retries }),
  });
}

function optionalPolicyField(policy: unknown, key: string): unknown {
  return pyContains(policy, key) && getItem(policy, key) !== null
    ? getItem(policy, key)
    : null;
}

/** The range of C `time_t` (int64) and of glibc's `int tm_year`. */
const TIME_T_MIN = -(2n ** 63n);
const TIME_T_MAX = 2n ** 63n - 1n;
const TM_YEAR_MAX = 2n ** 31n - 1n + 1900n;
const TM_YEAR_MIN = -(2n ** 31n) + 1900n;
/** C `int`, the type of `struct tm`'s `tm_year`. */
const INT_MAX = 2n ** 31n - 1n;
const INT_MIN = -(2n ** 31n);

/** Python's `OSError` (here from glibc's `gmtime()`). */
class PyOSError extends Error {
  override name = 'OSError';
}
const MAX_JS_DATE_SECONDS = 8_640_000_000_000;
const SECONDS_PER_400_YEARS = 12_622_780_800n;
const MIN_YEAR = 1n;
const MAX_YEAR = 9999n;

/** The proleptic Gregorian year of a UTC timestamp, for any integer. */
function utcYear(timestamp: bigint): bigint {
  // Shift into JS Date's range by whole 400-year cycles (146097 days each).
  const cycles = timestamp / SECONDS_PER_400_YEARS;
  const rest = Number(timestamp - cycles * SECONDS_PER_400_YEARS);
  return BigInt(new Date(rest * 1000).getUTCFullYear()) + cycles * 400n;
}

/**
 * `timestamp_to_human()` with the errors Python's
 * `datetime.fromtimestamp()` raises for timestamps out of range: beyond
 * `time_t` or a year glibc's `localtime()` can't hold → OverflowError,
 * otherwise outside years 1-9999 → ValueError.
 */
function checkedTimestampToHuman(timestamp: number | bigint): string {
  const exact = BigInt(timestamp);
  if (exact < TIME_T_MIN || exact > TIME_T_MAX) {
    throw new PyOverflowError('timestamp out of range for platform time_t');
  }
  if (Math.abs(Number(exact)) < MAX_JS_DATE_SECONDS) {
    const year = new Date(Number(exact) * 1000).getFullYear();
    if (year < MIN_YEAR || year > MAX_YEAR) {
      throw new PyValueError(`year must be in 1..9999, not ${year}`);
    }
    return timestampToHuman(Number(exact));
  }
  // Far outside JS Date's range the year is taken in UTC; Python's local
  // year differs only within the UTC offset of New Year.
  const year = utcYear(exact);
  if (year > TM_YEAR_MAX || year < TM_YEAR_MIN) {
    throw new PyOverflowError('timestamp out of range for platform time_t');
  }
  throw new PyValueError(`year must be in 1..9999, not ${year}`);
}

/**
 * Throw for a timestamp whose UTC date can't be checked, then for one more
 * than {@link MAX_REPORT_FUTURE_DAYS} days in the future, as parsedmarc's
 * `_check_not_future(datetime.fromtimestamp(stamp, timezone.utc), what)`
 * does: beyond `time_t` → OverflowError, a year glibc's `gmtime()` can't
 * hold → OSError (both reported as "Unexpected error"), outside years
 * 1-9999 → `InvalidAggregateReport` with `ValueError`'s message (the year is
 * C's `int` `tm_year + 1900`, which wraps).
 */
function checkTimestampNotFuture(
  timestamp: number | bigint,
  what: string,
): void {
  const exact = BigInt(timestamp);
  if (exact < TIME_T_MIN || exact > TIME_T_MAX) {
    throw new PyOverflowError('timestamp out of range for platform time_t');
  }
  const year = utcYear(exact);
  const tmYear = year - 1900n;
  if (tmYear > INT_MAX || tmYear < INT_MIN) {
    throw new PyOSError('[Errno 75] Value too large for defined data type');
  }
  const cYear = BigInt.asIntN(32, year);
  let error: unknown;
  try {
    if (cYear < MIN_YEAR || cYear > MAX_YEAR) {
      throw new PyValueError(`year must be in 1..9999, not ${cYear}`);
    }
    checkNotFuture(PyDateTime.fromTimestamp(Number(exact), true), what);
    return;
  } catch (caught) {
    error = caught;
  }
  throw new InvalidAggregateReport(errorText(error), { cause: error });
}

/**
 * Raise `InvalidAggregateReport` when a report's date range is negative or
 * longer than {@link MAX_REPORT_SPAN_DAYS} (`_check_report_span`), before
 * normalization splits it into one record per day. The message holds no
 * number from the report.
 */
function checkReportSpan(spanSeconds: number | bigint): void {
  if (spanSeconds < 0) {
    throw new InvalidAggregateReport('Report date range is negative');
  }
  if (spanSeconds > MAX_REPORT_SPAN_DAYS * SECONDS_PER_DAY) {
    throw new InvalidAggregateReport(
      `Report date range spans more than ${MAX_REPORT_SPAN_DAYS} days`,
    );
  }
}

/**
 * How many calendar days of `begin`'s timezone [begin, end) touches
 * (`_days_touched`): the buckets `bucketIntervalByDay()` makes before it
 * drops the ones that receive no messages.
 */
function daysTouched(begin: PyDateTime, end: PyDateTime): number {
  return Math.max(
    0,
    Math.ceil(end.secondsSince(begin.startOfDay()) / SECONDS_PER_DAY),
  );
}

/**
 * Whether per-day normalization stays enabled for a report
 * (`_normalize_within_limit`): a report whose records times days exceed
 * `maxNormalizedRecords` keeps its records whole, over its own range, with
 * one warning, decided before any record is parsed. tsdmarc also weighs
 * each record by the output its rows repeat ({@link RECORD_WEIGHT_UNIT}),
 * so a report of a few heavy records falls back the same way.
 */
function normalizeWithinLimit(
  normalize: boolean,
  xmlRecords: unknown,
  beginDt: PyDateTime,
  endDt: PyDateTime,
  reportId: string,
  config: ParserConfig,
  reportSize: number,
): boolean {
  if (!normalize) {
    return false;
  }
  const maxRecords = config.maxNormalizedRecords;
  if (maxRecords <= 0) {
    return true;
  }
  const records = Array.isArray(xmlRecords) ? xmlRecords : [xmlRecords];
  const days = daysTouched(beginDt, endDt);
  const prefix = `Report ${sanitizeForLog(reportId)} is not normalized to daily records: ${records.length} records over ${days} days would make`;
  if (records.length * days > maxRecords) {
    logger.warning(
      `${prefix} ${records.length * days} records, more than ${maxRecords}`,
    );
    return false;
  }
  let weight = 0;
  for (const record of records) {
    weight += Math.max(
      1,
      (estimatedSize(record) + reportSize) / RECORD_WEIGHT_UNIT,
    );
  }
  if (weight * days > maxRecords) {
    logger.warning(
      `${prefix} output the size of ${Math.ceil(weight * days)} records, more than ${maxRecords}`,
    );
    return false;
  }
  return true;
}

function xmlOptions(config: ParserConfig): ParseXmlOptions {
  return {
    maxDepth: config.maxXmlDepth,
    maxNodes: config.maxXmlNodes,
    xmlAttribs: false,
  };
}

async function buildReport(
  xmlText: string,
  xmlNamespace: string | null,
  initialErrors: string[],
  config: ParserConfig,
  keepAlive: (() => unknown) | null,
): Promise<AggregateReport> {
  let errors = initialErrors;
  let xml = xmlText.replace(XML_HEADER, '<?xml version="1.0"?>');
  xml = xml.replace(XML_SCHEMA, '');

  // The statements below follow parse_aggregate_report_xml's order, so the
  // first missing or malformed field raises the same error as in Python.
  const report = getItem(parseXmlToDict(xml, xmlOptions(config)), 'feedback');
  scalarizeReport(report);
  const reportMetadata = getItem(report, 'report_metadata');
  // Text in place of the section's elements is a missing section.
  if (!isDict(reportMetadata)) {
    throw new PyAttributeError('report_metadata holds no elements');
  }
  const schema = pyContains(report, 'version')
    ? getItem(report, 'version')
    : 'draft';

  if (getItem(reportMetadata, 'org_name') === null) {
    const email = getItem(reportMetadata, 'email');
    if (email !== null) {
      reportMetadata.org_name = pySplit(email, '@').at(-1);
    }
  }
  let orgName = getItem(reportMetadata, 'org_name') as string | null;
  if (orgName !== null && !orgName.includes(' ')) {
    const baseDomain = getBaseDomain(orgName);
    if (baseDomain !== null) {
      orgName = baseDomain;
    }
  }
  if (!orgName) {
    logger.debug(`Could not parse org_name from XML.\r\n${pyRepr(report)}`);
    throw new KeyError(
      'Organization name is missing. This field is a requirement for saving the report',
    );
  }
  const orgEmail = getItem(reportMetadata, 'email');
  const orgExtraContactInfo = getOptional(reportMetadata, 'extra_contact_info');
  const rawReportId = getItem(reportMetadata, 'report_id');
  if (typeof rawReportId !== 'string') {
    throw noAttribute(rawReportId, 'replace');
  }
  const reportId = rawReportId
    .replaceAll('<', '')
    .replaceAll('>', '')
    .split('@')[0] as string;

  const dateRange = getItem(reportMetadata, 'date_range');
  const beginTs = pyIntExact(pySplit(getItem(dateRange, 'begin'), '.')[0]);
  const endTs = pyIntExact(pySplit(getItem(dateRange, 'end'), '.')[0]);
  const spanSeconds = intValue(BigInt(endTs) - BigInt(beginTs));
  checkReportSpan(spanSeconds);
  // The end is checked as well as the begin: a normalized report's per-day
  // records each name an index from their own interval start.
  checkTimestampNotFuture(beginTs, 'Report begin date');
  checkTimestampNotFuture(endTs, 'Report end date');
  let normalizeTimespan =
    Number(spanSeconds) > config.normalizeTimespanThresholdHours * 3600;
  const beginDate = checkedTimestampToHuman(beginTs);
  const endDate = checkedTimestampToHuman(endTs);
  const beginDt = humanTimestampToDatetime(beginDate, { toUtc: true });
  const endDt = humanTimestampToDatetime(endDate, { toUtc: true });

  // <error> is a single langAttrString in RFC 9990 but may repeat in
  // RFC 7489 reports. When present it replaces the parse errors so far.
  if (pyContains(reportMetadata, 'error')) {
    const rawErrors = reportMetadata.error;
    const list = Array.isArray(rawErrors) ? rawErrors : [rawErrors];
    errors = list
      .map(error => unwrapText(error))
      .filter(text => pyTruthy(text)) as string[];
  }
  const generator = getOptional(reportMetadata, 'generator') ?? null;

  const newReportMetadata = {
    orgName,
    orgEmail,
    orgExtraContactInfo: orgExtraContactInfo ?? null,
    reportId,
    beginDate,
    endDate,
    timespanRequiresNormalization: normalizeTimespan,
    originalTimespanSeconds: spanSeconds,
    errors,
    generator,
  } as AggregateReportMetadata;

  let policyPublished = getItem(report, 'policy_published');
  if (Array.isArray(policyPublished)) {
    if (policyPublished.length === 0) {
      throw new PyIndexError('list index out of range');
    }
    policyPublished = policyPublished[0];
  }
  const isRfc9990 =
    xmlNamespace === RFC_9990_NAMESPACE ||
    pyContains(reportMetadata, 'generator') ||
    RFC_9990_ONLY_POLICY_FIELDS.some(field =>
      pyContains(policyPublished, field),
    );

  const domain = getItem(policyPublished, 'domain');
  const adkim = optionalPolicyField(policyPublished, 'adkim') ?? 'r';
  const aspf = optionalPolicyField(policyPublished, 'aspf') ?? 'r';
  const p = getItem(policyPublished, 'p');
  const sp = optionalPolicyField(policyPublished, 'sp') ?? p;
  const pct = optionalPolicyField(policyPublished, 'pct');
  const fo = optionalPolicyField(policyPublished, 'fo');
  const np = optionalPolicyField(policyPublished, 'np');
  if (np !== null && !['none', 'quarantine', 'reject'].includes(np as string)) {
    logger.warning(`Invalid np value: ${sanitizeForLog(str(np))}`);
  }
  const testing = optionalPolicyField(policyPublished, 'testing');
  if (testing !== null && !['n', 'y'].includes(testing as string)) {
    logger.warning(`Invalid testing value: ${sanitizeForLog(str(testing))}`);
  }
  const discoveryMethod = optionalPolicyField(
    policyPublished,
    'discovery_method',
  );
  if (
    discoveryMethod !== null &&
    !['psl', 'treewalk'].includes(discoveryMethod as string)
  ) {
    logger.warning(
      `Invalid discovery_method value: ${sanitizeForLog(str(discoveryMethod))}`,
    );
  }
  const newPolicyPublished = {
    domain,
    adkim,
    aspf,
    p,
    sp,
    pct,
    fo,
    np,
    testing,
    discoveryMethod,
  } as AggregatePolicyPublished;

  const reportRecords = getItem(report, 'record');
  const dnsBudget = new ReverseDnsBudget(config);
  normalizeTimespan = normalizeWithinLimit(
    normalizeTimespan,
    reportRecords,
    beginDt,
    endDt,
    reportId,
    config,
    // Every row of the report repeats these.
    estimatedSize([
      schema,
      xmlNamespace,
      newReportMetadata,
      newPolicyPublished,
    ]),
  );
  newReportMetadata.timespanRequiresNormalization = normalizeTimespan;

  const interval = new IntervalDays(beginDt, endDt);
  const records: AggregateRecord[] = [];
  if (Array.isArray(reportRecords)) {
    for (let index = 0; index < reportRecords.length; index += 1) {
      if (keepAlive !== null && index > 0 && index % 20 === 0) {
        logger.debug('Sending keepalive cmd');
        await keepAlive();
        logger.debug(`Processed ${index}/${reportRecords.length}`);
      }
      try {
        const parsed = await parseReportRecord(
          reportRecords[index],
          config,
          isRfc9990,
          dnsBudget,
        );
        appendParsedRecord(
          parsed,
          records,
          beginDt,
          endDt,
          normalizeTimespan,
          interval,
        );
      } catch (error) {
        // Not this record's fault: every other one would fail too, leaving
        // an empty report that looks parsed.
        if (error instanceof EnrichmentError) {
          throw error;
        }
        logger.warning(
          `Could not parse record: ${sanitizeForLog(errorText(error))}`,
        );
      }
    }
  } else {
    const parsed = await parseReportRecord(
      reportRecords,
      config,
      isRfc9990,
      dnsBudget,
    );
    appendParsedRecord(
      parsed,
      records,
      beginDt,
      endDt,
      normalizeTimespan,
      interval,
    );
  }

  return {
    xmlSchema: schema,
    xmlNamespace,
    reportMetadata: newReportMetadata,
    policyPublished: newPolicyPublished,
    records,
  } as AggregateReport;
}

/**
 * Run `parse` with a keepalive hook whose failures reach the caller as
 * thrown. They say nothing about the report, but the error handling around
 * a parse makes a report error of whatever it catches (as in parsedmarc,
 * where a dropped connection invalidates the report), so `parse`'s outcome
 * is overridden by the failure. Nests: an outer call sees it too.
 */
export async function withKeepAlive<T>(
  keepAlive: (() => unknown) | null,
  parse: (keepAlive: (() => unknown) | null) => Promise<T>,
): Promise<T> {
  if (keepAlive === null) {
    return parse(null);
  }
  const interrupted: { by: { error: unknown } | null } = { by: null };
  const tracked = async (): Promise<void> => {
    try {
      await keepAlive();
    } catch (error) {
      interrupted.by = { error };
      throw error;
    }
  };
  let result: T;
  try {
    result = await parse(tracked);
  } catch (error) {
    throw interrupted.by === null ? error : interrupted.by.error;
  }
  if (interrupted.by !== null) {
    throw interrupted.by.error;
  }
  return result;
}

/**
 * Parse a DMARC aggregate report's XML. Malformed XML is recovered the way
 * parsedmarc does (with the parse error kept in `reportMetadata.errors`).
 * An error thrown by `keepAlive` is rethrown as is.
 */
export async function parseAggregateReportXml(
  xml: string | Uint8Array,
  options: ParseAggregateReportOptions = {},
): Promise<AggregateReport> {
  const config = configFrom(options);
  return withKeepAlive(options.keepAlive ?? null, async keepAlive =>
    parseAggregateXml(xml, config, keepAlive),
  );
}

/**
 * Reject, before any parser reads it, a report whose text alone would make
 * parsing it too costly (`_check_xml_text`): more than
 * {@link MAX_DECOMPRESSED_REPORT_SIZE} bytes of UTF-8, more `=` than
 * `maxXmlNodes` (every attribute needs one), or a tag longer than
 * `maxXmlTagLength`.
 */
function checkXmlText(xml: string, config: ParserConfig): void {
  if (exceedsSizeCap(xml)) {
    throw new InvalidAggregateReport(`Invalid XML: ${sizeCapText(xml)}`);
  }
  // The = count is one pass, so it runs before the slower tag scan.
  checkAttributeCount(xml, config.maxXmlNodes);
  checkTagLengths(xml, config.maxXmlTagLength);
}

/**
 * Raise when `xml` holds more `=` characters than `maxNodes`
 * (`_check_attribute_count`): every attribute needs one, and Expat builds a
 * tag's attribute list before the node counter sees it. `0`: no limit.
 */
export function checkAttributeCount(
  xml: string,
  maxNodes: number = MAX_XML_NODES,
): void {
  if (maxNodes <= 0 || xml.length <= maxNodes) {
    return;
  }
  let count = 0;
  for (
    let index = xml.indexOf('=');
    index !== -1;
    index = xml.indexOf('=', index + 1)
  ) {
    count += 1;
    if (count > maxNodes) {
      throw new InvalidAggregateReport(
        `Invalid XML: more than ${withThousands(maxNodes)} \`=\` characters, so more attributes than the node limit allows`,
      );
    }
  }
}

/** Code points per chunk of parsedmarc's tag scan (`_TAG_SCAN_CHUNK`). */
const TAG_SCAN_CHUNK = 1 << 16;

/**
 * Raise when any text between a `<` and the next `>` is longer than
 * `maxTagLength` code points (`_check_tag_lengths`), the text after the last
 * `>` included. parsedmarc splits the text on `>` 65,536 code points at a
 * time and checks each finished piece from its last `<`, and the unfinished
 * one at the end of every chunk; this follows the same steps in one pass,
 * so its outcome depends on the chunk boundaries the same way.
 */
export function checkTagLengths(
  xml: string,
  maxTagLength: number = MAX_XML_TAG_LENGTH,
): void {
  if (maxTagLength <= 0 || xml.length <= maxTagLength) {
    return;
  }
  const tooLong = (): InvalidAggregateReport =>
    new InvalidAggregateReport(
      `Invalid XML: a tag is longer than ${withThousands(maxTagLength)} characters`,
    );
  // Code points from the last "<" of the current piece, -1 without one.
  let tagLength = -1;
  let inChunk = 0;
  for (let index = 0; index < xml.length; index += 1) {
    const code = xml.charCodeAt(index);
    if (code >= 0xd8_00 && code <= 0xdb_ff) {
      const next = xml.charCodeAt(index + 1);
      if (next >= 0xdc_00 && next <= 0xdf_ff) {
        index += 1;
      }
    }
    if (code === 0x3e) {
      if (tagLength > maxTagLength) {
        throw tooLong();
      }
      tagLength = -1;
    } else if (code === 0x3c) {
      tagLength = 1;
    } else if (tagLength >= 0) {
      tagLength += 1;
    }
    inChunk += 1;
    if (inChunk === TAG_SCAN_CHUNK) {
      inChunk = 0;
      if (tagLength > maxTagLength) {
        throw tooLong();
      }
    }
  }
  if (tagLength > maxTagLength) {
    throw tooLong();
  }
}

/**
 * The report as text after {@link checkXmlText} (`_report_text`); bytes
 * over the size cap are rejected before they are decoded (errors ignored).
 */
function reportText(xml: string | Uint8Array, config: ParserConfig): string {
  let text: string;
  if (typeof xml === 'string') {
    text = xml;
  } else {
    if (exceedsSizeCap(xml)) {
      throw new InvalidAggregateReport(`Invalid XML: ${sizeCapText(xml)}`);
    }
    text = decodeUtf8(xml, 'ignore');
  }
  checkXmlText(text, config);
  return text;
}

/**
 * `xml` repaired by the lxml recovery emulation, for a document Expat
 * rejected (`_recover_xml`): `""` when nothing is recoverable, `"<a/>"` when
 * the recovery fails. Throws `InvalidAggregateReport` for a document over the
 * node limit or holding a DOCTYPE.
 */
function recoverText(xml: string, config: ParserConfig): string {
  let recovered: RecoveredXml;
  try {
    recovered = recoverXml(xml, { maxNodes: config.maxXmlNodes });
  } catch (error) {
    if (error instanceof XmlLimitError) {
      throw new InvalidAggregateReport(`Invalid XML: ${error.message}`, {
        cause: error,
      });
    }
    // parsedmarc: `except Exception: return "<a/>"`.
    return '<a/>';
  }
  if (recovered.hasDoctype) {
    // The first parse can fail before Expat reaches a DOCTYPE (e.g. on a
    // malformed XML declaration), so the recovered tree gets the same check.
    throw new InvalidAggregateReport(DOCTYPE_ERROR);
  }
  return recovered.xml;
}

async function parseAggregateXml(
  xml: string | Uint8Array,
  config: ParserConfig,
  keepAlive: (() => unknown) | null,
): Promise<AggregateReport> {
  let text = reportText(xml, config);

  // Detect the namespace before any rewriting strips it.
  const xmlNamespace = XML_NAMESPACE.exec(text)?.[1] ?? null;

  const errors: string[] = [];
  try {
    getItem(parseXmlToDict(text, xmlOptions(config)), 'feedback');
  } catch (error) {
    if (error instanceof XmlDoctypeFound) {
      throw new InvalidAggregateReport(DOCTYPE_ERROR, { cause: error });
    }
    if (error instanceof XmlLimitError) {
      // Rejected outright: the recovery would be a second pass over the
      // same oversized document.
      throw new InvalidAggregateReport(`Invalid XML: ${error.message}`, {
        cause: error,
      });
    }
    errors.push(`Invalid XML: ${errorText(error)}`);
  }
  if (errors.length > 0) {
    text = recoverText(text, config);
  }

  try {
    return await buildReport(text, xmlNamespace, errors, config, keepAlive);
  } catch (error) {
    if (error instanceof InvalidAggregateReport) {
      throw error;
    }
    if (error instanceof ExpatError || error instanceof XmlLimitError) {
      throw new InvalidAggregateReport(`Invalid XML: ${errorText(error)}`, {
        cause: error,
      });
    }
    if (error instanceof KeyError) {
      throw new InvalidAggregateReport(`Missing field: ${error.message}`, {
        cause: error,
      });
    }
    if (error instanceof PyAttributeError) {
      throw new InvalidAggregateReport('Report missing required section', {
        cause: error,
      });
    }
    throw new InvalidAggregateReport(
      `Unexpected error: ${errorText(error)}${excOrigin(error)}`,
      { cause: error },
    );
  }
}

export interface ParseAggregateReportFileOptions
  extends ParserConfigInput, ExtractOptions {
  keepAlive?: (() => unknown) | null;
}

/**
 * Parse an aggregate report from bytes (zip, gzip or XML) or base64 text
 * (`parse_aggregate_report_file`). Like Python, a string goes to
 * `extractReport()` as base64, or as the XML itself when it is not valid
 * base64; it is never opened as a path (see
 * {@link parseAggregateReportFromFilePath}).
 */
export async function parseAggregateReportFile(
  input: string | Uint8Array,
  options: ParseAggregateReportFileOptions = {},
): Promise<AggregateReport> {
  return parseExtracted(
    async extractOptions => extractReport(input, extractOptions),
    options,
  );
}

/**
 * Parse an aggregate report file from disk (`extract_report_from_file_path`
 * followed by `parse_aggregate_report_xml`). parsedmarc's
 * `parse_aggregate_report_file()` documents a path argument but treats a
 * string as report content; this is the path form.
 */
export async function parseAggregateReportFromFilePath(
  filePath: string,
  options: ParseAggregateReportFileOptions = {},
): Promise<AggregateReport> {
  return parseExtracted(
    extractOptions => extractReportFromFilePath(filePath, extractOptions),
    options,
  );
}

async function parseExtracted(
  extract: (options: ExtractOptions) => Promise<string>,
  options: ParseAggregateReportFileOptions,
): Promise<AggregateReport> {
  const { keepAlive, maxDecompressedSize, ...configOptions } = options;
  const config = resolveParserConfig(configOptions);
  let xml: string;
  try {
    xml = await extract({ maxDecompressedSize });
  } catch (error) {
    throw new InvalidAggregateReport(errorText(error) + excOrigin(error), {
      cause: error,
    });
  }
  return parseAggregateReportXml(xml, { config, keepAlive: keepAlive ?? null });
}

/** Fields of `parsedAggregateReportsToCsv()`, in column order. */
export const AGGREGATE_CSV_FIELDS: readonly string[] = [
  'xml_schema',
  'org_name',
  'org_email',
  'org_extra_contact_info',
  'report_id',
  'begin_date',
  'end_date',
  'normalized_timespan',
  'errors',
  'domain',
  'adkim',
  'aspf',
  'p',
  'sp',
  'np',
  'pct',
  'fo',
  'testing',
  'discovery_method',
  'source_ip_address',
  'source_country',
  'source_reverse_dns',
  'source_base_domain',
  'source_name',
  'source_type',
  'source_asn',
  'source_as_name',
  'source_as_domain',
  'count',
  'spf_aligned',
  'dkim_aligned',
  'dmarc_aligned',
  'disposition',
  'policy_override_reasons',
  'policy_override_comments',
  'envelope_from',
  'header_from',
  'envelope_to',
  'dkim_domains',
  'dkim_selectors',
  'dkim_results',
  'spf_domains',
  'spf_scopes',
  'spf_results',
];

const lowerStr = (value: unknown): string => str(value).toLowerCase();
/**
 * A reason field for a CSV row: `r.get(field) or "none"`. Parsed reasons
 * hold strings or null; a hand-built report's other shapes are printed
 * instead of raising.
 */
function reasonText(reason: unknown, field: string): string {
  const value = unwrapText(getOptional(reason, field));
  if (!pyTruthy(value)) {
    return 'none';
  }
  return Array.isArray(value) ? pyRepr(value) : str(value);
}

/** Keep only values Python's CSV rows keep (str, int, bool); others become "". */
function csvValue(value: unknown): unknown {
  if (
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint' ||
    (typeof value === 'number' && Number.isInteger(value))
  ) {
    return value;
  }
  return '';
}

/**
 * Flatten aggregate reports into CSV rows (snake_case keys), one per
 * record (`parsed_aggregate_reports_to_csv_rows`).
 */
export function parsedAggregateReportsToCsvRows(
  reports: AggregateReport | AggregateReport[],
): CsvRow[] {
  const reportList = Array.isArray(reports) ? reports : [reports];
  const rows: CsvRow[] = [];
  for (const report of reportList) {
    const metadata = report.reportMetadata;
    const policy = report.policyPublished;
    const reportFields: CsvRow = {
      xml_schema: report.xmlSchema,
      org_name: metadata.orgName,
      org_email: metadata.orgEmail,
      org_extra_contact_info: metadata.orgExtraContactInfo,
      report_id: metadata.reportId,
      begin_date: metadata.beginDate,
      end_date: metadata.endDate,
      normalized_timespan: metadata.timespanRequiresNormalization,
      errors: pyStrJoin('|', metadata.errors),
      domain: policy.domain,
      adkim: policy.adkim,
      aspf: policy.aspf,
      p: policy.p,
      sp: policy.sp,
      np: policy.np ?? null,
      pct: policy.pct,
      fo: policy.fo,
      testing: policy.testing ?? null,
      discovery_method: policy.discoveryMethod ?? null,
    };
    for (const record of report.records) {
      const reasons = record.policyEvaluated.policyOverrideReasons;
      rows.push({
        ...reportFields,
        begin_date: record.intervalBegin,
        end_date: record.intervalEnd,
        source_ip_address: record.source.ipAddress,
        source_country: record.source.country,
        source_reverse_dns: record.source.reverseDns,
        source_base_domain: record.source.baseDomain,
        source_name: record.source.name,
        source_type: record.source.type,
        source_asn: record.source.asn,
        source_as_name: record.source.asName,
        source_as_domain: record.source.asDomain,
        count: record.count,
        spf_aligned: record.alignment.spf,
        dkim_aligned: record.alignment.dkim,
        dmarc_aligned: record.alignment.dmarc,
        disposition: record.policyEvaluated.disposition,
        policy_override_reasons: reasons
          .map(r => reasonText(r, 'type'))
          .join(','),
        policy_override_comments: reasons
          .map(r => reasonText(r, 'comment'))
          .join('|'),
        envelope_from: record.identifiers.envelopeFrom,
        header_from: record.identifiers.headerFrom,
        envelope_to: record.identifiers.envelopeTo,
        dkim_domains: record.authResults.dkim
          .map(r => lowerStr(r.domain))
          .join(','),
        dkim_selectors: record.authResults.dkim
          .filter(r => 'selector' in r)
          .map(r => lowerStr(r.selector))
          .join(','),
        dkim_results: record.authResults.dkim
          .map(r => lowerStr(r.result))
          .join(','),
        spf_domains: record.authResults.spf
          .map(r => lowerStr(r.domain))
          .join(','),
        spf_scopes: record.authResults.spf
          .map(r => lowerStr(r.scope))
          .join(','),
        spf_results: record.authResults.spf
          .map(r => lowerStr(r.result))
          .join(','),
      });
    }
  }
  return rows.map(row =>
    Object.fromEntries(
      Object.entries(row).map(([key, value]) => [key, csvValue(value)]),
    ),
  );
}

/** Aggregate reports as flat CSV, with headers. */
export function parsedAggregateReportsToCsv(
  reports: AggregateReport | AggregateReport[],
  options: CsvOptions = {},
): string {
  const rows = parsedAggregateReportsToCsvRows(reports).map(row =>
    Object.fromEntries(
      Object.entries(row).map(([key, value]) => [key, csvSafe(value)]),
    ),
  );
  return rowsToCsv(AGGREGATE_CSV_FIELDS, rows, options);
}
