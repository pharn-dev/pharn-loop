// CORE-1270: the text of a path git gives, and its bytes again.
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { byteText, pathBytes, pathText, startablePath } from "../../src/git.js";

const CAFE = Buffer.from("café.txt", "latin1");

describe("pathText and pathBytes", () => {
  test("a UTF-8 path is its text as before, and gives its bytes back", () => {
    // U+10080's low surrogate is U+DC80: a character of a UTF-8 path is never taken for a byte.
    for (const path of ["a.txt", "ż/ę.txt", "日本語/ファイル", "\u{10080}.txt", "caf\\udce9.txt"]) {
      const bytes = Buffer.from(path, "utf8");
      expect(pathText(bytes)).toBe(path);
      expect(pathBytes(path)).toEqual(bytes);
    }
  });

  test("a path that is not UTF-8 keeps each byte above 0x7F as a lone surrogate, and gives its bytes back", () => {
    expect(pathText(CAFE)).toBe("caf\udce9.txt");
    expect(JSON.stringify(pathText(CAFE))).toBe('"caf\\udce9.txt"');
    expect(pathBytes(pathText(CAFE))).toEqual(CAFE);
    // A valid character in a path that is not UTF-8 is kept as its bytes too.
    const mixed = Buffer.concat([Buffer.from("ż/"), CAFE]);
    expect(pathText(mixed)).toBe("\udcc5\udcbc/caf\udce9.txt");
    expect(pathBytes(pathText(mixed))).toEqual(mixed);
  });

  test("no two paths share a text", () => {
    const paths = [
      CAFE,
      Buffer.from("caf�.txt", "utf8"),
      Buffer.from("caf\\udce9.txt", "utf8"),
      // U+DCE9 written as UTF-8 would write it: not UTF-8, since a surrogate is no character.
      Buffer.concat([Buffer.from("caf"), Buffer.of(0xed, 0xb3, 0xa9), Buffer.from(".txt")]),
      Buffer.from("café.txt", "utf8"),
    ];
    const texts = paths.map(pathText);
    expect(new Set(texts).size).toBe(paths.length);
    for (const [index, text] of texts.entries()) expect(pathBytes(text)).toEqual(paths[index]);
  });

  test("byteText reads any bytes byte by byte, as pathText reads a path that is not UTF-8", () => {
    expect(byteText(CAFE)).toBe(pathText(CAFE));
    // A UTF-8 path too: its ż is two bytes, each a lone surrogate, so it matches a path that is not UTF-8 read the same way.
    expect(byteText(Buffer.from("/tmp/ż"))).toBe("/tmp/\udcc5\udcbc");
    expect(byteText(Buffer.from("a.txt"))).toBe("a.txt");
  });

  test("a path joined to a directory gives the directory's bytes and the path's", () => {
    expect(pathBytes(join("/tmp/ż", pathText(CAFE), ".git"))).toEqual(
      Buffer.concat([Buffer.from("/tmp/ż/"), CAFE, Buffer.from("/.git")]),
    );
  });
});

describe("startablePath", () => {
  test("gives a UTF-8 path as it is, and refuses one with a byte that is not UTF-8, naming it", () => {
    expect(startablePath("/tmp/ż/sub")).toBe("/tmp/ż/sub");
    expect(() => startablePath(`/tmp/${pathText(CAFE)}`)).toThrow(
      'git cannot be started in "/tmp/caf\\udce9.txt": its path is not UTF-8',
    );
  });
});
