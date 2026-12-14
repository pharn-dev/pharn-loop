import { closeSync, openSync, readSync } from "node:fs";
import { resolve } from "node:path";
import { escapeControlCharacters, shown } from "./text.js";

// The task of a run: the argument, the file --task-file names, or what standard input holds when the argument is `-`.
// The three are read as the same text by one function, `taskText`, so the same task gives the same prompt from each. Its
// acceptance criteria are its checklist items outside fenced code blocks (`criteriaOf`). The text is data: the command
// line stores it in the run's state and the driver writes it into prompts. It is never an argument of a process, never
// run, and never written in a work tree or a commit message.

/** The longest task, in bytes, as it is read: a longer one is refused, and is not read past this. */
export const MAX_TASK_BYTES = 65_536;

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

/** The task text, or why there is none. */
export type TaskResult = { text: string } | { error: string };

/**
 * The task from the raw bytes of a source, or why they are not a task: the one place the three sources meet. One byte
 * order mark at the start and every line break at the end are dropped, and nothing else is changed. `from` names the
 * source in an error.
 */
export function taskText(bytes: Uint8Array, from: string): TaskResult {
  if (bytes.length > MAX_TASK_BYTES) return { error: `the task from ${from} is longer than ${MAX_TASK_BYTES} bytes` };
  let text: string;
  try {
    // The decoder drops one byte order mark at the start, which an editor may write and an argument never has.
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { error: `the task from ${from} is not UTF-8 text` };
  }
  if (text.includes("\0")) return { error: `the task from ${from} holds a NUL character: a task is text` };
  let end = text.length;
  while (end > 0 && text[end - 1] === "\n") {
    end--;
    if (end > 0 && text[end - 1] === "\r") end--;
  }
  text = text.slice(0, end);
  if (text.trim() === "") return { error: from === ARGUMENT ? NEEDS_TASK : `run needs a task: ${from} holds none` };
  return { text };
}

/** How an error names `source`. */
export function sourceName(source: TaskSource): string {
  if (source.kind === "argument") return ARGUMENT;
  if (source.kind === "file") return `--task-file ${shown(source.path)}`;
  return STDIN;
}

/**
 * Reads the task from `source`: a file relative to `cwd`, or `stdin` until it ends. At most MAX_TASK_BYTES bytes are
 * taken; one more is the error that the task is too long, and nothing past it is read, so an endless source ends too.
 */
export async function readTask(
  source: TaskSource,
  context: { cwd: string; stdin: AsyncIterable<Uint8Array> },
): Promise<TaskResult> {
  const from = sourceName(source);
  if (source.kind === "argument") return taskText(Buffer.from(source.text, "utf8"), from);
  if (source.kind === "file") {
    try {
      return taskText(readBounded(resolve(context.cwd, source.path)), from);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { error: `${from}: cannot read it: ${escapeControlCharacters(reason)}` };
    }
  }
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of context.stdin) {
    chunks.push(Buffer.from(chunk));
    length += chunk.length;
    // Leaving the loop stops the stream: no more of it is read.
    if (length > MAX_TASK_BYTES) break;
  }
  // The chunks are joined before they are decoded, so a character split between two is read whole.
  return taskText(Buffer.concat(chunks, Math.min(length, MAX_TASK_BYTES + 1)), from);
}

/** The first MAX_TASK_BYTES + 1 bytes of the file at `path`, or all of it when it is shorter. */
function readBounded(path: string): Buffer {
  const buffer = Buffer.alloc(MAX_TASK_BYTES + 1);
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

/**
 * The acceptance criteria of `task`: the text of each checklist item, in order, the spaces and tabs at its end removed.
 * A criterion is one line: a line that continues an item is not part of it. Nested items are criteria of their own. No
 * line of a fenced code block is one; a fence that is not closed runs to the end of the task. An item in a block quote,
 * in an HTML comment or in a code block indented with no fence, and an item with no text, is not a criterion.
 */
export function criteriaOf(task: string): string[] {
  const criteria: string[] = [];
  /** The run of backticks or tildes that opened the fenced code block the line is in, or null outside one. */
  let fence: string | null = null;
  for (const raw of task.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (fence !== null) {
      const close = FENCE_CLOSE.exec(line)?.[1];
      if (close !== undefined && close[0] === fence[0] && close.length >= fence.length) fence = null;
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    // A run of backticks with another backtick after it on the line is inline code, not a fence.
    if (open?.[1] !== undefined && !(open[1][0] === "`" && open[2]?.includes("`"))) {
      fence = open[1];
      continue;
    }
    const item = CHECKLIST_ITEM.exec(line)?.[1]?.replace(/[ \t]+$/, "");
    if (item !== undefined && item.trim() !== "") criteria.push(item);
  }
  return criteria;
}
