// The check port with the real pinned pharn-guard, in a fixture repository: the version it answers, and the three exit
// codes the driver decides from. Driver tests use a fake pharn-guard (test/support/fake-pharn-guard.mjs); this file proves
// the fake answers as the real one does.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { RED_FIXES_BYTES } from "../../src/driver/prompt.js";
import {
  clearCoverage,
  createCheckPort,
  failsForNoChangeOnly,
  installedVersion,
  PHARN_GUARD_VERSION,
  pharnGuardArgv,
  redFixes,
} from "../../src/gate/pharn-guard.js";
import { fakePharnGuard } from "../support/fake-pharn-guard.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";

/** A directory outside any repository, removed after the test: where a run would keep the report. */
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-check-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const COVERED = "TN:\nSF:src.js\nDA:1,3\nLF:1\nLH:1\nend_of_record\n";
const UNCOVERED = "TN:\nSF:src.js\nDA:1,0\nLF:1\nLH:0\nend_of_record\n";

/** A repository whose base holds `files`, and whose HEAD adds src.js, with `lcov` untracked as the coverage report. */
function changedRepo(files: Record<string, string>, lcov: string): { repo: FixtureRepo; base: string } {
  const repo = createFixtureRepo(files);
  onTestFinished(repo.cleanup);
  const base = repo.git("rev-parse", "HEAD").trim();
  writeFileSync(join(repo.dir, "src.js"), "export const x = 1;\n");
  repo.git("add", "src.js");
  repo.git("commit", "--quiet", "--message", "add src.js");
  writeFileSync(join(repo.dir, "lcov.info"), lcov);
  return { repo, base };
}

async function check(
  repo: FixtureRepo,
  base: string,
  argv: readonly [string, ...string[]] = pharnGuardArgv(),
  junit: readonly string[] = [],
) {
  const reportPath = join(scratchDir(), "report.json");
  let output = "";
  const result = await createCheckPort(repo.env, argv).run({
    base,
    coverage: "lcov.info",
    junit,
    cwd: repo.dir,
    output: (chunk) => {
      output += chunk;
    },
    onStart: () => {},
    reportPath,
    entry: false,
    baseCoverage: join(scratchDir(), "base-coverage"),
    timeoutMs: 120_000,
  });
  return { result, reportPath, output };
}

