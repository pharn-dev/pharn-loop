// Every git call of src/git.ts starts in one place, spawnGit, so each runs with what it sets: no hook, no signing, no
// maintenance (CORE-1240).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { codeOnly, withoutComments } from "../support/source-scan.js";

const source = withoutComments(readFileSync(fileURLToPath(new URL("../../src/git.ts", import.meta.url)), "utf8"));
const code = codeOnly(source);

test("src/git.ts starts a process in one place only", () => {
  expect(code.split("spawnSync(").length - 1).toBe(1);
  // node:child_process is imported once, for spawnSync alone: nothing else of it can start a process.
  expect(source.match(/^.*["']node:child_process["'].*$/gm)).toEqual([
    'import { type SpawnSyncReturns, spawnSync } from "node:child_process";',
  ]);
  for (const call of ["execFileSync(", "execFile(", "execSync(", "spawn(", "exec(", "fork(", "require("]) {
    expect(code, call).not.toContain(call);
  }
});
