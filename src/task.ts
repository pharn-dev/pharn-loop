import { closeSync, openSync, readSync } from "node:fs";
import { resolve } from "node:path";
import { escapeControlCharacters, shown } from "./text.js";

// The task of a run: the argument, the file --task-file names, or what standard input holds when the argument is `-`.
// The three are read as the same text by one function, `taskText`, so the same task gives the same prompt from each. Its
// acceptance criteria are its checklist items outside fenced code blocks and HTML comments (`criteriaOf`). The text is
// data: the command line stores it in the run's state and the driver writes it into prompts. It is never run, never
// written in a work tree or a commit message, and never an argument of a process: only the branch name git is given
// holds a slug made from it, at most 32 lowercase ASCII letters, digits and dashes (`src/branch.ts`). The answers a
// person gives to a run's questions (`pharn-loop answer`) are read the same way, from the same three sources, with the
// same limits: they are data too, kept in the run's state and written into prompts only.

/** The longest task, in bytes, once one byte order mark at its start and the line breaks at its end are dropped. */
export const MAX_TASK_BYTES = 65_536;

/**
 * The most bytes a source is read for: the longest task with room for a byte order mark and a CRLF at its end. A source
 * longer than this is refused, and is not read past it.
 */
export const MAX_READ_BYTES = MAX_TASK_BYTES + 5;

/** Where a run's task comes from. */
export type TaskSource =
  | { kind: "argument"; text: string }
  | {
      kind: "file";
      /** The path as the command line gave it, relative to the directory pharn-loop runs in. */
      path: string;
    }
  | { kind: "stdin" };

const ARGUMENT = "the argument";
const STDIN = "standard input";

/** What `run` says when it has no task, or one with nothing in it. */
export const NEEDS_TASK =
  "run needs a task: give it as an argument, with --task-file <file>, or as - to read standard input";

/** What `answer` says when it has no answers, or answers with nothing in them. */
export const NEEDS_ANSWERS =
  "answer needs the answers: give them as an argument, with --answer-file <file>, or as - to read standard input";

/** What is read: a run's task, or a person's answers to its questions. Each names itself and its file option. */
export type Reading = "task" | "answers";

const WORDS: Readonly<
  Record<Reading, { the: string; holds: string; text: string; file: string; needs: string; none: string }>
> = {
  task: {
    the: "the task",
    holds: "holds",
    text: "a task is text",
    file: "--task-file",
    needs: NEEDS_TASK,
    none: "run needs a task",
  },
  answers: {
    the: "the answers",
    holds: "hold",
    text: "answers are text",
    file: "--answer-file",
    needs: NEEDS_ANSWERS,
    none: "answer needs the answers",
  },
};
/** The task text, or why there is none. */
export type TaskResult = { text: string } | { error: string };

/**
 * The task from the raw bytes of a source, or why they are not a task: the one place the three sources meet. One byte
 * order mark at the start and every line break at the end are dropped, and nothing else is changed. `from` names the
 * source in an error, and `reading` what is read: the task, or a person's answers, read the same way.
 */
export function taskText(bytes: Uint8Array, from: string, reading: Reading = "task"): TaskResult {
  const words = WORDS[reading];
  const tooLong = { error: `${words.the} from ${from} is longer than ${MAX_TASK_BYTES} bytes` };
  if (bytes.length > MAX_READ_BYTES) return tooLong;
  let text: string;
  try {
    // The decoder drops one byte order mark at the start, which an editor may write and an argument never has.
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { error: `${words.the} from ${from} is not UTF-8 text` };
  }
  if (text.includes("\0")) {
    return { error: `${words.the} from ${from} ${words.holds} a NUL character: ${words.text}` };
  }
  let end = text.length;
  while (end > 0 && text[end - 1] === "\n") {
    end--;
    if (end > 0 && text[end - 1] === "\r") end--;
  }
  text = text.slice(0, end);
  if (Buffer.byteLength(text, "utf8") > MAX_TASK_BYTES) return tooLong;
  if (text.trim() === "") return { error: from === ARGUMENT ? words.needs : `${words.none}: ${from} holds none` };
  return { text };
}

/** How an error names `source`. */
export function sourceName(source: TaskSource, reading: Reading = "task"): string {
  if (source.kind === "argument") return ARGUMENT;
  if (source.kind === "file") return `${WORDS[reading].file} ${shown(source.path)}`;
  return STDIN;
}

/**
 * Reads the task from `source`: a file relative to `cwd`, or `stdin` until it ends. At most MAX_READ_BYTES bytes are
 * taken; one more is the error that the task is too long, and nothing past it is read, so an endless source ends too.
 */
