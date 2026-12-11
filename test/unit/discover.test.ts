// Gate commands from a Node project's package.json: fixed script names, in a fixed order, each run as its own text with
// its pre and post scripts, as npm would run it, and the project's node_modules/.bin first on the PATH.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { discoverGates } from "../../src/gate/discover.js";

const manifest = (scripts: unknown): string => JSON.stringify({ name: "p", scripts });
const BIN_PATH = 'PATH="$PWD/node_modules/.bin:$PATH"; export PATH;';

/** The script names discovered, in order. */
function names(text: string): string[] {
  const found = discoverGates(text);
  if ("error" in found) throw new Error(found.error);
  return found.gates.map((gate) => gate.script);
}

/** Runs `command` as the gate port does, with sh -c, in `cwd`; returns its exit code and standard output. */
function run(command: string, cwd: string): { code: number; out: string } {
  try {
    return { code: 0, out: execFileSync("sh", ["-c", command], { cwd, encoding: "utf8" }) };
  } catch (error) {
    const failed = error as { status: number; stdout: string };
    return { code: failed.status, out: failed.stdout };
  }
}

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-discover-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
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

  test("a script named like a member of Object.prototype is not there unless the file has it", () => {
    expect(names(manifest({ toString: "x", lint: "x" }))).toEqual(["lint"]);
  });

  test("a script that is empty or not text is not taken", () => {
    expect(names(manifest({ test: " ", "test:coverage": 1, lint: "x" }))).toEqual(["lint"]);
  });

  test("runs the script's own text from the file, not npm run, so the work tree's package.json does not decide", () => {
    const found = discoverGates(manifest({ test: "vitest run --coverage" }));
    expect(found).toEqual({ gates: [{ script: "test", command: `${BIN_PATH} vitest run --coverage` }] });
  });

  test("only the listed names are taken: a name that is shell text is never run", () => {
    expect(names(manifest({ "lint; rm -rf /": "x", test: "x" }))).toEqual(["test"]);
  });

  test("a script with pre and post scripts runs them around it, each in its own sh, stopping at the first that fails", () => {
    const found = discoverGates(manifest({ pretest: "echo 'pre'", test: "echo it", posttest: "echo post" }));
    expect(found).toEqual({
      gates: [
        { script: "test", command: `${BIN_PATH} sh -c 'echo '\\''pre'\\''' && sh -c 'echo it' && sh -c 'echo post'` },
      ],
    });
    if ("error" in found) return;
    const [gate] = found.gates;
    expect(run(gate?.command ?? "", scratch())).toEqual({ code: 0, out: "pre\nit\npost\n" });
    const failing = discoverGates(manifest({ pretest: "exit 3", test: "echo it" }));
    if ("error" in failing) throw new Error(failing.error);
    expect(run(failing.gates[0]?.command ?? "", scratch())).toEqual({ code: 3, out: "" });
  });

  test("finds the project's own tools first on the PATH, as npm does", () => {
    const dir = scratch();
    mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(dir, "node_modules", ".bin", "pharn-loop-tool"), "#!/bin/sh\necho local tool\n", {
      mode: 0o755,
    });
    const found = discoverGates(manifest({ lint: "pharn-loop-tool" }));
    if ("error" in found) throw new Error(found.error);
    expect(run(found.gates[0]?.command ?? "", dir)).toEqual({ code: 0, out: "local tool\n" });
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
