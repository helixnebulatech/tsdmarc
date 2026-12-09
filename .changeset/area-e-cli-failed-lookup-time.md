---
'@tsdmarc/cli': minor
---

New `[general] max_failed_lookup_time_per_report` (`TSDMARC_GENERAL_MAX_FAILED_LOOKUP_TIME_PER_REPORT`, default 120): seconds one aggregate report may spend in reverse DNS lookups that find no PTR or take at least a second, as in parsedmarc 11.3.0. `max_lookup_time_per_report` (default 600) now counts the time of all reverse DNS lookups of a report, as parsedmarc's fixed limit does.

Compatibility: `[general] max_failed_lookups_per_report` is deprecated and no longer used; it is still accepted and logs a warning.