describe("the pinned pharn-guard", () => {
  test("reports the JUnit files it is given in its flaky section, and only warns about one that is missing", async () => {
    const { repo, base } = changedRepo({ "README.md": "r\n" }, COVERED);
    mkdirSync(join(repo.dir, "reports"));
    writeFileSync(
      join(repo.dir, "reports", "junit.xml"),
      '<testsuite name="s" tests="2"><testcase classname="c" name="a"/><testcase classname="c" name="b"/></testsuite>',
    );
    const found = await check(repo, base, pharnGuardArgv(), ["reports/junit.xml"]);
    expect(found.result).toMatchObject({ exitCode: 0 });
    const report = JSON.parse(readFileSync(found.reportPath, "utf8")) as { flaky: { testCount: number } };
    expect(report.flaky.testCount).toBe(2);

    const missing = await check(repo, base, pharnGuardArgv(), ["reports/missing.xml"]);
    expect(missing.result).toMatchObject({ exitCode: 0 });
    const warned = JSON.parse(readFileSync(missing.reportPath, "utf8")) as { messages: { code: string }[] };
    expect(warned.messages.map((message) => message.code)).toContain("JUNIT_NOT_FOUND");
  });

  test("answers the pinned version", () => {
    expect(installedVersion(pharnGuardArgv(), process.env)).toBe(PHARN_GUARD_VERSION);
  });

  test("exits 0 on a covered change, and its JSON report goes to the report file only, readable by the user alone", async () => {
    const { repo, base } = changedRepo({ "README.md": "r\n" }, COVERED);
    const { result, reportPath, output } = await check(repo, base);
    expect(result).toEqual({
      exitCode: 0,
      timedOut: false,
      report: reportPath,
      coverageMissing: false,
      coverageStale: false,
      noChange: false,
      fixes: [],
      needsPerson: null,
    });
    const report = JSON.parse(readFileSync(reportPath, "utf8")) as { tool: { name: string; version: string } };
    // From 0.16.0 pharn-guard names itself pharn-guard in its report (0.14.0 and 0.15.0 wrote pharn-gate).
    expect(report.tool).toEqual({ name: "pharn-guard", version: PHARN_GUARD_VERSION });
    expect(statSync(reportPath).mode & 0o777).toBe(0o600);
    expect(output).not.toContain('"schemaVersion"');
  });

  test("exits 1 on a change below the threshold the base commit's .pharn/ci.yml sets", async () => {
    const { repo, base } = changedRepo({ ".pharn/ci.yml": "coverage:\n  threshold: 80\n" }, UNCOVERED);
    expect((await check(repo, base)).result).toMatchObject({ exitCode: 1, timedOut: false, noChange: false });
  });

  // Its report also holds fixes of notes and warnings: only those of what made it fail are red.
  test("exits 1 on an uncovered change that deletes a test, and its red fixes are handed on in order, once each", async () => {
    const { repo, base } = changedRepo(
      {
        ".pharn/ci.yml": "coverage:\n  threshold: 80\ntest_integrity:\n  mode: block\n",
        "test/a.test.js": 'import { test } from "node:test";\ntest("a", () => {});\n',
      },
      UNCOVERED,
    );
    repo.git("rm", "--quiet", "test/a.test.js");
    repo.git("commit", "--quiet", "--message", "delete the test");
    const { result, reportPath } = await check(repo, base);
    expect(result).toMatchObject({ exitCode: 1, timedOut: false, noChange: false, needsPerson: null });
    const restore = { kind: "restore-test", hint: expect.stringContaining("Restore the deleted test file") };
    // pharn-guard's add-test fix names no file: the port gives it the uncovered lines of the report.
    expect(result.fixes.map((line) => JSON.parse(line))).toEqual([
      restore,
      { ...restore, target: "test/a.test.js" },
      { kind: "add-test", target: "src.js:1", hint: expect.stringContaining("changed lines") },
    ]);
    const report = JSON.parse(readFileSync(reportPath, "utf8")) as { messages: { level: string; fix?: unknown }[] };
    expect(report.messages.some((message) => message.level !== "error" && message.fix !== undefined)).toBe(true);
  });

  test("exits 2 when it cannot diff against the base", async () => {
    const { repo } = changedRepo({ "README.md": "r\n" }, COVERED);
    expect((await check(repo, "0".repeat(40))).result).toMatchObject({ exitCode: 2, timedOut: false });
  });

  // The check at entry runs on the base itself: there is no change to measure.
  test("exits 0 on the base itself, with no change to measure", async () => {
    const repo = createFixtureRepo({ "README.md": "r\n" });
    onTestFinished(repo.cleanup);
    writeFileSync(join(repo.dir, "lcov.info"), COVERED);
    const base = repo.git("rev-parse", "HEAD").trim();
    const { result, reportPath } = await check(repo, base);
    expect(result).toMatchObject({ exitCode: 0, timedOut: false, noChange: false });
    expect(readFileSync(reportPath, "utf8")).toContain('"code": "DIFF_UNAVAILABLE"');
  });

  // The same check, when the base makes a diff that cannot be computed an error: exit 1, for no change to measure alone.
  test.each([
    ["a coverage threshold", "coverage:\n  threshold: 80\n"],
    ["test integrity in block mode", "test_integrity:\n  mode: block\n"],
  ])(
    "exits 1 on the base itself when its .pharn/ci.yml sets %s, and says it found no change",
    async (_name, config) => {
      const repo = createFixtureRepo({ "README.md": "r\n", ".pharn/ci.yml": config });
      onTestFinished(repo.cleanup);
      writeFileSync(join(repo.dir, "lcov.info"), COVERED);
      const base = repo.git("rev-parse", "HEAD").trim();
      const { result, reportPath } = await check(repo, base);
      expect(result).toEqual({
        exitCode: 1,
        timedOut: false,
        report: reportPath,
        coverageMissing: false,
        coverageStale: false,
        noChange: true,
        // The check's own words for an empty change: no work an agent could be given.
        fixes: [expect.stringMatching(/^\{"kind":"none","hint":".+"\}$/)],
        needsPerson: null,
      });
    },
  );

  // So the check at entry finds an error of its own that the base has before any agent turn.
  test("exits 2 on the base itself when the base commit's .pharn/ci.yml is not valid", async () => {
    const repo = createFixtureRepo({ ".pharn/ci.yml": "coverage:\n  threshold: 200\n" });
    onTestFinished(repo.cleanup);
    writeFileSync(join(repo.dir, "lcov.info"), COVERED);
    const base = repo.git("rev-parse", "HEAD").trim();
    const { result, output } = await check(repo, base);
    expect(result).toMatchObject({ exitCode: 2, timedOut: false });
    expect(output).toContain("coverage.threshold");
  });
});

