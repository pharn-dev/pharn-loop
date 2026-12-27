// How often the check of a coverage report (src/gate/stale-coverage.ts) reads a directory of the work tree: once, however
// many files of it the report also names as the disk does. Read again for each file, a directory of thousands of files held
// the check for many seconds before pharn-guard started.
import * as fs from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { staleCoverage } from "../../src/gate/stale-coverage.js";
import { createFixtureRepo } from "../support/fixture-repo.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, readdirSync: vi.fn(actual.readdirSync) };
});

test("a report that lists many files of one directory as the disk names them reads each directory once", () => {
  const names = ["a.js", "b.js", "c.js", "d.js"];
  const repo = createFixtureRepo(Object.fromEntries(names.map((name) => [`src/lib/${name}`, "exports.a = 1;\n"])));
  onTestFinished(repo.cleanup);
  // The disk's own name for the directory is src/Lib: a second one, of links to the same files, where the file system tells
  // the two apart.
  const [lib, other] = [join(repo.dir, "src/lib"), join(repo.dir, "src/Lib")];
  if (fs.existsSync(other)) fs.renameSync(lib, other);
  else {
    fs.mkdirSync(other);
    for (const name of names) fs.linkSync(join(lib, name), join(other, name));
  }
  const report = join(repo.stateHome, "lcov.info");
  const record = (path: string, hits: number) => `SF:${path}\nDA:1,${hits}\nend_of_record\n`;
  const own = names.map((name) => record(`src/lib/${name}`, 1)).join("");
  fs.writeFileSync(report, own + names.map((name) => record(`src/Lib/${name}`, 0)).join(""));
  const read = vi.mocked(fs.readdirSync);
  read.mockClear();

  const request = { env: repo.env, cwd: repo.dir, base: "HEAD", report, baseReport: Buffer.from(own) };
  expect(staleCoverage(request)).toEqual([]);

  expect(read.mock.calls.map(([dir]) => String(dir))).toEqual([repo.dir, join(repo.dir, "src"), other]);
});
