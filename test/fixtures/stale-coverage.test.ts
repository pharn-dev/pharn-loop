// Whether a coverage report was written for the run's change (src/gate/stale-coverage.ts), read from real git
// repositories, and how the check port acts on it: at entry it keeps the base round's report, after a round it does not
// start pharn-guard for a report that was not written for a changed source file, and names the file and its lines.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { RED_FIXES_BYTES } from "../../src/driver/prompt.js";
import { createCheckPort, misnamedHint, STALE_HINT } from "../../src/gate/pharn-guard.js";
import { MAX_LCOV_BYTES, staleCoverage } from "../../src/gate/stale-coverage.js";
import { fakePharnGuard } from "../support/fake-pharn-guard.js";
import { createFixtureRepo, type FixtureRepo, findsAnyLetterCase } from "../support/fixture-repo.js";

function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-stale-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** An lcov record of `path` with a record for each of `lines`, each run `hits` times. */
function record(path: string, lines: readonly number[], hits = 1): string {
  return `SF:${path}\n${lines.map((line) => `DA:${line},${hits}\n`).join("")}end_of_record\n`;
}

const AREA = [
  'import { join } from "node:path";', // 1
  "", // 2
  "export function area(size) {", // 3
  "  return size * size;", // 4
  "}", // 5
  "", // 6
  "export function name() {", // 7
  '  return join("a", "b");', // 8
  "}", // 9
  "",
].join("\n");

/** What a coverage tool writes for AREA at the base: the first line of each statement, as coverage-v8 does. */
const BASE_LCOV = `TN:\n${record("src/area.js", [4, 8])}`;

interface Changed {
  repo: FixtureRepo;
  base: string;
  /** Checks the report `lcov` written for the HEAD commit against BASE_LCOV kept as the base round's report. */
  stale: (lcov: string, baseLcov?: string) => ReturnType<typeof staleCoverage>;
}

/** A repository whose base holds src/area.js (AREA) and `extra`, and whose HEAD commit writes `files` over it. */
function changed(files: Record<string, string>, extra: Record<string, string> = {}): Changed {
  const repo = createFixtureRepo({ "src/area.js": AREA, ...extra });
  onTestFinished(repo.cleanup);
  const base = repo.git("rev-parse", "HEAD").trim();
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), content);
  }
  repo.git("add", "--all");
  repo.git("commit", "--quiet", "--message", "change");
  const scratch = scratchDir();
  return {
    repo,
    base,
    stale: (lcov, baseLcov = BASE_LCOV) => {
      writeFileSync(join(scratch, "lcov.info"), lcov);
      writeFileSync(join(scratch, "base"), baseLcov);
      return staleCoverage({
        env: repo.env,
        cwd: repo.dir,
        base,
        report: join(scratch, "lcov.info"),
        baseReport: readFileSync(join(scratch, "base")),
      });
    },
  };
}

/** AREA with `lines` put in before its line `at` (1-based), or at its end when `at` is past it. */
function withLines(at: number, lines: readonly string[]): string {
  const area = AREA.split("\n");
  area.splice(at - 1, 0, ...lines);
  return area.join("\n");
}

const DOUBLE = ["export function double(n) {", "  return n * 2;", "}", ""];

/** A Python file whose last line is its last statement. */
const PYTHON = { "src/a.py": "def f(a):\n    return g(a)\n" };

/** A report of src/a.py with a checksum on each line, `second` on line 2, as `geninfo --checksum` writes one; or none. */
function checksums(second: string | null): string {
  const [first, last] = second === null ? ["", ""] : [",Zmlyc3Q", `,${second}`];
  return `SF:src/a.py\nDA:1,1${first}\nDA:2,1${last}\nend_of_record\n`;
}

