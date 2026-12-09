---
'@tsdmarc/cli': patch
---

Don't crash when stdout is a closed pipe (`tsdmarc ... | head -0`): the failed print is logged as a `Standard output exception` output error and the run goes on.
