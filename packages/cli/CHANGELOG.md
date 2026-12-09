# @tsdmarc/cli

## 1.1.0

### Minor Changes

- ceac26e: New `[general] max_failed_lookup_time_per_report` (`TSDMARC_GENERAL_MAX_FAILED_LOOKUP_TIME_PER_REPORT`, default 120): seconds one aggregate report may spend in reverse DNS lookups that find no PTR or take at least a second, as in parsedmarc 11.3.0. `max_lookup_time_per_report` (default 600) now counts the time of all reverse DNS lookups of a report, as parsedmarc's fixed limit does.
  
  Compatibility: `[general] max_failed_lookups_per_report` is deprecated and no longer used; it is still accepted and logs a warning.
- 202146c: Add `[general] max_part_depth`, `max_boundary_tests`, `max_header_field_length` and `max_address_header_chars` (also as `TSDMARC_GENERAL_...` variables), the remaining limits of mailsuite's `check_message_limits()`, which parsedmarc 11.3.0 applies with their defaults (100, 20,000,000, 65,536 and 262,144; `0` disables each). `max_mime_parts` and `max_header_lines` are the other two.
  
  Compatibility: an email over a structure limit is reported as `Message rejected: Message exceeds <limit> (<value>)` (an invalid report, moved to `Invalid`), as parsedmarc does.
- ad045e3: Outputs follow parsedmarc 11.3:
  
  - `[postgresql] sslmode` (trimmed, lowercased, checked against `disable, allow, prefer, require, verify-ca, verify-full`) and `sslrootcert` (path expanded), and tsdmarc's `sslcert`/`sslkey`, also apply with `connection_string` and override its values. PostgreSQL client errors at startup are `PostgreSQL: <message>` or `PostgreSQL: the client could not be created (details withheld because they may include the password)`, without the driver error as cause.
  - A report PostgreSQL rejects a value of (`PostgreSQLRejectedReport`) is logged as an error and skipped; the batch still counts as saved. With `fail_on_output_error` it is an output error.
  - An Elasticsearch or OpenSearch `hosts` setting the client can't be built from fails with `<Elasticsearch|OpenSearch>: could not build a client from the hosts setting (details withheld because they may include credentials; …)`; other set-up errors are logged with URL credentials masked and without a cause.
  
  Compatibility: PostgreSQL now defaults to `sslmode=require`; add `sslmode = disable` (or `prefer`) to `[postgresql]` for a server without TLS. An invalid `sslmode` now stops the startup.
