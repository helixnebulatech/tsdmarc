# Gap review: parsing core (upstream lines are origin/master; "Dn" = Differences item n)

Read-only review made before the port; verify every claim against the code.

## A. Aggregate XML

- A1 Attributes dropped (`xml_attribs=False`, `__init__`:1545, 1888): an element with attributes becomes its text or None; attributes still count as nodes. tsdmarc `xml/xmltodict.ts`:168-178 always builds `@attr`; aggregate.ts:807-817 unwraps `<email>`. Needs an `xmlAttribs:false` option that still counts attributes.
- A2 Scalarized string fields (`_scalar`/`_scalarize_report`, 698-760, 912; record-level 921, 942, 985, 1009, 1031, 1054): every schema string field becomes str or None (version, report_metadata strings, all policy_published fields incl. each entry of a repeated one, source_ip, count, disposition/dkim/spf, dkim/spf domain/selector/scope/result/human_result, identifiers, reason type/comment). dict → its `#text` (mixed content keeps text), list/other → None. `report_metadata` not a dict → `AttributeError("report_metadata holds no elements")` (same outcome "Report missing required section"). tsdmarc keeps dicts as markRaw (aggregate.ts:529-558, 707-715, 933-944). Makes D75 (str() of objects) and D38 obsolete for aggregates; `warnOverrideType` (aggregate.ts:485) conflicts (upstream: list `type` → None, record kept, no warning).
- A3 Identifiers/reasons projected (#948, 975-1013): identifiers only header_from/envelope_from/envelope_to; each reason exactly {type, comment} in that order, both present. tsdmarc `identifiersObject()` aggregate.ts:574 keeps unknown keys; reasons raw (628-639). D54 conflicts (repeated comment now None → CSV `none`).
- A4 Count check before enrichment (924-936): order `_strip_zone_id` → `int(_scalar(count) or "")` → range check → IP lookup. Message `count {count} is outside 0..2147483647` (full int → bigint), logged as "Could not parse record: …". tsdmarc enriches first, no range check (aggregate.ts:607-608).
- A5 Zone ID stripped (`_strip_zone_id` 763; already ported in base as `utils/zone-id.ts` `stripZoneId()`): warning `Removed the IPv6 zone ID from source_ip: <sanitized>`; record kept. tsdmarc numeric-host rejects `%`.
- A6 Reverse DNS budget → see review-enrichment section in this file (area E).
- A7 Pre-parse text checks (`_report_text`/`_check_xml_text`, 1584-1691, 1870; before namespace detection and DOCTYPE check), messages in order: bytes > 32 MiB `Invalid XML: the report is larger than 32 MiB`; str measured as UTF-8 surrogatepass `… than 32 MiB of UTF-8`; `Invalid XML: more than 1,000,000 \`=\` characters, so more attributes than the node limit allows`; `Invalid XML: a tag is longer than 65,536 characters`(from`<`to next`>`, chunked, unterminated tail included, code points). Missing in tsdmarc (aggregate.ts:1078).
- A8 Depth/node limits (`_LimitedExpatParser` 277-353): depth 100, nodes 1,000,000, depth checked before nodes; `Invalid XML: elements nested more than 100 levels deep`, `Invalid XML: more than 1,000,000 elements and attributes`. tsdmarc: 100,000/5,000,000, other messages, nodes before depth (xmltodict.ts:131-171).
- A9 Recovery node-bounded (`_LxmlNodeCounter`, `_recover_xml` 356-407, 1550-1581): counting pass (elements, attributes, namespace declarations) before building the tree; over → `Invalid XML: more than 1,000,000 …`. tsdmarc `xml/recover.ts`:1912 unbounded.
- A10 Span (`_check_report_span` 1694, 1957; right after span computed): `Report date range is negative`, `Report date range spans more than 366 days`.
- A11 Future dates (1707, 1960-1967): begin and end checked with `datetime.fromtimestamp(ts, timezone.utc)` BEFORE `timestamp_to_human`: `Report begin date <iso> is more than 2 days in the future` (or end). Silent: out-of-range ValueError now re-raised as plain `InvalidAggregateReport("year must be in 1..9999, not 33658")` (no "Unexpected error:" prefix, year computed in UTC); above ~1e17 s glibc gmtime `OSError [Errno 75] Value too large for defined data type` → "Unexpected error: …"; beyond int64 `Unexpected error: timestamp out of range for platform time_t`. D32 rewording.
- A12 Normalization limit (`_normalize_within_limit`/`_days_touched` 1720-1753, 2074-2077): if (#`<record>` elements) × (UTC days touched) > 250,000 → not normalized (`timespan_requires_normalization` False, records whole); warning before any record is parsed: `Report <sanitized id> is not normalized to daily records: N records over D days would make M records, more than 250000`. tsdmarc rejects via weighted `NormalizedRecordBudget` (aggregate.ts:378-462, 945-958, 990-994). Decision: see BRIEF.
- A13 Already equivalent: `except InvalidAggregateReport: raise` (aggregate.ts:1115), limit error without recovery, DOCTYPE checks.
- A14 `MAX_DECOMPRESSED_REPORT_SIZE` 100 → 32 MiB (167, 2243-2249); uncompressed file objects read to cap+1: `Report exceeds the {limit} byte limit`. tsdmarc extract.ts:27 100 MiB, stream message `Report input exceeds …` (225).

## B. SMTP TLS (1114-1411)

- B1 Messages use the type name: `{field} must be a string, not int` (tsdmarc `<class 'int'>`); `{field} must be a list of strings` is one message for the list (tsdmarc per item).
- B2 Lone surrogate: `{field} is not valid UTF-8 text` (1128). Missing.
- B3 `policy-type` must be a string; order: policy-domain check, policy-type check, membership. tsdmarc checks membership first (smtp-tls.ts:219-229).
- B4 `policy-string`: non-null must be a list of strings (tsdmarc ignores a non-list, 231-237).
- B5 `mx-host` (#942, 1148, 1317-1328): read first; string → 1-element list; `mx-host-pattern` fallback, string kept there too; empty values fall back, then key omitted. Fixture rfc8460 changes.
- B6 Counts 0..2147483647: `{field} must be between 0 and 2147483647`; bools rejected. Trap: `pyJsonLoads` gives JS number 5 for `5.0`; Python rejects `must be an integer, not float`.
- B7 Optional failure-detail fields incl. `additional-information` must be strings (numbers rejected). tsdmarc `requireScalar` lets numbers pass (142). D53 conflicts; D63 NaN part moot for SMTP TLS.
- B8 Invalid IP in `sending-mta-ip`/`receiving-ip` (or containing `%`) dropped with `Ignoring <key> that is not an IP address: <sanitized>` (1258-1272). Follow Python `ipaddress` (IPv4 leading zeros rejected).
- B9 `failure-details` must be a list of objects: `failure-details must be a list of objects`.
- B10 Dates: `{field} is longer than 64 characters`, `{field} is not a valid date-time: <sanitized value>`; also checked with `human_timestamp_to_unix_timestamp` (replaces `T`); only `start-datetime` future check: `start-datetime <iso> is more than 2 days in the future`.
- B11 Size cap 32 MiB (UTF-8 for str), before the `try`: `the report is larger than 32 MiB[ of UTF-8]`. tsdmarc D52: 10 MiB, UTF-16 units.

## C. Failure reports (area B)

- C1 Arrival-Date (2647-2658): `(ValueError, OverflowError)` → `Invalid Arrival-Date: <sanitized str(err)>`; then future check `Arrival-Date <iso> is more than 2 days in the future`. tsdmarc failure.ts:226 "Unexpected error". Catch DateParseError, RangeError (D31) and Py errors.
- C2 Source-IP zone ID stripped (`… from Source-IP: …`, 2662).
- C3 Sample over structure limits: `InvalidFailureReport("Sample message rejected: <e>")` (2787). tsdmarc wraps EmailTooLargeError as "Unexpected error: …" (failure.ts:296-305).

## D. Report emails (`parse_report_email` 2978-3277) (area B)

- D1 `check_message_limits` before mail-parser; `InvalidDMARCReport("Message rejected: <e>")`. Depth limit 100 makes D36 unreachable by default, part of D19.
- D2 Date header: `InvalidDMARCReport("Invalid Date header: <sanitized>")` (tsdmarc plain ParserError, report-email.ts:382, 496).
- D3 Walk rewrite (3108-3196), tsdmarc `walkMessage` report-email.ts:577-641: multipart and text/html parts skipped BEFORE `str()` (tsdmarc builds payload and raises PyIndexError on empty payload before the skip, 595-598); non-feedback `message/*` parts whose payload is a Message skipped; only the first `message/feedback-report` part read, it resets `sample = None`; only the first sample candidate used and every part inside any sample candidate excluded (`sample_parts`, use a Set<Message>); legacy "A message claiming…" text read only before a feedback part; legacy part followed by a feedback part without a sample after it → "is not a valid report".
- D4 Invalid aggregate attachment → `InvalidDMARCReport('Message with subject "…" is not a valid DMARC report: …')` (3233; tsdmarc ParserError report-email.ts:711); invalid SMTP TLS (tlsrpt branches or JSON attachment) → `InvalidSMTPTLSReport('Message with subject "…" is not a valid SMTP TLS report: …')` (3245; tsdmarc 716).

## E. `parse_report_file` (3333-3503) (area A)

- E1 Size cap before reading: path size, memoryview.nbytes, or stream read to cap+1 by `_read_up_to` (tolerates short reads): `ParserError("the report is larger than 32 MiB")`. tsdmarc max(maxEmailSize, 100 MiB), EmailTooLargeError (report-file.ts:122-177).
- E2 `_leading_text` = lstrip of first 512 chars: `<` skips SMTP TLS ("not JSON") and the email parser; `{` skips the email parser; text > 32 MiB UTF-8 skips the email parser with the size message; the cause is a fresh InvalidAggregateReport/InvalidSMTPTLSReport/InvalidDMARCReport chosen by the leading character. tsdmarc tries all three, cause always emailError (report-file.ts:210-254).

## F. mbox (3839, 3865) (area C, mailbox/reports.ts)

- Sequential and parallel paths skip `InvalidSMTPTLSReport` as well as `InvalidDMARCReport`; bare ParserError still stops the file. tsdmarc skips every ParserError (D56, keep; reword: its examples are now fixed upstream).

## G. utils/config

- G1 `MAX_TIMESTAMP_LENGTH = 128` (utils 661, 690): after `-0000` removal, comment stripping and `strip()`, code points: `ValueError("Timestamp is longer than 128 characters")`. tsdmarc timestamps.ts:1346 no check (only parseDate's 1 MiB guard).
- G2 IP DB cache (utils 725-975) (area E): `$XDG_CACHE_HOME/parsedmarc` (absolute only) or `~/.cache/parsedmarc`; Windows `%LOCALAPPDATA%\parsedmarc\cache` ignoring XDG. A problem dir (symlink, other owner, group/other-writable, not writable, relative) never chmod-ed → per-process mkdtemp with `Not using <dir> for the IP database cache: <problem>; using a temporary directory for this run, so the IP database will be downloaded again on every run`. Offline: no dir created; debug `Not looking for a cached IP database in …`. Non-MMDB download: `Downloaded IP database is not a valid MMDB file`. Cached copy must be a regular file owned by the user: `Ignoring the cached IP database at <path>: it is a symlink|it is not a regular file|it is owned by another user`. `Failed to create a temporary IP database cache: <e>`. tsdmarc (utils/ip-info.ts:121-281) chmods its own too-open dir, bad dir → "Failed to save IP database: …", fallback `<tmp>/tsdmarc-<uid>`, `isFile` follows symlinks. D16/D65 partly obsolete. Keep tsdmarc dir name `tsdmarc`.
- G4 Seen cache (area E): sweep on set, move-to-end (already equivalent), max_len 100,000 (tsdmarc config.ts:125 100,000,000 — fixed separately in the 1.0.2 PR too); dedup key always SHA-256 hex of `json.dumps` default separators + ensure_ascii (`__init__`:3535); tsdmarc hashes only >1,024 chars and uses JSON.stringify (report-email.ts:768).

## A6 / E: Reverse DNS budget (`_ReverseDNSBudget`/`_enrich_record_source` 790-892)

Time measured around the whole `get_ip_address_info` (incl. reverse DNS map/PSL downloads and IPinfo API). A lookup returning no PTR (NXDOMAIN included) or taking ≥1 s is charged to 120 s; every lookup charged to 600 s total; checked after the lookup; after exhaustion lookups run `offline=True` and `cache=None` (cache neither read nor written; IPinfo API still used); every distinct IP memoized per report (lowercase key). Warnings once, 120 s checked first: `Reverse DNS lookups for this report failed or were slow for 120 seconds; the remaining records are enriched from the local IP database and reverse DNS map only` / `Reverse DNS lookups for this report took more than 600 seconds; the remaining records are enriched from the local IP database and reverse DNS map only`. tsdmarc `ReportLookupBudget` (utils/ip-info.ts:816-878, 936-1050): 100k lookups / 256 failures (excluding NXDOMAIN/NoAnswer) / 600 s, checked before the lookup, own message; cache hits still served after exhaustion; API skipped; counts IPs when offline. D64/D73 rewrite.

## Silent changes

Counts checked before IP enrichment; out-of-range aggregate timestamps new messages; empty multipart payload no longer IndexError; composite parts not str()-ed (HeaderWriteError/RecursionError from rendering gone); `message/rfc822` parts outside samples no longer tried as base64 attachments; DNS budget bypasses the cache; SMTP TLS policy-type check order; parse_report_file causes fresh per-format; dedup key JSON ensure_ascii.

## Upstream tests to port

test_init.py: testAggregateRecordProjectsSchemaFields; TestReverseDNSBudget (8); testParseReportFileRejectsOversizedXmlWithoutTheEmailParser, …CapsTextForTheEmailParser, …SkipsParsersThatCannotMatch, …ReleasesEachFailedParse (adapt); testOverlongDateHeaderIsInvalidDMARCReport, testOverlongArrivalDateIsInvalidFailureReport, testSourceIPZoneIDIsStripped, testSourceIPNotAnIPAfterStrippingIsInvalid; TestValuesTypedOutputsReject (7); testInvalidAttachmentRaisesInvalidDMARCReport, testInvalidAttachmentDoesNotStopMbox, testInvalidSmtpTlsAttachmentDoesNotStopMbox; TestAggregateReportDedupKey (3); TestMessageStructureLimits (6); TestAggregateReportXMLLimits (18); TestAggregateReportSpanLimit (10); TestSmtpTlsReportTypeValidation (15); TestPolicyOverrideReasonTypeNormalization (6); TestSmtpTlsMxHostKey (7); TestAggregateReportXMLAttributesDropped (3); TestAggregateReportScalarFields (7); TestReportEmailSerializesEachPartOnce (4); TestFailureReportPartPrecedence (7); TestReportDateInTheFuture (11); TestParseReportFileSizeCap (6). test_utils.py: TestTimestampLengthGuard (5); IP DB cache tests (18). test_config.py: TestSeenReportCache (4).
