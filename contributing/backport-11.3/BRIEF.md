# Backport of parsedmarc 11.3.0 / mailsuite 2.3.7 / mail-parser 4.9.0 — shared brief

This file is temporary (deleted before the PR is merged). Every agent working on the backport reads it first.

## Sources

- parsedmarc: `upstream/parsedmarc` is now checked out at `origin/master` (8c7e5f5 = 11.3.0 + IPinfo MMDB updates + map-script changes that are out of scope). The previously ported commit is `7bbc405` (11.2.1). Read changes with `git -C upstream/parsedmarc diff 7bbc405 HEAD -- <path>`; `CHANGELOG.md` there summarizes 11.2.2 and 11.3.0. NOTE: `upstream/` is gitignored and lives only in the main checkout `/home/anon/tsdmarc/upstream`; from a worktree read it by absolute path.
- mailsuite: `upstream/mailsuite` at tag 2.3.7 (previous: `3bd6283`, 2.3.4).
- mail-parser: `upstream/mail-parser` (tags 4.8.0 … 4.14.0). Target is **4.9.0** (`git -C upstream/mail-parser diff 4.8.0 4.9.0 -- src`).
- Fixtures venv (`/home/anon/tsdmarc/.venv`, Python 3.14): parsedmarc 11.3.0, mailsuite 2.3.7, mail-parser 4.9.0, xmltodict 1.1.1 (was 1.0.4), lxml 6.2.1 (was 6.1.3), dnspython 2.9.2, maxminddb 3.3.0. Use it to check Python behavior (`.venv/bin/python -I -c ...`). `fixtures/` and the differential corpora under `packages/*/src/**/__fixtures__` are already regenerated on the base commit; a fixture test that fails means the port is wrong.

## Ground rules (from CLAUDE.md, AGENTS.md, architecture/README.md — read them)

- 1:1 with parsedmarc: same results, output, error classes, log levels and exact message text ("parsedmarc" → "tsdmarc" only where it names the product). Python semantics: `len()` counts code points (not UTF-16 units), UTF-8 sizes of `str` use surrogatepass (lone surrogate = 3 bytes), `{:,}` thousands separators, `%g`, `isoformat()` with `+00:00`, `repr()` of values.
- Type check with `tsrs` (`pnpm type-check`), never tsc. `pnpm fix` before committing. Colocated vitest tests; mock only at SDK/network boundaries and assert on what is sent; no real network.
- Port the new upstream tests of your area (keep their names recognizable). Python-memory-specific tests (refcycles, `tracemalloc`, pickling, temp result files) are adapted or skipped with a one-line reason in your notes.
- Commits: signed (the repo is configured for it; check `git log --show-signature -1`), no Claude/AI attribution or `Co-Authored-By` trailers, messages written as the user would. Do not push, do not open PRs, do not publish.
- Add a changeset (`.changeset/*.md`, written by hand is fine) per published package you change, **minor** bump, user-facing text with a short "Compatibility:" note where behavior changes.
- Do NOT edit `architecture/README.md`, `CLAUDE.md`, `NOTICE`, `apps/docs` or the migration plan: the integrator rewrites them at the end. Instead keep `contributing/backport-11.3/<your-area>.md` up to date with: (1) every change you made, (2) for each "Differences from parsedmarc" item (by number) whether it is now obsolete, needs rewording (give the new wording), or a new difference must be added (give the text), (3) docs pages / config keys that need documenting, (4) upstream tests not ported and why.

## Decisions already taken (approved by the user)

General: where parsedmarc now has its own fix for something tsdmarc already hardened, adopt parsedmarc's values, behavior and messages, and drop or shrink tsdmarc's difference. Keep a tsdmarc extra only when it is stricter and changes nothing for valid reports. Limits stay configurable in `ParserConfig` (and INI/env in the CLI) with parsedmarc's defaults; options that become redundant stay accepted but are marked `@deprecated` (no API break). Version bump: minor.