export async function readTask(
  source: TaskSource,
  context: { cwd: string; stdin: AsyncIterable<Uint8Array> },
  reading: Reading = "task",
): Promise<TaskResult> {
  const from = sourceName(source, reading);
  if (source.kind === "argument") {
    // Node decodes the command line before this runs: bytes of an argument that are not UTF-8 are already U+FFFD here,
    // which cannot be told from that character given on purpose. A string with a lone surrogate is refused, as bytes
    // that are not UTF-8 are from a file or standard input; encoding it would write U+FFFD in its place.
    if (!source.text.isWellFormed()) return { error: `${WORDS[reading].the} from ${from} is not UTF-8 text` };
    return taskText(Buffer.from(source.text, "utf8"), from, reading);
  }
  if (source.kind === "file") {
    try {
      return taskText(readBounded(resolve(context.cwd, source.path)), from, reading);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { error: `${from}: cannot read it: ${escapeControlCharacters(reason)}` };
    }
  }
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for await (const chunk of context.stdin) {
      chunks.push(Buffer.from(chunk));
      length += chunk.length;
      // Leaving the loop stops the stream: no more of it is read.
      if (length > MAX_READ_BYTES) break;
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { error: `${from}: cannot read it: ${escapeControlCharacters(reason)}` };
  }
  // The chunks are joined before they are decoded, so a character split between two is read whole.
  return taskText(Buffer.concat(chunks, Math.min(length, MAX_READ_BYTES + 1)), from, reading);
}

/** The first MAX_READ_BYTES + 1 bytes of the file at `path`, or all of it when it is shorter. */
function readBounded(path: string): Buffer {
  const buffer = Buffer.alloc(MAX_READ_BYTES + 1);
  const fd = openSync(path, "r");
  try {
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
    }
    return buffer.subarray(0, length);
  } finally {
    closeSync(fd);
  }
}

/** A line that opens a fenced code block: three or more backticks or tildes, at any indent. */
const FENCE_OPEN = /^[ \t]*(`{3,}|~{3,})(.*)$/;

/** A line that can close one: only backticks or tildes, at any indent, then spaces or tabs. */
const FENCE_CLOSE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;

/**
 * A checklist item: a bullet (`-`, `*`, `+`) or an ordered marker (`1.`, `1)`), at any indent, a box (`[ ]`, `[x]` or
 * `[X]`) and its text, each after spaces or tabs.
 */
const CHECKLIST_ITEM = /^[ \t]*(?:[-*+]|[0-9]{1,9}[.)])[ \t]+\[[ xX]\][ \t]+(.*)$/;

/** A line that opens an HTML comment: `<!--` at any indent, and what follows it on the line. */
const COMMENT_OPEN = /^[ \t]*<!--(.*)$/;

const COMMENT_CLOSE = "-->";

/**
 * The acceptance criteria of `task`: the text of each checklist item, in order, the spaces and tabs at its end removed.
 * A criterion is one line: a line that continues an item is not part of it. Nested items are criteria of their own. No
 * line of a fenced code block is one; a fence that is not closed runs to the end of the task. No line of an HTML
 * comment is one either: a comment is opened by a line that starts with `<!--` and runs to the first line that holds
 * `-->`, or to the end of the task. An item in a block quote, and an item with no text, is not a criterion. An item in a
 * code block indented with no fence is one: read line by line, it cannot be told from a nested item.
 */
export function criteriaOf(task: string): string[] {
  const criteria: string[] = [];
  /** The run of backticks or tildes that opened the fenced code block the line is in, or null outside one. */
  let fence: string | null = null;
  /** Whether the line is in an HTML comment that an earlier line opened. */
  let comment = false;
  for (const raw of task.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (fence !== null) {
      const close = FENCE_CLOSE.exec(line)?.[1];
      if (close !== undefined && close[0] === fence[0] && close.length >= fence.length) fence = null;
      continue;
    }
    if (comment) {
      if (line.includes(COMMENT_CLOSE)) comment = false;
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    // A run of backticks with another backtick after it on the line is inline code, not a fence.
    if (open?.[1] !== undefined && !(open[1][0] === "`" && open[2]?.includes("`"))) {
      fence = open[1];
      continue;
    }
    const opened = COMMENT_OPEN.exec(line);
    if (opened !== null) {
      // A comment closed on the line it opens on is that line only.
      comment = !(opened[1] ?? "").includes(COMMENT_CLOSE);
      continue;
    }
    const item = CHECKLIST_ITEM.exec(line)?.[1]?.replace(/[ \t]+$/, "");
    if (item !== undefined && item.trim() !== "") criteria.push(item);
  }
  return criteria;
}
