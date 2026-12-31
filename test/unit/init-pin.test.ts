// Pinning pharn-loop in a Node project's package.json (CORE-790): only the value changes, the rest of the text
// stays byte for byte.
import { describe, expect, test } from "vitest";
import { pinPackage } from "../../src/init/pin.js";

const VERSION = "0.2.0";

function pinned(text: string, force = false): string {
  const result = pinPackage(text, VERSION, force);
  if (!("action" in result) || result.action !== "pinned") throw new Error(JSON.stringify(result));
  return result.text;
}

describe("a package.json with no pin", () => {
  test("gets devDependencies at its end, in its indent, with its final line break", () => {
    const text = '{\n  "name": "app",\n  "scripts": { "test": "vitest" }\n}\n';
    expect(pinned(text)).toBe(
      '{\n  "name": "app",\n  "scripts": { "test": "vitest" },\n  "devDependencies": {\n    "pharn-loop": "0.2.0"\n  }\n}\n',
    );
  });

  test.each([
    ["4 spaces", "    "],
    ["a tab", "\t"],
  ])("keeps an indent of %s", (_name, indent) => {
    const text = `{\n${indent}"name": "app"\n}\n`;
    expect(pinned(text)).toBe(
      `{\n${indent}"name": "app",\n${indent}"devDependencies": {\n${indent}${indent}"pharn-loop": "0.2.0"\n${indent}}\n}\n`,
    );
  });

  test("keeps a file without a final line break without one", () => {
    expect(pinned('{\n  "name": "app"\n}')).toMatch(/\n}$/);
  });

  test("an empty object gets the one key", () => {
    expect(pinned("{}\n")).toBe('{\n  "devDependencies": {\n    "pharn-loop": "0.2.0"\n  }\n}\n');
  });

  test("goes in sorted order among sorted devDependencies", () => {
    const text = '{\n  "devDependencies": {\n    "eslint": "9.0.0",\n    "vitest": "5.0.0"\n  }\n}\n';
    expect(pinned(text)).toBe(
      '{\n  "devDependencies": {\n    "eslint": "9.0.0",\n    "pharn-loop": "0.2.0",\n    "vitest": "5.0.0"\n  }\n}\n',
    );
  });

  test("goes last among devDependencies that are not sorted", () => {
    const text = '{\n  "devDependencies": {\n    "vitest": "5.0.0",\n    "eslint": "9.0.0"\n  }\n}\n';
    expect(pinned(text)).toBe(
      '{\n  "devDependencies": {\n    "vitest": "5.0.0",\n    "eslint": "9.0.0",\n    "pharn-loop": "0.2.0"\n  }\n}\n',
    );
  });

  test("goes last when it sorts after every key", () => {
    const text = '{\n  "devDependencies": {\n    "eslint": "9.0.0"\n  }\n}\n';
    expect(pinned(text)).toBe('{\n  "devDependencies": {\n    "eslint": "9.0.0",\n    "pharn-loop": "0.2.0"\n  }\n}\n');
  });

  test("an empty devDependencies gets the one key", () => {
    expect(pinned('{\n  "devDependencies": {}\n}\n')).toBe(
      '{\n  "devDependencies": {\n    "pharn-loop": "0.2.0"\n  }\n}\n',
    );
  });

  test("strings with braces, quotes and escapes before it are read as strings", () => {
    const text = '{\n  "scripts": { "x": "echo \\"}{\\" [ ]" },\n  "n": 1.50,\n  "a": [1, {"b": null}]\n}\n';
    const result = pinned(text);
    expect(result.startsWith(text.slice(0, -3))).toBe(true);
    expect(JSON.parse(result).devDependencies).toEqual({ "pharn-loop": VERSION });
    // A number keeps its text: the file is not written again from the parsed object.
    expect(result).toContain('"n": 1.50');
  });
});