describe("the check port", () => {
  // pharn-guard only warns about a missing or empty report, and passes: the port does not leave that to it.
  test.each([
    ["empty", ""],
    ["missing", null],
  ])("does not start pharn-guard when the coverage report is %s, and says so", async (_name, lcov) => {
    const fake = fakePharnGuard();
    onTestFinished(fake.cleanup);
    const { repo, base } = changedRepo({ "README.md": "r\n" }, lcov ?? "");
    if (lcov === null) rmSync(join(repo.dir, "lcov.info"));
    const { result } = await check(repo, base, fake.argv);
    expect(result).toEqual({
      spawnError: 'the coverage report "lcov.info" is missing or empty',
      timedOut: false,
      report: null,
      coverageMissing: true,
      coverageStale: false,
      noChange: false,
      fixes: [],
      needsPerson: null,
    });
    expect(fake.calls()).toEqual([]);
  });

  test("a directory where the coverage report should be is no report", async () => {
    const fake = fakePharnGuard();
    onTestFinished(fake.cleanup);
    const { repo, base } = changedRepo({ "README.md": "r\n" }, COVERED);
    rmSync(join(repo.dir, "lcov.info"));
    mkdirSync(join(repo.dir, "lcov.info"));
    expect((await check(repo, base, fake.argv)).result).toMatchObject({ coverageMissing: true });
  });

  test.each([
    [0, 0],
    [1, 1],
    [2, 0],
  ])("reads the fixes of a report only when the check exits 1: exit %i gives %i", async (code, count) => {
    const messages = [{ level: "error", code: "X", text: "x", fix: { kind: "request-review", hint: "Ask." } }];
    const fake = fakePharnGuard({ exits: [code], reports: [{ verdict: "fail", messages }] });
    onTestFinished(fake.cleanup);
    const { repo, base } = changedRepo({ "README.md": "r\n" }, COVERED);
    const { result } = await check(repo, base, fake.argv);
    expect(result.fixes).toHaveLength(count);
    expect(result.needsPerson).toBe(count === 1 ? "review" : null);
  });

  test("kills a check past its time limit and says so", async () => {
    const fake = fakePharnGuard({ hang: true });
    onTestFinished(fake.cleanup);
    const { repo, base } = changedRepo({ "README.md": "r\n" }, COVERED);
    const reportPath = join(scratchDir(), "report.json");
    const started = Date.now();
    const result = await createCheckPort(repo.env, fake.argv).run({
      base,
      coverage: "lcov.info",
      junit: [],
      cwd: repo.dir,
      output: () => {},
      onStart: () => {},
      reportPath,
      entry: false,
      baseCoverage: join(scratchDir(), "base-coverage"),
      timeoutMs: 300,
    });
    expect(result).toMatchObject({ exitCode: 143, timedOut: true });
    expect(Date.now() - started).toBeLessThan(10_000);
    // It printed nothing: no report is named, and no empty file is left.
    expect(result).toMatchObject({ report: null });
    expect(existsSync(reportPath)).toBe(false);
  });

  test("a program that cannot be spawned is a spawn error, with no report", async () => {
    const { repo, base } = changedRepo({ "README.md": "r\n" }, COVERED);
    const reportPath = join(scratchDir(), "report.json");
    // No sh on the PATH: the shell that holds the program cannot be spawned.
    const result = await createCheckPort({ PATH: join(scratchDir(), "empty") }, ["/no/such/program"]).run({
      base,
      coverage: "lcov.info",
      junit: [],
      cwd: repo.dir,
      output: () => {},
      onStart: () => {},
      reportPath,
      entry: false,
      baseCoverage: join(scratchDir(), "base-coverage"),
      timeoutMs: 60_000,
    });
    expect(result).toEqual({
      spawnError: expect.stringContaining("ENOENT"),
      timedOut: false,
      report: null,
      coverageMissing: false,
      coverageStale: false,
      noChange: false,
      fixes: [],
      needsPerson: null,
    });
    expect(existsSync(reportPath)).toBe(false);
  });

  test("a coverage report that is a symbolic link is missing, and pharn-guard does not start", async () => {
    const fake = fakePharnGuard();
    onTestFinished(fake.cleanup);
    const { repo, base } = changedRepo({ "README.md": "r\n" }, COVERED);
    const target = join(scratchDir(), "outside.lcov");
    writeFileSync(target, COVERED);
    rmSync(join(repo.dir, "lcov.info"));
    symlinkSync(target, join(repo.dir, "lcov.info"));
    const { result } = await check(repo, base, fake.argv);
    expect(result).toMatchObject({ coverageMissing: true });
    expect(fake.calls()).toEqual([]);
    expect(readFileSync(target, "utf8")).toBe(COVERED);
  });

  test("a report reached through a link out of the worktree is no report, and is not removed", async () => {
    const fake = fakePharnGuard();
    onTestFinished(fake.cleanup);
    const { repo, base } = changedRepo({ "README.md": "r\n" }, COVERED);
    const outside = scratchDir();
    writeFileSync(join(outside, "lcov.info"), COVERED);
    symlinkSync(outside, join(repo.dir, "coverage"));
    const request = { cwd: repo.dir, coverage: "coverage/lcov.info" };
    clearCoverage(request);
    expect(readFileSync(join(outside, "lcov.info"), "utf8")).toBe(COVERED);
    const result = await createCheckPort(repo.env, fake.argv).run({
      ...request,
      base,
      junit: [],
      output: () => {},
      onStart: () => {},
      reportPath: join(scratchDir(), "report.json"),
      entry: false,
      baseCoverage: join(scratchDir(), "base-coverage"),
      timeoutMs: 60_000,
    });
    expect(result).toMatchObject({ coverageMissing: true });
    expect(fake.calls()).toEqual([]);
  });

  test("before a round, removes the report, or a link where it is, and leaves a directory there", () => {
    const { repo } = changedRepo({ "README.md": "r\n" }, COVERED);
    clearCoverage({ cwd: repo.dir, coverage: "lcov.info" });
    expect(existsSync(join(repo.dir, "lcov.info"))).toBe(false);
    // Nothing there: nothing to do.
    clearCoverage({ cwd: repo.dir, coverage: "lcov.info" });
    clearCoverage({ cwd: repo.dir, coverage: "no/such/dir/lcov.info" });
    // A link is removed, never what it points to.
    const target = join(scratchDir(), "kept.info");
    writeFileSync(target, COVERED);
    symlinkSync(target, join(repo.dir, "lcov.info"));
    clearCoverage({ cwd: repo.dir, coverage: "lcov.info" });
    expect(existsSync(join(repo.dir, "lcov.info"))).toBe(false);
    expect(readFileSync(target, "utf8")).toBe(COVERED);
    mkdirSync(join(repo.dir, "lcov.info"));
    clearCoverage({ cwd: repo.dir, coverage: "lcov.info" });
    expect(statSync(join(repo.dir, "lcov.info")).isDirectory()).toBe(true);
  });

  test("an absolute coverage path is no report and is not removed", async () => {
    const fake = fakePharnGuard();
    onTestFinished(fake.cleanup);
    const { repo, base } = changedRepo({ "README.md": "r\n" }, COVERED);
    const outside = join(scratchDir(), "abs.lcov");
    writeFileSync(outside, COVERED);
    // Even if the same path exists under the worktree (`join(cwd, outside)`), an absolute coverage path is rejected.
    const mirrored = join(repo.dir, outside);
    mkdirSync(join(mirrored, ".."), { recursive: true });
    writeFileSync(mirrored, COVERED);
    const request = { cwd: repo.dir, coverage: outside };
    clearCoverage(request);
    expect(readFileSync(outside, "utf8")).toBe(COVERED);
    expect(readFileSync(mirrored, "utf8")).toBe(COVERED);
    const result = await createCheckPort(repo.env, fake.argv).run({
      ...request,
      base,
      junit: [],
      output: () => {},
      onStart: () => {},
      reportPath: join(scratchDir(), "report.json"),
      entry: false,
      baseCoverage: join(scratchDir(), "base-coverage"),
      timeoutMs: 60_000,
    });
    expect(result).toMatchObject({ coverageMissing: true });
    expect(fake.calls()).toEqual([]);
  });

  test("a program that does not answer --version has no version", () => {
    expect(installedVersion(["/bin/sh", "-c", "exit 3"], process.env)).toBeNull();
  });
});

