---
'@tsdmarc/postgres': patch
---

Replace NUL characters in `TEXT[]` values (`auth_failure`, `policy_strings`, `mx_host_patterns`, ...) with U+FFFD, as already done for text and JSONB, and close the connection when connecting fails.
