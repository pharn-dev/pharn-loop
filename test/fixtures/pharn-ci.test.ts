// The check port with the real pinned pharn-ci, in a fixture repository: the version it answers, and the three exit
// codes the driver decides from. Driver tests use a fake pharn-ci (test/support/fake-pharn-ci.mjs); this file proves the
// fake answers as the real one does.
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { createCheckPort, installedVersion, PHARN_CI_VERSION, pharnCiArgv } from "../../src/gate/pharn-ci.js";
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

async function check(repo: FixtureRepo, base: string, argv = pharnCiArgv()) {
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
    expect(result).toEqual({ exitCode: 0, timedOut: false, report: reportPath });
    const report = JSON.parse(readFileSync(reportPath, "utf8")) as { tool: { name: string; version: string } };
    expect(report.tool).toEqual({ name: "pharn-ci", version: PHARN_CI_VERSION });
    expect(statSync(reportPath).mode & 0o777).toBe(0o600);
    expect(output).not.toContain('"schemaVersion"');
  });

  test("exits 1 on a change below the threshold the base commit's .pharn/ci.yml sets", async () => {
    const { repo, base } = changedRepo({ ".pharn/ci.yml": "coverage:\n  threshold: 80\n" }, UNCOVERED);
    expect((await check(repo, base)).result).toMatchObject({ exitCode: 1, timedOut: false });
  });

  test("exits 2 when it cannot diff against the base", async () => {
    const { repo } = changedRepo({ "README.md": "r\n" }, COVERED);
    expect((await check(repo, "0".repeat(40))).result).toMatchObject({ exitCode: 2, timedOut: false });
  });

  // Recorded in docs/LIMITS.md: without a threshold, coverage does not decide the check.
  test("warns and exits 0 when the coverage report is empty or missing and no threshold is set", async () => {
    const { repo, base } = changedRepo({ "README.md": "r\n" }, "");
    const empty = await check(repo, base);
    expect(empty.result).toMatchObject({ exitCode: 0 });
    expect(readFileSync(empty.reportPath, "utf8")).toContain('"verdict": "warn"');
    rmSync(join(repo.dir, "lcov.info"));
    expect((await check(repo, base)).result).toMatchObject({ exitCode: 0 });
  });
});

describe("the check port", () => {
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
  });

  test("a program that cannot be spawned is a spawn error, with no report", async () => {
    const { repo, base } = changedRepo({ "README.md": "r\n" }, COVERED);
    const result = await createCheckPort(repo.env, ["/no/such/program"]).run({
      base,
      coverage: "lcov.info",
      cwd: join(repo.dir, "missing"),
      output: () => {},
      onStart: () => {},
      reportPath: join(scratchDir(), "report.json"),
      timeoutMs: 60_000,
    });
    expect(result).toMatchObject({ spawnError: expect.stringContaining("ENOENT"), timedOut: false, report: null });
  });

  test("a program that does not answer --version has no version", () => {
    expect(installedVersion(["/bin/sh", "-c", "exit 3"], process.env)).toBeNull();
  });
});
