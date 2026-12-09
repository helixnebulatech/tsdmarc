# Area D: outputs (PostgreSQL, Elasticsearch/OpenSearch, Log Analytics, Splunk)

Branch `backport/area-d`. Sections per output; each has (1) changes, (2) Differences from parsedmarc, (3) docs and config keys, (4) upstream tests not ported.

## Log Analytics (`packages/loganalytics`)

### Changes

- `MAX_UPLOAD_ITEM_BYTES = 1_000_000` (exported). Each report is measured as `len(json.dumps(report).encode())`: `pyJsonDumps()` with its defaults (ensure_ascii, `", "`/`": "` separators), so the text is ASCII and its length is its size. A larger report is left out with `Not publishing a report of {size} bytes to the {dcr_stream} stream: larger than the 1,000,000-byte limit of one Logs Ingestion API call ({desc})`, `desc` as `_describe_report()` (`org_name X, report_id Y` when `report_metadata` is a key; `organization_name X, report_id Y` when `organization_name` is a key; else `reported_domain X, arrival_date_utc Y`; each `sanitize_for_log(str(x))`, `None` for missing). Removed tsdmarc's `Report <id> not sent to Log Analytics: …` warning.
- `publishJson()` returns `Promise<number>` (reports uploaded); with 0 nothing is sent. `publishResults()` logs `Successfully pushed … reports.` only when the count is > 0.
- Every Azure SDK error of an upload is wrapped in `LogAnalyticsException('Upload failed: …')` (Python wraps `AzureError`). In JS, `LogsIngestionClient.upload()` collects every chunk failure (HTTP status, connection, token request) into an `AggregateLogsUploadError`; the first cause's message is used. Also wrapped: errors named `RestError`, `AuthenticationError`, `AggregateAuthenticationError`, `AuthenticationRequiredError`, `CredentialUnavailableError`, `AbortError`. Anything else (e.g. a `TypeError`) propagates unchanged.
- `publishResults()` tries every stream; only `LogAnalyticsException`s are collected, anything else is thrown at once; at the end it throws `LogAnalyticsException(errors.join('; '))` with labels `aggregate reports: `, `failure reports: `, `SMTP TLS reports: `, also for a single failure (no `cause`, as Python raises it outside the `except`).
- README "Notes" updated.

### Differences from parsedmarc

- **70**: rewrite. Proposed text: "70. **Log Analytics.** Like parsedmarc 11.3, a report over 1,000,000 bytes of JSON is left out with a warning, every stream is tried and the failures are raised together in one `LogAnalyticsException`. A retry uploads the streams that succeeded again." — or drop it entirely: what remains is parsedmarc's behavior. The only residual JS difference: the SDK sizes its own 1 MiB chunks with `JSON.stringify()` (compact, UTF-8), smaller than Python's measure, so a report under the limit always fits a chunk; and which JS errors count as `AzureError` (list above). Suggest dropping 70 and mentioning the error-name mapping in item 29 or the package README (done in README).
- **29**: unchanged.

### Docs / config

- No new config keys. Docs: `apps/docs/src/content/docs/guides/outputs.md`:451 says "(parsedmarc stops at the first failure)" and describes the size cap as a tsdmarc extra — both are now parsedmarc's behavior; reword to "As in parsedmarc 11.3, …" and mention that `publishResults()` throws one `LogAnalyticsException` naming each failed stream. `guides/migrating-from-parsedmarc.md`:71 lists the size cap as a difference: remove that bullet.

### Tests

