// Pinning pharn-loop in a Node project's package.json (PL1.12, CORE-790): only the value changes, the rest of the text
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

  test.each(["0.1.0", "0.3.0-rc.1", "1.0.0+build.5"])("of another exact version %s is set to this one", (other) => {
    const text = `{\n  "devDependencies": {\n    "pharn-loop": "${other}",\n    "z": "1.0.0"\n  }\n}\n`;
    expect(pinned(text)).toBe(text.replace(other, VERSION));
  });

  test.each(["^0.1.0", "latest", "file:../pharn-loop", "~0.2.0"])("of %s is kept, and replaced with force", (range) => {
    const text = `{ "devDependencies": { "pharn-loop": "${range}" } }`;
    const kept = pinPackage(text, VERSION, false);
    expect(kept).toEqual({
      action: "kept",
      reason: `devDependencies holds pharn-loop ${JSON.stringify(range)}, not an exact version; init --force pins 0.2.0`,
    });
    expect(pinned(text, true)).toBe(`{ "devDependencies": { "pharn-loop": "${VERSION}" } }`);
  });

  test("that is not a string is kept", () => {
    expect(pinPackage('{ "devDependencies": { "pharn-loop": 1 } }', VERSION, false)).toMatchObject({ action: "kept" });
  });

  test("in dependencies is kept, even with force", () => {
    const text = '{ "dependencies": { "pharn-loop": "0.1.0" } }';
    for (const force of [false, true]) {
      expect(pinPackage(text, VERSION, force)).toEqual({
        action: "kept",
        reason: "pharn-loop is in dependencies: move it to devDependencies to pin it there",
      });
    }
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
