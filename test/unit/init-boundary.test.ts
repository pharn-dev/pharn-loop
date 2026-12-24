// `pharn-loop init` makes no network or model request and starts no process (PL1.12, CORE-790): `src/init/` imports
// only the file system, paths, hashing and a few of the loop's own pure modules. `cli.ts` finds the work tree's root
// from its files and starts no git for it (CORE-1536), which test/fixtures/git-program.test.ts checks.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { codeOnly, importSpecifiers, withoutComments } from "../support/source-scan.js";

const INIT = fileURLToPath(new URL("../../src/init/", import.meta.url));
const ALLOWED_MODULES: ReadonlySet<string> = new Set([
  "node:fs",
  "node:path",
  "node:crypto",
  "../config.js",
  "../gate/discover.js",
  "../text.js",
  "../version.js",
]);
/** Network, processes and dynamic code. */
const FORBIDDEN = [
  "fetch(",
  "WebSocket",
  "XMLHttpRequest",
  "import(",
  "require(",
  "child_process",
  "spawn(",
  "execFile(",
  "execSync(",
];

const files = readdirSync(INIT)
  .filter((name) => name.endsWith(".ts"))
  .map((name) => ({ name, source: readFileSync(join(INIT, name), "utf8") }));

test("init has files to check", () => {
  expect(files.map((file) => file.name)).toContain("index.ts");
});

describe.each(files)("src/init/$name", ({ source }) => {
  test("imports only its own files, the allowed node modules and the loop's pure modules", () => {
    for (const specifier of importSpecifiers(withoutComments(source))) {
      const own = specifier.startsWith("./") && !specifier.slice(2).includes("/");
      expect(own || ALLOWED_MODULES.has(specifier), specifier).toBe(true);
    }
  });

  test("uses no network, no process and no dynamic code", () => {
    const code = codeOnly(source);
    for (const token of FORBIDDEN) expect(code, token).not.toContain(token);
  });
});

// The loop's modules that init imports are held to the same: each one's imports are listed here, so one that starts to
// import a process or a network module fails this test.
test.each([
  ["gate/discover.ts", ["./shell.js"]],
  ["gate/shell.ts", []],
  ["config.ts", ["node:fs", "./gate/discover.js", "./text.js"]],
  ["text.ts", []],
  ["version.ts", ["node:fs"]],
])("src/%s, which init imports, imports nothing that reaches out", (path, imports) => {
  const source = readFileSync(fileURLToPath(new URL(`../../src/${path}`, import.meta.url)), "utf8");
  expect(importSpecifiers(withoutComments(source))).toEqual(imports);
  const code = codeOnly(source);
  for (const token of FORBIDDEN) expect(code, token).not.toContain(token);
});