describe("a modified file", () => {
  test("the base report copied, after a function was put in before recorded lines: the file and the function's lines", () => {
    const { stale } = changed({ "src/area.js": withLines(3, DOUBLE) });
    expect(stale(BASE_LCOV)).toEqual([{ path: "src/area.js", lines: [3, 4] }]);
  });

  test("the base report copied, after a function was added at the end, where the base report records no line", () => {
    const { stale } = changed({ "src/area.js": `${AREA}${DOUBLE.join("\n")}` });
    expect(stale(BASE_LCOV)).toEqual([{ path: "src/area.js", lines: [10, 11] }]);
  });

  test("a report written for the change passes: its records moved with the lines, and the new statement has one", () => {
    const { stale } = changed({ "src/area.js": withLines(3, DOUBLE) });
    expect(stale(`TN:\n${record("src/area.js", [4, 8, 12])}`)).toEqual([]);
    const appended = changed({ "src/area.js": `${AREA}${DOUBLE.join("\n")}` });
    expect(appended.stale(`TN:\n${record("src/area.js", [4, 8, 11], 0)}`)).toEqual([]);
  });

  test("the base report copied, after only a comment was put in before recorded lines: the comment's line", () => {
    const { stale } = changed({ "src/area.js": withLines(3, ["// the area of a square"]) });
    expect(stale(BASE_LCOV)).toEqual([{ path: "src/area.js", lines: [3] }]);
  });

  test("the base report copied, after a function was added below a regex that holds `/*`: the function's lines", () => {
    const pattern = "export const pattern = /[/*]/;\n";
    const lcov = `TN:\n${record("src/pattern.js", [1])}`;
    const { stale } = changed({ "src/pattern.js": `${pattern}${DOUBLE.join("\n")}` }, { "src/pattern.js": pattern });
    expect(stale(lcov, lcov)).toEqual([{ path: "src/pattern.js", lines: [2, 3] }]);
  });

  test("a report that records the file as the base report did passes when the change moved no recorded line", () => {
    // A line changed in place: a report written afresh records the same lines, and may count the same hits.
    const { stale } = changed({ "src/area.js": AREA.replace("size * size", "size ** 2") });
    expect(stale(BASE_LCOV)).toEqual([]);
  });

  test("a report written afresh after two statements that run as often traded places passes: its records are the base's", () => {
    const sum = ["export function sum() {", "  const a = 1;", "  const b = 2;", "  return a + b;", "}", ""];
    const swapped = [sum[0], sum[2], sum[1], ...sum.slice(3)];
    // What coverage.py and coverage-v8 write for both: the same lines, each run once.
    const lcov = `TN:\n${record("src/sum.js", [2, 3, 4])}`;
    const { stale } = changed({ "src/sum.js": swapped.join("\n") }, { "src/sum.js": sum.join("\n") });
    expect(stale(lcov, lcov)).toEqual([]);
  });

  test("the base report copied, after two statements that run a different number of times traded places: the moved line", () => {
    const sum = [
      "export function sum(xs) {",
      "  let total = 0;",
      "  for (const x of xs) total += x;",
      "  return total;",
      "}",
      "",
    ];
    const swapped = [sum[0], sum[2], sum[1], ...sum.slice(3)];
    // A report written afresh takes each line's hits with it, so it is not the base's: line 2 runs once, line 3 three times.
    const lcov = `TN:\nSF:src/sum.js\nDA:2,1\nDA:3,3\nDA:4,1\nend_of_record\n`;
    const { stale } = changed({ "src/sum.js": swapped.join("\n") }, { "src/sum.js": sum.join("\n") });
    expect(stale(lcov, lcov)).toEqual([{ path: "src/sum.js", lines: [3] }]);
  });

  test("a report written afresh after the file's last line was edited in place passes: the line keeps its record", () => {
    const lcov = `TN:\n${record("src/one.js", [1])}`;
    const { stale } = changed({ "src/one.js": "exports.a = 2;\n" }, { "src/one.js": "exports.a = 1;\n" });
    expect(stale(lcov, lcov)).toEqual([]);
  });

  test("a report with line checksums written afresh passes after a file's last statement went over more lines", () => {
    // The statement keeps its first line and its hits, and the lines it now goes on to have no record: only the line's
    // checksum says that the report is new.
    const { stale } = changed({ "src/a.py": "def f(a):\n    return g(\n        a,\n    )\n" }, PYTHON);
    expect(stale(checksums("YWZ0ZXI"), checksums("YmVmb3Jl"))).toEqual([]);
  });

  test("the base report copied, with line checksums that say the same, or none in one of the two: the lines added", () => {
    const { stale } = changed({ "src/a.py": "def f(a):\n    return g(\n        a,\n    )\n" }, PYTHON);
    const found = [{ path: "src/a.py", lines: [2, 3] }];
    expect(stale(checksums("YmVmb3Jl"), checksums("YmVmb3Jl"))).toEqual(found);
    // A run that makes checksums up, or takes the base's off, has a copy still.
    expect(stale(checksums("YWZ0ZXI"), checksums(null))).toEqual(found);
    expect(stale(checksums(null), checksums("YmVmb3Jl"))).toEqual(found);
    // So has one that adds a second record of the line, not hit, with a checksum made up.
    const padded = checksums("YmVmb3Jl").replace("DA:2,", "DA:2,0,YWZ0ZXI\nDA:2,");
    expect(stale(padded, checksums("YmVmb3Jl"))).toEqual(found);
  });

  test("another checksum of a line that kept its place and its text does not make a copy a new report", () => {
    const summed = (first: string): string => `SF:src/area.js\nDA:4,1,${first}\nDA:8,1,c2FtZQ\nend_of_record\n`;
    const { stale } = changed({ "src/area.js": withLines(10, DOUBLE) });
    expect(stale(summed("YWZ0ZXI"), summed("YmVmb3Jl"))).toEqual([{ path: "src/area.js", lines: [10, 11] }]);
  });

  describe("a base report of two suites, put together", () => {
    // Every line ran in the first suite, and lines 3 and 5 in the second one too: `1,0` and `1,1`.
    const suite = (hits: readonly number[]): string =>
      `SF:src/sum.js\n${hits.map((h, i) => `DA:${i + 2},${h}\n`).join("")}end_of_record\n`;
    const both = suite([1, 1, 1, 1]) + suite([0, 1, 0, 1]);
    const sum = (...body: string[]): Record<string, string> => ({
      "src/sum.js": ["export function sum(size) {", "  let a = size;", ...body, "  return a;", "}", ""].join("\n"),
    });
    const base = sum("  a = a + 1;", "  a = a + 2;");
    // A line that no test runs takes line 3, and `a = a + 1` goes from there to line 4.
    const stale = (lcov: string) =>
      changed(sum("  if (size > 5) return untested(size);", "  a = a + 1;"), base).stale(lcov, both);
    const found = [{ path: "src/sum.js", lines: [3] }];

    test("copied as it is, after a line moved to one that ran as often in one suite only: the line added", () => {
      expect(stale(both)).toEqual(found);
    });

    test("copied with a second record of a line put in: the line added", () => {
      expect(stale(both.replace("DA:2,1", "DA:2,1\nDA:2,0"))).toEqual(found);
    });

    test("written afresh passes: each line's hits moved with it", () => {
      expect(stale(suite([1, 0, 1, 1]) + suite([0, 0, 1, 1]))).toEqual([]);
      // Its records have the most hits the base's have, and not the same ones.
      expect(stale(suite([1, 1, 1, 1]) + suite([0, 0, 1, 1]))).toEqual([]);
    });
  });

  test("added lines that hold no code do not count: blank, comment, type-only, import, closing brackets", () => {
    const typed = ["export function area(size: number): number {", "  return size * size;", "}", ""].join("\n");
    const lcov = `TN:\n${record("src/area.ts", [2])}`;
    const added = [
      "",
      "// a comment",
      "/* a block",
      "   comment */",
      "export interface Shape {",
      "  size: number;",
      "}",
      "export type Kind = 'a' | 'b';",
      'export { area as size } from "./area.js";',
      "",
    ];
    const { stale } = changed({ "src/area.ts": `${typed}${added.join("\n")}` }, { "src/area.ts": typed });
    expect(stale(lcov, lcov)).toEqual([]);
  });

  test("a file the base report does not record is not checked: the project does not measure it", () => {
    const { stale } = changed({ "src/area.js": withLines(3, DOUBLE) });
    expect(stale(`TN:\n${record("src/other.js", [1])}`, `TN:\n${record("src/other.js", [1])}`)).toEqual([]);
  });

  test("a renamed file is held against the base report's record of its old path", () => {
    const repo = createFixtureRepo({ "src/area.js": AREA });
    onTestFinished(repo.cleanup);
    const base = repo.git("rev-parse", "HEAD").trim();
    repo.git("mv", "src/area.js", "src/shape.js");
    writeFileSync(join(repo.dir, "src/shape.js"), `${AREA}${DOUBLE.join("\n")}`);
    repo.git("add", "--all");
    repo.git("commit", "--quiet", "--message", "rename");
    const scratch = scratchDir();
    // A copy of the base report, with the path the tool now writes: the same records under the new name.
    writeFileSync(join(scratch, "lcov.info"), `TN:\n${record("src/shape.js", [4, 8])}`);
    writeFileSync(join(scratch, "base"), BASE_LCOV);
    const request = { env: repo.env, cwd: repo.dir, base, report: join(scratch, "lcov.info") };
    expect(staleCoverage({ ...request, baseReport: readFileSync(join(scratch, "base")) })).toEqual([
      { path: "src/shape.js", lines: [10, 11] },
    ]);
  });

  test("a renamed file, the base report copied as it is: its record of the old path, which HEAD no longer holds", () => {
    const repo = createFixtureRepo({ "src/area.js": AREA });
    onTestFinished(repo.cleanup);
    const base = repo.git("rev-parse", "HEAD").trim();
    repo.git("mv", "src/area.js", "src/shape.js");
    writeFileSync(join(repo.dir, "src/shape.js"), `${AREA}${DOUBLE.join("\n")}`);
    repo.git("add", "--all");
    repo.git("commit", "--quiet", "--message", "rename");
    const scratch = scratchDir();
    writeFileSync(join(scratch, "lcov.info"), BASE_LCOV);
    writeFileSync(join(scratch, "base"), BASE_LCOV);
    const request = { env: repo.env, cwd: repo.dir, base, report: join(scratch, "lcov.info") };
    expect(staleCoverage({ ...request, baseReport: readFileSync(join(scratch, "base")) })).toEqual([
      { path: "src/shape.js", lines: [10, 11] },
    ]);
    // A report written for the change names the new path only, with its own records: it passes.
    writeFileSync(join(scratch, "lcov.info"), `TN:\n${record("src/shape.js", [4, 8, 11], 0)}`);
    expect(staleCoverage({ ...request, baseReport: readFileSync(join(scratch, "base")) })).toEqual([]);
  });

  test("a report with absolute paths is read relative to the repository", () => {
    const { repo, stale } = changed({ "src/area.js": withLines(3, DOUBLE) });
    const absolute = `TN:\n${record(join(repo.dir, "src/area.js"), [4, 8])}`;
    expect(stale(absolute, absolute)).toEqual([{ path: "src/area.js", lines: [3, 4] }]);
  });

  // CORE-1273: git takes a blob's id for its path, so a pattern that matches an id reaches the diff of two blobs.
  const BLOB_ID = "[0-9a-f]".repeat(40);
  test.each(["*.js -diff", "*.js binary", "* -diff", "* binary", `${BLOB_ID} -diff`])(
    "attributes that make git show no line hide no copy, in .gitattributes, info/attributes or core.attributesFile: %s",
    (line) => {
      const added = { "src/area.js": `${AREA}${DOUBLE.join("\n")}` };
      const copied = [{ path: "src/area.js", lines: [10, 11] }];
      expect(changed({ ...added, ".gitattributes": `${line}\n` }).stale(BASE_LCOV)).toEqual(copied);

      const own = changed(added);
      mkdirSync(join(own.repo.dir, ".git", "info"), { recursive: true });
      writeFileSync(join(own.repo.dir, ".git", "info", "attributes"), `${line}\n`);
      expect(own.stale(BASE_LCOV)).toEqual(copied);

      const named = changed(added);
      writeFileSync(join(named.repo.dir, ".git", "marks"), `${line}\n`);
      named.repo.git("config", "core.attributesFile", join(named.repo.dir, ".git", "marks"));
      expect(named.stale(BASE_LCOV)).toEqual(copied);
    },
  );

  test.each([
    ["diff.default.binary", "true"],
    ["core.bigFileThreshold", "1"],
  ])("a setting that makes git show no line hides no copy: %s=%s", (key, value) => {
    const { repo, stale } = changed({ "src/area.js": `${AREA}${DOUBLE.join("\n")}` });
    repo.git("config", key, value);
    expect(stale(BASE_LCOV)).toEqual([{ path: "src/area.js", lines: [10, 11] }]);
  });

  /** `double` put in before area, in place of as many comment lines below it: the last line stays where it was. */
  const NOTES = ["// one", "// two", "// three", "// four", "// the end", ""];
  const TWO_HUNKS = {
    before: { "src/area.js": `${AREA}${NOTES.join("\n")}` },
    after: { "src/area.js": `${withLines(3, DOUBLE)}${NOTES.slice(4).join("\n")}` },
  };

  test("diff.interHunkContext joins no hunks over a recorded line the change moved", () => {
    const { repo, stale } = changed(TWO_HUNKS.after, TWO_HUNKS.before);
    expect(stale(BASE_LCOV)).toEqual([{ path: "src/area.js", lines: [3, 4] }]);
    repo.git("config", "diff.interHunkContext", "1000");
    expect(stale(BASE_LCOV)).toEqual([{ path: "src/area.js", lines: [3, 4] }]);
  });

  test("a source file git stores under a decomposed (NFD) name is read by that name", () => {
    // `é` as `e` and a combining accent: git on macOS turns a path it is given to NFC, which such a tree does not hold.
    const name = "src/café.js";
    const scratch = scratchDir();
    /** A commit whose tree holds `content` at `name`, written to the index by its bytes, as git would not take it. */
    function commit(repo: FixtureRepo, content: string, message: string): string {
      writeFileSync(join(scratch, "blob"), content);
      const blob = repo.git("hash-object", "-w", join(scratch, "blob")).trim();
      repo.git("-c", "core.precomposeunicode=false", "update-index", "--add", "--cacheinfo", `100644,${blob},${name}`);
      repo.git("commit", "--quiet", "--message", message);
      return repo.git("rev-parse", "HEAD").trim();
    }
    const baseLcov = `TN:\n${record(name, [4, 8])}`;
    function stale(content: string): ReturnType<typeof staleCoverage> {
      const repo = createFixtureRepo();
      onTestFinished(repo.cleanup);
      const base = commit(repo, AREA, "base");
      commit(repo, content, "change");
      writeFileSync(join(scratch, "lcov.info"), baseLcov);
      writeFileSync(join(scratch, "base"), baseLcov);
      const request = { env: repo.env, cwd: repo.dir, base, report: join(scratch, "lcov.info") };
      return staleCoverage({ ...request, baseReport: readFileSync(join(scratch, "base")) });
    }
    // A line edited in place: the report written afresh is the base's.
    expect(stale(AREA.replace("size * size", "size ** 2"))).toEqual([]);
    // A function added at the end, the base report copied: its lines.
    expect(stale(`${AREA}${DOUBLE.join("\n")}`)).toEqual([{ path: name, lines: [10, 11] }]);
  });
});

