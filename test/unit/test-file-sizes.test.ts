// pharn-guard compares no test file over its size limit with its base, so it would not see a test removed from one or an
// assertion emptied in it, and its verdict stays green (CORE-1920). Every file under test/ stays well below that limit.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const TESTS = fileURLToPath(new URL("..", import.meta.url));

/** Three quarters of pharn-guard's limit: room for the largest growth one pull request has made to a file (38 KB). */
const LIMIT = 384 * 1024;

test("no file under test/ is over 384 KiB: split one that is, as test/driver/cheats/ is", () => {
  const files = readdirSync(TESTS, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
  expect(files).toContain(fileURLToPath(import.meta.url));
  expect(files.filter((file) => statSync(file).size > LIMIT)).toEqual([]);
});

test("that is at most three quarters of the pinned pharn-guard's limit", () => {
  const bundle = readFileSync(new URL("../../node_modules/pharn-guard/index.js", import.meta.url), "utf8");
  const bytes = Number(/^var MAX_TEST_SOURCE_FILE_BYTES = (\d+);$/m.exec(bundle)?.[1]);
  expect(LIMIT).toBeLessThanOrEqual(bytes * 0.75);
});
