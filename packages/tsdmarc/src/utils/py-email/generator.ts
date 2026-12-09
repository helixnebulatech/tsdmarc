// Port of Python's `email.generator.Generator` as `Message.as_string()`
// runs it: compat32, `mangle_from_=False`, `maxheaderlen=0`, `\n` line
// separators.

import { randomBytes } from 'node:crypto';

import { pyLen, pyRepr } from '../py-str';
import { charsetName, hasSurrogates } from './charset';
import { HeaderWriteError } from './errors';
import type { Message } from './message';

/**
 * What the generator takes from the policy of the message it was started
 * on, for every part it writes: Python's sub-generators share that policy.
 */
interface Policy {
  readonly fold: (name: string, value: string) => string;
  readonly keepsEmptyBoundary: boolean;
}

function policyOf(message: Message): Policy {
  return {
    fold: (name, value) => message.foldHeader(name, value),
    keepsEmptyBoundary: message.keepsEmptyBoundary,
  };
}

/**
 * `Generator._munge_cte`: the Content-Transfer-Encoding and Content-Type a
 * text part's headers get after its 8-bit payload was re-encoded.
 */
type Munge = readonly [cte: string, contentType: string];

const NL = '\n';
const CR_LINE_END = /\r\n?/gu;
const NEWLINE_WITHOUT_FWSP = /\r\n[^ \t]|\r[^ \n\t]|\n[^ \t]/u;

/**
 * Where the characters the generator writes are counted: mail-parser's
 * `SerializationBudget` counts every write to every buffer, in Python code
 * points, and every message flattened (`_BudgetGenerator`). `spend()`
 * throws when a write does not fit.
 */
export interface WriteBudget {
  spend: (characters: number, nodes: number) => void;
  /**
   * Called with the depth of Python's stack, in frames counted from
   * `bounded_flatten()` (1), before the generator goes that deep (see
   * {@link entryFrames}); throws `RecursionError` past the interpreter's
   * limit.
   */
  reach?: (frames: number) => void;
}

// Python's frames, counted from `bounded_flatten()` = 1, while mail-parser's
// `_BudgetGenerator` writes a `RecoveringMessage`; measured with Python 3.14.
// `_BudgetGenerator.flatten()`, `Generator.flatten()`, then the `_write()`
// of the message `bounded_flatten()` was given.
const FIRST_WRITE_FRAME = 4;
// A sub-part's `_write()` is five frames below its container's: `_dispatch`,
// the handler, `_BudgetGenerator.flatten()`, `Generator.flatten()`, `_write`.
// `multipart/signed` adds `_handle_multipart_signed()`.
const SUBPART_FRAMES = 5;
// From a multipart's `_write()`: `_dispatch`, `_handle_multipart`, then
// `get_boundary()` → `_decoded_boundary()` → `get_param()` →
// `_get_params_preserve()` → `get()` → `header_fetch_parse()` twice →
// `_sanitize_header()` → `_has_surrogates()`, after the sub-parts.
const BOUNDARY_FRAMES = 11;
const NON_ASCII = /[^\0-\x7f]/u;

/**
 * The deepest frame, relative to its `_write()`, that writing `message`
 * reaches before its sub-parts are written (its headers never go deeper):
 *
 * - 2: `_new_buffer()` → `_TextBuffer.__init__()`;
 * - 8 when it has a Content-Type, else 4: `_dispatch()` →
 *   `get_content_maintype()` → `get_content_type()` → `get()` →
 *   `header_fetch_parse()` twice → `_sanitize_header()` → `_has_surrogates()`;
 * - a container's `get_payload()` → `get_payload()` → `is_multipart()`: 5;
 * - a text part's `get_payload()`: 5, 9 with a Content-Transfer-Encoding
 *   (read through `get()`), and for a non-ASCII payload 12 with a
 *   Content-Type (`_ill_formed_charset()` → `get_content_charset()` →
 *   `get_param()` → `_get_params_preserve()` → `get()` → ...), else 7;
 * - writing a text body: `_write_lines()` → `write()` → `write()` →
 *   `spend()`, 6.
 *
 * Checked against the frames Python reaches for every part of mail-parser's
 * test corpus. Not modelled: the copy `_handle_text()` makes of a payload
 * with surrogates (only a hand-built string has one).
 */
function entryFrames(message: Message, signed: number): number {
  const hasType = message.get('content-type') !== undefined;
  const dispatch = hasType ? 8 : 4;
  const { payload } = message;
  const main = message.getContentMaintype();
  if (main === 'message') {
    return Math.max(dispatch, Array.isArray(payload) ? 5 : 4);
  }
  if (main === 'multipart' && Array.isArray(payload)) {
    return Math.max(dispatch, 5 + signed);
  }
  let read = 5;
  if (typeof payload === 'string' && NON_ASCII.test(payload)) {
    read = hasType ? 12 : 7;
  }
  if (message.get('content-transfer-encoding') !== undefined) {
    read = Math.max(read, 9);
  }
  const write = main !== 'multipart' && payload ? 6 : 0;
  return Math.max(dispatch, read + signed, write);
}

