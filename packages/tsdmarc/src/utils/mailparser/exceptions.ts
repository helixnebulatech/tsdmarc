// Port of the mail-parser 4.14.0 exceptions (`mailparser/exceptions.py`)
// that the string parser can raise.

/** mail-parser's `MailParserError`: base of its exceptions. */
export class MailParserError extends Error {
  override name = 'MailParserError';
}

/**
 * mail-parser's `MailParserRecursionError`: the message is nested too
 * deeply for Python's `email` parser (a "multipart bomb").
 */
export class MailParserRecursionError extends MailParserError {
  override name = 'MailParserRecursionError';
}

/**
 * mail-parser's `MailParserUnexpectedError`: an unexpected exception
 * escaped the parser on one message. The original error is the `cause`;
 * the message names its class and a bounded copy of its text.
 */
export class MailParserUnexpectedError extends MailParserError {
  override name = 'MailParserUnexpectedError';
}
