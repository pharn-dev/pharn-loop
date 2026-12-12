// The end of a command's output: never more bytes than asked, starting at a character and, when there is one, at a line.
import { describe, expect, test } from "vitest";
import { createTail, tailText } from "../../src/driver/tail.js";

const bytes = (text: string) => Buffer.from(text, "utf8");

describe("tailText", () => {
  test.each([
    ["text that fits, whole", "a\nb\n", 4, "a\nb\n"],
    ["nothing of empty text", "", 4, ""],
    ["nothing when it may hold nothing", "abc", 0, ""],
    ["whole lines: a line cut in two is left out", "first\nsecond\nthird\n", 9, "third\n"],
    ["a line that starts exactly at the cut", "first\nsecond\n", 7, "second\n"],
    ["the end of a last line longer than the limit", "ab\n0123456789", 4, "6789"],
    ["the end of a last line longer than the limit, with its newline", "0123456789\n", 4, "789\n"],
    ["no half character", "zażółć", 5, "łć"],
    ["no half character of four bytes", "a😀b", 4, "b"],
  ])("keeps %s", (_name, text, max, expected) => {
    expect(tailText(bytes(text), max)).toBe(expected);
    expect(Buffer.byteLength(expected)).toBeLessThanOrEqual(max);
  });
});

describe("createTail", () => {
  test.each([[0], [1], [7], [64], [1_000]])(
    "of %i bytes is the tail of everything pushed, however it is cut up",
    (max) => {
      const text = Array.from({ length: 300 }, (_, index) => `line ${index}: zażółć 😀\n`).join("");
      const characters = [...text];
      for (const size of [1, 13, 500, characters.length]) {
        const tail = createTail(max);
        for (let at = 0; at < characters.length; at += size) tail.push(characters.slice(at, at + size).join(""));
        expect(tail.text()).toBe(tailText(bytes(text), max));
      }
    },
  );

  test("of nothing is empty", () => {
    expect(createTail(10).text()).toBe("");
  });
});
