---
'@tsdmarc/cli': minor
---

Outputs follow parsedmarc 11.3:

- `[postgresql] sslmode` (trimmed, lowercased, checked against `disable, allow, prefer, require, verify-ca, verify-full`) and `sslrootcert` (path expanded), and tsdmarc's `sslcert`/`sslkey`, also apply with `connection_string` and override its values. PostgreSQL client errors at startup are `PostgreSQL: <message>` or `PostgreSQL: the client could not be created (details withheld because they may include the password)`, without the driver error as cause.
- A report PostgreSQL rejects a value of (`PostgreSQLRejectedReport`) is logged as an error and skipped; the batch still counts as saved. With `fail_on_output_error` it is an output error.
- An Elasticsearch or OpenSearch `hosts` setting the client can't be built from fails with `<Elasticsearch|OpenSearch>: could not build a client from the hosts setting (details withheld because they may include credentials; …)`; other set-up errors are logged with URL credentials masked and without a cause.

Compatibility: PostgreSQL now defaults to `sslmode=require`; add `sslmode = disable` (or `prefer`) to `[postgresql]` for a server without TLS. An invalid `sslmode` now stops the startup.
