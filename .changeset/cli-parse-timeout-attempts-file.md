---
'@tsdmarc/cli': minor
---

Add parsedmarc 11.3.0's `[general] parse_timeout` and `[mailbox] attempts_file`.

- `[general] parse_timeout` (seconds, default `0`: no limit; `TSDMARC_GENERAL_PARSE_TIMEOUT`): a report file, mbox message or mailbox message that takes longer to parse is stopped and treated as invalid: `Failed to parse <file> - Parsing took longer than parse_timeout (<n> seconds) and was stopped` and `Invalid/` for files, skipped with a warning in an mbox, moved to `Invalid` (or deleted with `delete_invalid`) in a mailbox. Values that are not a finite number 0 or greater stop the CLI with `parse_timeout must be a number of seconds, 0 or greater, got '<value>'`. It sits alongside `job_timeout` (retried, then `Unsaved`): the earlier of the two applies.
- `[mailbox] attempts_file` (`TSDMARC_MAILBOX_ATTEMPTS_FILE` holds the path itself; `..._FILE_FILE` for a Docker secret): a JSON file in which tsdmarc counts the parse attempts that never finished because the process died, so a message that keeps killing it (out of memory, a container memory cap) is set aside as invalid after two attempts instead of stopping every run. Keep it on persistent storage (a systemd `StateDirectory`, a Docker named volume).
- Both are re-read on a SIGHUP reload.
- A second Ctrl-C kills the `msgconvert` processes still running before exiting.
- When a mailbox run ends with a `ParserError` (`fail_on_output_error`), the reports parsed from input files are saved first, and their files archived if every output took them, as parsedmarc does.
- A report printed to standard output that fails to write is recorded as a `Standard output exception` output error (parsedmarc's label); JSON that can't be built keeps `JSON output`.

Compatibility: nothing changes unless the new keys are set, apart from the last three points.
