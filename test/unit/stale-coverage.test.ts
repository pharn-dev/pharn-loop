// The pure parts of the check that a coverage report was written for the run's change (src/gate/stale-coverage.ts):
// the lcov reader, which files are source files, which added lines hold code, and the reading of a diff's hunks.
// test/fixtures/stale-coverage.test.ts runs the whole check against real git repositories.
import { describe, expect, test } from "vitest";
import {
  addedLines,
  codeLines,
  isTestFile,
  newLineOf,
  parseHunks,
  parseLcov,
  reportText,
  sameRecords,
  sourceLanguage,
} from "../../src/gate/stale-coverage.js";

const ROOT = "/work/repo";

describe("parseLcov", () => {
  test("reads each file's line records, with paths relative to the repository", () => {
    const records = parseLcov(
      [
        "TN:",
        "SF:src/a.ts",
        "FN:1,a",
        "DA:2,3",
        "DA:3,0",
        "end_of_record",
        `SF:${ROOT}/src/b.ts`,
        "DA:1,1",
        "end_of_record",
        "SF:./lib/c.js",
        "DA:4,1",
        "end_of_record",
      ].join("\n"),
      [ROOT],
    );
    expect([...(records?.keys() ?? [])]).toEqual(["src/a.ts", "src/b.ts", "lib/c.js"]);
    expect([...(records?.get("src/a.ts")?.hits.keys() ?? [])]).toEqual([2, 3]);
    // The whole record is kept to compare, its hits and function records included.
    expect(records?.get("src/a.ts")?.text).toBe("FN:1,a\nDA:2,3\nDA:3,0");
  });

  test("leaves out a file with no line record, as pharn-guard does, and paths outside the repository", () => {
    const records = parseLcov(
      "SF:src/a.ts\nFN:1,a\nend_of_record\nSF:/elsewhere/b.ts\nDA:1,1\nend_of_record\nSF:../c.ts\nDA:1,1\nend_of_record\n",
      [ROOT],
    );
    expect(records?.size).toBe(0);
  });

  test("reads a record with a bad line number or hit count as no line record", () => {
    const records = parseLcov("SF:a.js\nDA:0,1\nDA:x,1\nDA:2,-1\nDA:3,1\nend_of_record\n", [ROOT]);
    expect([...(records?.get("a.js")?.hits.keys() ?? [])]).toEqual([3]);
  });

  test("adds the records of a file named twice", () => {
    const records = parseLcov("SF:a.js\nDA:1,1\nend_of_record\nSF:a.js\nDA:5,0\nend_of_record\n", [ROOT]);
    expect([...(records?.get("a.js")?.hits.keys() ?? [])]).toEqual([1, 5]);
  });

  test("reads the hits of each line, the most for a line recorded twice", () => {
    const records = parseLcov("SF:a.js\nDA:1,2\nDA:3,0,c2hh\nend_of_record\nSF:a.js\nDA:1,5\nend_of_record\n", [ROOT]);
    expect([...(records?.get("a.js")?.hits ?? [])]).toEqual([
      [1, 5],
      [3, 0],
    ]);
  });

  /** Whether the report `lcov` says what the report `base` says, of each file. */
  const says = (lcov: string, base: string): boolean => {
    const [report, before] = [parseLcov(lcov, [ROOT]), parseLcov(base, [ROOT])];
    if (report === null || before === null) throw new Error("not lcov");
    return sameRecords(report, before);
  };

  // What pharn-guard counts nothing of cannot make a copy of the base's report look like one written for the change.
  const COPIED = "SF:a.js\nFN:1,f\nFNDA:1,f\nDA:2,1\nDA:3,0\nLF:2\nLH:1\nend_of_record\n";
  test.each([
    ["a record with no hit count", COPIED.replace("LF", "DA:5,\nLF")],
    ["a record with a blank hit count and a checksum", COPIED.replace("LF", "DA:5, ,c2hh\nLF")],
    ["a record with no comma", COPIED.replace("LF", "DA:5\nLF")],
    ["a record with no line number", COPIED.replace("LF", "DA:\nDA:,0\nLF")],
    ["a negative hit count", COPIED.replace("LF", "DA:5,-1\nLF")],
    ["a hit count that is not a number", COPIED.replace("LF", "DA:5,x\nDA:5,NaN\nDA:5,Infinity\nLF")],
    ["a line number that is not one", COPIED.replace("LF", "DA:0,0\nDA:5.5,1\nDA:x,1\nLF")],
    ["other totals", COPIED.replace("LF:2\nLH:1", "LF:9\nLH:9\nFNF:9\nFNH:9\nBRF:9\nBRH:9")],
    ["no totals", COPIED.replace("LF:2\nLH:1\n", "")],
    ["no end_of_record", COPIED.replace("end_of_record\n", "")],
    ["a line that is no lcov record", COPIED.replace("LF", "# DA:5,1\nXX:5\nLF")],
    ["a checksum, and a number written another way", COPIED.replace("DA:2,1", "DA:02,1.0,c2hh")],
    ["its line records in another order", COPIED.replace("DA:2,1\nDA:3,0", "DA:3,0\nDA:2,1")],
    ["the record twice", `${COPIED}${COPIED}`],
    ["the record twice, the second with its line records only", `${COPIED}SF:./a.js\nDA:2,1\nDA:3,0\nend_of_record\n`],
    ["a second record with nothing pharn-guard counts", `${COPIED}SF:a.js\nDA:5,\nLF:0\nend_of_record\n`],
    ["the file's record in two parts", COPIED.replace("DA:3", "end_of_record\nSF:a.js\nDA:3")],
    ["a record of another file with no hit count", `${COPIED}SF:b.js\nDA:2,\nend_of_record\n`],
    ["a second record of a line, not hit", COPIED.replace("DA:3", "DA:2,0\nDA:2,-0\nDA:3")],
    ["a second record of a line, not hit, before the first", COPIED.replace("DA:2", "DA:2,0\nDA:2")],
    ["one line record written twice", COPIED.replace("DA:3", "DA:2,1\nDA:3")],
    ["the record again in another order", `${COPIED}SF:a.js\nDA:3,0\nDA:2,1\nend_of_record\n`],
    ["a part of the record again", `${COPIED}SF:a.js\nDA:3,0\nend_of_record\n`],
    ["empty function and branch records", COPIED.replace("LF", "FN:\nFNL:\nFNA:\nFNDA:\nBRDA:\nMCDC:\nLF")],
    ["function records with no number", COPIED.replace("LF", "FN:g\nFN:,g\nFN:5\nFNDA:x,g\nMCDC:x,1\nLF")],
    [
      "branch records that lack a field",
      COPIED.replace("LF", "BRDA:x\nBRDA:5\nBRDA:5,0,1\nBRDA:5,0,0,\nBRDA:,0,0,1\nLF"),
    ],
  ])("a copy padded with %s says what the report it copies says", (_, padded) => {
    expect(says(padded, COPIED)).toBe(true);
  });

  test.each([
    ["a line's hits", COPIED.replace("DA:3,0", "DA:3,1")],
    ["a line more", COPIED.replace("LF", "DA:5,0\nLF")],
    ["a function more, with no line record of its own", COPIED.replace("DA:2", "FN:5,g\nDA:2")],
    ["a branch more", COPIED.replace("LF", "BRDA:2,0,0,1\nLF")],
    // The forms of the coverage tools: istanbul and vitest, node's test runner, lcov 2 and coverage.py.
    ["a function with a comma in its name", COPIED.replace("LF", "FN:5,g<a, b>\nLF")],
    ["a function's last line too", COPIED.replace("LF", "FN:5,9,g\nLF")],
    ["a function by its index", COPIED.replace("LF", "FNL:0,5,9\nLF")],
    ["a function's hits by its index", COPIED.replace("LF", "FNA:0,3,g\nLF")],
    ["other hits of a function", COPIED.replace("FNDA:1", "FNDA:2")],
    ["a branch that was not reached", COPIED.replace("LF", "BRDA:2,0,0,-\nLF")],
    ["a branch with a negative count, as vitest's v8 provider writes it", COPIED.replace("LF", "BRDA:2,0,1,-839\nLF")],
    ["a branch of an exception", COPIED.replace("LF", "BRDA:2,e0,0,1\nLF")],
    ["a branch named by words, with a comma in them", COPIED.replace("LF", "BRDA:2,0,jump to line 5, or exit,1\nLF")],
    ["a condition", COPIED.replace("LF", "MCDC:2,2,t,1,0,a\nLF")],
    ["other hits of a line in a second record", `${COPIED}SF:a.js\nDA:2,4\nend_of_record\n`],
    ["another file", `${COPIED}SF:b.js\nDA:2,1\nend_of_record\n`],
  ])("a report with %s says something else", (_, report) => {
    expect(says(report, COPIED)).toBe(false);
  });

  // Some tools write a checksum of each line's text (geninfo --checksum). It tells a new report from a copy only when
  // both reports have one for the line.
  const SUMMED = COPIED.replace("DA:2,1", "DA:2,1,YmVmb3Jl").replace("DA:3,0", "DA:3,0,c2FtZQ");
  test.each([
    ["the same checksums", SUMMED, true],
    ["another checksum of a line", SUMMED.replace("YmVmb3Jl", "YWZ0ZXI"), false],
    ["no checksums", COPIED, true],
    ["a blank checksum", SUMMED.replace(",YmVmb3Jl", ","), true],
    ["a second record of a line, not hit, with a checksum made up", SUMMED.replace("DA:3", "DA:2,0,eA\nDA:3"), true],
    ["the same before the first", SUMMED.replace("DA:2", "DA:2,0,eA\nDA:2"), true],
  ])("a report with %s, held against one with checksums", (_, report, same) => {
    expect(says(report, SUMMED)).toBe(same);
  });

  test("is null for a report that names no file: not lcov", () => {
    expect(parseLcov('<?xml version="1.0"?><coverage></coverage>', [ROOT])).toBeNull();
  });
});