function signedFrames(message: Message): number {
  return message.getContentType() === 'multipart/signed' ? 1 : 0;
}

/**
 * One generator buffer (Python's `StringIO`): the pieces written to it and,
 * with a budget, how many code points they hold.
 */
class Output {
  readonly pieces: string[] = [];
  size = 0;
  readonly budget: WriteBudget | null;

  constructor(budget: WriteBudget | null) {
    this.budget = budget;
  }

  /** `write(text)`; `length` is its length in code points, when known. */
  write(text: string, length?: number): void {
    if (this.budget !== null) {
      const characters = length ?? pyLen(text);
      this.budget.spend(characters, 0);
      this.size += characters;
    }
    this.pieces.push(text);
  }
}

/** Count the writes of `_write_lines()`: each line, then NL, the last line if not empty. */
function spendLines(output: Output, text: string): void {
  const { budget } = output;
  if (budget === null) {
    return;
  }
  let start = 0;
  let index = 0;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (code !== LF_CODE && code !== CR_CODE) {
      index += 1;
      continue;
    }
    const line = pyLen(text.slice(start, index));
    budget.spend(line, 0);
    budget.spend(NL.length, 0);
    output.size += line + NL.length;
    index += code === CR_CODE && text.charCodeAt(index + 1) === LF_CODE ? 2 : 1;
    start = index;
  }
  if (start < text.length) {
    const last = pyLen(text.slice(start));
    budget.spend(last, 0);
    output.size += last;
  }
}

const LF_CODE = 0x0a;
const CR_CODE = 0x0d;

// Python joins `text.splitlines()` with NL, the last line only followed by
// NL if not empty: the same as rewriting the other line endings.
function writeLines(output: Output, text: string): void {
  if (!text) {
    return;
  }
  spendLines(output, text);
  output.pieces.push(
    text.includes('\r') ? text.replace(CR_LINE_END, NL) : text,
  );
}

function writeHeaders(output: Output, message: Message, policy: Policy): void {
  for (const [name, value] of message.rawItems()) {
    const folded = policy.fold(name, value);
    // compat32 sets verify_generated_headers.
    if (NEWLINE_WITHOUT_FWSP.test(folded.slice(0, -NL.length))) {
      throw new HeaderWriteError(
        `folded header contains newline: ${pyRepr(folded)}`,
      );
    }
    output.write(folded);
  }
  output.write(NL);
}

function handleText(output: Output, message: Message): Munge | null {
  let payload = message.getPayload();
  if (payload === null) {
    return null;
  }
  if (typeof payload !== 'string') {
    throw new TypeError('string payload expected: list');
  }
  let munge: Munge | null = null;
  // 8-bit text parsed from bytes is re-encoded with its declared charset.
  const raw = message.payload as string;
  const charset = hasSurrogates(raw) ? message.getParam('charset') : undefined;
  if (charset !== undefined) {
    const reencoded = message.copy();
    reencoded.delete('content-transfer-encoding');
    reencoded.setPayload(raw, charsetName(charset));
    payload = reencoded.getPayload() as string;
    munge = [
      reencoded.get('content-transfer-encoding') ?? '',
      reencoded.get('content-type') ?? '',
    ];
  }
  writeLines(output, payload);
  return munge;
}

function handleMultipart(
  output: Output,
  message: Message,
  policy: Policy,
  frame: number,
): void {
  const subparts = message.getPayload();
  if (typeof subparts === 'string') {
    output.write(subparts);
    return;
  }
  const signed = signedFrames(message);
  const texts = (subparts ?? []).map(part =>
    flattenSized(part, output.budget, policy, frame + SUBPART_FRAMES + signed),
  );
  output.budget?.reach?.(frame + BOUNDARY_FRAMES + signed);
  let boundary = message.getBoundary();
  if (boundary === undefined || (!boundary && !policy.keepsEmptyBoundary)) {
    // Only `boundary=""` gets here: Python makes up a random boundary and
    // writes it into the Content-Type header. mail-parser's messages keep
    // the declared empty boundary instead.
    boundary = makeBoundary(texts.map(([text]) => text).join(NL));
    message.setBoundary(boundary);
  }
  if (message.preamble !== null) {
    writeLines(output, message.preamble);
    output.write(NL);
  }
  output.write(`--${boundary}${NL}`);
  const [first, ...rest] = texts;
  if (first !== undefined) {
    output.write(...first);
  }
  for (const text of rest) {
    output.write(`${NL}--${boundary}${NL}`);
    output.write(...text);
  }
  output.write(`${NL}--${boundary}--${NL}`);
  if (message.epilogue !== null) {
    writeLines(output, message.epilogue);
  }
}

