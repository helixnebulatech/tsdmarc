---
'@tsdmarc/postgres': minor
---

Follow parsedmarc 11.2.2/11.3's PostgreSQL output:

- The default `sslmode` is `require` (was libpq's `prefer`) when neither the option, the connection string nor `PGSSLMODE` sets one. `sslmode`, `sslrootcert`, `sslcert` and `sslkey` given as options now override the connection string's values. `SSL_MODES` and `DEFAULT_SSL_MODE` are exported.
- At the first connect, a warning is logged once per client when the server's certificate isn't verified for a host that isn't local (parsedmarc's text, recommending `sslmode = verify-full` and `sslrootcert`).
- With a connection string, connection and table creation failures get parsedmarc's fixed messages (`PostgreSQL connection failed (details withheld …)`, `PostgreSQL table creation failed (details withheld …)`), with the server's SQLSTATE only. A connection string URI that looks like it has an unencoded `@` or `/` in its user name, password or database name is refused before connecting. None of these errors carries a `cause`.
- A value PostgreSQL rejects (SQLSTATE class 22) raises the new `PostgreSQLRejectedReport` (a `PostgreSQLError`), naming the report: `PostgreSQL rejected a value of the aggregate report from <org> with ID <id>: <detail>`.
- NUL is also replaced with U+FFFD in `TEXT[]` items.

Compatibility: a server without TLS (such as the official PostgreSQL container image) now refuses the connection with `server does not support SSL, but SSL was required`; set `sslmode` to `disable` or `prefer` (or `sslmode=disable` in the connection string) to connect without it. Counts outside `INTEGER`, non-IP values in `INET` columns and SMTP TLS dates PostgreSQL can't read are no longer clamped, nulled or rewritten: parsing now rejects such values, and a hand-built report that has one fails with `PostgreSQLRejectedReport`.
