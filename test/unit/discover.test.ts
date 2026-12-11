// Gate commands from a Node project's package.json: fixed script names, in a fixed order, each as `npm run <name>`.
import { describe, expect, test } from "vitest";
import { discoverGates } from "../../src/gate/discover.js";

const manifest = (scripts: unknown): string => JSON.stringify({ name: "p", scripts });

describe("discoverGates", () => {
  test("takes the tests, lint, typecheck and format check, in that order", () => {
    const scripts = { "format:check": "x", typecheck: "x", lint: "x", test: "x", build: "x", dev: "x" };
    expect(discoverGates(manifest(scripts))).toEqual({
      gates: ["npm run test", "npm run lint", "npm run typecheck", "npm run format:check"],
    });
  });

  test("takes test:coverage over test: the check reads the coverage report the tests write", () => {
    expect(discoverGates(manifest({ test: "x", "test:coverage": "x" }))).toEqual({ gates: ["npm run test:coverage"] });
  });

  test("takes only the scripts the file has", () => {
    expect(discoverGates(manifest({ lint: "x" }))).toEqual({ gates: ["npm run lint"] });
  });

  test("a script named like a member of Object.prototype is not there unless the file has it", () => {
    expect(discoverGates(manifest({ toString: "x", lint: "x" }))).toEqual({ gates: ["npm run lint"] });
  });

  test("no text of the file but a listed script name reaches a command", () => {
    const hostile = { test: "rm -rf /", "lint; rm -rf /": "x" };
    expect(discoverGates(manifest(hostile))).toEqual({ gates: ["npm run test"] });
  });

  test.each([
    ["text that is not JSON", "{", "it is not JSON"],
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