Ported: `TestPublishJsonSizeLimit` (5: oversize skipped/rest uploaded, all oversize uploads nothing, just under, one over, SMTP TLS/failure naming with CR/LF escaped) plus a Python-sizing test (non-ASCII and separators) and a `None` naming test; `TestPublishResults` new tests (all-oversize stream logs no success, failed aggregate doesn't stop others, connection errors (as `RestError`/`AuthenticationError`/`CredentialUnavailableError`) don't stop others, two failed streams named, failed failure upload doesn't stop SMTP TLS) plus "non-Azure error thrown at once". Not ported: none.

## Splunk (`packages/tsdmarc/src/outputs/splunk.ts`)

### Changes

- SMTP TLS save: the `Skipping certificate verification for Splunk HEC` debug line is logged before the events are built (upstream moved the loop into its `try`, after that line). Aggregate/failure unchanged (upstream logs it after building there).
- D63 behavior kept: an unconvertible `begin_date` → event without `time` plus the warning `Sending SMTP TLS report to Splunk without an event time: invalid begin_date …`.

### Differences from parsedmarc

- **63**: reword the first sentence: "An SMTP TLS report whose `begin_date` does not convert to a timestamp is sent to Splunk without `time` (Splunk uses the arrival time) and a warning names it; parsedmarc 11.3 raises `SplunkError`, which loses the batch's SMTP TLS events (parsedmarc 11.2 raised a non-`SplunkError` that ended the run). Since 11.3 the parser rejects a `start-datetime` that is not a string, so this only applies to a string that doesn't convert or a hand-built report." Rest of 63 unchanged.

### Tests

Ported `TestSmtpTlsTimestampErrorIsSplunkError` adapted (`5` and `"not a date"` are sent without `time`, the save resolves), plus a log-order test.

## PostgreSQL (`packages/postgres`, CLI `[postgresql]`)

Upstream: `parsedmarc/postgres.py`, the `[postgresql]` parts of `cli.py` and their tests (7bbc405..8c7e5f5).

### 1. Changes

`packages/postgres`:

- **P1 default `sslmode=require`** (`connection.ts`): `DEFAULT_SSL_MODE = 'require'` replaces libpq's `prefer` when neither the option, the connection string nor `PGSSLMODE` sets one; an empty value counts as unset (parsedmarc's truthiness). `sslrootcert=system` still defaults to `verify-full` (libpq's rule; parsedmarc would pass `require` and libpq would refuse it). Unix sockets still never use TLS. `SSL_MODES` and `DEFAULT_SSL_MODE` exported from the package. pg's `The server does not support SSL connections` is reported with libpq's text `server does not support SSL, but SSL was required`.
- **P2 explicit TLS options override the connection string** (`index.ts` `#resolveParameters()`): `sslmode`, `sslrootcert` and (tsdmarc-only, decided the same way) `sslcert`, `sslkey` apply with `connectionString` too and win over its values; empty values are ignored.
- **P3 unverified-server warning** (`connection.ts` `unverifiedServerWarning()`), logged once per client at the first connect (tsdmarc constructs lazily), after the string is parsed and before `Connecting to PostgreSQL`, not on reconnect. Same rules and texts as `_warn_if_server_unverified` (local hosts per comma entry: empty, `/…`, `@…`, `localhost` any case, loopback IPv4/IPv6 incl. IPv4-mapped and a scope ID; no warning for verify-ca/verify-full, or `require` with an existing `sslrootcert`/string/`PGSSLROOTCERT` file; connection-string text never names a value, mode only when in `SSL_MODES`; separate settings name the host masked per entry with `redactUrlCredentials()` then `sanitizeForLog()`). Difference: the host checked is the one tsdmarc connects to, `host` then `PGHOST`; `hostaddr`/`PGHOSTADDR` are not supported by tsdmarc and so not considered (upstream warns for `hostaddr=192.0.2.10`, and for `host=localhost hostaddr=203.0.113.5`).
- **P4 withheld connection errors**: with a connection string every failure is `PostgreSQL connection failed (details withheld because the connection string may include the password; use the separate host, port, user, password and database settings to see the driver's message)` + ` [SQLSTATE xxxxx]` only for a server error (pg-protocol `DatabaseError`, recognized structurally: `name === 'error'` and a `severity` field) whose `code` matches `[0-9A-Z]{5}` (so Node's `EPIPE` is never shown). Separate settings: the driver's text, `redactUrlCredentials()` + `sanitizeForLog()`; a `TypeError`/`RangeError`/non-`Error` (a value JS couldn't take, e.g. a port out of range) → `PostgreSQL connection failed: a connection setting could not be passed to the driver (details withheld because they may include the password)`. No `cause` on any of them. The errors of tsdmarc's own libpq rules (`resolveConnection()`: `invalid sslmode value: "…"`, `root certificate file "…"`, `… is not supported: pg cannot enforce it`, multiple hosts, bad port) go through the same path, so they are withheld with a connection string. The `prefer`/`allow` fallback line says `(details withheld because the connection string may include the password)` with a connection string.
- **P5 unencoded `@`/`/` refusal** (`dsn.ts` `isUri()`, `hasUnencodedAt()`, `portIsNumeric()`; exact port of `_is_uri`, `_has_unencoded_at`, `_port_is_numeric`), checked before anything is logged, on every connect; keyword/value strings not checked. Message is upstream's.
- `dsn.ts`: a URI host list now parses like libpq (`h1:5432,h2:5433` → host `h1,h2`, port `5432,5433`; `h1,h2` → port `,`), found by porting `test_real_parser_agrees_with_the_rule_table`; `resolveConnection()` checks for several hosts before the port, so such a URI fails with `multiple hosts in "host" are not supported` (withheld with a connection string) instead of a port error.
- **P6 table creation errors**: `createTables()` no longer goes through `#transaction`; with a connection string `PostgreSQL table creation failed (details withheld …; … to see the server's message)` + SQLSTATE, otherwise the server's text masked (and sanitized); never chained. Rolls back (or drops the connection on a query timeout).
- **P7**: nothing runs between pg's `connect()` and holding the connection (no autocommit/dumper step), so there is nothing to close; the CLI already closed the client when `createTables()` fails (now tested).
- **P8 NUL**: `withoutNul()` now also replaces NUL in the items of arrays (`TEXT[]` columns: `errors`, `auth_failure`, `authentication_mechanisms`, `policy_strings`, `mx_host_patterns`); JSONB keys and values were already covered by `jsonWithoutNul()` on the JSON text (now tested).
- **P9 `PostgreSQLRejectedReport extends PostgreSQLError`** (exported): a server error of SQLSTATE class `22` during a save → `PostgreSQL rejected a value of the aggregate report from {org_name} with ID {report_id}: {detail}` / `… of the failure report for {reported_domain} arriving at {arrival_date_utc with +00}: {detail}` / `… of the SMTP TLS report from {organization_name} with ID {report_id}: {detail}`; fields `sanitizeForLog(pyStr())` (`None` for missing); detail cut to 200 code points, then sanitized, then `...`; `cause` is the driver error (upstream chains `from exc`). Other driver errors stay `PostgreSQLError` (sanitized, as before).
- **P10** removed `int4()` clamping, `inetOrNull()` and `normalizeTimestamp()` (helpers and tests): counts, IPs and SMTP TLS dates go to PostgreSQL unchanged (`ensureUtcSuffix()` for SMTP TLS begin/end, as upstream). Kept: NUL → U+FFFD, wrapping of unexpected (non-pg) errors in `PostgreSQLError`, `sanitizeForLog()` on driver text, `queryTimeout`.
- **P11** already equivalent; `TestEnsureUtcSuffixNonString` ported.
- README: new default, TLS warning, withheld errors, `PostgreSQLRejectedReport`, CLI keys.

`packages/cli`:

- **P12** `config.ts`: `sslmode` (trimmed, lowercased, validated: `postgresql sslmode must be one of disable, allow, prefer, require, verify-ca, verify-full`), `sslrootcert` (path-expanded), and tsdmarc's `sslcert`/`sslkey` are read with either `host` or `connection_string` (the old "ignored with connection_string" error is gone). `SSL_MODES` imported from `@tsdmarc/postgres`.
- `outputs.ts`: construction failure → `PostgreSQL: {PostgreSQLError message}` or `PostgreSQL: the client could not be created (details withheld because they may include the password)`, never chained.
- `process-reports.ts`: `PostgreSQLRejectedReport` → `logger.error(message)` and the report is skipped (batch still saved); with `fail_on_output_error` → output error `PostgreSQL`. `saveToPostgres()` takes `opts.failOnOutputError`.

### 2. Differences from parsedmarc

- **28** — reword: "PostgreSQL uses pg instead of libpq, with libpq's rules rebuilt on top: connection strings (URI or `key=value`) are parsed like libpq; values fall back to the `PG*` variables and libpq's defaults. Without a host it connects to the Unix socket (`PGHOST`, else `/var/run/postgresql`, or `/tmp` if only that socket exists). `sslmode` follows libpq's meanings (default `require`, as in parsedmarc, or `verify-full` with `sslrootcert=system`; `~/.postgresql/root.crt` and client certificates are used, and `verify-*` without a root certificate fails). `prefer`/`allow` reconnect instead of falling back on the same socket, and don't retry when the server is unreachable. The connect timeout follows psycopg (`connect_timeout`, then the `connectTimeout` option, then `PGCONNECT_TIMEOUT`, then 130 s; minimum 2 s). TCP keepalive is on. libpq options pg can't honor (e.g. `hostaddr`, `target_session_attrs`) are ignored with a warning, the ones that demand a protection pg can't enforce are refused (see 67), and several hosts in `host` are refused. Besides parsedmarc's `sslmode` and `sslrootcert`, `PostgreSQLClient` takes `sslcert` and `sslkey`, which like them override the connection string's values. The unverified-server warning considers the host tsdmarc connects to (`host`, `PGHOST`), not `hostaddr`/`PGHOSTADDR`."
- **40** — reword the PostgreSQL part: "… a malformed Splunk, webhook, Loki or download URL gives parsedmarc's fixed `(details withheld because they may include credentials)` message; for PostgreSQL, as in parsedmarc 11.2.2, a malformed `connection_string`, one whose URI looks like it has an unencoded `@` or `/` in the user name or password, and every connection or table creation failure with a connection string get fixed messages (with the server's SQLSTATE only), and the startup TLS warning names nothing from the string." Add to the "beyond that" part: "the errors of tsdmarc's own libpq rules (bad `sslmode`, missing root certificate, refused options, several hosts) are withheld the same way, and so is the `prefer` fallback warning."
- **67** — reword the sentences about the default: drop "the default stays libpq's `prefer` so parsedmarc configurations keep working against servers without TLS" (both now default to `require`). Keep: "When `prefer` falls back to plain text the line is a warning, not a debug message, and recommends `sslmode=verify-full`" and the rest of 67 unchanged.
- **68** — mostly obsolete. Remove the INET → NULL, INTEGER clamp and SMTP TLS date normalization sentences (parsedmarc 11.2.2 rejects those values at parse time, area A; whatever still reaches PostgreSQL and is refused is a `PostgreSQLRejectedReport`, as upstream). New wording: "**PostgreSQL values.** NUL, which PostgreSQL rejects in `text`, `text[]` and `jsonb`, is stored as U+FFFD (as in parsedmarc 11.2.2). Any unexpected error during a save becomes `PostgreSQLError` (parsedmarc lets a `TypeError` escape and end the run), and `PostgreSQLError`, `PostgreSQLRejectedReport` and `AlreadySaved` messages pass through `sanitizeForLog()`, because PostgreSQL quotes the rejected value, with the original error in `cause` (the connection and table creation errors are never chained, as in parsedmarc)."
- **72** — `PostgreSQLRejectedReport` handling is now parsedmarc's (logged and skipped; output error only with `fail_on_output_error`); no change to the text needed beyond noting it if the item lists PostgreSQL behaviors.
- **73** — reword the `[postgresql]` part: "`[postgresql]`: `sslcert`, `sslkey` and `query_timeout` (`sslmode` and `sslrootcert` are parsedmarc's since 11.2.2); like those, `sslcert`/`sslkey` also apply with `connection_string` and override it, and `query_timeout` applies either way." Remove "the four TLS keys are ignored with `connection_string`, with an error in the log".
- **New (optional, small)**: `sslrootcert=system` without `sslmode` defaults to `verify-full` (libpq's own rule); parsedmarc passes `sslmode=require`, which libpq refuses with `sslrootcert=system`. Could go into 28 (included in the wording above).

### 3. Docs / config keys

- `[postgresql] sslmode`, `sslrootcert` (also with `connection_string`), validation message; `sslcert`/`sslkey` now also with `connection_string`; env `TSDMARC_POSTGRESQL_SSLMODE` etc. via the generic mapping.
- Default `sslmode=require` (breaking for servers without TLS: set `sslmode = disable`/`prefer`) — needs a "Compatibility:" note in the `@tsdmarc/postgres` and `@tsdmarc/cli` changesets.
- `PostgreSQLRejectedReport` (API docs for `@tsdmarc/postgres`), the unverified-server warning, the withheld error texts, the unencoded-`@` refusal (percent-encode `%40`/`%2F`).
- `SSL_MODES`, `DEFAULT_SSL_MODE` exports.
- Package README updated (`packages/postgres/README.md`); apps/docs PostgreSQL page needs the same.

### 4. Upstream tests not ported (or adapted)

Ported to `postgres/src/index.test.ts`, `helpers.test.ts`, `connection.test.ts`, `tls-declined.test.ts`, `cli/src/postgres-cli.test.ts`, `cli/src/config.test.ts`.

- `test_installed_psycopg_binds_module_and_type_submodules`, `TestNulReplacement.test_connect_registers_binary_then_text_nul_safe_dumper`, `test_real_psycopg_parent_dumpers_reject_or_keep_nul`, `test_real_psycopg_dumps_str_and_str_list_without_nul`: psycopg dumper machinery; replaced by tests of `withoutNul()` on strings and `TEXT[]` items and of the bound JSONB text.
- `test_keyboard_interrupt_is_not_swallowed`, `test_connection_is_closed_on_keyboard_interrupt_during_setup`: no KeyboardInterrupt in JS.
- `test_connection_is_closed_when_its_setup_fails`, `test_close_error_after_a_setup_failure_is_dropped`, `test_connection_is_not_closed_when_setup_succeeds`: no setup step between connect and use with pg (P7 equivalent); the CLI's close-on-`createTables()`-failure is ported (`test_client_is_closed_when_create_tables_fails`).
- `test_real_psycopg_surrogate_password_is_withheld`: pg encodes a lone surrogate as U+FFFD without error; the "non-driver error" path is tested with `TypeError`/`RangeError`/non-`Error` throws and, end to end in the CLI, with a port out of range (`test_driver_boundary_error_is_not_chained`).
- `test_real_psycopg_overlong_host_label_is_withheld`: would need DNS; covered by the generic withheld-with-a-connection-string tests.
- `test_unencoded_at_is_refused_on_reconnect`: adapted (private string can't be swapped): a refused string fails on every `connect()` and no pg client is created.
- `test_real_parser_agrees_with_the_rule_table`: run against tsdmarc's libpq URI parser (found and fixed the host-list parse).
- `test_warning_for_remote_host_without_verification` hostaddr cases and the `PGHOSTADDR` cases of `test_warning_masks_a_host_with_an_at_sign` / `test_warning_host_and_mode_come_from_the_environment`: inverted/omitted, tsdmarc doesn't support `hostaddr` (see 28).
- `test_real_psycopg_sends_nothing_after_tls_is_declined`: ported with the real pg driver and a Node fake server answering `N` (`tls-declined.test.ts`).
- None of the PostgreSQL tests depend on area A; the old tests that parsed a sample with a count beyond 2^53 were replaced by hand-built reports, so area A's parse-time rejection won't break them.

## Elasticsearch / OpenSearch (`packages/elasticsearch`, `packages/opensearch`, `packages/search-common`, CLI hosts errors)

### 1. Changes

- `search-common/src/documents.ts`: `INDEX_MAPPINGS` is now a literal copy of parsedmarc's `_AGGREGATE_MAPPINGS`, `_FAILURE_MAPPINGS`, `_SMTP_TLS_MAPPINGS` (byte-for-byte, key order included: `sample.properties.date` before `headers`, `headers.type: "object"`). `INDEXED_SAMPLE_HEADERS` is exactly upstream's 29 names (dropped tsdmarc's extra `delivered-to`, `dkim-signature`, `list-id`, `received-spf`, `sender`, `user-agent`, `x-originating-ip`). `AGGREGATE_REPORT_DOC` declares `original_timespan_seconds` and `message_count` as `long` (upstream `Long()`; was the bare `Integer` class, i.e. undeclared), so `DOCUMENT_MAPPINGS.aggregate` has them and `message_count` is cleaned with `int()` (bigints kept exact).
- `search-common/src/dsl.ts`: new scalar type `long` (serialized like `integer`, `pyInt`); removed the schema-derived `indexMapping()`/`indexProperties()` and `ObjectField.indexMapping`; `dataStreamMapping()` is `_with_timestamp_mapping()` (copy, `@timestamp` added, argument untouched).
- `search-common/src/python.ts`: `isDateError()` (DateParseError, RangeError, any `ValueError`), the port's `except (ValueError, OverflowError)`.
- `elasticsearch/src/elastic.ts`, `opensearch/src/opensearch.ts` (same changes in both):
  - Index cap (E3): overflow records go to the report's first dated index without calling `createIndexes` again; one warning after the loop, upstream text: `{n} records of report {sanitize(str(report_id))} were saved to {first_index} instead of their own dated index: a report may create at most {limit} indexes`. `maxIndexesPerReport` kept (default 31, `0` = no limit; the warning names the configured limit). With a resumed partial report (D76) only records written in this attempt are counted.
  - E6: an unparseable sample `Date` raises `InvalidFailureReport("Invalid sample Date: <sanitized message>")` (chained, like `from error`) before the duplicate search.
  - E5: `From`/`To`/`Reply-To` with no address are deleted from `headers` (were set to `null` and dropped by serialization; same document) — same loop shape as upstream.
  - 1.0.2 pieces (identical hunks to `fix/pre-backport-bugs`, applied with `git apply` so the merge is clean): empty sample header names skipped; OpenSearch `nodeUrl()` wraps `new URL()` and throws `ValueError("Could not parse URL '<masked>'")`; matching tests in elastic/opensearch tests and the `inspect()` check in `cli/src/outputs.test.ts`.
- `cli/src/outputs.ts` (E9 / review-cli D): `setSearchHosts()` turns any `ValueError` from `setHosts()` into `HostsSettingError` (extends `OutputClientError`, name `RuntimeError`): `Elasticsearch: could not build a client from the hosts setting (details withheld because they may include credentials; URL-encode special characters in the password, or use the separate user and password settings)` (same for OpenSearch), no cause. Any other ES/OS set-up error (incl. a `ValueError` from `migrateIndexes`) becomes `<label>: redactUrlCredentials(message)` without a cause (was `chain()` with cause). Other outputs still use `chain()`.
- Parity data (borschow.com failures): `packages/{elasticsearch,opensearch}/src/test/expected.json` were recorded by `scripts/generate-expected.py` from the fixtures _before_ the base commit regenerated `fixtures/` with the new IPinfo MMDB. The tests read the report from the regenerated fixture (`as_name` `JSC "TIMEWEB"`) but compared with documents recorded from the old one. Fixed by regenerating `expected.json` with parsedmarc 11.3 (`TZ=UTC PARSEDMARC_SOURCE=/home/anon/tsdmarc/upstream/parsedmarc .venv/bin/python -I packages/<pkg>/scripts/generate-expected.py`). The recorded requests now carry upstream's mappings, so `test/expected.ts` no longer injects tsdmarc's mappings into index-create and template bodies (the "date mappings" deviation is gone); `invalid_xml` and `rfc8460` parity cases pass too (they replay the fixture report, not tsdmarc's parse).
- New recorded cases in both `generate-expected.py`: `aggregate/index cap` (40 daily records), `aggregate/index cap monthly`, `failure/header with an empty name`, `failure/dotted header names`, `failure/empty address headers`, `failure/unparseable sample date`, `create_indexes mappings`, `create_indexes empty settings mappings` (= OpenSearch `test_empty_settings_send_mappings_only`), `create_indexes failure mappings`, `create_data_streams mappings`. `parity.test.ts`/`wire.test.ts` pass `options.mappings` for the "others" cases.
- READMEs of `@tsdmarc/elasticsearch` and `@tsdmarc/opensearch`: new "Field mappings" section; Notes bullets on mappings/headers/dots/index cap rewritten (no longer differences, except `maxIndexesPerReport`).

### 2. Differences from parsedmarc (architecture/README.md)

- **17**: unchanged, except it may add: "`message_count` and `original_timespan_seconds` are `long` fields, as in parsedmarc 11.2.2 (bigints kept exact)." No other change.
- **40**: replace the CLI part with: "the CLI's Elasticsearch and OpenSearch set-up fails with parsedmarc 11.3's fixed `<Elasticsearch|OpenSearch>: could not build a client from the hosts setting (details withheld because they may include credentials; URL-encode special characters in the password, or use the separate user and password settings)` when `setHosts()` raises a `ValueError` (an unparseable `hosts` URL, but also a CA file with an `http` host, `api_key` with `user`/`password`, or an OpenSearch timeout ≤ 0, as in parsedmarc), and any other set-up error as `<label>: <message with URL credentials masked>`, neither with a cause." The library keeps `ValueError("Could not parse URL '<masked URL>'")` from `setHosts()`/`createClient()` of both packages (elastic_transport's message, masked; opensearch-py would raise urllib's `Port could not be cast…`).
- **43**: unchanged. (Empty header names are now skipped as in parsedmarc 11.2.2: not a difference.)
- **74**: new wording: "**Elasticsearch and OpenSearch indexes.** As in parsedmarc 11.2.2, one aggregate report spreads over at most 31 dated indexes (records past it go to the report's first index with their own dates, and one warning says how many), and new indexes and data stream templates get parsedmarc's mappings (`INDEX_MAPPINGS`: date detection off, date fields declared, only parsedmarc's list of `sample.headers` indexed). tsdmarc keeps the limit configurable (`maxIndexesPerReport` in `SaveOptions`, `[elasticsearch]`/`[opensearch] max_indexes_per_report`; `0` removes it; it doesn't apply with `useDataStreams`). Concurrent saves to a new index no longer fail: parsedmarc checks `exists()` and then calls `create()`, so the second of two writers gets `resource_already_exists_exception` and its report fails halfway through its records (a retry then finds the saved part and raises `AlreadySaved`; see 76 for how tsdmarc resumes such a report); `createIndexes()` uses the index another writer created, and any other create error still raises `ElasticsearchError`/`OpenSearchError`. With `useDataStreams`, the index template's `_meta.description` names tsdmarc, and the stream set-up is remembered per client and template (parsedmarc: one set of names per process, cleared by `set_hosts()`). An alias that holds a stream's name is reported with the same clear error as a concrete index (`cannot create the data stream <name>: an index or alias with that name already exists`), where Elasticsearch's `illegal_argument_exception` reached parsedmarc's log as is."
- **75**: drop the `From`/`To: undisclosed-recipients:;` sentence and the dots-in-header-names sentence (parsedmarc 11.2.2 does both). Keep: element with children written as `str()` in text/keyword fields and in `match_phrase` (after area A scalarizes aggregate fields at parse time this only matters for hand-built reports and failure/SMTP TLS data — integrator to check), and `pct`/`sending_mta_ip`/`receiving_ip` dropped with a warning (area A now rejects non-IP SMTP TLS addresses at parse time; keep the sentence for hand-built reports or reword).
- **76**: drop "A failing duplicate search of a failure report raises `ElasticsearchError`/`OpenSearchError` like the other report types" (parsedmarc 11.2.2 does it too). Rest unchanged.
- No new difference. Note for the integrator: parsedmarc 11.3's `human_timestamp_to_datetime()` refuses timestamps over 128 characters (`Timestamp is longer than 128 characters`); tsdmarc's core doesn't yet (area A/E, `utils/timestamps.ts`), so `Invalid sample Date: …` for an overlong Date carries a different detail (`Python int too large to convert to C int` for `'1'*200`).

### 3. Docs / config keys

- Elasticsearch and OpenSearch docs pages: add a "Field mappings" section (text is in the two package READMEs, adapted from upstream's `docs/source/{elasticsearch,opensearch}.md`): date detection off; declared dates `date_range`, `date_begin`, `date_end`, `arrival_date`, `@timestamp`, `sample.date`; `message_count`/`original_timespan_seconds` are `long`; the 29 indexed sample headers; every header kept in `_source` lower-cased with `.`→`_`, empty From/To/Reply-To left out; how to make another header searchable (Elasticsearch: `dmarc_failure@custom` component template for a stream or an index template matching `dmarc_failure-*`; OpenSearch: index template for dated indexes, `PUT dmarc_failure/_mapping` after each rollover for a stream, since its template composes no component template); existing indexes keep their mappings; a stream's next backing index after a rollover gets them.
- Dated-index section: "A single aggregate report creates at most 31 dated indexes (`maxIndexesPerReport`): later records go to the report's first dated index with their own dates, and a warning is logged. Data streams are not affected." (upstream's paragraph also mentions rejecting dates > 2 days in the future: area A.)
- Data stream section: the template gets the same field mappings as the dated indexes (no longer "only `@timestamp`").
- CLI docs: the fixed hosts-setting error message. No new config keys.

### 4. Upstream tests not ported / adapted

- `test_no_document_class_binds_a_bare_field_class`: Python DSL-specific (the schemas are data here); covered by `test_count_fields_are_mapped_as_long`.
- `TestAggregateAttributesDoNotReachTheDocument`, `TestAggregateScalarFieldsReachTheDocumentAsScalars` (ES and OS): depend on area A's scalarized aggregate parsing; port after A lands.
- `test_failure_mapping_declares_every_header_the_dashboards_query`: already in `search-common/src/documents.test.ts` ("maps every header the shipped dashboards use", scans `dashboards/`).
- `TestCreateIndexes`/`TestCreateIndexesServerless` body changes, OpenSearch `test_empty_settings_send_mappings_only`: covered by the recorded parity/wire cases (`create_indexes mappings`, `create_indexes empty settings mappings`, …) plus the existing serverless tests.
- `test_search_exception_wraps_to_{elasticsearch,opensearch}_error`: already present ("reports a failing duplicate search of a failure report as …Error").
- `test_overlong_sample_date_is_invalid_failure_report`: ported (asserts class and that nothing was sent; message differs until the 128-char check lands, see above).
- `TestAggregateIndexCap` uses mocks of `create_data_streams`; ported against the fake client instead.

## Commits and changesets

- `.changeset/loganalytics-11-3.md`, `splunk-smtp-tls-log-order.md` (tsdmarc), `elasticsearch-11-3.md`, `opensearch-11-3.md`, `postgres-11-3.md`, `cli-outputs-11-3.md`: all minor, with Compatibility notes (PostgreSQL `require` default in both the postgres and cli changesets).

## Test status at the end of area D

- postgres 359/359, loganalytics 41/41, search-common 62/62, elasticsearch 347/347 (incl. `borschow.com`, `invalid_xml`, `rfc8460` parity), opensearch 363/363.
- cli 503/505: the two `e2e.test.ts` failures are baseline (areas A/E).
- tsdmarc core: only the baseline failures (areas A/B).
- `pnpm check`, `pnpm type-check`, `pnpm build:packages` clean.

## Open questions for the integrator

1. PostgreSQL `hostaddr` is unsupported, so the unverified-server warning checks `host`/`PGHOST` only (upstream's hostaddr cases inverted in tests; see 28).
2. `sslrootcert=system` without `sslmode` keeps libpq's `verify-full` default (parsedmarc passes `require`, which libpq refuses).
3. parsedmarc 11.3's 128-character timestamp cap (`human_timestamp_to_datetime`) is not in the core yet (area A/E): `Invalid sample Date: …` carries a different detail for overlong dates.
4. After area A lands: port `TestAggregateAttributesDoNotReachTheDocument` / `TestAggregateScalarFieldsReachTheDocumentAsScalars` (ES and OS) and re-check whether difference 75's "element with children as str()" and "bad pct/IP dropped" sentences still matter beyond hand-built reports.
