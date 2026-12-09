# @tsdmarc/postgres

## 1.1.0

### Minor Changes

- 596eafe: Follow parsedmarc 11.2.2/11.3's PostgreSQL output:
  
  - The default `sslmode` is `require` (was libpq's `prefer`) when neither the option, the connection string nor `PGSSLMODE` sets one. `sslmode`, `sslrootcert`, `sslcert` and `sslkey` given as options now override the connection string's values. `SSL_MODES` and `DEFAULT_SSL_MODE` are exported.
  - At the first connect, a warning is logged once per client when the server's certificate isn't verified for a host that isn't local (parsedmarc's text, recommending `sslmode = verify-full` and `sslrootcert`).
  - With a connection string, connection and table creation failures get parsedmarc's fixed messages (`PostgreSQL connection failed (details withheld …)`, `PostgreSQL table creation failed (details withheld …)`), with the server's SQLSTATE only. A connection string URI that looks like it has an unencoded `@` or `/` in its user name, password or database name is refused before connecting. None of these errors carries a `cause`.
  - A value PostgreSQL rejects (SQLSTATE class 22) raises the new `PostgreSQLRejectedReport` (a `PostgreSQLError`), naming the report: `PostgreSQL rejected a value of the aggregate report from <org> with ID <id>: <detail>`.
  - NUL is also replaced with U+FFFD in `TEXT[]` items.
  
  Compatibility: a server without TLS (such as the official PostgreSQL container image) now refuses the connection with `server does not support SSL, but SSL was required`; set `sslmode` to `disable` or `prefer` (or `sslmode=disable` in the connection string) to connect without it. Counts outside `INTEGER`, non-IP values in `INET` columns and SMTP TLS dates PostgreSQL can't read are no longer clamped, nulled or rewritten: parsing now rejects such values, and a hand-built report that has one fails with `PostgreSQLRejectedReport`.

### Patch Changes

- a55d839: Replace NUL characters in `TEXT[]` values (`auth_failure`, `policy_strings`, `mx_host_patterns`, ...) with U+FFFD, as already done for text and JSONB, and close the connection when connecting fails.
- 43b0fbb: Update dependencies: `@elastic/elasticsearch` 9.6, `@opensearch-project/opensearch` 3.10, `imapflow` 2.12, `@platformatic/kafka` 2.21, `nodemailer` 10.6, `@googleapis/gmail` 22.1, `google-auth-library` 11.4, the AWS SDK 3.1187, `commander` 15.1, `maxmind` 5.1, `tldts` 7.6 and `fflate` 0.8.4.
- Updated dependencies [1e0bee6]
- Updated dependencies [55aac29]
- Updated dependencies [1048896]
- Updated dependencies [202146c]
- Updated dependencies [ba3054d]
- Updated dependencies [a55d839]
- Updated dependencies [f109134]
- Updated dependencies [43b0fbb]
  - tsdmarc@1.1.0

## 1.0.0

### Major Changes

- a1c5fad: First release: a 1:1 TypeScript port of parsedmarc 11.2.1 and of the parts of mailsuite 2.3.4 it uses, for Node.js 24+, Bun and Deno.

### Patch Changes

- Updated dependencies [a1c5fad]
  - tsdmarc@1.0.0
