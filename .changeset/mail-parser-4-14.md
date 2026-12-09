---
'tsdmarc': minor
---

Port mail-parser 4.14.0, the version a fresh parsedmarc 11.3.0 install uses. Parsed failure-report samples (`parsed_sample`) and `parseEmail()` output change as they do in parsedmarc:

- The `Subject` is unfolded before it is decoded: a folded subject no longer keeps its CR/LF (also in `headers`, and in the subject `parseReportEmail()` logs and quotes).
- New header-decoding diagnostics in `header_decoding_defects` and `defects`: `undelimited-encoded-word`, `control-characters-in-encoded-word`, and `invalid-encoded-word` for an encoded word with white space in it, an empty or invalid base64 payload (`ValueError`), or a charset name outside RFC 2978 (`invalid-charset-name`, `punycode-charset`).
- Address headers report `encoded-word-in-quoted-string` (the name stays literal), `undelimited-encoded-word`, `invalid-encoded-word` and `control-characters-in-encoded-word` in `address_header_defects`.
- MIME diagnostics (`MimeHeaderDefect`): boundaries outside RFC 2046 (characters, length, trailing space), empty or missing boundaries, a boundary that matches an enclosing part's delimiter, and malformed RFC 2231 parameter continuations (`invalid-parameter-continuation`). An ill-formed charset name is refused (`invalid-charset-parameter`, `invalid-filename-charset`).
- `PayloadEncodingDefect` for a text body or 8-bit attachment holding non-ASCII text, which the email package re-encodes to decode it.
- Received headers whose `from` clause names the sender's IP ambiguously get an `ambiguous-sender-address` entry in `received_header_defects`.
- A message whose root has no boundary or no epilogue (a `StartBoundaryNotFoundDefect` on a nested part) now parses instead of failing, and the parts an inner `B--` boundary hid in the epilogue of the enclosing `B` are recovered.
- An attached `message/rfc822` part is serialized with its headers as written (non-ASCII text is no longer turned into encoded words), and an empty boundary is kept instead of being replaced by a random one.
- A header, Received hop or MIME part that fails unexpectedly is left out and reported in `parser_error_defects` (`parserErrorDefects` in `parseEmail()`'s result; `ParserErrorDefect`); any other unexpected failure is `MailParserUnexpectedError`.
- RFC 2231 parameter sections numbered beyond 2^53 keep their order, as Python's `int()` keeps it.
