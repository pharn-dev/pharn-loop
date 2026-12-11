// The check port with the real pinned pharn-ci, in a fixture repository: the version it answers, and the three exit
// codes the driver decides from. Driver tests use a fake pharn-ci (test/support/fake-pharn-ci.mjs); this file proves the
// fake answers as the real one does.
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
import {
  clearCoverage,
  createCheckPort,
  failsForNoChangeOnly,
  installedVersion,
  PHARN_CI_VERSION,
  pharnCiArgv,
} from "../../src/gate/pharn-ci.js";
import { fakePharnCi } from "../support/fake-pharn-ci.js";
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

async function check(repo: FixtureRepo, base: string, argv: readonly [string, ...string[]] = pharnCiArgv()) {
  const reportPath = join(scratchDir(), "report.json");
  let output = "";
  const result = await createCheckPort(repo.env, argv).run({
    base,
    coverage: "lcov.info",
    cwd: repo.dir,
    output: (chunk) => {
      output += chunk;
    },
    onStart: () => {},
    reportPath,
    timeoutMs: 120_000,
  });
  return { result, reportPath, output };
}

describe("the pinned pharn-ci", () => {
  test("answers the pinned version", () => {
    expect(installedVersion(pharnCiArgv(), process.env)).toBe(PHARN_CI_VERSION);
  });

  test("exits 0 on a covered change, and its JSON report goes to the report file only, readable by the user alone", async () => {
    const { repo, base } = changedRepo({ "README.md": "r\n" }, COVERED);
    const { result, reportPath, output } = await check(repo, base);
    expect(result).toEqual({
      exitCode: 0,
      timedOut: false,
      report: reportPath,
      coverageMissing: false,
      noChange: false,
    });
    const report = JSON.parse(readFileSync(reportPath, "utf8")) as { tool: { name: string; version: string } };
    expect(report.tool).toEqual({ name: "pharn-ci", version: PHARN_CI_VERSION });
    expect(statSync(reportPath).mode & 0o777).toBe(0o600);
    expect(output).not.toContain('"schemaVersion"');
  });

  test("exits 1 on a change below the threshold the base commit's .pharn/ci.yml sets", async () => {
    const { repo, base } = changedRepo({ ".pharn/ci.yml": "coverage:\n  threshold: 80\n" }, UNCOVERED);
    expect((await check(repo, base)).result).toMatchObject({ exitCode: 1, timedOut: false, noChange: false });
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
        noChange: true,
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
  // pharn-ci only warns about a missing or empty report, and passes: the port does not leave that to it.
  test.each([
    ["empty", ""],
    ["missing", null],
  ])("does not start pharn-ci when the coverage report is %s, and says so", async (_name, lcov) => {
    const fake = fakePharnCi();
    onTestFinished(fake.cleanup);
    const { repo, base } = changedRepo({ "README.md": "r\n" }, lcov ?? "");
    if (lcov === null) rmSync(join(repo.dir, "lcov.info"));
    const { result } = await check(repo, base, fake.argv);
    expect(result).toEqual({
      spawnError: 'the coverage report "lcov.info" is missing or empty',
      timedOut: false,
      report: null,
      coverageMissing: true,
      noChange: false,
    });
    expect(fake.calls()).toEqual([]);
  });

  test("a directory where the coverage report should be is no report", async () => {
    const fake = fakePharnCi();
    onTestFinished(fake.cleanup);
    const { repo, base } = changedRepo({ "README.md": "r\n" }, COVERED);
    rmSync(join(repo.dir, "lcov.info"));
    mkdirSync(join(repo.dir, "lcov.info"));
    expect((await check(repo, base, fake.argv)).result).toMatchObject({ coverageMissing: true });
  });

  test("kills a check past its time limit and says so", async () => {
    const fake = fakePharnCi({ hang: true });
    onTestFinished(fake.cleanup);
    const { repo, base } = changedRepo({ "README.md": "r\n" }, COVERED);
    const reportPath = join(scratchDir(), "report.json");
    const started = Date.now();
    const result = await createCheckPort(repo.env, fake.argv).run({
      base,
      coverage: "lcov.info",
      cwd: repo.dir,
      output: () => {},
      onStart: () => {},
      reportPath,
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
      cwd: repo.dir,
      output: () => {},
      onStart: () => {},
      reportPath,
      timeoutMs: 60_000,
    });
    expect(result).toEqual({
      spawnError: expect.stringContaining("ENOENT"),
      timedOut: false,
      report: null,
      coverageMissing: false,
      noChange: false,
    });
    expect(existsSync(reportPath)).toBe(false);
  });

  test("a coverage report that is a symbolic link is missing, and pharn-ci does not start", async () => {
    const fake = fakePharnCi();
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
    const fake = fakePharnCi();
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
      output: () => {},
      onStart: () => {},
      reportPath: join(scratchDir(), "report.json"),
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
    const fake = fakePharnCi();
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
      output: () => {},
      onStart: () => {},
      reportPath: join(scratchDir(), "report.json"),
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
