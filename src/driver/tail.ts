// The end of a command's output, cut to a number of bytes. Pure: the port collects it, the driver stores it when the
// command was red, and the prompt takes a share of it.

const NEWLINE = 0x0a;

/**
 * The last `max` bytes of `bytes` as text. Text that is cut starts at a character, never inside one, and at the start of
 * a line when a line starts in those bytes. The result is never longer than `max` bytes.
 */
export function tailText(bytes: Buffer, max: number): string {
  if (bytes.length <= max) return bytes.toString("utf8");
  if (max <= 0) return "";
  let start = bytes.length - max;
  // A byte 10xxxxxx continues a character that started before it.
  while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start++;
  if (bytes[start - 1] !== NEWLINE) {
    const newline = bytes.indexOf(NEWLINE, start);
    if (newline !== -1 && newline + 1 < bytes.length) start = newline + 1;
  }
  return bytes.subarray(start).toString("utf8");
}

/** Collects text that arrives in chunks and keeps its end only. */
export interface Tail {
  push: (chunk: string) => void;
  /** The last bytes of everything pushed, as `tailText` cuts them. */
  text: () => string;
}

/** A tail of at most `max` bytes. Between two chunks it holds at most twice that, however much is pushed. */
export function createTail(max: number): Tail {
  let chunks: Buffer[] = [];
  let held = 0;
  return {
    push: (chunk) => {
      if (max <= 0) return;
      const bytes = Buffer.from(chunk, "utf8");
      chunks.push(bytes);
      held += bytes.length;
      if (held <= 2 * max) return;
      // One byte more than the tail: it says whether the tail starts at the start of a line. Copied, so the chunks it
      // was cut from are let go.
      const kept = Buffer.from(Buffer.concat(chunks).subarray(-(max + 1)));
      chunks = [kept];
      held = kept.length;
    },
    text: () => tailText(Buffer.concat(chunks), max),
  };
}