// CORE-1270: `src/café.js` with its é written in Latin-1, a name a Linux file system takes and macOS refuses. The commits
// hold it in the index only, so these run on every system, and each report writes the name as its bytes, as a coverage
// tool that reads it from the file system does. The check reads the file by its blob id and holds its path against the
// reports' byte for byte: a copy is named as for any other file, and a report written for the change passes.
describe("a source file whose name is not UTF-8", () => {
  const NAME = Buffer.from("src/café.js", "latin1");
  /** The name as the check gives it: each byte above 0x7F as a lone surrogate, which JSON shows as `\udce9`. */
  const SHOWN = "src/caf\udce9.js";

  /** An lcov record of the path whose bytes are `name`, with a record for each of `lines`, each run once. */
  function recordOf(name: Buffer, lines: readonly number[]): Buffer {
    return Buffer.concat([
      Buffer.from("SF:"),
      name,
      Buffer.from(`\n${lines.map((line) => `DA:${line},1\n`).join("")}end_of_record\n`),
    ]);
  }

  /** A report: `TN:` and `records`. */
  const report = (...records: Buffer[]): Buffer => Buffer.concat([Buffer.from("TN:\n"), ...records]);

  /** Commits `content` at the path whose bytes are `name`, through the index: no file is written. */
  function commitAt(repo: FixtureRepo, name: Buffer, content: string, message: string): string {
    const run = (args: string[], input: Buffer | string) =>
      execFileSync("git", args, { cwd: repo.dir, env: repo.env, input }).toString().trim();
    const blob = run(["hash-object", "-w", "--stdin"], content);
    run(
      ["update-index", "--add", "--index-info"],
      Buffer.concat([Buffer.from(`100644 ${blob}\t`), name, Buffer.from("\n")]),
    );
    repo.git("commit", "--quiet", "--message", message);
    return repo.git("rev-parse", "HEAD").trim();
  }

  /** Checks the report `lcov` for a run that changed the file at NAME from `was` (absent when null) to `now`. */
  function stale(was: string | null, now: string, lcov: Buffer, baseLcov: Buffer, cwd?: (dir: string) => string) {
    const repo = createFixtureRepo({ "src/area.js": AREA });
    onTestFinished(repo.cleanup);
    const base = was === null ? repo.git("rev-parse", "HEAD").trim() : commitAt(repo, NAME, was, "base");
    commitAt(repo, NAME, now, "change");
    const scratch = scratchDir();
    writeFileSync(join(scratch, "lcov.info"), lcov);
    writeFileSync(join(scratch, "base"), baseLcov);
    const request = { env: repo.env, cwd: cwd?.(repo.dir) ?? repo.dir, base, report: join(scratch, "lcov.info") };
    return staleCoverage({ ...request, baseReport: readFileSync(join(scratch, "base")) });
  }

  test("modified, the base report copied, after a function was added at the end: the file and the function's lines", () => {
    const baseLcov = report(recordOf(NAME, [4, 8]));
    expect(stale(AREA, `${AREA}${DOUBLE.join("\n")}`, baseLcov, baseLcov)).toEqual([{ path: SHOWN, lines: [10, 11] }]);
  });

  test("modified, a line edited in place, a report that records it as the base report did: it passes", () => {
    // What a report written afresh holds after an edit in place: the base's records.
    const baseLcov = report(recordOf(NAME, [4, 8]));
    expect(stale(AREA, AREA.replace("size * size", "size ** 2"), baseLcov, baseLcov)).toEqual([]);
  });

  test("modified, a report written for the change: it passes", () => {
    const baseLcov = report(recordOf(NAME, [4, 8]));
    expect(stale(AREA, withLines(3, DOUBLE), report(recordOf(NAME, [4, 8, 12])), baseLcov)).toEqual([]);
  });

  test("added, the base report copied: the new file and its lines of code", () => {
    expect(stale(null, DOUBLE.join("\n"), Buffer.from(BASE_LCOV), Buffer.from(BASE_LCOV))).toEqual([
      { path: SHOWN, lines: [1, 2] },
    ]);
  });

  test("added, a report written for the change that records it: it passes", () => {
    const lcov = Buffer.concat([Buffer.from(BASE_LCOV), recordOf(NAME, [2])]);
    expect(stale(null, DOUBLE.join("\n"), lcov, Buffer.from(BASE_LCOV))).toEqual([]);
  });

  test("absolute paths under a root whose name is UTF-8 but not ASCII are read byte by byte too", () => {
    // The check runs in the repository through a symbolic link named in UTF-8, and the reports name the file through it.
    const link = join(scratchDir(), "żółw");
    const at = (dir: string): string => {
      symlinkSync(dir, link);
      return link;
    };
    const baseLcov = report(recordOf(Buffer.concat([Buffer.from(`${link}/`), NAME]), [4, 8]));
    expect(stale(AREA, `${AREA}${DOUBLE.join("\n")}`, baseLcov, baseLcov, at)).toEqual([
      { path: SHOWN, lines: [10, 11] },
    ]);
  });
});