describe("reportText", () => {
  test("a UTF-8 report is its text as before", () => {
    const text = "TN:\nSF:src/ż.ts\r\nDA:1,1\nend_of_record\n";
    expect(reportText(Buffer.from(text))).toBe(text);
  });

  test("a line that is not UTF-8 keeps its bytes as pathText does, and the other lines are as before", () => {
    // `src/café.js` with its é written in Latin-1, beside `src/ż.js` in UTF-8.
    const bytes = Buffer.concat([
      Buffer.from("SF:src/ż.js\nDA:1,1\nend_of_record\nSF:src/caf"),
      Buffer.of(0xe9),
      Buffer.from(".js\nDA:2,1\nend_of_record\n"),
    ]);
    const records = parseLcov(reportText(bytes), [ROOT]);
    expect([...(records?.keys() ?? [])]).toEqual(["src/ż.js", "src/caf\udce9.js"]);
  });

  test("an absolute path that is not UTF-8 is read relative to a root whose name is not ASCII, both byte by byte", () => {
    const root = "/work/żółw";
    const bytes = Buffer.concat([Buffer.from(`SF:${root}/src/caf`), Buffer.of(0xe9), Buffer.from(".js\nDA:2,1\n")]);
    const rawRoot = [...Buffer.from(root)].map((byte) => String.fromCharCode(byte < 0x80 ? byte : 0xdc00 + byte));
    expect([...(parseLcov(reportText(bytes), [root])?.keys() ?? [])]).toEqual([]);
    expect([...(parseLcov(reportText(bytes), [root, rawRoot.join("")])?.keys() ?? [])]).toEqual(["src/caf\udce9.js"]);
  });
});

