// A task enters the loop as an argument, a file or standard input, with its acceptance criteria: the reading and the
// criteria of PL1.10 (CORE-699). The run itself is in test/driver/task-input.test.ts.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { describe, expect, onTestFinished, test } from "vitest";
import {
  criteriaOf,
  MAX_READ_BYTES,
  MAX_TASK_BYTES,
  NEEDS_TASK,
  readTask,
  type TaskSource,
  taskText,
} from "../../src/task.js";

const FROM = "standard input";
const BOM = [0xef, 0xbb, 0xbf];

function bytes(text: string): Buffer {
  return Buffer.from(text, "utf8");
}

describe("taskText", () => {
  test.each([
    ["fix it", "fix it"],
    ["fix it\n", "fix it"],
    ["fix it\r\n", "fix it"],
    ["fix it\n\n\r\n\n", "fix it"],
    ["  fix\n\n  it  \n", "  fix\n\n  it  "],
    ["fix it \t\n", "fix it \t"],
    ["a\r\nb\r\n", "a\r\nb"],
    ["ünïcode ✓\n", "ünïcode ✓"],
  ])("%j is the task %j", (raw, text) => {
    expect(taskText(bytes(raw), FROM)).toEqual({ text });
  });

  test("drops one byte order mark at the start, and keeps a second", () => {
    expect(taskText(Buffer.from([...BOM, ...bytes("fix\n")]), FROM)).toEqual({ text: "fix" });
    expect(taskText(Buffer.from([...BOM, ...BOM, ...bytes("fix")]), FROM)).toEqual({ text: "﻿fix" });
  });

  test.each([
    [Buffer.from([0x66, 0xff, 0x0a]), "the task from standard input is not UTF-8 text"],
    [Buffer.from([0xe2, 0x9c]), "the task from standard input is not UTF-8 text"],
    [bytes("fix\0it"), "the task from standard input holds a NUL character: a task is text"],
    [bytes(""), "run needs a task: standard input holds none"],
    [bytes(" \n\t\r\n"), "run needs a task: standard input holds none"],
  ])("refuses %j", (raw, error) => {
    expect(taskText(raw, FROM)).toEqual({ error });
  });

  test("an empty argument needs a task", () => {
    expect(taskText(bytes("  "), "the argument")).toEqual({ error: NEEDS_TASK });
  });

  test(`takes ${MAX_TASK_BYTES} bytes and refuses one more`, () => {
    expect(taskText(Buffer.alloc(MAX_TASK_BYTES, "a"), FROM)).toEqual({ text: "a".repeat(MAX_TASK_BYTES) });
    expect(taskText(Buffer.alloc(MAX_TASK_BYTES + 1, "a"), FROM)).toEqual({
      error: `the task from standard input is longer than ${MAX_TASK_BYTES} bytes`,
    });
  });

  test(`a task of ${MAX_TASK_BYTES} bytes is taken with a byte order mark and a line break at its end`, () => {
    const task = "a".repeat(MAX_TASK_BYTES);
    expect(taskText(bytes(`${task}\n`), FROM)).toEqual({ text: task });
    expect(taskText(Buffer.from([...BOM, ...bytes(`${task}\r\n`)]), FROM)).toEqual({ text: task });
    expect(taskText(Buffer.from([...BOM, ...bytes(`a${task}\r\n`)]), FROM)).toEqual({
      error: `the task from standard input is longer than ${MAX_TASK_BYTES} bytes`,
    });
  });
});

