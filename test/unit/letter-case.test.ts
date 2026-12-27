import { describe, expect, test } from "vitest";
import { foldedPath, unicodePath } from "../../src/letter-case.js";

describe("foldedPath", () => {
  test.each([
    ["a letter in both cases", "src/Impl.js", "SRC/impl.JS"],
    ["é in both forms and both cases", "cafe\u0301.js", "CAF\u00c9.js"],
    ["ß and SS", "stra\u00dfe", "STRASSE"],
    ["the long s and s", "\u017f", "s"],
    ["the last sigma of a word and a capital one", "\u03c2", "\u03a3"],
    ["the sign for kelvin and k", "\u212a", "k"],
  ])("gives %s one key", (_, one, other) => {
    expect(foldedPath(one)).toBe(foldedPath(other));
  });

  test("two names that are not one keep two keys", () => {
    const names = ["impl.js", "imp1.js", "cafe.js", "caf\u00e9.js", "src/impl.js", "src-impl.js"];
    expect(new Set(names.map(foldedPath)).size).toBe(names.length);
  });
});

describe("unicodePath", () => {
  test("gives the two forms of a letter one key, and its two cases two", () => {
    expect(unicodePath("cafe\u0301.js")).toBe(unicodePath("caf\u00e9.js"));
    expect(unicodePath("Caf\u00e9.js")).not.toBe(unicodePath("caf\u00e9.js"));
  });
});