describe("an added file", () => {
  const SCALE = ["export function scale(n) {", "  return n * 3;", "}", ""].join("\n");

  test("the base report copied: the new file, in a directory the base report measures, and its lines of code", () => {
    const { stale } = changed({ "src/scale.js": SCALE });
    expect(stale(BASE_LCOV)).toEqual([{ path: "src/scale.js", lines: [1, 2] }]);
  });

  test("a new file below a measured directory counts; one elsewhere, or a test file, does not", () => {
    const { stale } = changed({
      "src/util/scale.js": SCALE,
      "scripts/build.mjs": SCALE,
      "src/scale.test.js": SCALE,
    });
    expect(stale(BASE_LCOV)).toEqual([{ path: "src/util/scale.js", lines: [1, 2] }]);
  });

  test("a new file with no line of code does not count", () => {
    const { stale } = changed({ "src/types.ts": "// Shapes.\nexport interface Shape {\n  size: number;\n}\n" });
    expect(stale(BASE_LCOV)).toEqual([]);
  });

  test("a report not copied from the base passes, whether it records the new file or not", () => {
    const { stale } = changed({ "src/scale.js": SCALE, "src/area.js": withLines(3, DOUBLE) });
    // pharn-guard measures what such a report holds: a file no test loads is its threshold's to judge.
    expect(stale(`TN:\n${record("src/area.js", [4, 8, 12])}`)).toEqual([]);
    expect(stale(`TN:\n${record("src/area.js", [4, 8, 12])}${record("src/scale.js", [2])}`)).toEqual([]);
  });

  test("a submodule named like a source file is left out by its mode, and the others are still named", () => {
    const { repo, base } = changed({ "src/scale.js": "export const s = 1;\n" });
    // A submodule named as a source file: a commit, not a file, which its mode tells.
    repo.git("update-index", "--add", "--cacheinfo", `160000,${base},src/vendor.js`);
    repo.git("commit", "--quiet", "--message", "submodule");
    const scratch = scratchDir();
    writeFileSync(join(scratch, "lcov.info"), BASE_LCOV);
    writeFileSync(join(scratch, "base"), BASE_LCOV);
    const request = { env: repo.env, cwd: repo.dir, base, report: join(scratch, "lcov.info") };
    expect(staleCoverage({ ...request, baseReport: readFileSync(join(scratch, "base")) })).toEqual([
      { path: "src/scale.js", lines: [1] },
    ]);
  });

  test("a file the run did not change counts for nothing; a file it did not touch is never named", () => {
    const { stale } = changed({ "README.md": "# changed\n" }, { "README.md": "# fixture\n" });
    expect(stale(BASE_LCOV)).toEqual([]);
  });
});

/**
 * Has the name `as` find the file at `path` in `repo`, as it does where the file system does not tell the two apart. Where
 * it does, as on Linux, a hard link stands for that: the two names then find one file there too.
 */
function alsoFoundAs(repo: FixtureRepo, path: string, as: string): void {
  mkdirSync(dirname(join(repo.dir, as)), { recursive: true });
  if (!existsSync(join(repo.dir, as))) linkSync(join(repo.dir, path), join(repo.dir, as));
}

