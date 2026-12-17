// Every git call of src/git.ts starts in one place, spawnGit, so each runs with what it sets: no hook, no signing, no
// maintenance (CORE-1240).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { codeOnly } from "../support/source-scan.js";

const code = codeOnly(readFileSync(fileURLToPath(new URL("../../src/git.ts", import.meta.url)), "utf8"));

test("src/git.ts starts a process in one place only", () => {
  expect(code.split("spawnSync(").length - 1).toBe(1);
  for (const call of ["execFileSync(", "execSync(", "spawn(", "exec(", "fork("]) expect(code, call).not.toContain(call);
});
