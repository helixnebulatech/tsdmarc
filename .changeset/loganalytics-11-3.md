---
'@tsdmarc/loganalytics': minor
---

Follow parsedmarc 11.3's Log Analytics output. A report whose JSON is larger than the 1,000,000-byte limit of one Logs Ingestion API call is measured as Python's `json.dumps()` writes it and left out with parsedmarc's warning (`Not publishing a report of <n> bytes to the <stream> stream: … (org_name …, report_id …)`). `publishJson()` returns the number of reports it uploaded, sends nothing when that is 0, and `Successfully pushed … reports.` is only logged when something was sent. Every Azure SDK error of an upload becomes `LogAnalyticsException('Upload failed: …')`, and `publishResults()` tries all three streams and then throws one `LogAnalyticsException` naming each failed stream (`aggregate reports: …; SMTP TLS reports: …`). `MAX_UPLOAD_ITEM_BYTES` is exported.

Compatibility: the oversize-report warning has new text; `publishResults()` now always throws a `LogAnalyticsException` with the stream label, also for a single failure (it used to rethrow that error unchanged), and errors that aren't Azure SDK errors are thrown at once instead of after the other streams.