describe("criteriaOf", () => {
  test.each([
    ["- [ ] a", ["a"]],
    ["* [x] b", ["b"]],
    ["+ [X] c", ["c"]],
    ["1. [ ] d", ["d"]],
    ["2) [ ] e", ["e"]],
    ["123456789. [ ] many digits", ["many digits"]],
    ["- [ ] a\n  - [ ] two spaces\n    - [x] four spaces", ["a", "two spaces", "four spaces"]],
    ["- [ ] a\n\t- [ ] tab", ["a", "tab"]],
    ["-\t[ ]\tfirst  \t", ["first"]],
    ["- [ ] a\r\n- [ ] b\r\n", ["a", "b"]],
    ["- [ ] same\n- [ ] same", ["same", "same"]],
    ["- [ ] `code` and [a link](x)", ["`code` and [a link](x)"]],
    ["- [ ] a\n  continued on a second line", ["a"]],
    ["- a plain bullet\n- [ ] then a box", ["then a box"]],
    ["-[ ] x", []],
    ["- [] x", []],
    ["- [ ]x", []],
    ["- [ ]", []],
    ["- [ ]   ", []],
    ["- [y] x", []],
    ["> - [ ] quoted", []],
    ["10000000000. [ ] ten digits", []],
    ["text - [ ] in a sentence", []],
  ])("%j has the criteria %j", (task, criteria) => {
    expect(criteriaOf(task)).toEqual(criteria);
  });

  test.each([
    ["a ``` fence", "```\n- [ ] in\n```\n- [ ] out"],
    ["a ``` fence with an info string", "```markdown\n- [ ] in\n```\n- [ ] out"],
    ["a ~~~ fence", "~~~\n- [ ] in\n~~~\n- [ ] out"],
    ["a fence indented in a list item", "- [ ] out\n  ```\n  - [ ] in\n  ```"],
    ["a fence of four backticks that three do not close", "````\n- [ ] in\n```\n- [ ] in too\n````\n- [ ] out"],
    ["a ``` fence that ~~~ does not close", "```\n~~~\n- [ ] in\n```\n- [ ] out"],
    ["a closing fence with spaces after it", "```\n- [ ] in\n```  \t\n- [ ] out"],
    ["a fence that is not closed", "- [ ] out\n```\n- [ ] in\n- [ ] in too"],
  ])("no line of %s is a criterion", (_, task) => {
    expect(criteriaOf(task)).toEqual(["out"]);
  });

  test.each([
    ["an HTML comment of many lines", "<!--\n- [ ] in\n- [x] in too\n-->\n- [ ] out"],
    ["an HTML comment with text after its opening", "<!-- the template:\n- [ ] in\n  -->\n- [ ] out"],
    ["an indented HTML comment", "- [ ] out\n  <!--\n  - [ ] in\n  -->"],
    ["an HTML comment on one line", "<!-- - [ ] in -->\n- [ ] out"],
    ["an HTML comment that is not closed", "- [ ] out\n<!--\n- [ ] in\n- [ ] in too"],
    ["an HTML comment that holds a fence", "<!--\n```\n-->\n- [ ] out"],
  ])("no line of %s is a criterion", (_, task) => {
    expect(criteriaOf(task)).toEqual(["out"]);
  });

  test("an HTML comment in a fenced code block is code, and opens no comment", () => {
    expect(criteriaOf("```\n<!--\n```\n- [ ] out")).toEqual(["out"]);
  });

  test("an item in a code block indented with no fence is a criterion: it reads as a nested item", () => {
    expect(criteriaOf("Some text.\n\n    - [ ] indented\n\n- [ ] out")).toEqual(["indented", "out"]);
  });

  test("a line with backticks before and after its text is inline code, not a fence", () => {
    expect(criteriaOf("```inline```\n- [ ] out")).toEqual(["out"]);
  });

  test("a fence line with text after its closing run does not close it", () => {
    expect(criteriaOf("```\n``` not a close\n- [ ] in\n```\n- [ ] out")).toEqual(["out"]);
  });

  test("the ticket's own description gives its three criteria", () => {
    const task = [
      "## Summary",
      "",
      "`pharn-loop run` takes the task from an argument, from a file (`--task-file`) or from standard input.",
      "",
      "## Acceptance criteria",
      "",
      "- [ ] The same task gives the same prompt from an argument, a file and standard input.",
      "- [ ] Checklist items in the text appear in the prompt as the acceptance criteria.",
      "- [ ] After a run, no file in the work tree holds the task text.",
      "",
      "## For the reviewer",
      "",
      "* Follow the task text through the code. It must never reach a shell or a command line.",
    ].join("\n");
    expect(criteriaOf(task)).toEqual([
      "The same task gives the same prompt from an argument, a file and standard input.",
      "Checklist items in the text appear in the prompt as the acceptance criteria.",
      "After a run, no file in the work tree holds the task text.",
    ]);
  });
});

