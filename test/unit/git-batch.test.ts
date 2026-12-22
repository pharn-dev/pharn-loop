// The readers of git's batch output that the round's read-back streams from a file (CORE-1345): `cat-file --batch`,
// `cat-file --batch-check` and `check-attr -z`, at every block size, so an object, a line or a field split across two
// blocks reads the same.
import { closeSync, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { type BatchObject, readAttributes, readObjects, readRecords } from "../../src/git.js";

/** A file that holds `bytes`, open for reading. */
function fileOf(bytes: Buffer): number {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-batch-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const fd = openSync(join(dir, "out"), "w+");
  onTestFinished(() => closeSync(fd));
  writeSync(fd, bytes);
  return fd;
}

const BLOB = "0123456789abcdef0123456789abcdef01234567";
const MISSING = "fedcba9876543210fedcba9876543210fedcba98";
const EMPTY = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";

describe("readObjects", () => {
  test("reads each object of cat-file --batch output from a file, block by block, a missing one included", () => {
    // A content with a line feed and a NUL in it, a missing object, and an empty one.
    const content = Buffer.from("line\n\0two\n");
    const bytes = Buffer.concat([
      Buffer.from(`${BLOB} blob ${content.length}\n`),
      content,
      Buffer.from(`\n${MISSING} missing\n${EMPTY} blob 0\n\n`),
    ]);
    const fd = fileOf(bytes);
    for (let block = 1; block <= bytes.length + 1; block++) {
      const read: BatchObject[] = [];
      readObjects(fd, (object) => read.push(object), block);
      expect(read, `block of ${block} bytes`).toEqual([
        { id: BLOB, type: "blob", content },
        { id: MISSING, type: null, content: null },
        { id: EMPTY, type: "blob", content: Buffer.alloc(0) },
      ]);
    }
  });

  test("copies a content of many blocks a few times at most, not once per block", () => {
    const content = Buffer.alloc(4 * 1024 * 1024, "x");
    const fd = fileOf(Buffer.concat([Buffer.from(`${BLOB} blob ${content.length}\n`), content, Buffer.from("\n")]));
    const concat = vi.spyOn(Buffer, "concat");
    onTestFinished(() => concat.mockRestore());
    const read: BatchObject[] = [];
    readObjects(fd, (object) => read.push(object));
    const copied = concat.mock.results.reduce((sum, { value }) => sum + (value as Buffer).length, 0);
    expect(read.map((object) => object.content?.equals(content))).toEqual([true]);
    expect(copied).toBeLessThan(3 * content.length);
  });

  test("throws when the output ends inside an object", () => {
    const fd = fileOf(Buffer.from(`${BLOB} blob 10\nshort\n`));
    expect(() => readObjects(fd, () => {})).toThrow("git cat-file --batch ended inside an object");
  });
});

describe("readAttributes", () => {
  test("reads check-attr -z output split across blocks", () => {
    const records = [
      ["a.bin", "filter", "lfs"],
      ["dir/é.txt", "filter", "unspecified"],
      ["b c", "filter", "set"],
    ];
    const bytes = Buffer.from(records.map((fields) => fields.map((field) => `${field}\0`).join("")).join(""));
    const fd = fileOf(bytes);
    for (let block = 1; block <= bytes.length + 1; block++) {
      const read: string[][] = [];
      readAttributes(fd, (path, value) => read.push([path.toString(), value.toString()]), block);
      expect(read, `block of ${block} bytes`).toEqual(records.map(([path = "", , value = ""]) => [path, value]));
    }
  });
});

describe("readRecords with a line feed for its separator", () => {
  test("reads cat-file --batch-check lines", () => {
    const listed = [`${BLOB} blob 130`, `${MISSING} missing`];
    const bytes = Buffer.from(listed.map((line) => `${line}\n`).join(""));
    const fd = fileOf(bytes);
    for (let block = 1; block <= bytes.length + 1; block++) {
      const read: string[] = [];
      readRecords(fd, (line) => read.push(line.toString()), block, 0x0a);
      expect(read, `block of ${block} bytes`).toEqual(listed);
    }
  });
});
