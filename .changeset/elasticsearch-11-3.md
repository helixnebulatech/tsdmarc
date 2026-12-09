---
'@tsdmarc/elasticsearch': minor
---

Follow parsedmarc 11.2.2/11.3's Elasticsearch output:

- New indexes and data stream templates get exactly parsedmarc's field mappings (`INDEX_MAPPINGS`): date detection off, the date fields declared, and only parsedmarc's 29 `sample.headers` indexed (`headers` is `type: object`, `dynamic: false`). See the new "Field mappings" section of the README.
- `message_count` and `original_timespan_seconds` are `long` fields; integers beyond 2^53 stay exact.
- When a report needs more than `maxIndexesPerReport` (default 31) dated indexes, the extra records go to its first index without creating it again, and one warning is logged after the report is saved: `<n> records of report <id> were saved to <index> instead of their own dated index: a report may create at most 31 indexes`.
- A sample `Date` that can't be parsed raises `InvalidFailureReport('Invalid sample Date: …')` before anything is sent.
- A `From`, `To` or `Reply-To` header without an address and a header with an empty name are left out of the document.

Compatibility: the indexed sample headers `delivered-to`, `dkim-signature`, `list-id`, `received-spf`, `sender`, `user-agent` and `x-originating-ip` are no longer in the mapping of new failure indexes (existing indexes keep theirs; the headers stay in `_source`). The index-cap warning has new text and comes once, after the report.
