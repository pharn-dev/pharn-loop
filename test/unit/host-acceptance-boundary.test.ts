// The repository must not choose where a person's acceptance of this host is read from (CORE-1349): the home directory
// comes from the operating system's account in one place, and no environment variable names it.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { withoutComments } from "../support/source-scan.js";

const src = fileURLToPath(new URL("../../src/", import.meta.url));
const files = readdirSync(src, { recursive: true, encoding: "utf8" })
  .filter((path) => path.endsWith(".ts"))
  .map((path) => ({ path, text: withoutComments(readFileSync(join(src, path), "utf8")) }));

test("only src/host-acceptance.ts asks the system for the account's home, and it reads no variable that names one", () => {
  expect(files.filter(({ text }) => /userInfo|homedir/.test(text)).map(({ path }) => path)).toEqual([
    "host-acceptance.ts",
  ]);
  const text = files.find(({ path }) => path === "host-acceptance.ts")?.text ?? "";
  expect(text).not.toMatch(/\bHOME\b|XDG_|process\.env|\bstateHome\b|\bos\.homedir\b|\bhomedir\(/);
});

test("the product does not name the variable by which the tests stand in for that home", () => {
  for (const { path, text } of files) expect(text, path).not.toContain("TEST_ACCOUNT_HOME");
});