- 29a101b: Add parsedmarc 11.3.0's `[general] parse_timeout` and `[mailbox] attempts_file`.
  
  - `[general] parse_timeout` (seconds, default `0`: no limit; `TSDMARC_GENERAL_PARSE_TIMEOUT`): a report file, mbox message or mailbox message that takes longer to parse is stopped and treated as invalid: `Failed to parse <file> - Parsing took longer than parse_timeout (<n> seconds) and was stopped` and `Invalid/` for files, skipped with a warning in an mbox, moved to `Invalid` (or deleted with `delete_invalid`) in a mailbox. Values that are not a finite number 0 or greater stop the CLI with `parse_timeout must be a number of seconds, 0 or greater, got '<value>'`. It sits alongside `job_timeout` (retried, then `Unsaved`): the earlier of the two applies.
  - `[mailbox] attempts_file` (`TSDMARC_MAILBOX_ATTEMPTS_FILE` holds the path itself; `..._FILE_FILE` for a Docker secret): a JSON file in which tsdmarc counts the parse attempts that never finished because the process died, so a message that keeps killing it (out of memory, a container memory cap) is set aside as invalid after two attempts instead of stopping every run. Keep it on persistent storage (a systemd `StateDirectory`, a Docker named volume).
  - Both are re-read on a SIGHUP reload.
  - A second Ctrl-C kills the `msgconvert` processes still running before exiting.
  - When a mailbox run ends with a `ParserError` (`fail_on_output_error`), the reports parsed from input files are saved first, and their files archived if every output took them, as parsedmarc does.
  - A report printed to standard output that fails to write is recorded as a `Standard output exception` output error (parsedmarc's label); JSON that can't be built keeps `JSON output`.
  
  Compatibility: nothing changes unless the new keys are set, apart from the last three points.
- 1e0bee6: Add `[general] max_xml_tag_length` (also `TSDMARC_GENERAL_MAX_XML_TAG_LENGTH`), the longest tag accepted in an aggregate report (parsedmarc's 65,536; `0` disables it). `max_xml_depth` and `max_xml_nodes` now default to parsedmarc's 100 and 1,000,000.
  
  Compatibility: `max_smtp_tls_report_size` is deprecated and defaults to `0`: every report is capped at 32 MiB, as in parsedmarc.

### Patch Changes

- a55d839: Don't crash when stdout is a closed pipe (`tsdmarc ... | head -0`): the failed print is logged as a `Standard output exception` output error and the run goes on.
- 43b0fbb: Update dependencies: `@elastic/elasticsearch` 9.6, `@opensearch-project/opensearch` 3.10, `imapflow` 2.12, `@platformatic/kafka` 2.21, `nodemailer` 10.6, `@googleapis/gmail` 22.1, `google-auth-library` 11.4, the AWS SDK 3.1187, `commander` 15.1, `maxmind` 5.1, `tldts` 7.6 and `fflate` 0.8.4.
- Updated dependencies [1e0bee6]
- Updated dependencies [55aac29]
- Updated dependencies [ace5983]
- Updated dependencies [a55d839]
- Updated dependencies [e7f69ca]
- Updated dependencies [477d7b7]
- Updated dependencies [1048896]
- Updated dependencies [202146c]
- Updated dependencies [ace5983]
- Updated dependencies [a55d839]
- Updated dependencies [ba3054d]
- Updated dependencies [596eafe]
- Updated dependencies [a55d839]
- Updated dependencies [a55d839]
- Updated dependencies [f109134]
- Updated dependencies [43b0fbb]
  - tsdmarc@1.1.0
  - @tsdmarc/elasticsearch@1.1.0
  - @tsdmarc/ipinfo-lite@1.1.0
  - @tsdmarc/loganalytics@1.1.0
  - @tsdmarc/opensearch@1.1.0
  - @tsdmarc/postgres@1.1.0
  - @tsdmarc/gmail@1.0.1
  - @tsdmarc/imap@1.0.1
  - @tsdmarc/kafka@1.0.1
  - @tsdmarc/s3@1.0.1
  - @tsdmarc/smtp@1.0.1
  - @tsdmarc/msgraph@1.0.0

## 1.0.1

### Patch Changes

- Updated dependencies [248151a]
  - tsdmarc@1.0.1
  - @tsdmarc/elasticsearch@1.0.0
  - @tsdmarc/gmail@1.0.0
  - @tsdmarc/imap@1.0.0
  - @tsdmarc/kafka@1.0.0
  - @tsdmarc/loganalytics@1.0.0
  - @tsdmarc/msgraph@1.0.0
  - @tsdmarc/opensearch@1.0.0
  - @tsdmarc/postgres@1.0.0
  - @tsdmarc/s3@1.0.0
  - @tsdmarc/smtp@1.0.0

## 1.0.0

### Major Changes

- a1c5fad: First release: a 1:1 TypeScript port of parsedmarc 11.2.1 and of the parts of mailsuite 2.3.4 it uses, for Node.js 24+, Bun and Deno.

### Patch Changes

- Updated dependencies [a1c5fad]
  - tsdmarc@1.0.0
  - @tsdmarc/imap@1.0.0
  - @tsdmarc/gmail@1.0.0
  - @tsdmarc/msgraph@1.0.0
  - @tsdmarc/smtp@1.0.0
  - @tsdmarc/elasticsearch@1.0.0
  - @tsdmarc/opensearch@1.0.0
  - @tsdmarc/postgres@1.0.0
  - @tsdmarc/kafka@1.0.0
  - @tsdmarc/s3@1.0.0
  - @tsdmarc/loganalytics@1.0.0
  - @tsdmarc/ipinfo-lite@1.0.0