describe("failsForNoChangeOnly", () => {
  const diffUnavailable = { level: "error", code: "DIFF_UNAVAILABLE", text: "no change" };

  /** Writes `report` to a file, as JSON unless it is text, and reads it back. */
  function reads(report: unknown): boolean {
    const path = join(scratchDir(), "report.json");
    writeFileSync(path, typeof report === "string" ? report : JSON.stringify(report));
    return failsForNoChangeOnly(path);
  }

  test("is true for a failed report whose only error is a diff that could not be computed", () => {
    const info = { level: "info", code: "NO_AGENT_SETUP_FILES", text: "none" };
    expect(reads({ verdict: "fail", messages: [diffUnavailable, info] })).toBe(true);
  });

  test.each([
    ["another error with it", { verdict: "fail", messages: [diffUnavailable, { level: "error", code: "POLICY_P13" }] }],
    ["another error only", { verdict: "fail", messages: [{ level: "error", code: "DIFF_COVERAGE_BELOW_THRESHOLD" }] }],
    ["no error at all", { verdict: "fail", messages: [{ level: "warn", code: "DIFF_UNAVAILABLE" }] }],
    ["a verdict that is not fail", { verdict: "warn", messages: [diffUnavailable] }],
    ["a message that is not an object", { verdict: "fail", messages: [diffUnavailable, "DIFF_UNAVAILABLE"] }],
    ["no messages", { verdict: "fail" }],
    ["a report that is not an object", [diffUnavailable]],
    ["a report that is not JSON", "{ not json"],
  ])("is false with %s", (_name, report) => {
    expect(reads(report)).toBe(false);
  });

  test("is false when the report cannot be read", () => {
    expect(failsForNoChangeOnly(join(scratchDir(), "absent.json"))).toBe(false);
  });
});

