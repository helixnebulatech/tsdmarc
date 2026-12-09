---
'tsdmarc': minor
---

Port parsedmarc 11.3.0's `parse_timeout` and `attempts_file`.

- `parseTimeout` (seconds) on `getDmarcReportsFromMailbox()`, `watchInbox()`, `getDmarcReportsFromMbox()` and `parallelMap()` (with `timeoutResult`): a message that takes longer is stopped and handled as invalid (`ParseTimeoutError`), moved to `Invalid` (or deleted with `deleteInvalid`) in a mailbox and skipped in an mbox. A negative or non-finite value throws `ValueError` before anything is fetched. With a timeout, messages are parsed in worker threads even with `nProcs: 1`. It works alongside `jobTimeout`: a worker stops at the earlier of the two, and only the overdue worker is stopped.
- `attemptsFile` on `getDmarcReportsFromMailbox()` and `watchInbox()`: a JSON file counting the parse attempts that never finished because the process died (an out-of-memory kill, a container memory cap). A message whose parse took the process down twice (`MAX_PARSE_ATTEMPTS`) is set aside as invalid without being parsed again. `AttemptStore`, `attemptKey()`, `MAX_PARSE_ATTEMPTS`, `ATTEMPTS_PRUNE_AFTER_DAYS` and `ATTEMPTS_FILE_VERSION` are exported.
- `emailTimeoutResult()`, `fileTimeoutResult()`, `checkParseTimeout()`, `pyFormatG()` and `killChildProcesses()` (kills the `msgconvert` processes still running, for a hard exit) are exported. A worker stopped by a timeout no longer leaves its `msgconvert` process running.
- `disposeInvalidMessage()` now returns whether the message left the reports folder.

Compatibility: nothing changes unless `parseTimeout` or `attemptsFile` is set. An mbox message whose SMTP TLS report is invalid is now logged with the error's own text (as parsedmarc does) instead of `Skipping message <n>: InvalidSMTPTLSReport: ...`.