- XML limits: depth 100, nodes 1,000,000 (`maxXmlDepth`/`maxXmlNodes` defaults), new tag-length 65,536 and the `=` pre-count, recovery counting pass, upstream messages and check order.
- Report size cap: `MAX_DECOMPRESSED_REPORT_SIZE` 32 MiB (extract, uncompressed input, `parseReportFile`, SMTP TLS) with upstream messages; the 10 MiB cap for bzip2/LZMA/Zstandard zip members stays (stricter extra). `maxEmailSize` (50 MiB) and `maxExpandedEmailSize` stay.
- Normalization over 250,000 records: adopt upstream's outcome (report not split, `timespan_requires_normalization: false`, upstream warning text, decided before any record is parsed), but the threshold also applies tsdmarc's weighted row estimate so heavy records fall back to "not normalized" instead of being rejected. Span > 366 days / negative and dates > 2 days in the future are rejected as upstream (fixed constants, exported).
- Reverse DNS budget: upstream's two budgets (120 s failed-or-slow, 600 s total, 1 s "slow"), per-report memo by lowercase IP, after exhaustion `offline` and no cache, upstream warnings. `maxLookupsPerReport` stays as an extra; `maxFailedLookupsPerReport` becomes deprecated; `maxLookupTimePerReport` maps to the 600 s total; add a config key for the 120 s budget.
- Dedup key: always SHA-256 of Python-`json.dumps`-equivalent text (ensure_ascii, `", "` separators) exactly like upstream; seen-report cache max 100,000.
- Email structure limits: port `mailsuite.utils.check_message_limits` into the py-email feed parser (depth 100, boundary tests 20,000,000, header field 65,536, address headers 262,144, parts 10,000, header lines 100,000 counted per block, epilogue re-check), export `MessageLimitExceeded`, wrap as upstream (`Message rejected: …`, `Sample message rejected: …`). Drop the `--`-line pre-count. New config keys with mailsuite defaults.
- mail-parser 4.9.0 port (header decoding, per-part header decoding defects, mime_filename/mime_charset, Received envelope extraction semantics, serialization budget).
- `parse_timeout`: added with parsedmarc's semantics (timed-out input is invalid: `ParseTimeoutError extends InvalidDMARCReport`), alongside tsdmarc's `jobTimeout` (retry then `Unsaved`); a worker's deadline is the earlier of the two; only the overdue worker is killed. With `parseTimeout > 0`, mailbox and mbox parsing always uses workers (even `nProcs` 1).
- `attempts_file`: ported (`[mailbox] attempts_file`, `TSDMARC_MAILBOX_ATTEMPTS_FILE` in the direct-file keys), with documented deviations: suspects parsed alone in a fresh worker even without `parseTimeout`; key includes `mailboxIdentity` (and IMAP UIDVALIDITY if cheaply available); in-flight entries cleared in a `finally` on failures JS can observe (timeout, keepalive/heartbeat error, abort); a crashed worker leaves its entry (two crashes → Invalid).
- Worker death keeps tsdmarc's model (replace the worker, fail only that job).
- PostgreSQL: follow upstream (default `sslmode=require`, `sslrootcert`, explicit options override the connection string, unverified-remote warning, withheld connection/table errors with SQLSTATE, unencoded-`@` refusal, `PostgreSQLRejectedReport` on SQLSTATE class 22 logged and skipped by the CLI). Remove tsdmarc's clamp / INET→NULL / date normalization (now rejected at parse time); keep NUL→U+FFFD.
- Elasticsearch/OpenSearch: indexed sample headers exactly upstream's list; `message_count`/`original_timespan_seconds` as `long`; index-cap warning text/timing as upstream (keep the `maxIndexesPerReport` option); `Invalid sample Date: …`; fixed hosts-setting error in the CLI.
- Log Analytics: upstream sizing (`pyJsonDumps` with ensure_ascii and Python separators), messages, per-stream labels, `AzureError` wrapping, no success line when nothing was sent.
- Splunk: keep tsdmarc's behavior (difference 63), reword only.
