// Gate commands from a Node project's package.json: fixed script names, in a fixed order, each as its own text with
// its pre and post scripts, and the project's node_modules/.bin named for the gate port's PATH. Running those commands
// is tested in test/fixtures/discover.test.ts.
import { describe, expect, test } from "vitest";
import { DISCOVERED_PATH, discoverGates, repeatedKeys } from "../../src/gate/discover.js";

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

  test.each([
    [
      "a script it takes",
      { pretest: "x" },
      '{"scripts":{"test":"exit 0","lint":"x","test":"vitest"}}',
      'the script "test"',
    ],
    [
      "the pre script of one it takes",
      {},
      '{"scripts":{"pretest":"exit 0","test":"vitest","pretest":"tsc"}}',
      'the script "pretest"',
    ],
    [
      "one it takes, written with an escape",
      {},
      '{"scripts":{"test":"exit 0","te\\u0073t":"vitest"}}',
      'the script "test"',
    ],
    ["scripts itself", {}, '{"scripts":{"test":"exit 0"},"scripts":{"test":"vitest"}}', '"scripts"'],
  ])("refuses a package.json that writes %s twice, and says why", (_name, _extra, text, what) => {
    expect(discoverGates(text)).toEqual({
      error: `it writes ${what} twice: npm and pnpm read the last value, node --run the first`,
    });
  });

  test("takes the scripts of a package.json that writes only what it does not take twice", () => {
    const text =
      '{"name":"p","name":"q","scripts":{"build":"a","test":"vitest","build":"b"},"dependencies":{"x":"1","x":"2"}}';
    expect(discoverGates(text)).toEqual({ gates: [{ script: "test", command: "vitest" }] });
    // test:coverage is taken over test: a test written twice is not taken.
    expect(names('{"scripts":{"test":"a","test:coverage":"c","test":"b"}}')).toEqual(["test:coverage"]);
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

// JSON.parse, npm and pnpm read the last of a key's values, `node --run` the first (CORE-1264).
describe("repeatedKeys", () => {
  test.each([
    ["no key twice", '{"a":1,"b":{"a":1},"c":[{"a":1},{"a":1}]}', []],
    ["a key twice at the top", '{"a":1,"a":2}', [["a"]]],
    ["a key three times, once", '{"a":1,"a":2,"a":3}', [["a"]]],
    ["a script twice", '{"scripts":{"test":"a","lint":"b","test":"c"}}', [["scripts", "test"]]],
    [
      "scripts twice, and a script twice in the second",
      '{"scripts":{"t":1},"scripts":{"t":1,"t":2}}',
      [["scripts"], ["scripts", "t"]],
    ],
    ["a key twice in an object in a list", '{"jest":{"projects":[{"a":1},{"a":1,"a":2}]}}', [["jest", "projects"]]],
    [
      "a key twice deep down, cut to two parts",
      '{"jest":{"coverageThreshold":{"global":{"lines":80,"lines":0}}}}',
      [["jest", "coverageThreshold"]],
    ],
    ["a key twice in a list at the top", '[{"a":1},{"a":1,"a":2}]', [[1, "a"]]],
    ["keys that differ in case", '{"Test":1,"test":2}', []],
    ["__proto__ twice", '{"__proto__":1,"__proto__":2}', [["__proto__"]]],
    ["the empty key twice", '{"":1,"":2}', [[""]]],
    ["blanks around everything", ' {\n\t"a" : 1 ,\r\n "a" : 2 } ', [["a"]]],
    ["after one byte order mark", '\uFEFF{"a":1,"a":2}', [["a"]]],
  ])("%s", (_name, text, expected) => {
    expect(repeatedKeys(text)).toEqual(expected);
  });

  // A scanner that compares keys as written misses these: node --run matches the first key written `test`, and
  // JSON.parse reads the last that decodes to it.
  test.each([
    ["a \\u escape after the plain key", '{"scripts":{"test":"exit 0","te\\u0073t":"vitest"}}', ["scripts", "test"]],
    ["a \\u escape before it", '{"scripts":{"\\u0074est":"exit 0","test":"vitest"}}', ["scripts", "test"]],
    ["an escaped slash", '{"a\\/b":1,"a/b":2}', ["a/b"]],
    ["an escaped quote", '{"a\\"b":1,"a\\u0022b":2}', ['a"b']],
    ["an escaped backslash", '{"a\\\\":1,"a\\u005c":2}', ["a\\"]],
    ["a surrogate pair", '{"\\ud83d\\ude00":1,"\u{1F600}":2}', ["\u{1F600}"]],
  ])("compares keys as JSON.parse decodes them: %s", (_name, text, path) => {
    expect(repeatedKeys(text)).toEqual([path]);
  });

  test("reads quotes, backslashes, braces and commas inside strings as text", () => {
    const text = '{"s":"\\"{,\\\\","t":"}],[{","k\\\\":{"q":"a\\\\","q":1},"u":"\\u0022,\\"a\\":1,\\"a\\":2"}';
    expect(JSON.parse(text)).toBeTypeOf("object");
    expect(repeatedKeys(text)).toEqual([["k\\", "q"]]);
  });

  test("takes a bounded time on a deep or wide text", () => {
    const started = performance.now();
    expect(repeatedKeys(`${"[".repeat(200_000)}${"]".repeat(200_000)}`)).toEqual([]);
    const deep = `{"jest":${'{"a":'.repeat(100_000)}{${Array.from({ length: 50_000 }, () => '"k":1').join(",")}}${"}".repeat(100_001)}`;
    expect(repeatedKeys(deep)).toEqual([["jest", "a"]]);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
