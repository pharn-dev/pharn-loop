import { describe, expect, test } from "vitest";
import { escapeControlCharacters, shown } from "../../src/text.js";

describe("escapeControlCharacters", () => {
  test.each([
    ["plain text", "plain text"],
    ["a\u001b[2Jb", "a\\u001b[2Jb"],
    ["tab\tnew\nline", "tab\\u0009new\\u000aline"],
    ["del\u007f c1\u009b", "del\\u007f c1\\u009b"],
    ["ünïcode ✓", "ünïcode ✓"],
    // A lone surrogate, a byte of a path that is not UTF-8 as pathText keeps it, is escaped; a pair is a character.
    ["caf\udce9.txt", "caf\\udce9.txt"],
    ["\u{10080}.txt", "\u{10080}.txt"],
  ])("%j is shown as %j", (text, escaped) => {
    expect(escapeControlCharacters(text)).toBe(escaped);
  });
});

describe("shown", () => {
  test("quotes text as JSON and escapes the controls JSON leaves", () => {
    expect(shown('say "hi"')).toBe('"say \\"hi\\""');
    expect(shown("x\u001b[2J")).toBe('"x\\u001b[2J"');
    expect(shown("del\u007f c1\u0085")).toBe('"del\\u007f c1\\u0085"');
  });
});
