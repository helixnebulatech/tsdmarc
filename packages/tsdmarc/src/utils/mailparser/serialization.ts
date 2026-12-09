// Port of mail-parser 4.14.0 `mailparser/serialization.py`: a per-parse
// budget on the text generated for multipart attachments, which copy their
// whole subtree once per nesting level.

import { RecursionError } from '../py-email/errors';
import type { WriteBudget } from '../py-email/generator';
import type { Message } from '../py-email/message';
import { pyLen } from '../py-str';

/**
 * Frames, `bounded_flatten()` being the first, that the generator can stack
 * when mail-parser copies an attached container: with Python 3.14's
 * default recursion limit, a top-level `parse_from_string()` call leaves
 * 987 below `_parse_part()` → `as_string_safe()`. Each nesting level costs
 * five (see `WriteBudget.reach`), so a copy fails from about 196 levels.
 */
export const FLATTEN_MAX_FRAMES = 987;

/** mail-parser's `SerializationLimitError`. */
export class SerializationLimitError extends Error {
  override name = 'SerializationLimitError';
}

type Weight = readonly [size: number, nodes: number, work: number];

const MIN_CHARACTERS = 1024 * 1024;
const MAX_CHARACTERS = 32 * 1024 * 1024;
const CHARACTERS_PER_SOURCE_CHARACTER = 32;
const MIN_NODES = 1024;
const MAX_NODES = 100_000;
const NODES_PER_PART = 16;
const PART_OVERHEAD = 256;
const HEADER_OVERHEAD = 4;

/**
 * `SerializationBudget`: source-relative container work within one parse.
 * `parts` are in parent-before-child order. The budget covers the
 * generator's internal buffers, not just the final payloads.
 */
export class SerializationBudget implements WriteBudget {
  private readonly weights = new Map<Message, Weight>();
  characters: number;
  nodes: number;

  constructor(parts: readonly Message[]) {
    let sourceSize = 0;
    for (let index = parts.length - 1; index >= 0; index -= 1) {
      const part = parts[index] as Message;
      let size = PART_OVERHEAD;
      for (const [name, value] of part.rawItems()) {
        size += pyLen(name) + pyLen(value) + HEADER_OVERHEAD;
      }
      size += pyLen(part.preamble ?? '') + pyLen(part.epilogue ?? '');
      const { payload } = part;
      if (typeof payload === 'string') {
        size += pyLen(payload);
      }
      sourceSize += size;
      let nodes = 1;
      let work = size;
      if (Array.isArray(payload)) {
        for (const child of payload) {
          const [childSize, childNodes, childWork] = this.weights.get(
            child,
          ) as Weight;
          size += childSize;
          nodes += childNodes;
          work += childWork + 2 * childSize;
        }
      }
      this.weights.set(part, [size, nodes, work]);
    }
    this.characters = Math.max(
      MIN_CHARACTERS,
      Math.min(CHARACTERS_PER_SOURCE_CHARACTER * sourceSize, MAX_CHARACTERS),
    );
    this.nodes = Math.max(
      MIN_NODES,
      Math.min(NODES_PER_PART * parts.length, MAX_NODES),
    );
  }

  /** `check()`: reject an expensive subtree before generating any copy. */
  check(part: Message): void {
    const [, nodes, work] = this.weights.get(part) as Weight;
    if (nodes > this.nodes || work > this.characters) {
      throw new SerializationLimitError('container preflight budget');
    }
  }

  /**
   * Python's stack: the generator recurses once per nesting level, so
   * copying a deeply nested container raises `RecursionError`, which
   * mail-parser handles like a spent budget.
   */
  reach(frames: number): void {
    if (frames > FLATTEN_MAX_FRAMES) {
      throw new RecursionError();
    }
  }

  /** `spend()`: debit a write or a visit before it happens. */
  spend(characters: number, nodes: number): void {
    if (characters > this.characters || nodes > this.nodes) {
      throw new SerializationLimitError('container serialization budget');
    }
    this.characters -= characters;
    this.nodes -= nodes;
  }
}
