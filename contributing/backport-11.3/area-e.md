# Area E: reverse DNS budget, IP database cache, dedup key and seen cache

Branch `backport/area-e`. Upstream: `parsedmarc/__init__.py` `_ReverseDNSBudget`, `_enrich_record_source`, `_aggregate_report_dedup_key`; `parsedmarc/utils.py` `_ip_db_cache_dir*`, `_cached_ip_db_problem`, `load_ip_db`; `parsedmarc/config.py` `SeenReportCache`.

## 1. Changes

### Reverse DNS budget (`utils/ip-info.ts`, `aggregate.ts`, `config.ts`)

- `ReportLookupBudget` is replaced by `ReverseDnsBudget` (port of `_ReverseDNSBudget`: `secondsLeft`, `totalSecondsLeft`, `memo`, `exhausted`, plus tsdmarc's `lookupsLeft`) and `enrichRecordSource()` (port of `_enrich_record_source`). Exported from `index.ts` (`ReverseDnsBudget`, type `ReverseDnsBudgetLimits`) because `parseReportRecord()` is public and takes one.
- Behavior as upstream: memo by lowercase IP (every distinct IP, also offline/exhausted ones); the whole `getIpAddressInfo()` call is timed (reverse DNS map/PSL downloads and IPinfo API included) and charged after it returns; no PTR or ≥ `SLOW_REVERSE_DNS_SECONDS` → failed-or-slow budget; every lookup → total budget; checked in order failed-or-slow, total, then tsdmarc's lookup count; after exhaustion `offline: true` and `cache: null` (IPinfo API still asked); with `config.offline` the lookup runs offline with the cache and is neither charged nor counted. Warnings are upstream's text, with the configured value formatted like `f"{x:.0f}"` (round half to even).
- `getIpAddressInfo()` is back to upstream's shape: the `lookupBudget` option is gone (its class was never exported), the cache write no longer depends on the budget.
- `aggregate.ts`: only the enrichment call site and budget object changed (`parseReportRecord(record, config, isRfc9990, dnsBudget)`, one budget per report created before the list/single-record branch, as upstream passes one to `_parse_report_records` for both). A `parseReportRecord()` call without a budget gets its own (upstream `_parse_report_record` does the same).
- The budget's clock is `reverseDnsClock.monotonic` (seconds, `performance.now()`), replaceable in tests like upstream patches `time.monotonic`.
- Config (decisions):
  - `maxFailedLookupTimePerReport` (new, default `DEFAULT_MAX_FAILED_LOOKUP_TIME_PER_REPORT` = `MAX_FAILED_REVERSE_DNS_SECONDS_PER_REPORT` = 120).
  - `maxLookupTimePerReport` keeps its name and default (600 = `MAX_REVERSE_DNS_SECONDS_PER_REPORT`), now the total budget with upstream's semantics.
  - `maxLookupsPerReport` (100,000) kept as a tsdmarc extra: counts online lookups (not memo hits, not offline), checked after each lookup, ends lookups like the time budgets with `Reverse DNS lookups for this report reached <n> source IPs; the remaining records are enriched from the local IP database and reverse DNS map only`.
  - `maxFailedLookupsPerReport` is `@deprecated` and **ignored** (a failure count doesn't map onto a time budget, and mapping it would make a count look like seconds); still accepted by `createParserConfig()`, `DEFAULT_MAX_FAILED_LOOKUPS_PER_REPORT` kept and deprecated. The CLI logs a warning when the key is set.
  - `0` disables each of the three limits (upstream's constants can't be disabled).
  - `SLOW_REVERSE_DNS_SECONDS` stays a fixed constant (not configurable).
- CLI: `[general] max_failed_lookup_time_per_report` (non-negative int, like `max_lookup_time_per_report`; env `TSDMARC_GENERAL_MAX_FAILED_LOOKUP_TIME_PER_REPORT` through the generic mapping), passed to the parser config; `max_failed_lookups_per_report` still parsed and validated, warns `[general] max_failed_lookups_per_report is deprecated and no longer used; reverse DNS failures are limited by max_failed_lookup_time_per_report (seconds)`.

### IP database cache (`utils/ip-info.ts`, G2)

- Ported `_ip_db_cache_dir_candidate` (`ipDbCacheDirCandidate(platform?)`, exported for tests), `_ip_db_cache_dir_problem` (`ipDbCacheDirProblem()`, exported for tests), `_ip_db_cache_dir`, `_existing_ip_db_cache_dir`, `_cached_ip_db_problem` and `load_ip_db`'s new flow, with upstream's messages; `ipDbCacheState` holds `_IP_DB_CACHE_DIR` (exported for tests, not from `index.ts`).
- Directory name `tsdmarc`: `$XDG_CACHE_HOME/tsdmarc` (absolute only), `~/.cache/tsdmarc`; Windows `%LOCALAPPDATA%\tsdmarc\cache` (else `~\AppData\Local\tsdmarc\cache`), XDG ignored there. `os.homedir()` throwing or empty → `~` (relative), refused like Python's unexpanded `~`.
- Never chmods an existing directory (tsdmarc used to `chmod 700` its own); refuses relative, non-directory/symlink, other owner (`process.geteuid()`), group/other-writable (`& 0o022`; tsdmarc used `0o077`), not writable (`fs.access W_OK`). Problem text `it cannot be created (<PyClass>: <strerror>)` maps Node error codes to Python's OSError subclass and strerror (EEXIST → `FileExistsError: File exists`, ...).
- Fallback: `fs.mkdtemp(<tmpdir>/tsdmarc-)` (0700), removed on `process.once('exit')`, with upstream's warning; `mkdtemp` failure → `Failed to create a temporary IP database cache: <message>` and the bundled copy, no download. The old `<tmpdir>/tsdmarc-<uid>` fallback is gone.
- Offline / `alwaysUseLocalFile`: nothing created, nothing warned (debug `Not looking for a cached IP database in <dir>: <problem>`), the remembered directory reused.
- Cached copy: `lstat`; symlink / not a regular file / other owner → `Ignoring the cached IP database at <path>: <problem>` and the bundled copy. The lookup-time fallback in `openIpDatabase()` uses the same checks silently.
- Non-MMDB download: `Downloaded IP database is not a valid MMDB file` (warning), the previous cached copy kept and used. tsdmarc validates the body in memory before writing (upstream writes the temp file, then opens it); the atomic write (unique `wx` 0600 temp file + rename) is kept.

### Dedup key and seen cache (`report-email.ts`, `config.ts`, G4)

- `aggregateReportKey()` is always the SHA-256 hex of `pyJsonDumps([org, id, domain])` (ensure_ascii, `", "`), byte-identical to `_aggregate_report_dedup_key` (checked against Python for `("o","i",None)` and a non-ASCII/lone-surrogate case). The 1,024-character threshold is gone.
- `newSeenAggregateReportIds()` → `maxLen` 100,000 (was 100,000,000). `ExpiringDict` already swept on `set()` and moved re-set keys to the tail.

### Tests

- `utils/ip-info.test.ts`: `TestReverseDNSBudget` (6 of 8 upstream tests + tsdmarc extras: default constants, check order, `maxLookupsPerReport`, offline not counted, no cache read/write + IPinfo API after exhaustion, fresh budget per report, `0` disables / deprecated key ignored, lowercase memo); the old "network lookups per report" / "lookup time per report" blocks were replaced. `TestLoadIpDb`: all 18 new upstream tests plus the updated existing ones and `ipDbCacheDirProblem` checks. "unusable enrichment sources": new non-MMDB message.
- `report-email.test.ts`: `TestAggregateReportDedupKey` (3) and the existing key test updated to Python's digests.
- `config.test.ts`: `TestSeenReportCache` (4).
- CLI `config.test.ts` (new key default 120, deprecation warning), `env.test.ts` (new env var).
- CLI `e2e.test.ts`: the spawned CLI gets `XDG_CACHE_HOME`/`LOCALAPPDATA` under its temp output directory. It runs `--offline`, and offline runs use a cached download before the bundled copy (upstream does the same), so a stale `~/.cache/tsdmarc/ipinfo_lite.mmdb` from an earlier online run gave `as_name` `JSC TIMEWEB` instead of the fixture's `JSC "TIMEWEB"`. That was the area-E part of the baseline e2e failure; what remains is area A (`invalid_xml` `header_from`, `rfc8460` `mx_host_patterns`).

### Package READMEs

`packages/tsdmarc/README.md` and `packages/cli/README.md` limit tables updated (new key, deprecated key).

## 2. Differences from parsedmarc

- **16** — reword: "The IP database reader is reused while the file is unchanged (parsedmarc reopens it per lookup). The download cache follows parsedmarc (per-user directory with the same ownership, mode and symlink checks, a per-run temporary directory when it is unusable, nothing created offline) but is named `tsdmarc`: `$XDG_CACHE_HOME/tsdmarc`, `~/.cache/tsdmarc` or `%LOCALAPPDATA%\tsdmarc\cache`, and the temporary directory is `<tmpdir>/tsdmarc-*`. A download is checked as MMDB in memory before it is written; it is written through a unique temp file and `rename`. `configureIpinfoApi()` is async. Reloading the reverse DNS map or the PSL overrides builds the new data aside and swaps it in, so concurrent lookups keep seeing the old data (parsedmarc clears it before downloading), and concurrent reloads share one download." (Optional detail: `Failed to create a temporary IP database cache:` quotes the JS error message, not Python's `[Errno n] ...`.)
- **49** — unchanged.
- **59** — reword the first sentence: "`aggregateReportKey()` is parsedmarc's `_aggregate_report_dedup_key()` (SHA-256 of the JSON of org name, report ID and policy domain, ASCII case folded)." — drop "written without spaces … keeps it whole". Reword the `ExpiringDict` sentence: "`ExpiringDict` drops expired entries on every `set()` for every cache (parsedmarc 11.3's `SeenReportCache` does so only for the seen-report cache), …". Rest unchanged.
- **64** — rewrite the limits part: "The reverse DNS budget per aggregate report is parsedmarc's (`_ReverseDNSBudget`), with its limits configurable: `ParserConfig.maxFailedLookupTimePerReport` (120 s of lookups that find no PTR or take ≥ 1 s) and `maxLookupTimePerReport` (600 s of all lookups), `0` = no limit; parsedmarc's are fixed constants. tsdmarc adds `maxLookupsPerReport` (default 100,000 online lookups per report), which ends the lookups the same way with `Reverse DNS lookups for this report reached <n> source IPs; the remaining records are enriched from the local IP database and reverse DNS map only`. `maxFailedLookupsPerReport` is deprecated and ignored." Keep the `sanitizeForLog()` debug line and `source_ip` validation sentences. Drop "Within a report, an IP whose result the shared cache doesn't keep … looked up once" (now upstream's memo).
- **65** — reword to only: "A database that can't be opened logs one warning and lookups fall back to the cached download, then the bundled copy; parsedmarc raises on each lookup." (The non-MMDB download part is upstream now.)
- **66** — unchanged (an `InvalidIPinfoAPIKey` from the API, still asked after the budget is spent, still ends the report).
- **73** — in `[general]`: replace `max_failed_lookups_per_report` with `max_failed_lookup_time_per_report`, and add "`max_failed_lookups_per_report` is deprecated and ignored with a warning".
- No new item needed.

## 3. Docs / config keys to document

- `apps/docs/src/content/docs/guides/configuration.md` (rows at `max_lookups_per_report` … `max_lookup_time_per_report`): add `max_failed_lookup_time_per_report` (int, `120`), reword `max_lookup_time_per_report` (all reverse DNS lookups, parsedmarc's limit made configurable), mark `max_failed_lookups_per_report` deprecated/ignored; `max_lookups_per_report` wording ("enriched from the local IP database and reverse DNS map only").
- `guides/library.md` (`maxLookupsPerReport` … rows): add `maxFailedLookupTimePerReport`, deprecate `maxFailedLookupsPerReport`.
- `guides/security.md` "Work per report": two time budgets (120 s / 600 s), IPinfo API still used, cache bypassed after exhaustion; the IP database cache paragraph (per-user dir checks, temp fallback, Windows `%LOCALAPPDATA%\tsdmarc\cache`).
- `guides/migrating-from-parsedmarc.md` "Report and work limits": list `max_failed_lookup_time_per_report`; the two time limits now exist in parsedmarc as constants.
- `guides/environment-variables.md`: `TSDMARC_GENERAL_MAX_FAILED_LOOKUP_TIME_PER_REPORT` if keys are listed there.
- Any page that names the cache location (`%LOCALAPPDATA%\tsdmarc` → `%LOCALAPPDATA%\tsdmarc\cache`; no `<tmpdir>/tsdmarc-<uid>` fallback).

## 4. Upstream tests not ported, or adapted

- `TestReverseDNSBudget.test_source_ip_zone_id_is_stripped` and `test_source_ip_that_is_not_an_ip_after_stripping_is_skipped`: zone-ID stripping is area A (`stripZoneId()` in `parseReportRecord`), not ported here.
- `test_records_without_a_budget_share_one`: tsdmarc has no `_parse_report_records`; adapted to one `ReverseDnsBudget` passed to five `parseReportRecord()` calls.
- Budget tests use a fake clock advanced by the fake DNS instead of `time.sleep` and patched module constants; the limits are set through the config. Timeouts are faked as SERVFAIL (an immediate failure), since a faked `ETIMEOUT` makes the ported resolver loop retry in real time; both give `reverse_dns: None`.
- `testOfflineIgnoresCachedCopyOwnedByAnotherUser` / `testCacheDirOwnedByAnotherUserIsNotUsed`: `vi.spyOn(process, 'geteuid')`. `testSaveFailureFallsBackToBundledCopy` / `testTemporaryDirectoryFailureFallsBackToBundledCopy`: spies on `fs/promises` `rename` / `mkdtemp`.
- `testWorldWritableCacheDirOfflineUsesBundledCopy`: "no new temp dirs" checked with a `mkdtemp` spy instead of listing `<tmpdir>` (other test files create `tsdmarc-*` dirs in parallel).
- `testHomelessCacheDirUsesTemporaryDirectory`: `os.homedir()` made to throw (Python patches `expanduser`); no `chdir` (not available in vitest workers), the relative `~` is checked not to exist in the cwd.
- `testWindowsCacheLocation`: `ipDbCacheDirCandidate('win32')` compared with `path.win32.join` (Python patches `os.name`).
- POSIX-only tests are `skipIf(win32)` (symlink, ownership, mode); `testReadOnlyCacheDirIsNotUsed` also skips as root, like upstream.
- `TestSeenReportCache`: no `set_time` argument in `ExpiringDict`, so fake timers; the `isinstance(SeenReportCache)` checks become `maxLen`/`maxAgeSeconds` checks on the factory and the module default.

## 5. Open points

- `getIpAddressDbRecord()`'s `skipApi` option (tsdmarc-only, public) is no longer used internally; left in place to avoid an API change.
- `getReverseDns()`'s `onError` option (added for the old failure counter) is likewise unused internally now; left in place.