describe("redFixes", () => {
  const fix = (kind: string, hint = "Do it.") => ({ kind, hint });
  const error = (value: unknown) => ({ level: "error", code: "X", text: "x", fix: value });

  function reads(report: unknown) {
    const path = join(scratchDir(), "report.json");
    writeFileSync(path, typeof report === "string" ? report : JSON.stringify(report));
    return redFixes(path);
  }

  test("takes the fixes of errors, then of blocking findings in each part of the report", () => {
    const finding = (severity: string, target: string) => ({ severity, fix: { ...fix("revert-config"), target } });
    const { fixes, needsPerson } = reads({
      messages: [
        error(fix("add-test")),
        { level: "warn", fix: fix("request-review") },
        { level: "info", fix: fix("none") },
      ],
      dependencies: { signals: [finding("block", "d")] },
      injection: { signals: [finding("block", "c"), finding("info", "no")] },
      policy: { violations: [finding("pending", "no"), finding("block", "b")] },
      testIntegrity: { signals: [finding("warn", "no"), finding("block", "a")] },
    });
    expect(fixes).toEqual([
      '{"kind":"add-test","hint":"Do it."}',
      ...["a", "b", "c", "d"].map((target) => `{"kind":"revert-config","target":"${target}","hint":"Do it."}`),
    ]);
    expect(needsPerson).toBeNull();
  });

  test.each([
    ["a review", ["add-test", "request-review"], "review"],
    ["a split", ["split-pr", "add-test"], "split"],
    ["a review before a split", ["split-pr", "request-review"], "review"],
    [
      "nothing for the rest",
      ["add-test", "restore-test", "restore-assertion", "revert-config", "remove-dependency", "none"],
      null,
    ],
  ])("asks a person for %s", (_name, kinds, expected) => {
    const { fixes, needsPerson } = reads({ messages: kinds.map((kind) => error(fix(kind))) });
    expect(needsPerson).toBe(expected);
    expect(fixes).toHaveLength(kinds.length);
  });

  test("hands the same fix on once", () => {
    expect(reads({ messages: [error(fix("add-test")), error(fix("add-test"))] }).fixes).toHaveLength(1);
  });

  test("a hint is as long as the schema allows, counted in characters, and stays on one line", () => {
    expect(reads({ messages: [error(fix("none", "😀".repeat(200)))] }).fixes).toHaveLength(1);
    expect(reads({ messages: [error(fix("none", "a\nb"))] }).fixes).toEqual(['{"kind":"none","hint":"a\\nb"}']);
  });

  describe("of a change below the coverage threshold", () => {
    const below = { ...error(fix("add-test")), code: "DIFF_COVERAGE_BELOW_THRESHOLD" };
    const targets = (fixes: readonly string[]) => fixes.map((line) => (JSON.parse(line) as { target?: string }).target);

    test("names the uncovered lines of each file, after the other fixes", () => {
      const files = [
        { path: "a.js", uncoveredLines: [3, 7, 8, 9] },
        { path: "covered.js", uncoveredLines: [] },
        { path: "b.js", uncoveredLines: [1, 2] },
      ];
      expect(reads({ messages: [below, error(fix("restore-test"))], diffCoverage: { files } }).fixes).toEqual([
        '{"kind":"restore-test","hint":"Do it."}',
        '{"kind":"add-test","target":"a.js:3,7-9","hint":"Do it."}',
        '{"kind":"add-test","target":"b.js:1-2","hint":"Do it."}',
      ]);
    });

    test("names at most 20 ranges of a file, and says that there are more", () => {
      const odd = (count: number) => Array.from({ length: count }, (_, index) => 2 * index + 1);
      const read = (count: number) =>
        targets(
          reads({ messages: [below], diffCoverage: { files: [{ path: "a.js", uncoveredLines: odd(count) }] } }).fixes,
        );
      expect(read(20)).toEqual([`a.js:${odd(20).join(",")}`]);
      expect(read(21)).toEqual([`a.js:${odd(20).join(",")},…`]);
    });

    test.each([
      ["no diff coverage", null],
      ["no files", { files: [] }],
      ["files that are not a list", { files: "a.js" }],
      ["a file with no path", { files: [{ uncoveredLines: [1] }] }],
      ["lines that are not a list", { files: [{ path: "a.js", uncoveredLines: "1" }] }],
      ["lines that are not numbers", { files: [{ path: "a.js", uncoveredLines: ["1", 1.5] }] }],
    ])("stays as it is in a report with %s", (_name, diffCoverage) => {
      expect(reads({ messages: [below], diffCoverage }).fixes).toEqual(['{"kind":"add-test","hint":"Do it."}']);
    });

    test("leaves the fix of another message as it is", () => {
      const diffCoverage = { files: [{ path: "a.js", uncoveredLines: [1] }] };
      expect(targets(reads({ messages: [error(fix("add-test"))], diffCoverage }).fixes)).toEqual([undefined]);
    });
  });

  test("a target too long for a prompt is left out, and its fix stays", () => {
    const at = (length: number) => ({ ...fix("revert-config"), target: "p".repeat(length) });
    const around = Buffer.byteLength(JSON.stringify(at(0)));
    const { fixes } = reads({ messages: [error(at(2048 - around)), error(at(2049 - around))] });
    expect(fixes).toEqual([
      `{"kind":"revert-config","target":"${"p".repeat(2048 - around)}","hint":"Do it."}`,
      '{"kind":"revert-config","hint":"Do it."}',
    ]);
  });

  test("the longest fix still leaves room for another in a prompt", () => {
    // A control character takes six bytes of JSON: the longest a hint can be.
    const { fixes } = reads({
      messages: [error({ ...fix("add-test", "\u0001".repeat(200)), target: "t".repeat(9000) })],
    });
    expect(fixes).toHaveLength(1);
    expect(Buffer.byteLength(`${fixes[0]}\n`)).toBeLessThanOrEqual(RED_FIXES_BYTES / 2);
  });

  // The kind alone says that a person is asked: a shape this version does not know must not turn it into a fix turn.
  test.each([
    ["request-review", "review"],
    ["split-pr", "split"],
  ])("a %s fix that is left out for its shape still asks a person", (kind, expected) => {
    for (const value of [{ kind }, fix(kind, "h".repeat(201)), { ...fix(kind), command: "rm" }]) {
      expect(reads({ messages: [error(value)] })).toEqual({ fixes: [], needsPerson: expected });
    }
  });

  test.each([
    ["an unknown kind", { kind: "merge", hint: "h" }],
    ["no kind", { hint: "h" }],
    ["no hint", { kind: "restore-test" }],
    ["an empty hint", fix("restore-test", "")],
    ["a hint past the limit", fix("restore-test", "h".repeat(201))],
    ["a hint that is not text", { kind: "restore-test", hint: 1 }],
    ["a target that is not text", { ...fix("restore-test"), target: 1 }],
    ["a field the schema does not have", { ...fix("restore-test"), command: "rm" }],
    ["a list for a fix", [fix("request-review")]],
    ["no fix", undefined],
  ])("leaves out a fix with %s, and keeps the next one", (_name, value) => {
    expect(reads({ messages: [error(value), error(fix("add-test"))] })).toEqual({
      fixes: ['{"kind":"add-test","hint":"Do it."}'],
      needsPerson: null,
    });
  });

  test.each([
    ["is not JSON", "{ not json"],
    ["is not an object", [error(fix("request-review"))]],
    ["holds no messages", {}],
    ["holds messages that are not a list", { messages: { level: "error", fix: fix("request-review") } }],
    [
      "holds messages and findings that are not objects",
      { messages: ["x", null], policy: "x", injection: { signals: [1] } },
    ],
  ])("a report that %s gives no fix", (_name, report) => {
    expect(reads(report)).toEqual({ fixes: [], needsPerson: null });
  });

  test("a report that is not there gives no fix", () => {
    expect(redFixes(join(scratchDir(), "absent.json"))).toEqual({ fixes: [], needsPerson: null });
  });
});
