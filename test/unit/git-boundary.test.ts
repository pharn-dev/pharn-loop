// Every git call of src/git.ts starts in one of two places, spawnGit and runGit, with the arguments argvOf gives, so each
// runs with what it sets: no hook, no signing, no maintenance (CORE-1240, CORE-1546). Before them goes only the mark of the
// first gits of `run` (CORE-1530).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { codeOnly, withoutComments } from "../support/source-scan.js";

const source = withoutComments(readFileSync(fileURLToPath(new URL("../../src/git.ts", import.meta.url)), "utf8"));
const code = codeOnly(source);

test("src/git.ts starts a process in two places only, each with the arguments argvOf gives", () => {
  expect(code.split("spawnSync(").length - 1).toBe(1);
  expect(code.split("runProcess(").length - 1).toBe(1);
  // Its own declaration, and the two.
  expect(code.split("argvOf(").length - 1).toBe(3);
  expect(code).toContain(
    "const [program, ...given] = [...(mark?.prefix ?? []), ...argvOf(cwd, args, call.env)] as [string, ...string[]];\n" +
      "  const result = spawnSync(program, given, {",
  );
  expect(code).toMatch(/runProcess\(\{\s+argv: argvOf\(cwd, args, env\),/);
  expect(source.match(/^.*["']\.\/process\.js["'].*$/gm)).toEqual([
    'import { holdSignals, runProcess, type SignalHold } from "./process.js";',
  ]);
  // node:child_process is imported once, for spawnSync alone: nothing else of it can start a process.
  expect(source.match(/^.*["']node:child_process["'].*$/gm)).toEqual([
    'import { type SpawnSyncReturns, spawnSync } from "node:child_process";',
  ]);
  for (const call of ["execFileSync(", "execFile(", "execSync(", "spawn(", "exec(", "fork(", "require("]) {
    expect(code, call).not.toContain(call);
  }
});
