---
title: Security
description: How tsdmarc handles untrusted reports and credentials, and how to report a vulnerability.
---

DMARC reports arrive from anyone on the Internet: every report, email and attachment tsdmarc parses is untrusted input. tsdmarc keeps parsedmarc's protections and adds some of its own.

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's [private vulnerability reporting](https://github.com/helixnebulatech/tsdmarc/security/advisories/new) for the tsdmarc repository, not in public issues. See the [security policy](https://github.com/helixnebulatech/tsdmarc/security/policy) for details.

If the issue also affects parsedmarc (for example a parsing bug present in both), please consider reporting it to [parsedmarc](https://github.com/domainaware/parsedmarc/security) as well.

## Parsing untrusted input

- **Report size:** as in parsedmarc 11.3, one report may be at most 32 MiB, compressed or not (zip and gzip content is capped at 32 MiB decompressed, and `parseReportFile()` refuses larger input before reading it). tsdmarc adds a 10 MiB cap for bzip2, LZMA and Zstandard zip members (their decoders are slower) and a 100 MiB cap for all the attachments of one email together.
- **XML:** entities are never expanded (no XXE, no "billion laughs"). As in parsedmarc 11.3, an aggregate report's XML may nest at most `max_xml_depth` (100) levels, hold at most `max_xml_nodes` (1,000,000) elements and attributes (also checked as the number of `=` before parsing and while recovering malformed XML), and no tag may be longer than `max_xml_tag_length` (65,536) characters. Attributes are dropped and every text field is reduced to a string, so nothing a reporter nests reaches the outputs.
- **Report contents:** as in parsedmarc 11.3, counts must be between 0 and 2,147,483,647, an aggregate report's date range may span at most 366 days, and no report may be dated more than 2 days in the future (its date names an Elasticsearch/OpenSearch index). A report whose records would normalize to more than `max_normalized_records` (250,000) daily records is kept unnormalized, so a few KB with a sender-chosen date range can't fill memory; tsdmarc also counts a large record as several.
- **Email size and structure:** emails over `max_email_size` (50 MiB) are refused before parsing. Mailbox backends check the size before downloading where the server reports it, and IMAP also stops reading a message that turns out larger than its reported size. Every report email and failure report sample must pass mailsuite's structure limits, as in parsedmarc 11.3: at most `max_mime_parts` (10,000) parts nested at most `max_part_depth` (100) deep, `max_boundary_tests` (20,000,000) boundary tests, `max_header_lines` (100,000) header lines, header fields of at most `max_header_field_length` (65,536) characters and `max_address_header_chars` (262,144) characters of address headers. An email over one is invalid (`Message rejected: Message exceeds max_depth (100)`). tsdmarc also bounds the text it re-serializes from one email's parts to `max_expanded_email_size` (512 MiB).
- **Work per report:** as in parsedmarc 11.3, each aggregate report may spend at most `max_failed_lookup_time_per_report` (120) seconds in reverse DNS lookups that find no PTR record or take a second or more, and `max_lookup_time_per_report` (600) seconds in all of them; tsdmarc adds `max_lookups_per_report` (100,000) online lookups. Past a budget, the remaining IPs are enriched from the local IP database and reverse DNS map only, without the IP address cache (the IPinfo API is still asked). A source IP repeated in a report is looked up once.
- **Parsing time and crashes:** `parse_timeout` (as in parsedmarc) stops a report file or message that takes too long and treats it as invalid; with `[mailbox] attempts_file`, a message that keeps crashing tsdmarc is set aside after two attempts (see [Mailboxes](../mailboxes/#messages-that-crash-tsdmarc-are-not-retried-forever)). tsdmarc also stops parsing one email or file after `job_timeout` (one hour), and gives each parsing worker a `max_worker_heap_mb` (2 GiB) heap; a mailbox message that hits either limit, or crashes its worker, is retried and then moved to `Unsaved`, never deleted.
- parsedmarc's limits are fixed; tsdmarc makes each configurable, and `0` disables one (negative values are rejected). See the [configuration reference](../configuration/#general).
- **Regular expressions** follow parsedmarc's anti-backtracking rules, so crafted input can't cause catastrophic backtracking.
- **CSV injection:** text cells that start with `=`, `+`, `-`, `@`, a tab or a carriage return are prefixed with `'`.
- **Files written:** failure report samples get sanitized file names (control and bidi characters removed) and never replace an existing file; JSON output files are replaced atomically, and one that can't be read as a JSON array is kept as `<file>.corrupt-<timestamp>` instead of being overwritten; summary zip files contain no `../` entries; S3 object keys can't be steered by a report ID, and with `[s3] prevent_overwrite` a forged report can't replace a saved one.
- **Logs:** text from reports is escaped before logging, so a report can't inject fake log lines or terminal escape sequences.

## Network and credentials

- **TLS verification is on by default** everywhere (IMAP, SMTP, Elasticsearch, OpenSearch, Splunk, Kafka, syslog, GELF, PostgreSQL `verify-*` modes, DoT, DoH). PostgreSQL's default, like parsedmarc's, is `sslmode=require`, which refuses plain text but doesn't verify the server unless a root certificate is available, and a warning says so at startup for a remote server: use `sslmode = verify-full` (see [PostgreSQL TLS](../outputs/#tls)). `skip_certificate_verification` exists for testing; avoid it in production.
- **Timeouts** bound every network connection.
- **Downloads** (IP database, reverse DNS map, PSL overrides) only follow `http(s)` URLs and are size-capped. As in parsedmarc 11.3, the IP database is cached in a per-user directory (`$XDG_CACHE_HOME/tsdmarc`, `~/.cache/tsdmarc` or `%LOCALAPPDATA%\tsdmarc\cache`, created with mode `0700`) that is used only when it is a real directory owned by the user, not writable by group or others; tsdmarc never changes the mode of an existing directory. Otherwise a temporary directory is used for the run (with a warning), so the database is downloaded again on every run. A cached copy that is a symlink, not a regular file or owned by another user is ignored, a download that isn't an MMDB file never replaces it, and files are written through atomic renames.
- **Secrets never reach the logs.** Passwords, tokens and client secrets are not logged, and the password in a URL is shown as `***` (`https://user:***@host:9200`; everything up to the last `@` when the URL is malformed). Still, prefer the separate credential options (`user`/`password` or `api_key` for Elasticsearch and OpenSearch, `user`/`password` for PostgreSQL, `username`/`password` or `token` for Loki, `token` for Splunk HEC) to credentials in URLs. Errors from webhooks and other HTTP requests keep only the scheme and host of a URL, since a webhook URL often is the credential. With a PostgreSQL `connection_string`, connection and table creation errors are withheld (only the server's SQLSTATE is shown), and a URI whose user name or password seems to hold an unencoded `@` or `/` is refused before anything is logged.
- **PostgreSQL options that pg can't enforce** (`channel_binding=require`, `require_auth`, `requirepeer`, `sslcertmode=require`, `gssencmode=require`, `sslcrldir`) refuse the connection instead of being ignored.
- **Maildir as root:** when run as root over a Maildir owned by another user, tsdmarc switches to that user's uid and group. If it can't, it stops (`Maildir Error`) instead of going on as root, as mailsuite does. Run it as the Maildir's owner instead.

### No credentials over plain text

With `ssl = False`, IMAP and SMTP connections start in plain text. Up to mailsuite 2.3.3 (parsedmarc 11.2.0), they were upgraded with STARTTLS only when the server offered it and otherwise sent the password in plain text, so an attacker on the network could strip the STARTTLS offer and read it (GHSA-2x4j-7g3q-wr6f, GHSA-3588-2mr7-vrcm). tsdmarc, like mailsuite and parsedmarc since 2.3.4 and 11.2.1, requires the upgrade before sending credentials:

- IMAP fails before logging in with `The IMAP server does not advertise STARTTLS, so credentials would be sent in plain text. …` (logged as `IMAP Error`).
- SMTP with a username and password fails before `AUTH` with an `SMTPError` (`Failed to email results`). Without credentials, SMTP still sends in plain text with a warning, as in parsedmarc.

The `starttls` option of `[imap]` and `[smtp]` (and of the library's `IMAPConnection` and `emailResults()`/`sendEmail()`) controls this. Unset (`null`) is the behavior above; `True` also fails when the server doesn't advertise STARTTLS, with or without credentials; `False` never upgrades and sends the credentials in plain text, with a warning at startup when `ssl = False`. Use `starttls = False` only for a server on the same host, such as [DavMail](../../background/davmail/) on the loopback address, or switch to `ssl = True`.

### Secrets in configuration

- Keep the configuration file readable only by the service user (`chmod 640`, owned by `root:tsdmarc`).
- In containers, prefer `_FILE` variables ([secrets in files](../environment-variables/#secrets-in-files-_file-suffix)) over plain environment variables.
- The Gmail token file is written with mode `0600`.

## Privacy

Failure reports can contain the headers, and sometimes the body, of real emails. Only enable `save_failure` if you need it, and think about who can access the outputs where they are stored. See the note in the [configuration reference](../configuration/#general).

## Dependencies

The repository's CI pins GitHub Actions by commit. `@tsdmarc/msgraph` and `@tsdmarc/loganalytics` require `@azure/identity` `^4.14.1`, which brings an `@azure/msal-node` with the fix for GHSA-xcx6-jx8p-x3h5 (7.1.0 or later); if your lockfile still holds `@azure/identity` 4.14.0, update it.