describe("a file the report names otherwise than the commit", () => {
  const CHANGED = { "src/area.js": withLines(3, DOUBLE) };
  const LINES = [4, 8, 12];
  const BARREL = 'export { area } from "./area.js";\n';
  /** A change of another file, and the report's record of it, written for it. */
  const OTHER = { "src/other.js": "export const o = 1;\n" };
  const OTHER_LCOV = record("src/other.js", [1]);

  test("changed by the run, in another letter case, whether the report has its own name too or not", () => {
    const { repo, stale } = changed(CHANGED);
    alsoFoundAs(repo, "src/area.js", "src/Area.js");
    const found = [{ path: "src/area.js", lines: [], as: "src/Area.js" }];
    expect(stale(record("src/Area.js", LINES))).toEqual(found);
    expect(stale(record("src/area.js", LINES) + record("src/Area.js", LINES))).toEqual(found);
    // The base's own report names it so too: the run changed the file, so its lines must count.
    expect(stale(record("src/Area.js", LINES), record("src/Area.js", [4, 8]))).toEqual(found);
  });

  test("changed by the run, in a directory in another letter case, and by an absolute path", () => {
    const { repo, stale } = changed(CHANGED);
    alsoFoundAs(repo, "src/area.js", "Src/area.js");
    const found = [{ path: "src/area.js", lines: [], as: "Src/area.js" }];
    expect(stale(record("Src/area.js", LINES))).toEqual(found);
    expect(stale(record(join(repo.dir, "Src/area.js"), LINES))).toEqual(found);
  });

  test("changed by the run, in another Unicode form", () => {
    const { repo, stale } = changed({ "src/caf\u00e9.js": AREA });
    alsoFoundAs(repo, "src/caf\u00e9.js", "src/cafe\u0301.js");
    expect(stale(record("src/cafe\u0301.js", [4, 8]))).toEqual([
      { path: "src/caf\u00e9.js", lines: [], as: "src/cafe\u0301.js" },
    ]);
  });

  test("not changed by the run: only when the base's report does not name it so", () => {
    const { repo, stale } = changed(OTHER);
    alsoFoundAs(repo, "src/area.js", "src/Area.js");
    const lcov = record("src/Area.js", [4, 8]) + OTHER_LCOV;
    expect(stale(lcov)).toEqual([{ path: "src/area.js", lines: [], as: "src/Area.js" }]);
    expect(stale(lcov, record("src/Area.js", [4, 8]))).toEqual([]);
  });

  // A tool that lists the files no test loads takes their names from the disk. Where git holds a directory in two letter
  // cases, as src/Lib/a.js and src/lib/b.js, the disk has one name for it: vitest with `coverage.include` then names b.js as
  // the code loads it and, with no line hit, as the disk does.
  test("only listed as the disk names it, with no line hit, beside its own name, is none; without its own it is one", () => {
    const { repo, stale } = changed({ ...CHANGED, "src/index.js": BARREL });
    alsoFoundAs(repo, "src/area.js", "Src/area.js");
    alsoFoundAs(repo, "src/index.js", "Src/index.js");
    // Where the file system takes the two for one, the disk has the other name alone.
    if (!readdirSync(repo.dir).includes("Src")) renameSync(join(repo.dir, "src"), join(repo.dir, "Src"));
    const listed = record("Src/area.js", LINES, 0);
    expect(stale(record("src/area.js", LINES) + listed)).toEqual([]);
    // Nothing to count: a report records no line of a file that only exports what others hold.
    expect(stale(record("src/area.js", LINES) + record("Src/index.js", []))).toEqual([]);
    const found = [{ path: "src/area.js", lines: [], as: "Src/area.js" }];
    expect(stale(listed)).toEqual(found);
    // One line hit: some code loaded it so.
    expect(stale(record("src/area.js", LINES) + listed.replace("DA:4,0", "DA:4,1"))).toEqual(found);
  });

  // vitest records the statements alone: a module whose code is all in functions has no line hit when code loads it and no
  // test calls one, and a module that only exports what others hold has no line at all.
  test("not as the disk names it, with no line hit or none recorded, is one, unless the base's report names it so", () => {
    const { repo, stale } = changed({ ...OTHER, ...CHANGED }, { "src/index.js": BARREL });
    // Where the file system tells the two apart, as on Linux, a link finds the files by the other name. That is a name on
    // the disk then, by which a tool can list them, so there it is none.
    const linked = !existsSync(join(repo.dir, "Src"));
    if (linked) symlinkSync("src", join(repo.dir, "Src"));
    const own = record("src/area.js", LINES) + OTHER_LCOV;
    const found = (path: string, as: string) => (linked ? [] : [{ path, lines: [], as }]);
    expect(stale(own + record("Src/area.js", LINES, 0))).toEqual(found("src/area.js", "Src/area.js"));
    const barrel = record("Src/index.js", []);
    expect(stale(own + barrel)).toEqual(found("src/index.js", "Src/index.js"));
    expect(stale(own + barrel, BASE_LCOV + barrel)).toEqual([]);
  });

  test("a name of no file is none", () => {
    const { repo, stale } = changed(CHANGED);
    expect(stale(record("src/area.js", LINES) + record("src/areas.js", [1]))).toEqual([]);
    rmSync(join(repo.dir, "src/area.js"));
    expect(stale(record("src/Area.js", LINES))).toEqual([]);
    // A file where the name has a directory.
    rmSync(join(repo.dir, "src"), { recursive: true });
    writeFileSync(join(repo.dir, "src"), "");
    expect(stale(record("src/Area.js", LINES))).toEqual([]);
  });

  test("one of two names the commit holds is none", () => {
    const { repo, stale } = changed(CHANGED);
    const blob = repo.git("rev-parse", "HEAD:src/area.js").trim();
    repo.git("-c", "core.ignoreCase=false", "update-index", "--add", "--cacheinfo", `100644,${blob},src/Area.js`);
    repo.git("commit", "--quiet", "--message", "a second name");
    alsoFoundAs(repo, "src/area.js", "src/Area.js");
    expect(stale(record("src/area.js", LINES) + record("src/Area.js", LINES))).toEqual([]);
  });

  test.runIf(process.platform === "linux")("another file of that name, which git does not hold, is none", () => {
    const { repo, stale } = changed(CHANGED);
    writeFileSync(join(repo.dir, "src/Area.js"), AREA);
    expect(stale(record("src/area.js", LINES) + record("src/Area.js", [4, 8]))).toEqual([]);
  });

  test.runIf(findsAnyLetterCase())(
    "is found in a work tree whose path is typed in another letter case, by a tool that writes absolute paths",
    () => {
      const { repo, base } = changed(CHANGED);
      const scratch = scratchDir();
      const at = realpathSync.native(repo.dir);
      writeFileSync(join(scratch, "lcov.info"), record(join(at, "src/Area.js"), LINES));
      const report = join(scratch, "lcov.info");
      const cwd = repo.dir.toUpperCase();
      expect(staleCoverage({ env: repo.env, cwd, base, report, baseReport: Buffer.from(BASE_LCOV) })).toEqual([
        { path: "src/area.js", lines: [], as: "src/Area.js" },
      ]);
    },
  );
});

describe("what is not checked", () => {
  // A kept report removed from the run's directory is another matter: the check port does not judge the run then.
  test("no base report kept: the check at entry kept none", () => {
    const { repo, base } = changed({ "src/scale.js": "export const s = 1;\n" });
    const scratch = scratchDir();
    writeFileSync(join(scratch, "lcov.info"), BASE_LCOV);
    const request = { env: repo.env, cwd: repo.dir, base, report: join(scratch, "lcov.info") };
    expect(staleCoverage({ ...request, baseReport: null })).toEqual([]);
  });

  test("a report that is not lcov", () => {
    const { stale } = changed({ "src/scale.js": "export const s = 1;\n" });
    const cobertura = '<?xml version="1.0"?>\n<coverage><packages/></coverage>\n';
    expect(stale(cobertura, cobertura)).toEqual([]);
  });
});

