# tsdmarc

## 1.1.0

### Minor Changes

- 1e0bee6: Port the aggregate, SMTP TLS and report-file changes of parsedmarc 11.2.2/11.3.0.
  
  - Aggregate reports are parsed without XML attributes, and every field the schema types as a string is a string or `null` (an element with child elements gives its text, a repeated one `null`). Identifiers are only `header_from`, `envelope_from` and `envelope_to`, and each override reason is exactly `{type, comment}`.
  - Before parsing, an aggregate report over 32 MiB (of UTF-8, for text), with more `=` than `maxXmlNodes`, or with a tag longer than `maxXmlTagLength` (new, 65,536) is rejected. `maxXmlDepth` now defaults to 100 and `maxXmlNodes` to 1,000,000, with parsedmarc's messages (`Invalid XML: elements nested more than 100 levels deep`, `Invalid XML: more than 1,000,000 elements and attributes`); the recovery of malformed XML counts its nodes too.
  - A `date_range` longer than 366 days or negative, and a begin or end date more than 2 days in the future, are rejected. A record's `count` must be an integer from 0 to 2,147,483,647, checked before its source IP is looked up, and an IPv6 zone ID is removed from `source_ip` with a warning.
  - A report whose records times days would exceed `maxNormalizedRecords` (250,000) keeps its records whole (`timespan_requires_normalization` false) with a warning, instead of being rejected.
  - SMTP TLS reports: every field must have the type RFC 8460 gives it (`<field> must be a string, not int`, `failure-details must be a list of objects`, counts from 0 to 2,147,483,647, floats rejected), lone surrogates are rejected, `mx-host` is read (string or list; `mx-host-pattern` is the fallback), an invalid `sending-mta-ip`/`receiving-ip` is dropped with a warning, dates are at most 64 characters and a `start-datetime` more than 2 days ahead is rejected, and a report over 32 MiB is rejected before parsing.
  - `parseReportFile()` refuses an input over 32 MiB before reading it (`the report is larger than 32 MiB`), tries only the parsers the first character allows, and gives a fresh cause of the matching format.
  - `extractReport()` caps zip/gzip members and uncompressed reports at 32 MiB (`MAX_DECOMPRESSED_REPORT_SIZE`; `Report exceeds the 33554432 byte limit`).
  - `humanTimestampToDatetime()` refuses a timestamp longer than 128 characters once comments and whitespace are removed (`MAX_TIMESTAMP_LENGTH`).
  
  Compatibility: aggregate reports no longer carry reporter structure (attribute or child-element objects, unknown identifiers or reason keys); reports with deeper XML, more nodes, dates in the future or a span over 366 days, counts beyond 32 bits, or SMTP TLS fields of the wrong type are now invalid. A report over `maxNormalizedRecords` is no longer rejected but kept unnormalized. `maxSmtpTlsReportSize` is deprecated (default `0`; the 32 MiB cap applies to every report), and so are `NormalizedRecordBudget` and the `maxRecords` argument of `appendParsedRecord()`. `parseReportFile()` throws `ParserError` instead of `EmailTooLargeError` for a large input.
- 55aac29: Reverse DNS lookups, the IP database cache and duplicate detection now work like parsedmarc 11.3.0.
  
  - **Reverse DNS budget per aggregate report.** Each report may spend 120 seconds in reverse DNS lookups that find no PTR or take at least a second (new option `maxFailedLookupTimePerReport`), and 600 seconds in all its lookups (`maxLookupTimePerReport`). The time of each lookup is charged once it returns. Past either limit, one warning is logged (`Reverse DNS lookups for this report failed or were slow for 120 seconds; …` / `… took more than 600 seconds; …`) and the remaining source IPs are enriched from the local IP database and reverse DNS map only, without reading or writing the IP address cache; the IPinfo API is still asked. Each source IP is looked up once per report. `maxLookupsPerReport` (100,000 online lookups) stays as a tsdmarc limit and now ends the lookups the same way. `ReverseDnsBudget` is exported for callers of `parseReportRecord()`.
  - **IP database cache.** The download is cached in `$XDG_CACHE_HOME/tsdmarc` (absolute paths only) or `~/.cache/tsdmarc`, and on Windows in `%LOCALAPPDATA%\tsdmarc\cache`. A cache directory that is a symlink, belongs to another user, is writable by its group or others, isn't writable or isn't an absolute path is never changed: the download goes to a temporary directory for that run, with a warning. Offline runs don't create the directory. A cached copy that is a symlink, isn't a regular file or belongs to another user is ignored with a warning, and a download that isn't an MMDB file is discarded (`Downloaded IP database is not a valid MMDB file`).
  - **Duplicate reports.** The seen-report key is always the SHA-256 of the reporter, Report-ID and policy domain, encoded as parsedmarc encodes them, and the seen-report cache keeps at most 100,000 entries.
  
  Compatibility: `maxFailedLookupsPerReport` is deprecated and no longer used; it is still accepted. Lookups past `maxLookupsPerReport` or the time limits now still ask the IPinfo API and no longer use the IP address cache. A tsdmarc cache directory that is open to other users is no longer tightened (`chmod 700`) but replaced by a temporary one; fix its mode to keep the download between runs. On Windows the cache moves from `%LOCALAPPDATA%\tsdmarc` to `%LOCALAPPDATA%\tsdmarc\cache`, so the database is downloaded once more. Code that reads `aggregateReportKey()` values gets 64-character hex digests for every report.
