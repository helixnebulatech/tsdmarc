# @tsdmarc/opensearch

## 1.1.0

### Minor Changes

- ace5983: Follow parsedmarc 11.2.2/11.3's OpenSearch output:
  
  - New indexes and data stream templates get exactly parsedmarc's field mappings (`INDEX_MAPPINGS`): date detection off, the date fields declared, and only parsedmarc's 29 `sample.headers` indexed (`headers` is `type: object`, `dynamic: false`). See the new "Field mappings" section of the README.
  - `message_count` and `original_timespan_seconds` are `long` fields; integers beyond 2^53 stay exact.
  - When a report needs more than `maxIndexesPerReport` (default 31) dated indexes, the extra records go to its first index without creating it again, and one warning is logged after the report is saved: `<n> records of report <id> were saved to <index> instead of their own dated index: a report may create at most 31 indexes`.
  - A sample `Date` that can't be parsed raises `InvalidFailureReport('Invalid sample Date: …')` before anything is sent.
  - A `From`, `To` or `Reply-To` header without an address and a header with an empty name are left out of the document.
  
  Compatibility: the indexed sample headers `delivered-to`, `dkim-signature`, `list-id`, `received-spf`, `sender`, `user-agent` and `x-originating-ip` are no longer in the mapping of new failure indexes (existing indexes keep theirs; the headers stay in `_source`). The index-cap warning has new text and comes once, after the report.

### Patch Changes

- a55d839: A host URL that can't be parsed now fails with `Could not parse URL` and the credentials masked, instead of an error that could quote the password. Failure samples no longer include a header without a name, which OpenSearch rejects.
- 43b0fbb: Update dependencies: `@elastic/elasticsearch` 9.6, `@opensearch-project/opensearch` 3.10, `imapflow` 2.12, `@platformatic/kafka` 2.21, `nodemailer` 10.6, `@googleapis/gmail` 22.1, `google-auth-library` 11.4, the AWS SDK 3.1187, `commander` 15.1, `maxmind` 5.1, `tldts` 7.6 and `fflate` 0.8.4.
- Updated dependencies [1e0bee6]
- Updated dependencies [55aac29]
- Updated dependencies [1048896]
- Updated dependencies [202146c]
- Updated dependencies [ba3054d]
- Updated dependencies [a55d839]
- Updated dependencies [f109134]
- Updated dependencies [43b0fbb]
  - tsdmarc@1.1.0

## 1.0.0

### Major Changes

- a1c5fad: First release: a 1:1 TypeScript port of parsedmarc 11.2.1 and of the parts of mailsuite 2.3.4 it uses, for Node.js 24+, Bun and Deno.

### Patch Changes

- Updated dependencies [a1c5fad]
  - tsdmarc@1.0.0
