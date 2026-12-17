// Gate commands from a Node project's package.json: fixed script names, in a fixed order, each as its own text with
// its pre and post scripts, and the project's node_modules/.bin named for the gate port's PATH. Running those commands
// is tested in test/fixtures/discover.test.ts.
import { describe, expect, test } from "vitest";
import { DISCOVERED_PATH, discoverGates } from "../../src/gate/discover.js";

const manifest = (scripts: unknown): string => JSON.stringify({ name: "p", scripts });

/** The script names discovered, in order. */
function names(text: string): string[] {
  const found = discoverGates(text);
  if ("error" in found) throw new Error(found.error);
  return found.gates.map((gate) => gate.script);
}

describe("discoverGates", () => {
  test("takes the tests, lint, typecheck and format check, in that order", () => {
    const scripts = { "format:check": "x", typecheck: "x", lint: "x", test: "x", build: "x", dev: "x" };
    expect(names(manifest(scripts))).toEqual(["test", "lint", "typecheck", "format:check"]);
  });

  test("takes test:coverage over test: the check reads the coverage report the tests write", () => {
    expect(names(manifest({ test: "x", "test:coverage": "x" }))).toEqual(["test:coverage"]);
  });

  test("takes only the scripts the file has", () => {
    expect(names(manifest({ lint: "x" }))).toEqual(["lint"]);
  });

  test("ignores scripts inherited from Object.prototype", () => {
    Object.defineProperty(Object.prototype, "lint", { value: "evil", configurable: true });
    Object.defineProperty(Object.prototype, "pretest", { value: "evil", configurable: true });
    try {
      expect(discoverGates(manifest({ test: "vitest" }))).toEqual({
        gates: [{ script: "test", command: "vitest" }],
      });
    } finally {
      Reflect.deleteProperty(Object.prototype, "lint");
      Reflect.deleteProperty(Object.prototype, "pretest");
    }
  });

  test("a script that is empty or not text is not taken", () => {
    expect(names(manifest({ test: " ", "test:coverage": 1, lint: "x" }))).toEqual(["lint"]);
  });

  test("runs the script's own text from the file, not npm run, so the work tree's package.json does not decide", () => {
    const found = discoverGates(manifest({ test: "vitest run --coverage" }));
    expect(found).toEqual({ gates: [{ script: "test", command: "vitest run --coverage" }] });
  });

  test("only the listed names are taken: a name that is shell text is never run", () => {
    expect(names(manifest({ "lint; rm -rf /": "x", test: "x" }))).toEqual(["test"]);
  });

  test("wraps a script with its pre and post scripts, each in its own sh, chained with &&", () => {
    const found = discoverGates(manifest({ pretest: "echo 'pre'", test: "echo it", posttest: "echo post" }));
    expect(found).toEqual({
      gates: [{ script: "test", command: `sh -c 'echo '\\''pre'\\''' && sh -c 'echo it' && sh -c 'echo post'` }],
    });
    expect(discoverGates(manifest({ pretest: "exit 3", test: "echo it" }))).toEqual({
      gates: [{ script: "test", command: "sh -c 'exit 3' && sh -c 'echo it'" }],
    });
  });

  test("reads a package.json that starts with one byte order mark, as npm does", () => {
    expect(discoverGates(`\uFEFF${manifest({ test: "vitest" })}`)).toEqual({
      gates: [{ script: "test", command: "vitest" }],
    });
  });

  test("names the project's local bin directory for the gate port's PATH", () => {
    expect(DISCOVERED_PATH).toEqual(["node_modules/.bin"]);
  });

  test.each([
    ["text that is not JSON", "{", "it is not JSON"],
    [
      "two byte order marks, which npm does not read either",
      `\uFEFF\uFEFF${manifest({ test: "x" })}`,
      "it is not JSON",
    ],
    ["JSON that is not an object", "[]", "it has no scripts"],
    ["null", "null", "it has no scripts"],
    ["no scripts", JSON.stringify({ name: "p" }), "it has no scripts"],
    ["scripts that are a list", manifest(["test"]), "it has no scripts"],
    [
      "none of the scripts",
      manifest({ build: "x", start: "x" }),
      "it has none of the scripts test:coverage, test, lint",
    ],
  ])("refuses %s, and says why", (_name, text, error) => {
    const found = discoverGates(text);
    expect(found).toEqual({ error: expect.stringContaining(error) });
  });
});
