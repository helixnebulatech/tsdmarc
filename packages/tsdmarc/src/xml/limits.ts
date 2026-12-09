// The limits parsedmarc puts on the XML of an aggregate report
// (`_XMLLimitExceeded` and its messages), shared by the Expat-based parser
// and the lxml recovery emulation.

/**
 * The document is over `maxDepth` or `maxNodes` (parsedmarc's
 * `_XMLLimitExceeded`). Unlike a syntax error, this is final: recovery must
 * not try again.
 */
export class XmlLimitError extends Error {
  override name = 'XmlLimitError';
}

/** Python's `f"{n:,}"` for a non-negative integer. */
export function withThousands(value: number): string {
  return String(value).replaceAll(/\B(?=(?:\d{3})+$)/gu, ',');
}

/** `elements nested more than {max} levels deep`. */
export function depthLimitError(maxDepth: number): XmlLimitError {
  return new XmlLimitError(`elements nested more than ${maxDepth} levels deep`);
}

/** `more than {max:,} elements and attributes`. */
export function nodeLimitError(maxNodes: number): XmlLimitError {
  return new XmlLimitError(
    `more than ${withThousands(maxNodes)} elements and attributes`,
  );
}