describe("source files, as pharn-guard 0.17.0 names them", () => {
  test.each([
    ["src/a.ts", "ts"],
    ["src/a.tsx", "ts"],
    ["src/a.mts", "ts"],
    ["src/a.cts", "ts"],
    ["src/a.js", "js"],
    ["src/a.jsx", "js"],
    ["src/a.mjs", "js"],
    ["src/a.cjs", "js"],
    ["app/main.py", "py"],
    ["README.md", null],
    ["main.go", null],
    ["Makefile", null],
  ])("%s is %s", (path, language) => {
    expect(sourceLanguage(path)).toBe(language);
  });

  test.each([
    ["src/a.test.ts", true],
    ["src/a.spec.js", true],
    ["e2e/login.e2e.ts", true],
    ["e2e/login.pw.ts", true],
    ["test/helper.ts", true],
    ["pkg/tests/util.py", true],
    ["src/__tests__/a.js", true],
    ["test_app.py", true],
    ["app_test.py", true],
    ["src/a.ts", false],
    ["src/testing.ts", false],
    ["src/contest.ts", false],
  ])("%s is a test file: %s", (path, test) => {
    expect(isTestFile(path)).toBe(test);
  });
});

describe("codeLines: the added lines that hold code", () => {
  const lines = (text: string, language: "js" | "ts" | "py" = "ts"): number[] => [...codeLines(text, language)];

  test("a blank line, a comment and a first line `#!` hold no code", () => {
    const text = [
      "#!/usr/bin/env node",
      "",
      "   ",
      "// a comment",
      "/* a block",
      " * that goes on",
      " */",
      "/** one */",
    ];
    expect(lines(text.join("\n"), "js")).toEqual([]);
  });

  test("code next to a comment is code; a `//` in a string is not a comment", () => {
    const text = ['const url = "http://example.com"; // the home', "/* before */ run();", "x = 1; /* after */"];
    expect(lines(text.join("\n"))).toEqual([1, 2, 3]);
  });

  test("a regex literal is not a comment: a `/*` or `//` in one hides no line", () => {
    const text = [
      "export const pattern = /[/*]/;", // 1
      "export function f() {", // 2
      "  return 1;", // 3
      "}", // 4
      "const url = /https?:\\/\\//.test(s) && s;", // 5
      "const half = total / 2; // a division", // 6
      "/* a real comment */", // 7
      "if (ok(value)) /[/*]/.test(value);", // 8
      "const third = f(total) / 3; // a division", // 9
      "const el = <b>bold</b>;", // 10: JSX's `/` reads as a regex to the end of the line, which holds no comment
      "while (more()) /* why */ /[/*]/.test(value);", // 11
      "next();", // 12
    ];
    expect(lines(text.join("\n"), "js")).toEqual([1, 2, 3, 5, 6, 8, 9, 10, 11, 12]);
  });

  test("a type-only declaration with generics over several lines holds no code, up to its closing `>`", () => {
    const text = [
      "export type Selected = Pick<", // 1
      "  Shape,", // 2
      '  "size" | "name"', // 3
      ">;", // 4
      "type Handler<", // 5
      "  T extends Shape,", // 6
      "> = (shape: T) => void;", // 7
      "export const area = (s: Shape): number => s.size;", // 8
    ];
    expect(lines(text.join("\n"))).toEqual([8]);
  });

  test("a type-only declaration holds no code, over all its lines", () => {
    const text = [
      "export interface Shape {", // 1
      "  size: number;", // 2
      "  inner: { a: string };", // 3
      "}", // 4
      "type Kind =", // 5
      '  | "a"', // 6
      '  | "b";', // 7
      "export type Pair<T> = [T, T];", // 8
      "declare global {", // 9
      "  var x: number;", // 10
      "}", // 11
      "export declare function f(): void;", // 12
      "export const area = (s: Shape): number => s.size;", // 13
    ];
    expect(lines(text.join("\n"))).toEqual([13]);
  });

  test("in JavaScript a line that starts with `type` or `interface` is code", () => {
    expect(lines("type = 1;\ninterface;\n", "js")).toEqual([1, 2]);
  });

  test("an import or export of other modules holds no code, over all its lines; a dynamic import does", () => {
    const text = [
      'import { join } from "node:path";', // 1
      'import type { Stats } from "node:fs";', // 2
      "import {", // 3
      "  a,", // 4
      "  b,", // 5
      '} from "./ab.js";', // 6
      'import "./side-effect.js";', // 7
      'export * from "./c.js";', // 8
      "export { a, b };", // 9
      'export type { Shape } from "./shape.js";', // 10
      'const m = await import("./m.js");', // 11
      "const url = import.meta.url;", // 12
      'import fs = require("fs");', // 13
      "export function f() {", // 14
      "export default 1;", // 15
    ];
    expect(lines(text.join("\n"))).toEqual([11, 12, 13, 14, 15]);
  });

  test("a line of closing brackets holds no code; a line that opens a statement does", () => {
    const text = ["function f() {", "  return [", "    1,", "  ];", "}", "});", "  },"];
    expect(lines(text.join("\n"), "js")).toEqual([1, 2, 3]);
  });

  test("in Python, a blank line, a comment and closing brackets hold no code", () => {
    const text = ["import os", "", "# a comment", "def f():", '    return "#not a comment"', "    )", "x = 1  # set x"];
    expect(lines(text.join("\n"), "py")).toEqual([1, 4, 5, 7]);
  });

  test("a template string that spans lines keeps its `//` and `/*` as text", () => {
    // Each line of the string is part of a statement: code.
    const text = ["const t = `a", "// not a comment", "/* nor this", "`;", "// a comment"];
    expect(lines(text.join("\n"), "js")).toEqual([1, 2, 3, 4]);
  });
});

