// The document classes of parsedmarc/elastic.py and parsedmarc/opensearch.py
// (identical in both), as field schemas.
//
// Field names and types match the DSL declarations one for one, including
// their quirk: several values parsedmarc saves (`org_name` on SMTP TLS
// documents, `policy_string`, `source_base_domain`, ...) are not declared at
// all. They are stored as given, so they are absent here.

import {
  type DocumentSchema,
  type Field,
  type IndexMapping,
  schemaMapping,
} from './dsl';

const TEXT: Field = { type: 'text' };
const KEYWORD: Field = { type: 'keyword' };
const INTEGER: Field = { type: 'integer' };
const LONG: Field = { type: 'long' };
const BOOLEAN: Field = { type: 'boolean' };
const DATE: Field = { type: 'date' };
const IP: Field = { type: 'ip' };

/** `Text(multi=True, fields={"keyword": Keyword(ignore_above=256)})`. */
const COMBINED_TEXT: Field = {
  type: 'text',
  fields: { keyword: { type: 'keyword', ignore_above: 256 } },
};

const POLICY_OVERRIDE_DOC: DocumentSchema = { type: TEXT, comment: TEXT };

const PUBLISHED_POLICY_DOC: DocumentSchema = {
  domain: TEXT,
  adkim: TEXT,
  aspf: TEXT,
  p: TEXT,
  sp: TEXT,
  pct: INTEGER,
  fo: TEXT,
  np: KEYWORD,
  testing: KEYWORD,
  discovery_method: KEYWORD,
};

const DKIM_RESULT_DOC: DocumentSchema = {
  domain: TEXT,
  selector: TEXT,
  result: TEXT,
  human_result: TEXT,
};

const SPF_RESULT_DOC: DocumentSchema = {
  domain: TEXT,
  scope: TEXT,
  result: TEXT,
  human_result: TEXT,
};

/** `_AggregateReportDoc` (index `dmarc_aggregate`). */
export const AGGREGATE_REPORT_DOC: DocumentSchema = {
  xml_schema: TEXT,
  xml_namespace: KEYWORD,
  org_name: TEXT,
  org_email: TEXT,
  org_extra_contact_info: TEXT,
  report_id: TEXT,
  date_range: DATE,
  date_begin: DATE,
  date_end: DATE,
  normalized_timespan: BOOLEAN,
  original_timespan_seconds: LONG,
  errors: TEXT,
  published_policy: { type: 'object', properties: PUBLISHED_POLICY_DOC },
  source_ip_address: IP,
  source_country: TEXT,
  source_reverse_dns: TEXT,
  source_base_domain: TEXT,
  source_type: TEXT,
  source_name: TEXT,
  source_asn: INTEGER,
  source_as_name: TEXT,
  source_as_domain: TEXT,
  message_count: LONG,
  disposition: TEXT,
  dkim_aligned: BOOLEAN,
  spf_aligned: BOOLEAN,
  passed_dmarc: BOOLEAN,
  policy_overrides: { type: 'nested', properties: POLICY_OVERRIDE_DOC },
  header_from: TEXT,
  envelope_from: TEXT,
  envelope_to: TEXT,
  // Nested only in the DSL's in-memory shape: create_indexes() never
  // installs this mapping, so the cluster maps these as plain `object`
  // (parsedmarc issue #169).
  dkim_results: { type: 'nested', properties: DKIM_RESULT_DOC },
  spf_results: { type: 'nested', properties: SPF_RESULT_DOC },
  dkim_results_combined: COMBINED_TEXT,
  spf_results_combined: COMBINED_TEXT,
  np: KEYWORD,
  testing: KEYWORD,
  discovery_method: KEYWORD,
  generator: TEXT,
};

const EMAIL_ADDRESS_DOC: DocumentSchema = { display_name: TEXT, address: TEXT };

/** `_EmailAttachmentDoc`. */
export const EMAIL_ATTACHMENT_DOC: DocumentSchema = {
  filename: TEXT,
  content_type: TEXT,
  sha256: TEXT,
};

/** `_FailureSampleDoc`. */
export const FAILURE_SAMPLE_DOC: DocumentSchema = {
  raw: TEXT,
  // A dynamic Object() in the DSL; the save functions map it with
  // INDEX_MAPPINGS.failure.
  headers: { type: 'object' },
  headers_only: BOOLEAN,
  to: { type: 'nested', properties: EMAIL_ADDRESS_DOC },
  subject: TEXT,
  filename_safe_subject: TEXT,
  _from: { type: 'object', properties: EMAIL_ADDRESS_DOC },
  date: DATE,
  reply_to: { type: 'nested', properties: EMAIL_ADDRESS_DOC },
  cc: { type: 'nested', properties: EMAIL_ADDRESS_DOC },
  bcc: { type: 'nested', properties: EMAIL_ADDRESS_DOC },
  body: TEXT,
  attachments: { type: 'nested', properties: EMAIL_ATTACHMENT_DOC },
};

/** `_FailureReportDoc` (index `dmarc_failure`). */
export const FAILURE_REPORT_DOC: DocumentSchema = {
  feedback_type: TEXT,
  user_agent: TEXT,
  version: TEXT,
  original_mail_from: TEXT,
  arrival_date: DATE,
  domain: TEXT,
  original_envelope_id: TEXT,
  authentication_results: TEXT,
  delivery_results: TEXT,
  source_ip_address: IP,
  source_country: TEXT,
  source_reverse_dns: TEXT,
  source_asn: INTEGER,
  source_as_name: TEXT,
  source_as_domain: TEXT,
  source_authentication_mechanisms: TEXT,
  source_auth_failures: TEXT,
  dkim_domain: TEXT,
  original_rcpt_to: TEXT,
  sample: { type: 'object', properties: FAILURE_SAMPLE_DOC },
};