describe("a package.json with a pin", () => {
  test("of this version is unchanged", () => {
    expect(pinPackage('{ "devDependencies": { "pharn-loop": "0.2.0" } }', VERSION, false)).toEqual({
      action: "unchanged",
    });
  });

  test.each(["0.1.0", "0.2.0-rc.1", "0.1.9+build.5"])("of an older exact version %s is set to this one", (other) => {
    const text = `{\n  "devDependencies": {\n    "pharn-loop": "${other}",\n    "z": "1.0.0"\n  }\n}\n`;
    expect(pinned(text)).toBe(text.replace(other, VERSION));
  });

  // An older pharn-loop's init does not move a project back to its own version.
  test.each(["0.2.1", "0.3.0-rc.1", "1.0.0+build.5"])("of a newer version %s is kept, and set with force", (other) => {
    const text = `{\n  "devDependencies": {\n    "pharn-loop": "${other}",\n    "z": "1.0.0"\n  }\n}\n`;
    expect(pinPackage(text, VERSION, false)).toEqual({
      action: "kept",
      conflict: true,
      reason: `devDependencies holds pharn-loop "${other}", newer than this 0.2.0; init --force pins it`,
    });
    expect(pinned(text, true)).toBe(text.replace(other, VERSION));
  });

  test.each(["^0.1.0", "latest", "file:../pharn-loop", "~0.2.0"])("of %s is kept, and replaced with force", (range) => {
    const text = `{ "devDependencies": { "pharn-loop": "${range}" } }`;
    const kept = pinPackage(text, VERSION, false);
    expect(kept).toEqual({
      action: "kept",
      conflict: true,
      reason: `devDependencies holds pharn-loop ${JSON.stringify(range)}, not an exact version; init --force pins 0.2.0`,
    });
    expect(pinned(text, true)).toBe(`{ "devDependencies": { "pharn-loop": "${VERSION}" } }`);
  });

  test("that is not a string is kept", () => {
    expect(pinPackage('{ "devDependencies": { "pharn-loop": 1 } }', VERSION, false)).toMatchObject({ action: "kept" });
  });

  test.each(['"a\\u007f\\u009b"', '["a\\u007f\\u009b"]'])(
    "of %s is shown with its control characters escaped",
    (held) => {
      expect(pinPackage(`{ "devDependencies": { "pharn-loop": ${held} } }`, VERSION, false)).toMatchObject({
        reason: `devDependencies holds pharn-loop ${held}, not an exact version; init --force pins 0.2.0`,
      });
    },
  );

  test("of another version in dependencies is kept, even with force, and says what pins it", () => {
    const text = '{ "dependencies": { "pharn-loop": "0.1.0" } }';
    for (const force of [false, true]) {
      expect(pinPackage(text, VERSION, force)).toEqual({
        action: "kept",
        conflict: true,
        reason: "pharn-loop is in dependencies, not pinned to 0.2.0: pin it there, or move it to devDependencies",
      });
    }
  });

  test("of this version in dependencies is kept, and is no conflict: the project is pinned", () => {
    const text = '{ "dependencies": { "pharn-loop": "0.2.0" } }';
    for (const force of [false, true]) {
      expect(pinPackage(text, VERSION, force)).toEqual({
        action: "kept",
        conflict: false,
        reason: "pharn-loop 0.2.0 is pinned in dependencies",
      });
    }
  });
});

describe("a package.json as an editor on Windows saves it", () => {
  test("with CRLF line breaks gets a new devDependencies with CRLF line breaks", () => {
    expect(pinned('{\r\n  "name": "app"\r\n}\r\n')).toBe(
      '{\r\n  "name": "app",\r\n  "devDependencies": {\r\n    "pharn-loop": "0.2.0"\r\n  }\r\n}\r\n',
    );
  });

  test("with CRLF line breaks gets a new key with a CRLF line break", () => {
    const text = '{\r\n  "devDependencies": {\r\n    "a": "1.0.0",\r\n    "z": "1.0.0"\r\n  }\r\n}\r\n';
    expect(pinned(text)).toBe(
      '{\r\n  "devDependencies": {\r\n    "a": "1.0.0",\r\n    "pharn-loop": "0.2.0",\r\n    "z": "1.0.0"\r\n  }\r\n}\r\n',
    );
    expect(pinned('{\r\n  "devDependencies": {}\r\n}\r\n')).not.toMatch(/[^\r]\n/);
  });

  test("with a byte-order mark is pinned, and keeps the mark", () => {
    expect(pinned('\uFEFF{\n  "name": "app"\n}\n')).toBe(
      '\uFEFF{\n  "name": "app",\n  "devDependencies": {\n    "pharn-loop": "0.2.0"\n  }\n}\n',
    );
    expect(pinPackage('\uFEFF{ "devDependencies": { "pharn-loop": "0.2.0" } }', VERSION, false)).toEqual({
      action: "unchanged",
    });
  });
});

describe("the indent of the pin", () => {
  test("is one level as the top-level keys have it, not that of a line further in", () => {
    const text = '{"name": "app", "files": [\n        "dist"\n  ],\n  "scripts": {}\n}\n';
    expect(pinned(text)).toBe(
      '{"name": "app", "files": [\n        "dist"\n  ],\n  "scripts": {},\n  "devDependencies": {\n    "pharn-loop": "0.2.0"\n  }\n}\n',
    );
  });

  test("is that of the other devDependencies, whatever the rest of the file has", () => {
    const text = '{"name": "app", "files": [\n        "dist"\n  ],\n  "devDependencies": {\n      "a": "1"\n  }\n}\n';
    expect(pinned(text)).toBe(
      '{"name": "app", "files": [\n        "dist"\n  ],\n  "devDependencies": {\n      "a": "1",\n      "pharn-loop": "0.2.0"\n  }\n}\n',
    );
  });

  test("on one line stays valid JSON", () => {
    const result = pinned('{"name":"app","devDependencies":{"a":"1"}}');
    expect(JSON.parse(result).devDependencies).toEqual({ a: "1", "pharn-loop": VERSION });
  });
});

describe("a package.json that cannot be pinned", () => {
  test.each([
    ["{ name: app }", "package.json is not JSON"],
    ["[]", "package.json is not a JSON object"],
    ['{ "devDependencies": [] }', "package.json has devDependencies that is not an object"],
  ])("%s is an error", (text, error) => {
    expect(pinPackage(text, VERSION, false)).toEqual({ error });
  });
});