describe("hunks", () => {
  const DIFF = [
    "diff --git a/x b/x",
    "@@ -0,0 +1,2 @@", // two lines added at the top
    "+a",
    "+b",
    "@@ -3 +5 @@", // line 3 changed in place
    "-c",
    "+C",
    "@@ -5,2 +6,0 @@", // lines 5 and 6 removed
    "-e",
    "-f",
    "@@ -9,0 +11,3 @@", // three lines added after line 9
  ].join("\n");

  test("parseHunks reads each hunk header, a missing count meaning 1", () => {
    expect(parseHunks(DIFF)).toEqual([
      { oldStart: 0, oldCount: 0, newStart: 1, newCount: 2 },
      { oldStart: 3, oldCount: 1, newStart: 5, newCount: 1 },
      { oldStart: 5, oldCount: 2, newStart: 6, newCount: 0 },
      { oldStart: 9, oldCount: 0, newStart: 11, newCount: 3 },
    ]);
  });

  test("addedLines are the new file's lines the hunks add", () => {
    expect(addedLines(parseHunks(DIFF))).toEqual([1, 2, 5, 11, 12, 13]);
  });

  test("newLineOf moves an unchanged line by what was added and removed before it, and is null for a removed one", () => {
    const hunks = parseHunks(DIFF);
    expect([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((old) => newLineOf(old, hunks))).toEqual([
      3,
      4,
      null,
      6,
      null,
      null,
      7,
      8,
      9,
      13,
    ]);
  });
});
