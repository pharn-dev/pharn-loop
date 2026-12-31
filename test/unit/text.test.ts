import { describe, expect, test } from "vitest";
import { escapeControlCharacters, holdsControlCharacter, ownLine, shown, shownInAscii } from "../../src/text.js";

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
    // What can show the rest of a line reversed, or as another line.
    ["a\u202ab\u202ec\u2066d\u2069e", "a\\u202ab\\u202ec\\u2066d\\u2069e"],
    ["a\u2028b\u2029c", "a\\u2028b\\u2029c"],
    // The marks of honest right-to-left text stay, and so do the characters beside those above.
    ["\u200e\u200f\u061c", "\u200e\u200f\u061c"],
    ["\u2027\u202f\u2065\u206a", "\u2027\u202f\u2065\u206a"],
  ])("%j is shown as %j", (text, escaped) => {
    expect(escapeControlCharacters(text)).toBe(escaped);
    expect(holdsControlCharacter(text)).toBe(escaped !== text);
  });
});

describe("ownLine", () => {
  test("is one line, whatever the text holds, and escapes nothing twice", () => {
    expect(ownLine("fatal: x\u009b\npharn-loop: green")).toBe("pharn-loop: fatal: x\\u009b\\u000apharn-loop: green\n");
    expect(ownLine(`cannot read ${JSON.stringify('a"\u001b')}`)).toBe('pharn-loop: cannot read "a\\"\\u001b"\n');
  });
});

describe("shown", () => {
  test("quotes text as JSON and escapes the controls JSON leaves", () => {
    expect(shown('say "hi"')).toBe('"say \\"hi\\""');
    expect(shown("x\u001b[2J")).toBe('"x\\u001b[2J"');
    expect(shown("del\u007f c1\u0085")).toBe('"del\\u007f c1\\u0085"');
    expect(shown("a\u202eb\u2028")).toBe('"a\\u202eb\\u2028"');
  });
});

describe("shownInAscii", () => {
  test("is JSON with each character that is not printable ASCII as its escape, so that two Unicode forms are told apart", () => {
    expect(shownInAscii("caf\u00e9.js")).toBe('"caf\\u00e9.js"');
    expect(shownInAscii("cafe\u0301.js")).toBe('"cafe\\u0301.js"');
    expect(shownInAscii('say "hi"\u007f \u{1f600}')).toBe('"say \\"hi\\"\\u007f \\ud83d\\ude00"');
    expect(JSON.parse(shownInAscii("caf\u00e9 \u{1f600}"))).toBe("caf\u00e9 \u{1f600}");
  });
});