const REGEX_SPECIAL = /[.*+?^${}()|[\]\\]/gu;
// `sys.maxsize` on 64-bit CPython: `random.randrange(sys.maxsize)`.
const PY_MAXSIZE = 0x7f_ff_ff_ff_ff_ff_ff_ffn;
const BOUNDARY_TOKEN_DIGITS = 19;

// `Generator._make_boundary()`. The token is a random integer below
// `sys.maxsize` (more than `crypto.randomInt` can draw), zero-padded to 19
// digits; Python's `^` and `$` (MULTILINE) only see `\n` line ends.
function makeBoundary(text: string): string {
  const token = randomBytes(8).readBigUInt64BE() % PY_MAXSIZE;
  const base = `${'='.repeat(15)}${String(token).padStart(BOUNDARY_TOKEN_DIGITS, '0')}==`;
  let candidate = base;
  for (let counter = 0; ; counter += 1) {
    const escaped = candidate.replace(REGEX_SPECIAL, '\\$&');
    const boundaryLine = new RegExp(
      String.raw`(?:^|\n)--${escaped}(?:--)?\r?(?=\n|$)`,
      'u',
    );
    if (!boundaryLine.test(text)) {
      return candidate;
    }
    candidate = `${base}.${counter}`;
  }
}

function handleDeliveryStatus(
  output: Output,
  message: Message,
  policy: Policy,
  frame: number,
): void {
  const blocks: string[] = [];
  const payload = message.getPayload();
  for (const part of Array.isArray(payload) ? payload : []) {
    const [text] = flattenSized(
      part,
      output.budget,
      policy,
      frame + SUBPART_FRAMES,
    );
    const lines = text.split(NL);
    blocks.push(lines.at(-1) === '' ? lines.slice(0, -1).join(NL) : text);
  }
  output.write(blocks.join(NL));
}

function handleMessage(
  output: Output,
  message: Message,
  policy: Policy,
  frame: number,
): void {
  const { payload } = message;
  if (Array.isArray(payload)) {
    const first = payload[0];
    if (first === undefined) {
      throw new RangeError('list index out of range');
    }
    output.write(
      ...flattenSized(first, output.budget, policy, frame + SUBPART_FRAMES),
    );
  } else if (payload !== null) {
    output.write(payload);
  }
}

function dispatch(
  output: Output,
  message: Message,
  policy: Policy,
  frame: number,
): Munge | null {
  const main = message.getContentMaintype();
  const sub = message.getContentSubtype();
  if (main === 'multipart') {
    handleMultipart(output, message, policy, frame);
  } else if (main === 'message' && sub === 'delivery-status') {
    handleDeliveryStatus(output, message, policy, frame);
  } else if (main === 'message') {
    handleMessage(output, message, policy, frame);
  } else {
    return handleText(output, message);
  }
  return null;
}

/**
 * Flatten one message: headers, blank line, body. With a budget, also its
 * length in code points; Python writes the body to a buffer of its own,
 * then the headers and that buffer to the output, every write counted.
 * `frame` is the depth of the message's `_write()` (see `WriteBudget.reach`).
 */
function flattenSized(
  message: Message,
  budget: WriteBudget | null,
  policy: Policy,
  frame: number = FIRST_WRITE_FRAME,
): [text: string, length: number] {
  if (budget !== null) {
    // `_BudgetGenerator.flatten()` and its `spend()` frame.
    budget.reach?.(frame - 1);
    budget.spend(0, 1);
    budget.reach?.(frame + entryFrames(message, signedFrames(message)));
  }
  const body = new Output(budget);
  const munge = dispatch(body, message, policy, frame);
  let headers = message;
  if (munge !== null) {
    headers = message.copy();
    if (headers.get('content-transfer-encoding') === undefined) {
      headers.set('Content-Transfer-Encoding', munge[0]);
    } else {
      headers.replaceHeader('content-transfer-encoding', munge[0]);
    }
    headers.replaceHeader('content-type', munge[1]);
  }
  const output = new Output(budget);
  writeHeaders(output, headers, policy);
  // `self._fp.write(sfp.getvalue())`.
  budget?.spend(body.size, 0);
  // The body is appended with `+`, not joined: engines keep the sub-parts'
  // text as shared pieces (ropes) instead of copying it at every level.
  let text = output.pieces.join('');
  for (const piece of body.pieces) {
    text += piece;
  }
  return [text, output.size + body.size];
}

/** `msg.as_string()` (compat32, no Unix From line). */
export function asString(message: Message): string {
  return flattenSized(message, null, policyOf(message))[0];
}

/**
 * mail-parser's `bounded_flatten()`: `msg.as_string()` with every write and
 * every message flattened charged to `budget`, which throws when one does
 * not fit. Returns the text and its length in code points.
 */
export function boundedAsString(
  message: Message,
  budget: WriteBudget,
): [text: string, length: number] {
  return flattenSized(message, budget, policyOf(message));
}
