---
'tsdmarc': minor
---

Port the aggregate, SMTP TLS and report-file changes of parsedmarc 11.2.2/11.3.0.

- Aggregate reports are parsed without XML attributes, and every field the schema types as a string is a string or `null` (an element with child elements gives its text, a repeated one `null`). Identifiers are only `header_from`, `envelope_from` and `envelope_to`, and each override reason is exactly `{type, comment}`.
- Before parsing, an aggregate report over 32 MiB (of UTF-8, for text), with more `=` than `maxXmlNodes`, or with a tag longer than `maxXmlTagLength` (new, 65,536) is rejected. `maxXmlDepth` now defaults to 100 and `maxXmlNodes` to 1,000,000, with parsedmarc's messages (`Invalid XML: elements nested more than 100 levels deep`, `Invalid XML: more than 1,000,000 elements and attributes`); the recovery of malformed XML counts its nodes too.
- A `date_range` longer than 366 days or negative, and a begin or end date more than 2 days in the future, are rejected. A record's `count` must be an integer from 0 to 2,147,483,647, checked before its source IP is looked up, and an IPv6 zone ID is removed from `source_ip` with a warning.
- A report whose records times days would exceed `maxNormalizedRecords` (250,000) keeps its records whole (`timespan_requires_normalization` false) with a warning, instead of being rejected.
- SMTP TLS reports: every field must have the type RFC 8460 gives it (`<field> must be a string, not int`, `failure-details must be a list of objects`, counts from 0 to 2,147,483,647, floats rejected), lone surrogates are rejected, `mx-host` is read (string or list; `mx-host-pattern` is the fallback), an invalid `sending-mta-ip`/`receiving-ip` is dropped with a warning, dates are at most 64 characters and a `start-datetime` more than 2 days ahead is rejected, and a report over 32 MiB is rejected before parsing.
- `parseReportFile()` refuses an input over 32 MiB before reading it (`the report is larger than 32 MiB`), tries only the parsers the first character allows, and gives a fresh cause of the matching format.
- `extractReport()` caps zip/gzip members and uncompressed reports at 32 MiB (`MAX_DECOMPRESSED_REPORT_SIZE`; `Report exceeds the 33554432 byte limit`).
- `humanTimestampToDatetime()` refuses a timestamp longer than 128 characters once comments and whitespace are removed (`MAX_TIMESTAMP_LENGTH`).

Compatibility: aggregate reports no longer carry reporter structure (attribute or child-element objects, unknown identifiers or reason keys); reports with deeper XML, more nodes, dates in the future or a span over 366 days, counts beyond 32 bits, or SMTP TLS fields of the wrong type are now invalid. A report over `maxNormalizedRecords` is no longer rejected but kept unnormalized. `maxSmtpTlsReportSize` is deprecated (default `0`; the 32 MiB cap applies to every report), and so are `NormalizedRecordBudget` and the `maxRecords` argument of `appendParsedRecord()`. `parseReportFile()` throws `ParserError` instead of `EmailTooLargeError` for a large input.
