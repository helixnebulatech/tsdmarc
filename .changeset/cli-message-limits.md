---
'@tsdmarc/cli': minor
---

Add `[general] max_part_depth`, `max_boundary_tests`, `max_header_field_length` and `max_address_header_chars` (also as `TSDMARC_GENERAL_...` variables), the remaining limits of mailsuite's `check_message_limits()`, which parsedmarc 11.3.0 applies with their defaults (100, 20,000,000, 65,536 and 262,144; `0` disables each). `max_mime_parts` and `max_header_lines` are the other two.

Compatibility: an email over a structure limit is reported as `Message rejected: Message exceeds <limit> (<value>)` (an invalid report, moved to `Invalid`), as parsedmarc does.