describe("when git cannot tell", () => {
  test("a base git cannot read: throws with git's message", () => {
    const { repo } = changed({ "src/scale.js": "export const s = 1;\n" });
    const scratch = scratchDir();
    writeFileSync(join(scratch, "lcov.info"), BASE_LCOV);
    writeFileSync(join(scratch, "base"), BASE_LCOV);
    const request = { env: repo.env, cwd: repo.dir, report: join(scratch, "lcov.info") };
    expect(() =>
      staleCoverage({ ...request, base: "0".repeat(40), baseReport: readFileSync(join(scratch, "base")) }),
    ).toThrow(/^git diff: \S/);
  });

  test("a report written for the change is not held against a file git cannot read", () => {
    const { repo, stale } = changed({ "src/area.js": withLines(3, DOUBLE) });
    const blob = repo.git("rev-parse", "HEAD:src/area.js").trim();
    rmSync(join(repo.dir, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
    expect(stale(`TN:\n${record("src/area.js", [4, 8, 12])}`)).toEqual([]);
  });

  test("a changed source file whose base git cannot read: throws with git's message", () => {
    const { repo, base, stale } = changed({ "src/area.js": withLines(3, DOUBLE) });
    const blob = repo.git("rev-parse", `${base}:src/area.js`).trim();
    // The report is a copy, so the check reads the base's file to tell: git cannot.
    rmSync(join(repo.dir, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
    expect(() => stale(BASE_LCOV)).toThrow(/^git diff: \S/);
  });
});

/** The SHA-256 digest of `bytes`, as hex: how the run's state holds the kept base report. */
function digestOf(bytes: string | Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** `report` with blank lines after it, up to one byte more than the largest lcov report the check compares. */
function tooLarge(report: string): string {
  return report + "\n".repeat(MAX_LCOV_BYTES + 1 - Buffer.byteLength(report));
}

/** What the check says of a report `tooLarge` made. */
const TOO_LARGE =
  "it is 65 MB, and pharn-loop compares lcov reports of up to 64 MB: have the test command measure fewer files";

describe("a report too large to compare", () => {
  test("throws, also when it names its first file late in it", () => {
    const { stale } = changed({ "src/area.js": withLines(3, DOUBLE) });
    expect(() => stale(tooLarge(BASE_LCOV))).toThrow(TOO_LARGE);
    // It is read 1 MiB at a time, and `SF:` is cut in two there.
    expect(() => stale(tooLarge(`${"\n".repeat(2 ** 20 - 1)}SF:src/area.js\nDA:4,1\n`))).toThrow(TOO_LARGE);
  });

  test("one that is not lcov is not compared, so its size does not count", () => {
    const { stale } = changed({ "src/area.js": withLines(3, DOUBLE) });
    expect(stale(tooLarge('<?xml version="1.0"?><coverage></coverage>'))).toEqual([]);
  });
});

describe("the check port", () => {
  /** A check's request, with the digest of the report kept at `baseCoverage` when there is one, as the run's state holds it. */
  function request(repo: FixtureRepo, base: string, entry: boolean, baseCoverage: string) {
    return {
      baseCoverageDigest: existsSync(baseCoverage) ? digestOf(readFileSync(baseCoverage)) : null,
      base,
      coverage: "lcov.info",
      junit: [],
      policy: null,
      cwd: repo.dir,
      output: () => {},
      onStart: () => {},
      reportPath: join(scratchDir(), "report.json"),
      entry,
      baseCoverage,
      timeoutMs: 60_000,
    };
  }

  test("at entry keeps the base round's report, readable by the run's user only, and starts pharn-guard", async () => {
    const fake = fakePharnGuard();
    onTestFinished(fake.cleanup);
    const repo = createFixtureRepo({ "src/area.js": AREA });
    onTestFinished(repo.cleanup);
    const base = repo.git("rev-parse", "HEAD").trim();
    writeFileSync(join(repo.dir, "lcov.info"), BASE_LCOV);
    const kept = join(scratchDir(), "base-coverage");

    const result = await createCheckPort(repo.env, fake.argv, join(repo.dir, ".git")).run(
      request(repo, base, true, kept),
    );

    expect(result).toMatchObject({ exitCode: 0, coverageStale: false, keptCoverage: digestOf(BASE_LCOV) });
    expect(readFileSync(kept, "utf8")).toBe(BASE_LCOV);
    expect(statSync(kept).mode & 0o777).toBe(0o600);
    expect(fake.calls()).toHaveLength(1);
  });

  test.each([
    ["at entry", true, "cannot hold a later round's coverage report against the base round's, \"lcov.info\": "],
    ["after a round", false, 'cannot tell whether the coverage report "lcov.info" was written for the run\'s change: '],
  ])("%s does not judge a run whose coverage report is too large to compare, and says so", async (_, entry, why) => {
    const fake = fakePharnGuard();
    onTestFinished(fake.cleanup);
    const { repo, base } = changed({ "src/area.js": withLines(3, DOUBLE) });
    writeFileSync(join(repo.dir, "lcov.info"), tooLarge(BASE_LCOV));
    const kept = join(scratchDir(), "base-coverage");
    if (!entry) writeFileSync(kept, BASE_LCOV);
    let output = "";

    const result = await createCheckPort(repo.env, fake.argv, join(repo.dir, ".git")).run({
      ...request(repo, base, entry, kept),
      output: (chunk: string) => (output += chunk),
    });

    expect(result).toMatchObject({ spawnError: `${why}${TOO_LARGE}`, coverageMissing: false, coverageStale: false });
    expect("exitCode" in result).toBe(false);
    expect(output).toBe(`pharn-loop: ${why}${TOO_LARGE}\n`);
    expect(fake.calls()).toEqual([]);
    expect(existsSync(kept)).toBe(!entry);
  });

  test.each([
    ["lcov", BASE_LCOV, "it is 2148 MB, and pharn-loop compares lcov reports of up to 64 MB"],
    ["not lcov", "<coverage/>", "2 GiB"],
  ])(
    "at entry does not judge a run whose coverage report, %s, is over 2 GiB, which Node does not read",
    async (_, text, why) => {
      const fake = fakePharnGuard();
      onTestFinished(fake.cleanup);
      const repo = createFixtureRepo({ "src/area.js": AREA });
      onTestFinished(repo.cleanup);
      // A sparse file: it takes no room on the disk.
      writeFileSync(join(repo.dir, "lcov.info"), text);
      truncateSync(join(repo.dir, "lcov.info"), 2 ** 31);
      const base = repo.git("rev-parse", "HEAD").trim();

      const result = await createCheckPort(repo.env, fake.argv, join(repo.dir, ".git")).run(
        request(repo, base, true, join(scratchDir(), "base-coverage")),
      );

      const spawnError = "spawnError" in result ? result.spawnError : "";
      expect(spawnError).toContain(
        "cannot hold a later round's coverage report against the base round's, \"lcov.info\": ",
      );
      expect(spawnError).toContain(why);
      expect(fake.calls()).toEqual([]);
    },
  );

  test.each([
    ["removed", (kept: string) => rmSync(kept)],
    // The base's records and a record of every line the run added: the copy would pass against it.
    ["rewritten", (kept: string) => writeFileSync(kept, `${BASE_LCOV}TN:\n${record("src/area.js", [3, 4])}`)],
    [
      "made a directory",
      (kept: string) => {
        rmSync(kept);
        mkdirSync(kept);
      },
    ],
    // Read as it is, a FIFO would hold the driver until something wrote to it: the check would never end.
    [
      "made a FIFO",
      (kept: string) => {
        rmSync(kept);
        execFileSync("mkfifo", [kept]);
      },
    ],
    // Even one that leads to the same bytes: the check at entry kept a file, not a link.
    [
      "made a symbolic link to its own bytes",
      (kept: string) => {
        const elsewhere = `${kept}.elsewhere`;
        writeFileSync(elsewhere, readFileSync(kept));
        rmSync(kept);
        symlinkSync(elsewhere, kept);
      },
    ],
  ])("after a round does not judge a run whose kept base report was %s, and says so (CORE-1367)", async (_, change) => {
    const fake = fakePharnGuard();
    onTestFinished(fake.cleanup);
    // The round's report is a copy of the base's, which pharn-guard alone would pass.
    const { repo, base } = changed({ "src/area.js": withLines(3, DOUBLE) });
    writeFileSync(join(repo.dir, "lcov.info"), BASE_LCOV);
    const kept = join(scratchDir(), "base-coverage");
    writeFileSync(kept, BASE_LCOV);
    const asked = request(repo, base, false, kept);
    change(kept);
    let output = "";

    const result = await createCheckPort(repo.env, fake.argv, join(repo.dir, ".git")).run({
      ...asked,
      output: (chunk: string) => (output += chunk),
    });

    const why =
      `the base round's coverage report kept at ${kept} is not the one the check at entry kept: something removed or ` +
      "rewrote it, so the coverage report cannot be held against it";
    expect(result).toEqual({
      spawnError: why,
      timedOut: false,
      report: null,
      coverageMissing: false,
      coverageStale: false,
      noChange: false,
      fixes: [],
      needsPerson: null,
      warnings: [],
    });
    expect(output).toBe(`pharn-loop: ${why}\n`);
    expect(fake.calls()).toEqual([]);
  });

  test("after a round does not start pharn-guard for a report not written for the change, and names each file", async () => {
    const fake = fakePharnGuard();
    onTestFinished(fake.cleanup);
    const { repo, base } = changed({
      "src/area.js": withLines(3, DOUBLE),
      "src/scale.js": "export const s = 1;\n",
    });
    writeFileSync(join(repo.dir, "lcov.info"), BASE_LCOV);
    const kept = join(scratchDir(), "base-coverage");
    writeFileSync(kept, BASE_LCOV);

    const result = await createCheckPort(repo.env, fake.argv, join(repo.dir, ".git")).run(
      request(repo, base, false, kept),
    );

    expect(result).toEqual({
      spawnError:
        'the coverage report "lcov.info" has no record for the lines this run added to "src/area.js", "src/scale.js"',
      timedOut: false,
      report: null,
      coverageMissing: false,
      coverageStale: true,
      noChange: false,
      fixes: [
        JSON.stringify({ kind: "add-test", target: "src/area.js:3-4", hint: STALE_HINT }),
        JSON.stringify({ kind: "add-test", target: "src/scale.js:1", hint: STALE_HINT }),
      ],
      needsPerson: null,
      warnings: [],
    });
    expect(fake.calls()).toEqual([]);
    // The kept report is the base round's: a later round does not replace it.
    expect(readFileSync(kept, "utf8")).toBe(BASE_LCOV);
  });

  test("after a round shows a file's name on the output as text, its control characters escaped", async () => {
    const fake = fakePharnGuard();
    onTestFinished(fake.cleanup);
    const { repo, base } = changed({ 'src/a", "b\u001b[31m.js': "export const o = f();\n" });
    writeFileSync(join(repo.dir, "lcov.info"), BASE_LCOV);
    const kept = join(scratchDir(), "base-coverage");
    writeFileSync(kept, BASE_LCOV);
    let output = "";
    const asked = { ...request(repo, base, false, kept), output: (chunk: string) => (output += chunk) };

    const result = await createCheckPort(repo.env, fake.argv, join(repo.dir, ".git")).run(asked);

    expect(result).toMatchObject({ coverageStale: true });
    expect(output).toBe(
      'pharn-loop: the coverage report "lcov.info" has no record for the lines this run added to "src/a\\", \\"b\\u001b[31m.js"\n',
    );
  });

  test("after a round names a file the report names otherwise than the commit, beside a copy, on the output too", async () => {
    const fake = fakePharnGuard();
    onTestFinished(fake.cleanup);
    const { repo, base } = changed(
      { "src/area.js": withLines(3, DOUBLE) },
      { "src/caf\u00e9.js": AREA, "src/impl.js": AREA },
    );
    alsoFoundAs(repo, "src/impl.js", "src/Impl.js");
    alsoFoundAs(repo, "src/caf\u00e9.js", "src/cafe\u0301.js");
    const lcov = `${BASE_LCOV}${record("src/Impl.js", [4, 8])}${record("src/cafe\u0301.js", [4, 8])}`;
    writeFileSync(join(repo.dir, "lcov.info"), lcov);
    const kept = join(scratchDir(), "base-coverage");
    writeFileSync(kept, BASE_LCOV);
    let output = "";
    const asked = { ...request(repo, base, false, kept), output: (chunk: string) => (output += chunk) };

    const result = await createCheckPort(repo.env, fake.argv, join(repo.dir, ".git")).run(asked);

    const why =
      'the coverage report "lcov.info" has no record for the lines this run added to "src/area.js", and names ' +
      '"src/caf\u00e9.js" as "src/cafe\\u0301.js", "src/impl.js" as "src/Impl.js", which the run\'s commits do not hold';
    expect(result).toMatchObject({ spawnError: why, coverageStale: true, report: null });
    expect(result.fixes).toEqual([
      JSON.stringify({ kind: "add-test", target: "src/area.js:3-4", hint: STALE_HINT }),
      JSON.stringify({
        kind: "add-test",
        target: "src/caf\u00e9.js",
        hint: misnamedHint("src/caf\u00e9.js", "src/cafe\u0301.js"),
      }),
      JSON.stringify({ kind: "add-test", target: "src/impl.js", hint: misnamedHint("src/impl.js", "src/Impl.js") }),
    ]);
    expect(misnamedHint("src/caf\u00e9.js", "src/cafe\u0301.js")).toContain('names this file "src/cafe\\u0301.js", ');
    expect(output).toBe(`pharn-loop: ${why}\n`);
    expect(fake.calls()).toEqual([]);
  });

  test("after a round names 20 of the files the report names otherwise and counts the rest, with a fix for each", async () => {
    const fake = fakePharnGuard();
    onTestFinished(fake.cleanup);
    const names = Array.from({ length: 22 }, (_, at) => `f${String(at).padStart(2, "0")}.js`);
    const { repo, base } = changed(
      Object.fromEntries(names.map((name) => [`src/lib/${name}`, "export const o = 1;\n"])),
    );
    for (const name of names) alsoFoundAs(repo, `src/lib/${name}`, `src/Lib/${name}`);
    writeFileSync(join(repo.dir, "lcov.info"), names.map((name) => record(`src/Lib/${name}`, [1])).join(""));
    const kept = join(scratchDir(), "base-coverage");
    writeFileSync(kept, BASE_LCOV);

    const result = await createCheckPort(repo.env, fake.argv, join(repo.dir, ".git")).run(
      request(repo, base, false, kept),
    );

    const why = "spawnError" in result ? result.spawnError : "";
    expect(why).toContain('"src/lib/f19.js" as "src/Lib/f19.js", and 2 more, which the run\'s commits do not hold');
    expect(why).not.toContain("f20.js");
    expect(result.fixes).toHaveLength(22);
  });

  // Four directories, since a path on macOS has at most 1024 bytes. Each name the report gives is over what one fix may take
  // of a prompt, and the second over all a prompt holds: the prompt then showed no fix at all.
  test.each([
    [
      "with git's path",
      `src/${`${"\u00e9".repeat(70)}/`.repeat(4)}impl.js`,
      (path: string) => path.normalize("NFD"),
      true,
    ],
    [
      "without git's path, itself too long",
      `src/${`${"\u0001".repeat(180)}/`.repeat(4)}impl.js`,
      (path: string) => path.replace("impl", "Impl"),
      false,
    ],
  ])(
    "after a round a fix keeps what to do when the report's name is too long to show, %s",
    async (_, path, named, kept) => {
      const fake = fakePharnGuard();
      onTestFinished(fake.cleanup);
      const { repo, base } = changed({ [path]: AREA });
      alsoFoundAs(repo, path, named(path));
      writeFileSync(join(repo.dir, "lcov.info"), record(named(path), [4, 8]));
      const baseCoverage = join(scratchDir(), "base-coverage");
      writeFileSync(baseCoverage, BASE_LCOV);

      const result = await createCheckPort(repo.env, fake.argv, join(repo.dir, ".git")).run(
        request(repo, base, false, baseCoverage),
      );

      expect(result.fixes).toHaveLength(1);
      expect(Buffer.byteLength(`${result.fixes[0]}\n`)).toBeLessThanOrEqual(RED_FIXES_BYTES / 2);
      expect(JSON.parse(result.fixes[0] ?? "")).toEqual({
        kind: "add-test",
        ...(kept ? { target: path } : {}),
        hint:
          "The coverage report names this file by a name too long to show here, and git does not. Load it by git's name, the " +
          "only one a case-sensitive file system finds. To rename it, or a directory git holds in two letter cases, use git mv.",
      });
    },
  );

  test("after a round, when git cannot tell, does not start pharn-guard, says why on the output, and does not judge", async () => {
    const fake = fakePharnGuard();
    onTestFinished(fake.cleanup);
    const { repo } = changed({ "src/area.js": withLines(3, DOUBLE) });
    writeFileSync(join(repo.dir, "lcov.info"), BASE_LCOV);
    const kept = join(scratchDir(), "base-coverage");
    writeFileSync(kept, BASE_LCOV);
    let output = "";
    const asked = { ...request(repo, "0".repeat(40), false, kept), output: (chunk: string) => (output += chunk) };

    const result = await createCheckPort(repo.env, fake.argv, join(repo.dir, ".git")).run(asked);

    const why = /^cannot tell whether the coverage report "lcov\.info" was written for the run's change: git diff: \S/;
    expect(result).toMatchObject({ timedOut: false, report: null, coverageMissing: false, coverageStale: false });
    expect(result).toMatchObject({ noChange: false, fixes: [], needsPerson: null, warnings: [] });
    expect("exitCode" in result).toBe(false);
    expect("spawnError" in result ? result.spawnError : "").toMatch(why);
    expect(output).toBe(`pharn-loop: ${"spawnError" in result ? result.spawnError : ""}\n`);
    expect(fake.calls()).toEqual([]);
  });

  test("after a round names a copy whatever context GIT_DIFF_OPTS asks git for: it wins over --unified", async () => {
    const fake = fakePharnGuard();
    onTestFinished(fake.cleanup);
    const notes = "// one\n// two\n// three\n// four\n// the end\n";
    const { repo, base } = changed(
      { "src/area.js": `${withLines(3, DOUBLE)}// the end\n` },
      { "src/area.js": `${AREA}${notes}` },
    );
    writeFileSync(join(repo.dir, "lcov.info"), BASE_LCOV);
    const kept = join(scratchDir(), "base-coverage");
    writeFileSync(kept, BASE_LCOV);

    const env = { ...repo.env, GIT_DIFF_OPTS: "-u30" };
    const result = await createCheckPort(env, fake.argv, join(repo.dir, ".git")).run(request(repo, base, false, kept));

    expect(result).toMatchObject({ coverageStale: true });
    expect(result.fixes).toEqual([JSON.stringify({ kind: "add-test", target: "src/area.js:3-4", hint: STALE_HINT })]);
  });

  test("after a round starts pharn-guard for a report written for the change", async () => {
    const fake = fakePharnGuard();
    onTestFinished(fake.cleanup);
    const { repo, base } = changed({ "src/area.js": withLines(3, DOUBLE) });
    writeFileSync(join(repo.dir, "lcov.info"), `TN:\n${record("src/area.js", [4, 8, 12])}`);
    const kept = join(scratchDir(), "base-coverage");
    writeFileSync(kept, BASE_LCOV);

    const result = await createCheckPort(repo.env, fake.argv, join(repo.dir, ".git")).run(
      request(repo, base, false, kept),
    );

    expect(result).toMatchObject({ exitCode: 0, coverageStale: false, fixes: [] });
    expect(fake.calls()).toHaveLength(1);
  });

  test("after a round starts pharn-guard for a report written for an edit in place of a file whose name is not UTF-8", async () => {
    const fake = fakePharnGuard();
    onTestFinished(fake.cleanup);
    // `src/café.js` with its é written in Latin-1, committed through the index: macOS refuses the name on disk.
    const name = Buffer.from("src/café.js", "latin1");
    const repo = createFixtureRepo();
    onTestFinished(repo.cleanup);
    const commitAt = (content: string): string => {
      const run = (args: string[], input: Buffer | string) =>
        execFileSync("git", args, { cwd: repo.dir, env: repo.env, input }).toString().trim();
      const blob = run(["hash-object", "-w", "--stdin"], content);
      run(
        ["update-index", "--add", "--index-info"],
        Buffer.concat([Buffer.from(`100644 ${blob}\t`), name, Buffer.from("\n")]),
      );
      repo.git("commit", "--quiet", "--message", "commit");
      return repo.git("rev-parse", "HEAD").trim();
    };
    const base = commitAt(AREA);
    commitAt(AREA.replace("size * size", "size ** 2"));
    // The report written afresh after an edit in place holds the base round's records, with the name as its bytes.
    const lcov = Buffer.concat([Buffer.from("TN:\nSF:"), name, Buffer.from("\nDA:4,1\nDA:8,1\nend_of_record\n")]);
    writeFileSync(join(repo.dir, "lcov.info"), lcov);
    const kept = join(scratchDir(), "base-coverage");
    writeFileSync(kept, lcov);

    const result = await createCheckPort(repo.env, fake.argv, join(repo.dir, ".git")).run(
      request(repo, base, false, kept),
    );

    expect(result).toMatchObject({ exitCode: 0, coverageStale: false, fixes: [] });
    expect(fake.calls()).toHaveLength(1);
  });
});