const SMTP_TLS_FAILURE_DETAILS_DOC: DocumentSchema = {
  result_type: TEXT,
  sending_mta_ip: IP,
  receiving_mx_helo: TEXT,
  receiving_mx_hostname: TEXT,
  receiving_ip: IP,
  failed_session_count: INTEGER,
  additional_information_uri: TEXT,
  failure_reason_code: TEXT,
};

const SMTP_TLS_POLICY_DOC: DocumentSchema = {
  policy_domain: TEXT,
  policy_type: TEXT,
  policy_strings: TEXT,
  mx_host_patterns: TEXT,
  successful_session_count: INTEGER,
  failed_session_count: INTEGER,
  failure_details: { type: 'nested', properties: SMTP_TLS_FAILURE_DETAILS_DOC },
};

/** `_SMTPTLSReportDoc` (index `smtp_tls`). */
export const SMTP_TLS_REPORT_DOC: DocumentSchema = {
  organization_name: TEXT,
  date_range: DATE,
  date_begin: DATE,
  date_end: DATE,
  contact_info: TEXT,
  report_id: TEXT,
  policies: { type: 'nested', properties: SMTP_TLS_POLICY_DOC },
  policies_combined: COMBINED_TEXT,
  failure_details_combined: COMBINED_TEXT,
};

export interface DocumentMappings {
  readonly aggregate: { properties: Record<string, unknown> };
  readonly failure: { properties: Record<string, unknown> };
  readonly smtpTls: { properties: Record<string, unknown> };
}

/**
 * The mappings parsedmarc's document classes declare. `createIndexes()`
 * does not install them (neither does parsedmarc): the shipped dashboards
 * rely on dynamic mapping. They are exported for reference and for users
 * who manage index templates themselves.
 */
export const DOCUMENT_MAPPINGS: DocumentMappings = {
  aggregate: schemaMapping(AGGREGATE_REPORT_DOC),
  failure: schemaMapping(FAILURE_REPORT_DOC),
  smtpTls: schemaMapping(SMTP_TLS_REPORT_DOC),
};

/** `_DATE_FIELD`. */
function dateField(): { type: 'date' } {
  return { type: 'date' };
}

/**
 * `_FAILURE_SAMPLE_INDEXED_HEADERS`: the failure sample headers indexed for
 * search, every header the shipped dashboards (`dashboards/`) reference, plus
 * `cc`. Header names are stored lower-cased (with `.` as `_`). The other
 * headers stay in `_source` but are not indexed (`dynamic: false`).
 */
export const INDEXED_SAMPLE_HEADERS: readonly string[] = [
  'authentication-results',
  'auto-submitted',
  'cc',
  'content-transfer-encoding',
  'content-type',
  'date',
  'from',
  'in-reply-to',
  'message-id',
  'mime-version',
  'received',
  'references',
  'reply-to',
  'return-path',
  'subject',
  'thread-index',
  'thread-topic',
  'to',
  'x-auto-response-suppress',
  'x-exclaimer-md-config',
  'x-linkedin-fe',
  'x-mailer',
  'x-ms-exchange-generated-message-source',
  'x-ms-exchange-inbox-rules-loop',
  'x-ms-exchange-parent-message-id',
  'x-ms-exchange-transport-fromentityheader',
  'x-ms-has-attach',
  'x-ms-tnef-correlator',
  'x-onpremexternalip',
];

/**
 * `_DYNAMIC_STRING_FIELD`: the type dynamic mapping gives a JSON string, so a
 * header declared here has the same type as in indexes created before.
 */
function dynamicStringField(): Record<string, unknown> {
  return {
    type: 'text',
    fields: { keyword: { type: 'keyword', ignore_above: 256 } },
  };
}

/**
 * The mappings the save functions create indexes and data stream templates
 * with (parsedmarc's `_AGGREGATE_MAPPINGS`, `_FAILURE_MAPPINGS` and
 * `_SMTP_TLS_MAPPINGS`). Without them the cluster infers every field's type
 * from the first document that holds it, with date detection on, so a crafted
 * report could make a string field a date (`report_id` `2026-11-09`) or use up
 * `index.mapping.total_fields.limit` with invented sample header names, and
 * every later report into that index would be rejected. Date detection is
 * off; the fields that hold dates are declared as dates instead. Everything
 * else stays dynamic and object-mapped, which the shipped dashboards need
 * (see `createIndexes()`).
 */
export const INDEX_MAPPINGS: {
  readonly aggregate: IndexMapping;
  readonly failure: IndexMapping;
  readonly smtpTls: IndexMapping;
} = {
  aggregate: {
    date_detection: false,
    properties: {
      '@timestamp': dateField(),
      date_range: dateField(),
      date_begin: dateField(),
      date_end: dateField(),
    },
  },
  failure: {
    date_detection: false,
    properties: {
      '@timestamp': dateField(),
      arrival_date: dateField(),
      sample: {
        properties: {
          date: dateField(),
          headers: {
            type: 'object',
            dynamic: false,
            properties: Object.fromEntries(
              INDEXED_SAMPLE_HEADERS.map(name => [name, dynamicStringField()]),
            ),
          },
        },
      },
    },
  },
  smtpTls: {
    date_detection: false,
    properties: {
      '@timestamp': dateField(),
      date_range: dateField(),
      date_begin: dateField(),
      date_end: dateField(),
    },
  },
};