- 1048896: Port mail-parser 4.14.0, the version a fresh parsedmarc 11.3.0 install uses. Parsed failure-report samples (`parsed_sample`) and `parseEmail()` output change as they do in parsedmarc:
  
  - The `Subject` is unfolded before it is decoded: a folded subject no longer keeps its CR/LF (also in `headers`, and in the subject `parseReportEmail()` logs and quotes).
  - New header-decoding diagnostics in `header_decoding_defects` and `defects`: `undelimited-encoded-word`, `control-characters-in-encoded-word`, and `invalid-encoded-word` for an encoded word with white space in it, an empty or invalid base64 payload (`ValueError`), or a charset name outside RFC 2978 (`invalid-charset-name`, `punycode-charset`).
  - Address headers report `encoded-word-in-quoted-string` (the name stays literal), `undelimited-encoded-word`, `invalid-encoded-word` and `control-characters-in-encoded-word` in `address_header_defects`.
  - MIME diagnostics (`MimeHeaderDefect`): boundaries outside RFC 2046 (characters, length, trailing space), empty or missing boundaries, a boundary that matches an enclosing part's delimiter, and malformed RFC 2231 parameter continuations (`invalid-parameter-continuation`). An ill-formed charset name is refused (`invalid-charset-parameter`, `invalid-filename-charset`).
  - `PayloadEncodingDefect` for a text body or 8-bit attachment holding non-ASCII text, which the email package re-encodes to decode it.
  - Received headers whose `from` clause names the sender's IP ambiguously get an `ambiguous-sender-address` entry in `received_header_defects`.
  - A message whose root has no boundary or no epilogue (a `StartBoundaryNotFoundDefect` on a nested part) now parses instead of failing, and the parts an inner `B--` boundary hid in the epilogue of the enclosing `B` are recovered.
  - An attached `message/rfc822` part is serialized with its headers as written (non-ASCII text is no longer turned into encoded words), and an empty boundary is kept instead of being replaced by a random one.
  - A header, Received hop or MIME part that fails unexpectedly is left out and reported in `parser_error_defects` (`parserErrorDefects` in `parseEmail()`'s result; `ParserErrorDefect`); any other unexpected failure is `MailParserUnexpectedError`.
  - RFC 2231 parameter sections numbered beyond 2^53 keep their order, as Python's `int()` keeps it.
- 202146c: Port the email-parsing changes of parsedmarc 11.2.2/11.3.0, mailsuite 2.3.7 and mail-parser 4.9.0.
  
  - Message structure limits (mailsuite's `check_message_limits()`, now exported as `checkMessageLimits()`): before parsing a report email, a failure report's sample or `parseEmail()` input, the parts (`maxMimeParts`, 10,000), the nesting depth (`maxPartDepth`, 100), the boundary tests (`maxBoundaryTests`, 20,000,000), the header lines per block (`maxHeaderLines`, 100,000), the longest header field (`maxHeaderFieldLength`, 65,536) and the address header characters (`maxAddressHeaderChars`, 262,144) are checked. `0` disables a limit. Over one, `parseReportEmail()` throws `InvalidDMARCReport('Message rejected: Message exceeds max_parts (10000)')`, a failure report `InvalidFailureReport('Sample message rejected: ...')`, and `parseEmail()` `MessageLimitExceeded`.
  - `parseReportEmail()`: an unreadable `Date` header is `InvalidDMARCReport('Invalid Date header: ...')`; an invalid aggregate attachment is `InvalidDMARCReport` and an invalid SMTP TLS report `InvalidSMTPTLSReport('Message with subject "..." is not a valid SMTP TLS report: ...')`. Only the parts it reads are serialized, only the first `message/feedback-report` part and the first sample are read, the RFC 6591 feedback part wins over a legacy text report, and no part inside a sample is taken for a report.
  - Failure reports: `Invalid Arrival-Date: ...` for an unreadable `Arrival-Date`, an `Arrival-Date` more than 2 days in the future is rejected, and an IPv6 zone ID is removed from `Source-IP` with a warning.
  - mail-parser 4.9.0: encoded words are decoded without touching the literal text around them, and a header that can't be decoded is kept whole and recorded in `headerDecodingDefects` (`HeaderDecodeDefect`); malformed RFC 2231 filenames and charsets are kept as `MimeHeaderDefect`s instead of failing the parse; `envelope_from`/`envelope_sender` of Received headers follow 4.9.0 (quoted and commented text kept, nested or unclosed paths ignored with a defect); copies of deeply nested multipart attachments are bounded by mail-parser's serialization budget and left out with a `resourceLimitDefects` entry (`ResourceLimitDefect`).
  
  Compatibility: emails over a structure limit now fail with `InvalidDMARCReport`/`InvalidFailureReport` (`Message exceeds ...`) instead of `EmailTooLargeError` (`Email has more than ...`), and lines starting with `--` are no longer counted before parsing. `maxHeaderLines` is counted per header block, as mailsuite does. `maxExpandedEmailSize` now bounds only the parts `parseReportEmail()` serializes. `checkEmailLimits()` checks only `maxEmailSize`. Parsed failure samples can have the new `headerDecodingDefects` and `resourceLimitDefects` keys.
- ba3054d: Port parsedmarc 11.3.0's `parse_timeout` and `attempts_file`.
  
  - `parseTimeout` (seconds) on `getDmarcReportsFromMailbox()`, `watchInbox()`, `getDmarcReportsFromMbox()` and `parallelMap()` (with `timeoutResult`): a message that takes longer is stopped and handled as invalid (`ParseTimeoutError`), moved to `Invalid` (or deleted with `deleteInvalid`) in a mailbox and skipped in an mbox. A negative or non-finite value throws `ValueError` before anything is fetched. With a timeout, messages are parsed in worker threads even with `nProcs: 1`. It works alongside `jobTimeout`: a worker stops at the earlier of the two, and only the overdue worker is stopped.
  - `attemptsFile` on `getDmarcReportsFromMailbox()` and `watchInbox()`: a JSON file counting the parse attempts that never finished because the process died (an out-of-memory kill, a container memory cap). A message whose parse took the process down twice (`MAX_PARSE_ATTEMPTS`) is set aside as invalid without being parsed again. `AttemptStore`, `attemptKey()`, `MAX_PARSE_ATTEMPTS`, `ATTEMPTS_PRUNE_AFTER_DAYS` and `ATTEMPTS_FILE_VERSION` are exported.
  - `emailTimeoutResult()`, `fileTimeoutResult()`, `checkParseTimeout()`, `pyFormatG()` and `killChildProcesses()` (kills the `msgconvert` processes still running, for a hard exit) are exported. A worker stopped by a timeout no longer leaves its `msgconvert` process running.
  - `disposeInvalidMessage()` now returns whether the message left the reports folder.
  
  Compatibility: nothing changes unless `parseTimeout` or `attemptsFile` is set. An mbox message whose SMTP TLS report is invalid is now logged with the error's own text (as parsedmarc does) instead of `Skipping message <n>: InvalidSMTPTLSReport: ...`.
- f109134: Splunk: when saving SMTP TLS reports with `verify: false`, the `Skipping certificate verification for Splunk HEC` debug line now comes before the events are built, as in parsedmarc 11.3. A report whose `begin_date` does not convert is still sent without `time` (with a warning) instead of failing the batch with `SplunkError` as parsedmarc 11.3 does.

### Patch Changes

- a55d839: Limit the seen aggregate report cache to 100,000 entries, like parsedmarc, instead of 100,000,000.
- 43b0fbb: Update dependencies: `@elastic/elasticsearch` 9.6, `@opensearch-project/opensearch` 3.10, `imapflow` 2.12, `@platformatic/kafka` 2.21, `nodemailer` 10.6, `@googleapis/gmail` 22.1, `google-auth-library` 11.4, the AWS SDK 3.1187, `commander` 15.1, `maxmind` 5.1, `tldts` 7.6 and `fflate` 0.8.4.
- Updated dependencies [e7f69ca]
  - @tsdmarc/ipinfo-lite@1.1.0

## 1.0.1

### Patch Changes

- 248151a: `VERSION` and `USER_AGENT` report the installed version: 1.0.0 shipped with `0.0.0`, so `tsdmarc --version`, the `User-Agent` sent to Splunk, Loki and Microsoft Graph, and the Kafka `clientId` all said `0.0.0`. The version now comes from `package.json` at build time.

## 1.0.0

### Major Changes

- a1c5fad: First release: a 1:1 TypeScript port of parsedmarc 11.2.1 and of the parts of mailsuite 2.3.4 it uses, for Node.js 24+, Bun and Deno.

### Patch Changes

- Updated dependencies [a1c5fad]
  - @tsdmarc/ipinfo-lite@1.0.0
