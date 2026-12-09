---
'tsdmarc': minor
---

Splunk: when saving SMTP TLS reports with `verify: false`, the `Skipping certificate verification for Splunk HEC` debug line now comes before the events are built, as in parsedmarc 11.3. A report whose `begin_date` does not convert is still sent without `time` (with a warning) instead of failing the batch with `SplunkError` as parsedmarc 11.3 does.