describe("readTask", () => {
  function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "pharn-loop-task-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  /** A standard input that ends at once. The sources other than standard input never read it. */
  const NO_STDIN: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]: () => Readable.from([])[Symbol.asyncIterator](),
  };

  function stdinOf(...chunks: Uint8Array[]): AsyncIterable<Uint8Array> {
    return Readable.from(chunks);
  }

  test("reads a file relative to the directory it runs in", async () => {
    const cwd = tempDir();
    mkdirSync(join(cwd, "tasks"));
    writeFileSync(join(cwd, "tasks", "t.md"), "fix it\n");
    expect(await readTask({ kind: "file", path: "tasks/t.md" }, { cwd, stdin: NO_STDIN })).toEqual({
      text: "fix it",
    });
    expect(await readTask({ kind: "file", path: join(cwd, "tasks/t.md") }, { cwd: "/", stdin: NO_STDIN })).toEqual({
      text: "fix it",
    });
  });

  test("names the file it cannot read", async () => {
    const cwd = tempDir();
    const missing = await readTask({ kind: "file", path: "nope.md" }, { cwd, stdin: NO_STDIN });
    expect(missing).toEqual({ error: expect.stringMatching(/^--task-file "nope\.md": cannot read it: ENOENT/) });
    const dir = await readTask({ kind: "file", path: "." }, { cwd, stdin: NO_STDIN });
    expect(dir).toEqual({ error: expect.stringMatching(/^--task-file "\.": cannot read it: EISDIR/) });
  });

  test("escapes the control characters of a path it cannot read", async () => {
    const result = await readTask({ kind: "file", path: "x\u001b[2J" }, { cwd: tempDir(), stdin: NO_STDIN });
    expect(result).toEqual({ error: expect.stringMatching(/^--task-file "x\\u001b\[2J": /) });
    expect(JSON.stringify(result)).not.toContain("\u001b");
  });

  test("refuses a file longer than the limit", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, "long.md"), Buffer.alloc(MAX_TASK_BYTES + 100, "a"));
    expect(await readTask({ kind: "file", path: "long.md" }, { cwd, stdin: NO_STDIN })).toEqual({
      error: `the task from --task-file "long.md" is longer than ${MAX_TASK_BYTES} bytes`,
    });
  });

  test("reads an endless file only up to the limit", async () => {
    expect(await readTask({ kind: "file", path: "/dev/zero" }, { cwd: "/", stdin: NO_STDIN })).toEqual({
      error: `the task from --task-file "/dev/zero" is longer than ${MAX_TASK_BYTES} bytes`,
    });
  });

  test("reads standard input to its end, and a character split between two chunks whole", async () => {
    const tick = bytes("✓");
    const stdin = stdinOf(bytes("fix "), tick.subarray(0, 1), tick.subarray(1), bytes(" it\n"));
    expect(await readTask({ kind: "stdin" }, { cwd: "/", stdin })).toEqual({ text: "fix ✓ it" });
  });

  test("reads an endless standard input only up to the limit", async () => {
    let chunks = 0;
    async function* endless(): AsyncGenerator<Uint8Array> {
      for (;;) {
        chunks++;
        yield Buffer.alloc(1000, "a");
      }
    }
    expect(await readTask({ kind: "stdin" }, { cwd: "/", stdin: endless() })).toEqual({
      error: `the task from standard input is longer than ${MAX_TASK_BYTES} bytes`,
    });
    expect(chunks).toBe(Math.ceil((MAX_READ_BYTES + 1) / 1000));
  });

  test("names standard input when it cannot be read, with the reason's control characters escaped", async () => {
    async function* failing(): AsyncGenerator<Uint8Array> {
      yield bytes("fix");
      throw new Error("EIO: i/o error\u001b[2J");
    }
    const result = await readTask({ kind: "stdin" }, { cwd: "/", stdin: failing() });
    expect(result).toEqual({ error: "standard input: cannot read it: EIO: i/o error\\u001b[2J" });
  });

  test("refuses an argument with a lone surrogate, as bytes that are not UTF-8 from a file", async () => {
    expect(await readTask({ kind: "argument", text: "fix \ud800 it" }, { cwd: "/", stdin: NO_STDIN })).toEqual({
      error: "the task from the argument is not UTF-8 text",
    });
  });

  test(`takes a task of ${MAX_TASK_BYTES} bytes and refuses one more from the argument, a file and standard input`, async () => {
    const cwd = tempDir();
    const task = "a".repeat(MAX_TASK_BYTES);
    writeFileSync(join(cwd, "max.md"), Buffer.from([...BOM, ...bytes(`${task}\r\n`)]));
    writeFileSync(join(cwd, "over.md"), `a${task}\n`);
    const taken: [TaskSource, AsyncIterable<Uint8Array>][] = [
      [{ kind: "argument", text: `${task}\n` }, NO_STDIN],
      [{ kind: "file", path: "max.md" }, NO_STDIN],
      [{ kind: "stdin" }, stdinOf(bytes(`${task}\n`))],
    ];
    for (const [source, stdin] of taken) expect(await readTask(source, { cwd, stdin })).toEqual({ text: task });
    const refused: [TaskSource, AsyncIterable<Uint8Array>][] = [
      [{ kind: "argument", text: `a${task}` }, NO_STDIN],
      [{ kind: "file", path: "over.md" }, NO_STDIN],
      [{ kind: "stdin" }, stdinOf(bytes(`a${task}\n`))],
    ];
    for (const [source, stdin] of refused) {
      expect(await readTask(source, { cwd, stdin })).toEqual({
        error: expect.stringMatching(new RegExp(`is longer than ${MAX_TASK_BYTES} bytes$`)),
      });
    }
  });

  test("refuses an empty standard input", async () => {
    expect(await readTask({ kind: "stdin" }, { cwd: "/", stdin: NO_STDIN })).toEqual({
      error: "run needs a task: standard input holds none",
    });
  });

  test("gives the same text from the argument, a file and standard input", async () => {
    const cwd = tempDir();
    const task = "# Fix it\n\n- [ ] it holds\n- [x] ünïcode";
    writeFileSync(join(cwd, "t.md"), Buffer.from([...BOM, ...bytes(`${task}\r\n`)]));
    const sources: [TaskSource, AsyncIterable<Uint8Array>][] = [
      [{ kind: "argument", text: task }, NO_STDIN],
      [{ kind: "file", path: "t.md" }, NO_STDIN],
      [{ kind: "stdin" }, stdinOf(bytes(`${task}\n`))],
    ];
    for (const [source, stdin] of sources) expect(await readTask(source, { cwd, stdin })).toEqual({ text: task });
  });
});
