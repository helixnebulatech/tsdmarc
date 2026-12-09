---
'@tsdmarc/cli': minor
---

Add `[general] max_xml_tag_length` (also `TSDMARC_GENERAL_MAX_XML_TAG_LENGTH`), the longest tag accepted in an aggregate report (parsedmarc's 65,536; `0` disables it). `max_xml_depth` and `max_xml_nodes` now default to parsedmarc's 100 and 1,000,000.

Compatibility: `max_smtp_tls_report_size` is deprecated and defaults to `0`: every report is capped at 32 MiB, as in parsedmarc.
