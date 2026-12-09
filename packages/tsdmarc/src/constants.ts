// Port of parsedmarc/constants.py.

// Read from package.json so that changesets' version bump is the only place
// the version changes. The build inlines it; the import attribute is what
// Node needs when parallel workers run this source file directly in tests.
import packageJson from '../package.json' with { type: 'json' };

/** Version of tsdmarc itself. */
export const VERSION: string = packageJson.version;

/** parsedmarc version this port matches feature-for-feature. */
export const PARSEDMARC_COMPAT_VERSION: string = '11.3.0';

export const USER_AGENT: string = `tsdmarc/${VERSION}`;

/** DNS query timeout, in seconds. */
export const DEFAULT_DNS_TIMEOUT: number = 2.0;
export const DEFAULT_DNS_MAX_RETRIES: number = 0;

/**
 * Recommended mix of public resolvers for cross-provider DNS failover. Not
 * applied automatically: callers opt in by passing
 * `nameservers: RECOMMENDED_DNS_NAMESERVERS`. Mixing providers means a single
 * operator's anycast outage falls through to a different provider.
 */
export const RECOMMENDED_DNS_NAMESERVERS: readonly string[] = [
  '1.1.1.1',
  '8.8.8.8',
];

// Limits added in parsedmarc 11.2.2 and 11.3.0 (parsedmarc/constants.py).

/** Deepest element nesting accepted in an aggregate report. */
export const MAX_XML_DEPTH: number = 100;
/** Most elements and attributes accepted in an aggregate report. */
export const MAX_XML_NODES: number = 1_000_000;
/**
 * Longest text between a `<` and the next `>` in an aggregate report: expat
 * and libxml2 build a start tag's whole attribute list before reporting it.
 */
export const MAX_XML_TAG_LENGTH: number = 65_536;

/** A report whose `<date_range>` is longer than this many days is rejected. */
export const MAX_REPORT_SPAN_DAYS: number = 366;
/**
 * A report dated more than this many days ahead of the current time is
 * rejected: its date names a dated Elasticsearch/OpenSearch index.
 */
export const MAX_REPORT_FUTURE_DAYS: number = 2;
/**
 * Most distinct dated indexes one report may create in Elasticsearch or
 * OpenSearch; further records go to the report's first index.
 */
export const MAX_INDEXES_PER_REPORT: number = 31;
/**
 * Most records per-day normalization may produce from one report (records
 * times days). A larger report keeps its records whole, over its own range.
 */
export const MAX_NORMALIZED_RECORDS: number = 250_000;

/**
 * Most seconds one aggregate report may spend in reverse DNS lookups that
 * return no PTR or are slow ({@link SLOW_REVERSE_DNS_SECONDS}).
 */
export const MAX_FAILED_REVERSE_DNS_SECONDS_PER_REPORT: number = 120.0;
/** A reverse DNS lookup at least this slow counts as failed-or-slow. */
export const SLOW_REVERSE_DNS_SECONDS: number = 1.0;
/** Most seconds one aggregate report may spend in all reverse DNS lookups. */
export const MAX_REVERSE_DNS_SECONDS_PER_REPORT: number = 600.0;

/**
 * Largest message or session count a report may give: PostgreSQL's signed
 * 32-bit `INTEGER` count columns.
 */
export const MAX_MESSAGE_COUNT: number = 2 ** 31 - 1;
