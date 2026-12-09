# Gap review: mailsuite check_message_limits, mail-parser 4.9.0

Read-only review made before the port; verify every claim.

## 1. mailsuite 2.3.5–2.3.7 `check_message_limits()` (`upstream/mailsuite/mailsuite/utils.py` at 2.3.7)

- Constants (:69-110): MAX_HEADER_FIELD_LENGTH 65,536; MAX_HEADER_LINES 100,000; MAX_MIME_PARTS 10,000; MAX_PART_DEPTH 100 (root = 1); MAX_BOUNDARY_TESTS 20,000,000; MAX_ADDRESS_HEADER_CHARS 262,144; address headers (lowercase): from, reply-to, to, cc, bcc, delivered-to, sender.
- `MessageLimitExceeded(ValueError)` (:117), message always `f"Message exceeds {name} ({value})"` (:423-424), names `max_parts`, `max_depth`, `max_boundary_tests`, `max_header_lines`, `max_header_field_length`, `max_address_header_chars`. (Class already added to tsdmarc's `errors.ts` in the base commit.)
- Counting during the parse: stdlib `FeedParser(policy=compat32)`, whole text fed in one call then closed (:487-500).
  - Boundary tests (`_CountingInput.readline` :439-443): every `readline()` adds `len(_eofstack)` before reading, then checks `> max` — including calls returning `''` or `NeedMoreData`; feeding whole then closing gives one extra NeedMoreData readline before `close()`; `for line in self._input` also calls readline via `__next__`, including the final `''`.
  - Parts and depth (`_new_message` :469-475): `part_count += 1` then `> max_parts`, then `len(_msgstack)+1 > max_depth`. A part = root, each MIME part, each `message/*` body, each `message/delivery-status` block.
  - Header lines (`_parse_headers` :480-484): counted per whole header block after the block is read (folded lines and defect lines like `:x` included), total over all parts.
- After the parse (:501-515): walk `message.walk()`, each `raw_items()` field in order: first `len(name)+1+len(str(value)) > 65536`, then for address headers add `len(value)` to a running total and check `> 262144`. Code points.
- Epilogue re-check (:584-601, mirrors mail-parser 4.9/4.10 core.py 735-752): only if some part has `StartBoundaryNotFoundDefect`, the root has a boundary and the epilogue is a str: `start = epilogue.find("--"+b) + len(b)+2`, `end = epilogue.find("--"+b+"--", start)`, `_parse_within_limits(epilogue[start:end].strip(), ...)` with fresh counters.
- Bytes input decoded UTF-8 `errors="replace"`.

## How parsedmarc 11.3.0 calls it

- `parse_report_email` (`__init__.py`:46 import, call :3067): after Outlook conversion and decoding, before `mailparser.parse_from_string`, the Date header and `email.message_from_string`; `:3080-3081` `except MessageLimitExceeded as e: raise InvalidDMARCReport(f"Message rejected: {e}")` → `Message rejected: Message exceeds max_parts (10000)`.
- `parsedmarc.utils.parse_email` (`utils.py`:27, :1951-1971): `check_message_limits(data)` after MSG conversion and decoding; `MessageLimitExceeded` propagates raw (public API). `parse_failure_report` calls it (:2746) and handles it (:2787-2788) `raise InvalidFailureReport(f"Sample message rejected: {error}")`; `parse_report_email` (~:3262-3268) then wraps: `Message with subject "<s>" is not a valid failure DMARC report: Sample message rejected: Message exceeds …`.
- Depth 100 pre-empts parsedmarc's recursion failures (D19/D36: 246/248 levels for `str(part)`, 983/987 for parsing): unreachable with default limits; keep the code for when limits are disabled (0).

## Compared with tsdmarc

- `maxMimeParts` (10,000; `config.ts`:169-175, 263; counted in `utils/py-email/parser.ts`:294-301 `newMessage`) counts exactly what `_new_message` counts; message differs (`Email has more than N MIME parts (max_mime_parts)`), class `EmailTooLargeError`; for a failure sample it becomes `InvalidFailureReport("Unexpected error: …")` (`failure.ts`:290-306).
- `maxHeaderLines` (100,000; `parser.ts`:338, 363-371) counts per line, not per block → move to per block.
- `checkEmailLimits()` (`report-email.ts`:321-340) pre-counts `--` lines → drop (decision).
- `maxEmailSize`, `maxExpandedEmailSize`: keep (tsdmarc extras).
- Missing: max_depth, max_boundary_tests, max_header_field_length, max_address_header_chars, the post-parse walk, the wrappers.

## How to port

Add `ParserConfig` keys `maxPartDepth`, `maxBoundaryTests`, `maxHeaderFieldLength`, `maxAddressHeaderChars` (mailsuite defaults, 0 = off) + INI/env keys (`[general] max_part_depth`, … — coordinate names with the CLI pattern for existing `max_mime_parts`).

1. `LineBuffer` (`parser.ts`:71-231): add `eofStack.length` on every `readline()` (:153) incl. `''` returns; `readToEof()` (:183-216) skips readline for speed → add `eofStack.length` for each line it steps over plus one for the final `''`; one extra charge for the NeedMoreData pause before `close()`.
2. `newMessage`: after the part check, `if (maxPartDepth>0 && msgstack.length+1 > maxPartDepth)`.
3. Header lines per whole block (`parseHeaders` :480).
4. `checkParsedLimits(message)`: per raw_items field, length check then address total; code points; then the epilogue extraction like mailsuite (`findBetween` at `mailparser/core.ts`:182 matches).
5. Simplest exact port: separate pre-pass `checkMessageLimits(text, limits)` (one extra parse; parsedmarc parses three times). With mail-parser 4.9.0 you may instead reuse the first `messageFromString` in `MailParser.fromString` (`core.ts`:343-360) — exact because 4.9.0 parses with the same stdlib compat32 Message; tsdmarc's mail-parser port already applies `this.limits` to the epilogue re-parse (`core.ts`:496-512). Prefer whichever keeps parsedmarc's order of errors exact (e.g. limit errors before mail-parser errors).
6. Wrapping: `parseReportEmail` `readInput` (`report-email.ts`:356-389, 481-498) → `InvalidDMARCReport('Message rejected: …')`; `failure.ts` (:239-242, :292) → `InvalidFailureReport('Sample message rejected: …')`; `parseEmail` (`utils/email.ts`:573-606) throws `MessageLimitExceeded`.

- Other mailsuite 2.3.5–2.3.7 changes (its own `parse_email`, `url_regex`, Subject rewrite, CRLF address fix, msgconvert errors, imap docstring) don't apply: tsdmarc doesn't port mailsuite's `parse_email`; parsedmarc's `convert_outlook_msg` is unchanged; `create_email` unchanged.

## 2. mail-parser 4.8.0 → 4.9.0 (commit f903cd1; 4.10.0 identical to 4.9.0)

1. Header decoding (`utils.py` `decode_header_part` with `_header_text_chunks`): only encoded-word tokens decoded, literal Unicode spans kept, new whitespace rule between encoded words, RFC 2231 `*lang` stripped from charsets; on HeaderParseError/LookupError/UnicodeError/ValueError returns the whole literal value (4.8.0 returned a partial `ignore`-decoded value).
2. `_decode_part_headers` (core): each header occurrence of every part decoded once; failures add `header_decoding_defects` key, `HeaderDecodeDefect` in `defects_categories` and a `header-decoding` entry in `defects`; header values come from part 0's decoded cache. New `mail_json` keys in parsedmarc's `parsed_sample`.
3. `mime_filename`/`mime_charset` wrappers: malformed RFC 2231 filename/charset → `MimeHeaderDefect` instead of an exception; `ValueError` added to several except tuples (`raw_payload`, `as_string_safe`, body decoding).
4. Received envelope (the quadratic "ReDoS" fix): `extract_envelope_address` (`received.py`) replaces `<([^>]+)>` / `envelope-from\s+<([^>]+)>`: quotes, comments and literals skipped; nested or unclosed paths yield nothing; marker regex ASCII `\s`; adds `nested-envelope-address`/`unclosed-envelope-address` to `received_header_defects`. tsdmarc has its own linear fix keeping 4.8.0 semantics (`received.ts`:213-221 `upToLastAngle`, :236-266) → replace with 4.9.0 semantics.
5. `SerializationBudget`/`bounded_flatten` (`serialization.py`): characters max(1 MiB, min(32×source, 32 MiB)); nodes max(1024, min(16×parts, 100k)); preflight weight check; over budget the attachment is omitted with a `resource_limit_defects` key and `ResourceLimitDefect`. tsdmarc's `FlattenCache` + `maxExpandedEmailSize` (`core.ts`:515, `py-email/generator.ts`:34-56) reject the whole email → port the budget (output must match 4.9.0); keep `maxExpandedEmailSize` as an extra outer bound if still meaningful.

- Fixture check: with the current samples 4.9.0 output equals 4.8.0's; the regenerated differential corpora (`packages/tsdmarc/src/utils/__fixtures__/email/expected/*.json`, `__fixtures__/failure/*.json`) already reflect 4.9.0 (e.g. `case.encoded-subject.json` gains `header_decoding_defects`), so they are the target. Extend `tools/fixtures/generate_email.py` cases to cover the new behaviors (Received envelope edge cases, RFC 2231 errors, serialization budget) and regenerate with `.venv`.
- Estimated 700–1,000 lines of TypeScript plus tests.
