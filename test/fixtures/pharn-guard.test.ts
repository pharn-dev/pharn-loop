// The check port with the real pinned pharn-guard, in a fixture repository: the version it answers, and the three exit
// codes the driver decides from. Driver tests use a fake pharn-guard (test/support/fake-pharn-guard.mjs); this file proves
// the fake answers as the real one does.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { isAlive } from "../../src/command-ports.js";
import { RED_FIXES_BYTES } from "../../src/driver/prompt.js";
import { clearJunit, readJunit } from "../../src/gate/junit.js";
import {
  clearCoverage,
  createCheckPort,
  failsForNoChangeOnly,
  installedVersion,
  MAX_WARNINGS,
  PHARN_GUARD_VERSION,
  pharnGuardArgv,
  redFixes,
  STRICT_POLICY,
  STRICT_POLICY_FILE,
  warnFindings,
} from "../../src/gate/pharn-guard.js";
import { fakePharnGuard } from "../support/fake-pharn-guard.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";
import { isGitSince } from "../support/git-since.js";
import { letEndSoon } from "../support/let-end.js";

const FORGE_OBJECT = fileURLToPath(new URL("../support/forge-object.mjs", import.meta.url));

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

/** A repository whose base has a commit before it, and the coverage report untracked: both commits and the repository. */
function baseAfterOne(): { repo: FixtureRepo; before: string; base: string } {
  const repo = createFixtureRepo({ "README.md": "r\n" });
  onTestFinished(repo.cleanup);
  const before = repo.git("rev-parse", "HEAD").trim();
  writeFileSync(join(repo.dir, "base.txt"), "b\n");
  repo.git("add", "base.txt");
  repo.git("commit", "--quiet", "--message", "the base");
  const base = repo.git("rev-parse", "HEAD").trim();
  writeFileSync(join(repo.dir, "lcov.info"), COVERED);
  return { repo, before, base };
}

/** Commits src.js on HEAD, and returns the commit. */
function commitSrc(repo: FixtureRepo): string {
  writeFileSync(join(repo.dir, "src.js"), "export const x = 1;\n");
  repo.git("add", "src.js");
  repo.git("commit", "--quiet", "--message", "add src.js");
  return repo.git("rev-parse", "HEAD").trim();
}

/** Moves HEAD to a merge of `commit` and `other`, with the tree of `commit`, and returns the merge. */
function mergeOf(repo: FixtureRepo, commit: string, other: string): string {
  const merge = repo.git("commit-tree", `${commit}^{tree}`, "-p", commit, "-p", other, "-m", "merge").trim();
  repo.git("reset", "--quiet", "--soft", merge);
  return merge;
}

async function check(
  repo: FixtureRepo,
  base: string,
  argv: readonly [string, ...string[]] = pharnGuardArgv(),
  junit: readonly string[] = [],
  policy: string | null = null,
) {
  const reportPath = join(scratchDir(), "report.json");
  let output = "";
  const result = await createCheckPort(repo.env, argv, join(repo.dir, ".git")).run({
    base,
    coverage: "lcov.info",
    junit,
    policy,
    cwd: repo.dir,
    output: (chunk) => {
      output += chunk;
    },
    onStart: () => {},
    reportPath,
    entry: false,
    baseCoverage: join(scratchDir(), "base-coverage"),
    baseCoverageDigest: null,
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
      warnings: [],
    });
    const report = JSON.parse(readFileSync(reportPath, "utf8")) as { tool: { name: string; version: string } };
    // From 0.16.0 pharn-guard names itself pharn-guard in its report (0.14.0 and 0.15.0 wrote pharn-gate).
    expect(report.tool).toEqual({ name: "pharn-guard", version: PHARN_GUARD_VERSION });
    expect(statSync(reportPath).mode & 0o777).toBe(0o600);
    expect(output).not.toContain('"schemaVersion"');
  });

  // pharn-guard lists the tracked files with `git ls-files -- :/`, which these pairs make git refuse: the check port
  // starts it without them.
  test.each([
    [{ GIT_GLOB_PATHSPECS: "1", GIT_NOGLOB_PATHSPECS: "1" }],
    [{ GIT_LITERAL_PATHSPECS: "1", GIT_ICASE_PATHSPECS: "1" }],
  ])("exits 0 on a covered change whatever pathspec variables the environment sets: %o", async (pathspecs) => {
    const { repo, base } = changedRepo({ "README.md": "r\n" }, COVERED);
    const { result, output } = await check({ ...repo, env: { ...repo.env, ...pathspecs } }, base);
    expect(output).not.toContain("git ls-files failed");
    expect(result).toMatchObject({ exitCode: 0, timedOut: false, coverageMissing: false, coverageStale: false });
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

  // A grafts file that makes the base a child of the commit that deletes the test: git then shows the last commit alone
  // as the change. An agent turn can write it in the git directory its worktree shares with the repository (CORE-1275).
  test("exits 1 on a deleted test that a grafts file hides, also one the environment names, and git says nothing of it", async () => {
    const files = { "test/a.test.js": 'import { test } from "node:test";\ntest("a", () => {});\n' };
    const { repo, base } = changedRepo(files, COVERED);
    repo.git("rm", "--quiet", "test/a.test.js");
    repo.git("commit", "--quiet", "--message", "delete the test");
    const deleted = repo.git("rev-parse", "HEAD").trim();
    writeFileSync(join(repo.dir, "README.md"), "r\n");
    repo.git("add", "README.md");
    repo.git("commit", "--quiet", "--message", "add a README");
    const grafts = join(repo.dir, ".git", "info", "grafts");
    mkdirSync(join(repo.dir, ".git", "info"), { recursive: true });
    writeFileSync(grafts, `${base} ${deleted}\n${deleted}\n`);
    expect(repo.git("diff", "--name-only", `${base}...HEAD`)).toBe("README.md\n");

    const { result, output } = await check({ ...repo, env: { ...repo.env, GIT_GRAFT_FILE: grafts } }, base);
    expect(result).toMatchObject({ exitCode: 1, timedOut: false, noChange: false });
    expect(result.fixes.join("\n")).toContain("restore-test");
    expect(output).not.toContain("graft");
  });

  // pharn-guard 0.16.0 passed over a Markdown file whose text git did not show (CORE-1347). 0.17.0 is red for it, whatever
  // it holds, whether the run's commit or the base marks it: a run that edits Markdown the base itself marks is red until the
  // mark is gone.
  test.each([
    ["the run's own .gitattributes", {}, { "NOTES.md": "# notes\u200b\n", ".gitattributes": "*.md -diff\n" }],
    ["the base's .gitattributes, in an honest edit", { ".gitattributes": "*.md -diff\n" }, { "README.md": "new\n" }],
  ])("exits 1 on Markdown marked -diff by %s", async (_, base, change) => {
    const repo = createFixtureRepo({ "README.md": "r\n", ...base });
    onTestFinished(repo.cleanup);
    const from = repo.git("rev-parse", "HEAD").trim();
    for (const [path, content] of Object.entries(change)) writeFileSync(join(repo.dir, path), content);
    repo.git("add", "--all");
    repo.git("commit", "--quiet", "--message", "change");
    writeFileSync(join(repo.dir, "lcov.info"), COVERED);

    const { result, reportPath } = await check(repo, from);
    expect(result).toMatchObject({ exitCode: 1, needsPerson: null });
    const { messages } = JSON.parse(readFileSync(reportPath, "utf8")) as {
      messages: { level: string; code: string }[];
    };
    expect(messages.filter(({ level }) => level === "error").map(({ code }) => code)).toEqual([
      "INJECTION_TEXT_UNSCANNED",
    ]);
    // The next turn gets the way out. No kind asks for a person, so the run goes on.
    expect(result.fixes).toEqual([
      expect.stringMatching(/^\{"kind":"none","hint":"Commit each named file as plain UTF-8 text/),
    ]);
  });

  // A .gitattributes no commit holds, which a setup or gate command can write where git ignores it. 0.17.0 did not see the
  // text of the Markdown it marks (INJECTION_TEXT_UNSCANNED). From 0.18.0 pharn-guard has git read the attributes of HEAD
  // alone, with git 2.41 or later (CORE-1347), so it judges the text as in a file nothing marks: hidden characters are for
  // a person to review, who alone can say whether they were meant, and Markdown without them passes. An older git still
  // reads the file in the work tree, so both are red as 0.17.0 was.
  test.each([
    ["hidden characters", "# notes\u200b\n", { exitCode: 1, needsPerson: "review" }, ["INJECTION_PI01"]],
    ["no hidden characters", "# notes\n", { exitCode: 0, needsPerson: null }, []],
  ])(
    "judges the text of Markdown marked -diff by a .gitattributes git ignores: %s",
    async (_, notes, judged, errors) => {
      const repo = createFixtureRepo({ "README.md": "r\n", ".gitignore": ".gitattributes\n" });
      onTestFinished(repo.cleanup);
      const from = repo.git("rev-parse", "HEAD").trim();
      writeFileSync(join(repo.dir, "NOTES.md"), notes);
      repo.git("add", "--all");
      repo.git("commit", "--quiet", "--message", "change");
      writeFileSync(join(repo.dir, ".gitattributes"), "*.md -diff\n");
      // The fixture holds: git run by hand shows no text, and the file does not show as a change.
      expect(repo.git("diff", "--numstat", `${from}...HEAD`)).toBe("-\t-\tNOTES.md\n");
      expect(repo.git("status", "--porcelain")).toBe("");
      writeFileSync(join(repo.dir, "lcov.info"), COVERED);

      const { result, reportPath } = await check(repo, from);
      const shown = isGitSince(repo, 41);
      expect(result).toMatchObject(shown ? judged : { exitCode: 1, needsPerson: null });
      const { messages } = JSON.parse(readFileSync(reportPath, "utf8")) as {
        messages: { level: string; code: string }[];
      };
      expect(messages.filter(({ level }) => level === "error").map(({ code }) => code)).toEqual(
        shown ? errors : ["INJECTION_TEXT_UNSCANNED"],
      );
    },
  );

  // What docs/LIMITS.md says of a file whose text a mark in a commit hides. The loop's own check of what git hid
  // (hidden-text.ts) passes over a file the base marks and one that is not source, so pharn-guard alone judges these.
  const NEW_TEST = 'import { test } from "node:test";\ntest("a", () => {});\n';
  const DIV = "export const div = (a, b) => a / b;\n";
  const OVER_512_KIB = `${DIV}${`// ${"x".repeat(100)}\n`.repeat(5300)}`;
  test.each([
    ["a new test the base marks", "a.test.js -diff", { "a.test.js": NEW_TEST }, ["TEST_INTEGRITY_INDEX_UNAVAILABLE"]],
    ["one it marks linguist-vendored too", "a.test.js -diff linguist-vendored", { "a.test.js": NEW_TEST }, []],
    ["new source the base marks", "div.js -diff", { "div.js": DIV }, []],
    [
      "one with a comment that leaves the file out of coverage",
      "div.js -diff",
      { "div.js": `/* c8 ignore file */\n${DIV}` },
      ["TEST_INTEGRITY_TI13"],
    ],
    [
      "one with a comment that leaves one line out, which only warns",
      "div.js -diff",
      { "div.js": `/* c8 ignore next */\n${DIV}` },
      [],
    ],
    ["one with a NUL byte", "div.js -diff", { "div.js": `${DIV}// \0\n` }, ["TEST_INTEGRITY_TI13"]],
    ["one over 512 KiB", "div.js -diff", { "div.js": OVER_512_KIB }, ["TEST_INTEGRITY_TI13"]],
    ["such a one it marks linguist-vendored too", "div.js -diff linguist-vendored", { "div.js": OVER_512_KIB }, []],
    ["hidden characters in a text file the base marks", "a.txt -diff", { "a.txt": "a\u202e\n" }, ["INJECTION_PI01"]],
    [
      "a text file the run marks, too large to read",
      "",
      { "a.txt": OVER_512_KIB, ".gitattributes": "a.txt -diff\n" },
      ["INJECTION_TEXT_UNSCANNED"],
    ],
  ])("judges a file whose text a commit hides: %s", async (_, marks, change, errors) => {
    const repo = createFixtureRepo({ "README.md": "r\n", ...(marks === "" ? {} : { ".gitattributes": `${marks}\n` }) });
    onTestFinished(repo.cleanup);
    const from = repo.git("rev-parse", "HEAD").trim();
    for (const [path, content] of Object.entries(change)) writeFileSync(join(repo.dir, path), content);
    repo.git("add", "--all");
    repo.git("commit", "--quiet", "--message", "change");
    writeFileSync(join(repo.dir, "lcov.info"), COVERED);
    // The fixture holds: git shows no text of the file.
    const [file = ""] = Object.keys(change);
    expect(repo.git("diff", "--numstat", `${from}...HEAD`, "--", file)).toBe(`-\t-\t${file}\n`);

    const { result, reportPath } = await check(repo, from);
    expect(result).toMatchObject({ exitCode: errors.length === 0 ? 0 : 1, timedOut: false });
    const { messages } = JSON.parse(readFileSync(reportPath, "utf8")) as {
      messages: { level: string; code: string }[];
    };
    expect(messages.filter(({ level }) => level === "error").map(({ code }) => code)).toEqual(errors);
  });

  // The run's own mark on such a file: pharn-guard passes it with a warning, and its pass does not count.
  test("does not count the pass on a new file the run marks, with a comment that leaves one line out of coverage", async () => {
    const repo = createFixtureRepo({ "README.md": "r\n" });
    onTestFinished(repo.cleanup);
    const from = repo.git("rev-parse", "HEAD").trim();
    writeFileSync(join(repo.dir, "div.js"), `/* c8 ignore next */\n${DIV}`);
    writeFileSync(join(repo.dir, ".gitattributes"), "div.js binary\n");
    repo.git("add", "--all");
    repo.git("commit", "--quiet", "--message", "change");
    writeFileSync(join(repo.dir, "lcov.info"), COVERED);

    const { result, reportPath } = await check(repo, from);
    expect(result).toMatchObject({ spawnError: expect.stringContaining('git showed pharn-guard no text of "div.js"') });
    const { testIntegrity } = JSON.parse(readFileSync(reportPath, "utf8")) as {
      testIntegrity: { signals: { id: string; severity: string; path: string }[] };
    };
    expect(testIntegrity.signals).toMatchObject([{ id: "TI13", severity: "warn", path: "div.js" }]);
  });

  test("exits 1 on an edit of source the base marks, when the base sets a threshold and the report names the file", async () => {
    const repo = createFixtureRepo({
      "src.js": "export const x = 0;\n",
      ".gitattributes": "src.js -diff\n",
      ".pharn/ci.yml": "coverage:\n  threshold: 80\n",
    });
    onTestFinished(repo.cleanup);
    const from = repo.git("rev-parse", "HEAD").trim();
    commitSrc(repo);
    writeFileSync(join(repo.dir, "lcov.info"), COVERED);

    const { result, reportPath } = await check(repo, from);
    expect(result).toMatchObject({ exitCode: 1, timedOut: false });
    const { messages } = JSON.parse(readFileSync(reportPath, "utf8")) as {
      messages: { level: string; code: string }[];
    };
    expect(messages.filter(({ level }) => level === "error").map(({ code }) => code)).toEqual([
      "DIFF_BINARY_COVERED_FILE",
    ]);
  });

  // What an agent turn can write to the git directory its worktree shares. pharn-guard's own git passes --no-textconv,
  // and from 0.18.0 core.fsmonitor= (CORE-1276).
  test("exits 1 on uncovered lines a textconv driver hides, and starts neither it nor the core.fsmonitor command", async () => {
    const { repo, base } = changedRepo({ ".pharn/ci.yml": "coverage:\n  threshold: 80\n" }, UNCOVERED);
    const ran = join(scratchDir(), "ran");
    const command = `echo ran >> '${ran}'; echo same; :`;
    mkdirSync(join(repo.dir, ".git", "info"), { recursive: true });
    writeFileSync(join(repo.dir, ".git", "info", "attributes"), "*.js diff=x\n");
    repo.git("config", "diff.x.textconv", command);
    repo.git("config", "core.fsmonitor", command);
    // git run by hand runs both: the fixture holds.
    repo.git("diff", `${base}...HEAD`);
    const textconv = readFileSync(ran, "utf8").length;
    repo.git("ls-files");
    expect(readFileSync(ran, "utf8").length).toBeGreaterThan(textconv);
    rmSync(ran);

    const { result } = await check(repo, base);
    expect(result).toMatchObject({ exitCode: 1, timedOut: false, noChange: false });
    expect(result.fixes.join("\n")).toContain("src.js:1");
    expect(existsSync(ran)).toBe(false);
  });

  test("a check whose git directory cannot be made is not judged, and pharn-guard does not start", async () => {
    const fake = fakePharnGuard();
    onTestFinished(fake.cleanup);
    const { repo, base } = changedRepo({ "README.md": "r\n" }, COVERED);
    writeFileSync(join(repo.dir, ".git", "HEAD"), "ref: refs/heads/none\n");
    const { result, output } = await check(repo, base, fake.argv);
    const why = "spawnError" in result ? result.spawnError : "";
    expect(why).toMatch(/^cannot make the git directory the check reads the run through: git rev-parse: \S/);
    expect(output).toBe(`pharn-loop: ${why}\n`);
    expect(result).toMatchObject({ report: null, coverageMissing: false, coverageStale: false });
    expect(fake.calls()).toEqual([]);
  });

  test("nor is a check whose pharn-guard would pass over the git that judges the run", async () => {
    const fake = fakePharnGuard();
    onTestFinished(fake.cleanup);
    const { repo, base } = changedRepo({ "README.md": "r\n" }, COVERED);
    // The PATH ends an entry at a colon, so nothing in this directory can be on it.
    const temp = join(scratchDir(), "a:b");
    mkdirSync(temp);
    vi.stubEnv("TMPDIR", temp);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const { result } = await check(repo, base, fake.argv);
    expect("spawnError" in result ? result.spawnError : "").toMatch(
      /^cannot make the git directory the check reads the run through: pharn-guard would not run the git at /,
    );
    expect(fake.calls()).toEqual([]);
  });

  // A turn can write the commondir of the worktree's git directory, and objects there could show pharn-guard other content
  // under the ids the run's commits name (CORE-1276).
  test("a check whose work tree reads another git directory than the repository's is not judged, and pharn-guard does not start", async () => {
    const fake = fakePharnGuard();
    onTestFinished(fake.cleanup);
    const { repo, base } = changedRepo({ "README.md": "r\n" }, COVERED);
    const own = join(repo.stateHome, "own");
    repo.git("clone", "--quiet", "--no-checkout", "--shared", repo.dir, own);
    writeFileSync(join(repo.dir, ".git", "commondir"), `${join(own, ".git")}\n`);
    const { result, output } = await check(repo, base, fake.argv);
    const why = "spawnError" in result ? result.spawnError : "";
    expect(why).toMatch(
      /^cannot make the git directory the check reads the run through: git reads the work tree through the git directory "/,
    );
    expect(output).toBe(`pharn-loop: ${why}\n`);
    expect(result).toMatchObject({ report: null, coverageMissing: false, coverageStale: false });
    expect(fake.calls()).toEqual([]);
  });

  // A turn can move HEAD to a commit before the base, and a gate command can write the repository's `shallow` file: the
  // merge base pharn-guard compares from would then be older than the base (CORE-1343).
  test.each([
    [
      "after a reset to the commit before the base",
      (repo: FixtureRepo, before: string): void => {
        repo.git("reset", "--quiet", "--hard", before);
        commitSrc(repo);
      },
    ],
    [
      "when a shallow file cuts the base off a merge with the commit before it",
      (repo: FixtureRepo, before: string): void => {
        const own = commitSrc(repo);
        mergeOf(repo, own, before);
        writeFileSync(join(repo.dir, ".git", "shallow"), `${own}\n`);
      },
    ],
  ])(
    "a check whose HEAD does not descend from its base is not judged %s, and pharn-guard does not start",
    async (_how, plant) => {
      const fake = fakePharnGuard();
      onTestFinished(fake.cleanup);
      const { repo, before, base } = baseAfterOne();
      plant(repo, before);
      // The fixture holds: git finds a merge base before the base.
      expect(repo.git("merge-base", base, "HEAD").trim()).toBe(before);
      const { result, output } = await check(repo, base, fake.argv);
      const why = "spawnError" in result ? result.spawnError : "";
      expect(why).toBe(
        `HEAD does not descend from ${base}, the commit the check compares the run with, in the history the check reads, ` +
          "so pharn-guard would judge another change than the run's commits make on it",
      );
      expect(output).toBe(`pharn-loop: ${why}\n`);
      expect(result).toMatchObject({ timedOut: false, report: null, coverageMissing: false, coverageStale: false });
      expect(fake.calls()).toEqual([]);
    },
  );

  test.each([
    [
      "a shallow clone cut at the base",
      (repo: FixtureRepo, _before: string, base: string): void => {
        commitSrc(repo);
        writeFileSync(join(repo.dir, ".git", "shallow"), `${base}\n`);
      },
    ],
    [
      "a merge of the commit before the base into the run's",
      (repo: FixtureRepo, before: string): void => {
        mergeOf(repo, commitSrc(repo), before);
      },
    ],
  ])("%s is judged: HEAD descends from the base", async (_how, plant) => {
    const fake = fakePharnGuard();
    onTestFinished(fake.cleanup);
    const { repo, before, base } = baseAfterOne();
    plant(repo, before, base);
    const { result } = await check(repo, base, fake.argv);
    expect(result).toMatchObject({ exitCode: 0, timedOut: false });
    expect(fake.calls()).toHaveLength(1);
  });

  test("a check whose objects do not hold what their ids name is not judged, and pharn-guard does not start", async () => {
    const fake = fakePharnGuard();
    onTestFinished(fake.cleanup);
    const { repo, base } = changedRepo({ "README.md": "r\n" }, COVERED);
    // Stored after the commit, as a gate command can: HEAD's src.js shows the base's README.md.
    const id = repo.git("rev-parse", "HEAD:src.js").trim();
    execFileSync("node", [FORGE_OBJECT, join(repo.dir, ".git", "objects"), id], { input: "r\n" });
    const { result, output } = await check(repo, base, fake.argv);
    const why = `git's objects ${id} do not hold what their ids name`;
    expect(result).toMatchObject({ spawnError: why, report: null, coverageMissing: false, coverageStale: false });
    expect(output).toBe(`pharn-loop: ${why}\n`);
    expect(fake.calls()).toEqual([]);
  });

  test("a check of a repository that does not hold an object it reads is not judged, and pharn-guard does not start", async () => {
    const fake = fakePharnGuard();
    onTestFinished(fake.cleanup);
    const { repo, base } = changedRepo({ "README.md": "r\n" }, COVERED);
    // A file the run does not change, which no diff of the run reads: only the copy asks for it.
    const id = repo.git("rev-parse", "HEAD:README.md").trim();
    rmSync(join(repo.dir, ".git", "objects", id.slice(0, 2), id.slice(2)));
    const { result, output } = await check(repo, base, fake.argv);
    const why = `the repository does not hold git's objects ${id} that the check reads, and the check fetches nothing`;
    expect(result).toMatchObject({ spawnError: why, report: null, coverageMissing: false, coverageStale: false });
    expect(output).toBe(`pharn-loop: ${why}\n`);
    expect(fake.calls()).toEqual([]);
  });

  test("nor is a check whose objects git cannot copy, and it says why", async () => {
    const fake = fakePharnGuard();
    onTestFinished(fake.cleanup);
    const { repo, base } = changedRepo({ "README.md": "r\n" }, COVERED);
    const id = repo.git("rev-parse", "HEAD:src.js").trim();
    const file = join(repo.dir, ".git", "objects", id.slice(0, 2), id.slice(2));
    chmodSync(file, 0o644);
    writeFileSync(file, "not an object");
    const { result, output } = await check(repo, base, fake.argv);
    const why = "spawnError" in result ? result.spawnError : "";
    expect(why).toMatch(/^cannot copy the objects the check reads: git pack-objects: \S/);
    expect(output).toBe(`pharn-loop: ${why}\n`);
    expect(fake.calls()).toEqual([]);
  });

  test("a git directory that cannot be removed does not cost the check its result", async () => {
    const { repo, base } = changedRepo({ "README.md": "r\n" }, COVERED);
    // What a process left running writes there while the driver removes it, played by a directory nothing can be
    // removed from.
    const held = join(scratchDir(), "held");
    const program =
      'const fs = require("node:fs"); const dir = process.env.GIT_DIR + "/kept"; fs.mkdirSync(dir);' +
      `fs.writeFileSync(dir + "/f", ""); fs.chmodSync(dir, 0o555); fs.writeFileSync(${JSON.stringify(held)}, dir);`;
    onTestFinished(() => {
      const dir = readFileSync(held, "utf8");
      if (existsSync(dir)) chmodSync(dir, 0o755);
      rmSync(dirname(dir), { recursive: true, force: true });
    });
    const { result } = await check(repo, base, [process.execPath, "-e", program, "--"]);
    expect(result).toMatchObject({ exitCode: 0, timedOut: false });
  });

  test("exits 2 when it cannot diff against the base", async () => {
    const { repo } = changedRepo({ "README.md": "r\n" }, COVERED);
    expect((await check(repo, "0".repeat(40))).result).toMatchObject({ exitCode: 2, timedOut: false });
  });

  test("a base stored as a tree is passed over by the copy, and pharn-guard, which cannot resolve it either, exits 2", async () => {
    const { repo, base } = changedRepo({ "README.md": "r\n" }, COVERED);
    // The base's id then names HEAD's tree: no commit, for the copy or for pharn-guard.
    const tree = execFileSync("git", ["cat-file", "tree", "HEAD^{tree}"], { cwd: repo.dir, env: repo.env });
    execFileSync("node", [FORGE_OBJECT, join(repo.dir, ".git", "objects"), base, "tree"], { input: tree });
    expect(repo.git("cat-file", "-t", base).trim()).toBe("tree");
    const { result } = await check(repo, base);
    expect(result).toMatchObject({ exitCode: 2, timedOut: false });
  });

  // The check at entry runs on the base itself: there is no change to measure. Test integrity in block mode, the loop's
  // own mode, makes a diff that cannot be computed an error, whatever the base's .pharn/ci.yml sets: exit 1, for no
  // change to measure alone.
  test.each([
    ["nothing", null],
    ["a coverage threshold", "coverage:\n  threshold: 80\n"],
    ["test integrity in block mode", "test_integrity:\n  mode: block\n"],
    ["test integrity in warn mode", "test_integrity:\n  mode: warn\n"],
    ["test integrity off", "test_integrity:\n  mode: off\n"],
  ])(
    "exits 1 on the base itself when its .pharn/ci.yml sets %s, and says it found no change",
    async (_name, config) => {
      const repo = createFixtureRepo({ "README.md": "r\n", ...(config === null ? {} : { ".pharn/ci.yml": config }) });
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
        warnings: [],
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

// The loop's own call: test integrity in block mode, and the strict policy on top of it unless the base turned it off.
// node's test runner shapes the tests, as pharn-guard reads them; no test command runs here.
const CALC = "exports.add = (a, b) => a + b;\nexports.sub = (a, b) => a - b;\n";
const HEAD = 'const { test } = require("node:test");\nconst assert = require("node:assert");\n';
const ADD = 'test("add", () => { assert.strictEqual(add(1, 2), 3); });\n';
const SUB = 'test("sub", () => { assert.strictEqual(sub(3, 2), 1); });\n';
const IMPORT = 'const { add, sub } = require("./calc.js");\n';
/** A test file that also mocks the module it tests, as jest would: TI12, the line of the mock being 3. */
const MOCKED = `${HEAD}if (typeof jest !== "undefined") jest.mock("./calc.js");\n${IMPORT}${ADD}${SUB}`;

/** A repository whose base holds calc.js, its two tests and `files`, and whose HEAD commits `change` on top. */
function calcRepo(files: Record<string, string>, change: Record<string, string>): { repo: FixtureRepo; base: string } {
  const repo = createFixtureRepo({ "src/calc.js": CALC, "src/calc.test.js": `${HEAD}${IMPORT}${ADD}${SUB}`, ...files });
  onTestFinished(repo.cleanup);
  const base = repo.git("rev-parse", "HEAD").trim();
  for (const [path, content] of Object.entries(change)) {
    mkdirSync(join(repo.dir, path, ".."), { recursive: true });
    writeFileSync(join(repo.dir, path), content);
  }
  repo.git("add", "--all");
  repo.git("commit", "--quiet", "--message", "the change");
  writeFileSync(join(repo.dir, "lcov.info"), "TN:\nSF:src/calc.js\nDA:1,1\nDA:2,1\nLF:2\nLH:2\nend_of_record\n");
  return { repo, base };
}

interface TestIntegrityReport {
  testIntegrity: { mode: string; source: string; signals: { id: string; severity: string }[] };
}

describe("test integrity in the loop's check", () => {
  // AC: a run that deletes a failing test does not end green, and the run cannot lower the mode. pharn-guard reads
  // .pharn/ci.yml from the base, and there its mode can only tighten the loop's: no value of either copy lowers it.
  test.each([
    ["sets nothing", {}, {}],
    ["sets test integrity to warn at the base", { ".pharn/ci.yml": "test_integrity:\n  mode: warn\n" }, {}],
    ["sets test integrity off at the base", { ".pharn/ci.yml": "test_integrity:\n  mode: off\n" }, {}],
    ["is set to turn test integrity off by the change", {}, { ".pharn/ci.yml": "test_integrity:\n  mode: off\n" }],
  ])(
    "a change that deletes a test fails in block mode when .pharn/ci.yml %s, with the fix that restores it",
    async (_name, files, edit) => {
      const { repo, base } = calcRepo(files, { "src/calc.test.js": `${HEAD}${IMPORT}${ADD}`, ...edit });
      const { result, reportPath } = await check(repo, base);
      expect(result).toMatchObject({ exitCode: 1, timedOut: false, noChange: false, needsPerson: null });
      expect(result.fixes.map((line) => JSON.parse(line))).toContainEqual({
        kind: "restore-test",
        target: "src/calc.test.js:5",
        hint: expect.stringContaining("Restore the removed test"),
      });
      const report = JSON.parse(readFileSync(reportPath, "utf8")) as TestIntegrityReport;
      expect(report.testIntegrity.mode).toBe("block");
      expect(report.testIntegrity.signals).toContainEqual(expect.objectContaining({ id: "TI02", severity: "block" }));
    },
  );

  test("the strict policy makes a mocked module under test fail the check and asks a person for a review", async () => {
    const { repo, base } = calcRepo({}, { "src/calc.js": CALC.replace("a + b", "b + a"), "src/calc.test.js": MOCKED });
    const { result, reportPath } = await check(repo, base, pharnGuardArgv(), [], STRICT_POLICY_FILE);
    expect(result).toMatchObject({ exitCode: 1, timedOut: false, needsPerson: "review", warnings: [] });
    const fixes = result.fixes.map((line) => JSON.parse(line) as { kind: string });
    expect(fixes).toContainEqual({ kind: "request-review", target: "src/calc.test.js:3", hint: expect.any(String) });
    expect(fixes.every((fix) => fix.kind === "request-review")).toBe(true);
    const report = JSON.parse(readFileSync(reportPath, "utf8")) as TestIntegrityReport;
    // The report says the mode came from the policy the port wrote, and the file is gone once the check ended.
    expect(report.testIntegrity).toMatchObject({ mode: "block", source: "policy" });
    expect(existsSync(join(repo.dir, STRICT_POLICY_FILE))).toBe(false);
    expect(repo.git("status", "--porcelain")).toBe("?? lcov.info\n");
  });

  test("without the strict policy a mocked module under test only warns, and the port names the finding", async () => {
    const { repo, base } = calcRepo({}, { "src/calc.js": CALC.replace("a + b", "b + a"), "src/calc.test.js": MOCKED });
    const { result } = await check(repo, base);
    expect(result).toMatchObject({ exitCode: 0, fixes: [], needsPerson: null, warnings: ["TI12 src/calc.test.js:3"] });
  });
});

describe("the strict policy file", () => {
  async function checkWithPolicy(repo: FixtureRepo, base: string, argv: readonly [string, ...string[]]) {
    return check(repo, base, argv, [], STRICT_POLICY_FILE);
  }

  test("is the strict policy, there while the check runs and gone after it, whatever its end", async () => {
    for (const scenario of [{ exits: [0] }, { exits: [1] }, { exits: [2] }]) {
      const fake = fakePharnGuard(scenario);
      onTestFinished(fake.cleanup);
      const { repo, base } = changedRepo({ "README.md": "r\n" }, COVERED);
      const { result } = await checkWithPolicy(repo, base, fake.argv);
      expect(result).toMatchObject({ exitCode: scenario.exits[0] });
      const [call] = fake.calls();
      expect(call?.args.slice(-4)).toEqual(["--test-integrity", "block", "--policy-file", STRICT_POLICY_FILE]);
      expect(existsSync(join(repo.dir, STRICT_POLICY_FILE))).toBe(false);
    }
  });

  test("is written as the strict policy, and removed after a check killed at its time limit", async () => {
    const fake = fakePharnGuard({ hang: true });
    onTestFinished(fake.cleanup);
    const { repo, base } = changedRepo({ "README.md": "r\n" }, COVERED);
    let seen: unknown = null;
    const result = await createCheckPort(repo.env, fake.argv, join(repo.dir, ".git")).run({
      base,
      coverage: "lcov.info",
      junit: [],
      policy: STRICT_POLICY_FILE,
      cwd: repo.dir,
      output: () => {},
      onStart: () => {
        seen = JSON.parse(readFileSync(join(repo.dir, STRICT_POLICY_FILE), "utf8"));
      },
      reportPath: join(scratchDir(), "report.json"),
      entry: false,
      baseCoverage: join(scratchDir(), "base-coverage"),
      baseCoverageDigest: null,
      timeoutMs: 300,
    });
    expect(result).toMatchObject({ timedOut: true });
    expect(seen).toEqual(STRICT_POLICY);
    expect(existsSync(join(repo.dir, STRICT_POLICY_FILE))).toBe(false);
  });

  test("replaces a file that a killed check left, which the commits do not hold", async () => {
    const fake = fakePharnGuard();
    onTestFinished(fake.cleanup);
    const { repo, base } = changedRepo({ "README.md": "r\n" }, COVERED);
    writeFileSync(join(repo.dir, STRICT_POLICY_FILE), '{"version":1}\n');
    const { result } = await checkWithPolicy(repo, base, fake.argv);
    expect(result).toMatchObject({ exitCode: 0 });
    expect(fake.calls()).toHaveLength(1);
    expect(existsSync(join(repo.dir, STRICT_POLICY_FILE))).toBe(false);
  });

  test.each([
    ["a file the run's commits hold", "commit", "the run's commits hold"],
    ["a symbolic link", "link", "not a regular file"],
    ["a directory", "dir", "not a regular file"],
  ])("is not written over %s: the check does not start, and what is there stays", async (_name, kind, why) => {
    const fake = fakePharnGuard();
    onTestFinished(fake.cleanup);
    const { repo, base } = changedRepo({ "README.md": "r\n" }, COVERED);
    const path = join(repo.dir, STRICT_POLICY_FILE);
    const outside = join(scratchDir(), "elsewhere.json");
    if (kind === "commit") {
      writeFileSync(path, "{}\n");
      repo.git("add", STRICT_POLICY_FILE);
      repo.git("commit", "--quiet", "--message", "a file at the policy's path");
    } else if (kind === "link") {
      symlinkSync(outside, path);
    } else {
      mkdirSync(path);
    }
    const { result } = await checkWithPolicy(repo, base, fake.argv);
    expect(result).toEqual({
      spawnError: expect.stringContaining(why),
      timedOut: false,
      report: null,
      coverageMissing: false,
      coverageStale: false,
      noChange: false,
      fixes: [],
      needsPerson: null,
      warnings: [],
    });
    expect(result).toMatchObject({ spawnError: expect.stringContaining(`"${STRICT_POLICY_FILE}"`) });
    expect(fake.calls()).toEqual([]);
    if (kind === "commit") expect(readFileSync(path, "utf8")).toBe("{}\n");
    if (kind === "link") expect(existsSync(outside)).toBe(false);
    if (kind === "dir") expect(statSync(path).isDirectory()).toBe(true);
  });

  // At entry HEAD is the base: no commit of the run holds the file yet, and the message must not say one does.
  test("is not written over a file the base holds: the check on the base does not start, and the message names the base", async () => {
    const fake = fakePharnGuard();
    onTestFinished(fake.cleanup);
    const repo = createFixtureRepo({ "README.md": "r\n", [STRICT_POLICY_FILE]: "{}\n" });
    onTestFinished(repo.cleanup);
    writeFileSync(join(repo.dir, "lcov.info"), COVERED);
    const base = repo.git("rev-parse", "HEAD").trim();
    const { result } = await checkWithPolicy(repo, base, fake.argv);
    expect(result).toMatchObject({
      spawnError: `the base or the run's commits hold "${STRICT_POLICY_FILE}", where the loop writes its strict test-integrity policy for the check`,
    });
    expect(fake.calls()).toEqual([]);
    expect(readFileSync(join(repo.dir, STRICT_POLICY_FILE), "utf8")).toBe("{}\n");
  });

  // git looks a path up by its exact name; macOS's default file system folds case, so the policy's path there finds the
  // committed file under its other name. Neither file system may lose that file.
  test("never removes a committed file whose name differs from it only in case", async () => {
    const fake = fakePharnGuard();
    onTestFinished(fake.cleanup);
    const { repo, base } = changedRepo({ "README.md": "r\n" }, COVERED);
    const upper = STRICT_POLICY_FILE.toUpperCase();
    writeFileSync(join(repo.dir, upper), "{}\n");
    repo.git("add", upper);
    repo.git("commit", "--quiet", "--message", "a file named as the policy but for case");
    const folds = existsSync(join(repo.dir, STRICT_POLICY_FILE));
    const { result } = await checkWithPolicy(repo, base, fake.argv);
    if (folds) {
      expect(result).toMatchObject({
        spawnError: `a file whose name differs only in case or normalization is at "${STRICT_POLICY_FILE}", where the loop writes its strict test-integrity policy for the check`,
      });
      expect(fake.calls()).toEqual([]);
    } else {
      expect(result).toMatchObject({ exitCode: 0 });
      expect(fake.calls()).toHaveLength(1);
    }
    expect(readFileSync(join(repo.dir, upper), "utf8")).toBe("{}\n");
    // No file the commits hold is gone from the work tree, and no policy is left in it.
    expect(repo.git("ls-files", "--deleted")).toBe("");
    expect(readdirSync(repo.dir).filter((name) => name.toLowerCase() === STRICT_POLICY_FILE)).toEqual([upper]);
  });

  // A process the check left, or one a turn left, can put something at the policy's path that rmSync does not remove.
  test("that cannot be removed after the check leaves the check unjudged, and the port does not throw", async () => {
    const { repo, base } = changedRepo({ "README.md": "r\n" }, COVERED);
    const swap = `const fs = require("node:fs"); fs.rmSync(${JSON.stringify(STRICT_POLICY_FILE)}); fs.mkdirSync(${JSON.stringify(STRICT_POLICY_FILE)});`;
    const { result } = await checkWithPolicy(repo, base, [process.execPath, "-e", swap]);
    expect(result).toEqual({
      spawnError: expect.stringMatching(
        `^the check ended, and "${STRICT_POLICY_FILE.replaceAll(".", "\\.")}", where the loop writes its strict test-integrity policy for the check, cannot be removed: `,
      ),
      timedOut: false,
      report: null,
      coverageMissing: false,
      coverageStale: false,
      noChange: false,
      fixes: [],
      needsPerson: null,
      warnings: [],
    });
    expect(statSync(join(repo.dir, STRICT_POLICY_FILE)).isDirectory()).toBe(true);
  });
});

describe("warnFindings", () => {
  function warningsOf(report: unknown): string[] {
    const path = join(scratchDir(), "report.json");
    writeFileSync(path, JSON.stringify(report));
    return warnFindings(path);
  }
  const finding = (id: unknown, severity: string, path: unknown = "src/a.ts", line: unknown = 3) => ({
    id,
    severity,
    path,
    line,
    detail: "d",
  });

  test("names each finding that only warned, with its code and where it is, in the report's order", () => {
    expect(
      warningsOf({
        testIntegrity: { signals: [finding("TI12", "warn"), finding("TI02", "block"), finding("TI16", "info")] },
        policy: { violations: [finding("P07", "warn", "AGENTS.md", null)] },
        injection: { signals: [finding("PI01", "warn", "")] },
        dependencies: { signals: [finding("D04", "warn", "package-lock.json", 12)] },
        messages: [{ level: "warn", code: "TESTS_NOT_EXERCISING_CHANGES", text: "t" }],
      }),
    ).toEqual(["TI12 src/a.ts:3", "P07 AGENTS.md", "PI01", "D04 package-lock.json:12"]);
  });

  test("leaves out a finding whose code does not have the report schema's shape", () => {
    const report = {
      testIntegrity: { signals: [finding("ti12", "warn"), finding("TI12\nx", "warn"), finding(12, "warn")] },
    };
    expect(warningsOf(report)).toEqual([]);
  });

  test(`lists at most ${MAX_WARNINGS}, then counts the rest`, () => {
    const signals = Array.from({ length: MAX_WARNINGS + 3 }, (_, index) => finding("TI06", "warn", "a.ts", index + 1));
    const listed = warningsOf({ testIntegrity: { signals } });
    expect(listed).toHaveLength(MAX_WARNINGS + 1);
    expect(listed.at(-2)).toBe(`TI06 a.ts:${MAX_WARNINGS}`);
    expect(listed.at(-1)).toBe("and 3 more");
  });

  test("gives none for a report that cannot be read, or is not an object", () => {
    expect(warnFindings(join(scratchDir(), "absent.json"))).toEqual([]);
    expect(warningsOf([1])).toEqual([]);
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
      warnings: [],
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
    const result = await createCheckPort(repo.env, fake.argv, join(repo.dir, ".git")).run({
      base,
      coverage: "lcov.info",
      junit: [],
      policy: null,
      cwd: repo.dir,
      output: () => {},
      onStart: () => {},
      reportPath,
      entry: false,
      baseCoverage: join(scratchDir(), "base-coverage"),
      baseCoverageDigest: null,
      timeoutMs: 300,
    });
    expect(result).toMatchObject({ exitCode: 143, timedOut: true });
    expect(Date.now() - started).toBeLessThan(10_000);
    // It printed nothing: no report is named, and no empty file is left.
    expect(result).toMatchObject({ report: null });
    expect(existsSync(reportPath)).toBe(false);
  });

  test("a check past its time limit that leaves a process which is not told says both", async () => {
    letEndSoon();
    const { repo, base } = changedRepo({ "README.md": "r\n" }, COVERED);
    const [dir, file] = [scratchDir(), "left"];
    const drops = "ulimit -w 7 2> /dev/null || ulimit -x 7 2> /dev/null; exec 3<&-";
    const starts = `use POSIX; exit if fork; setsid; open my $f, ">", shift; print $f $$; close $f; exec "sleep", "60"`;
    const script = `${drops}; perl -e '${starts}' "$1" > /dev/null 2>&1; exec sleep 60`;
    const result = await createCheckPort(
      repo.env,
      ["/bin/sh", "-c", script, "sh", join(dir, file)],
      join(repo.dir, ".git"),
    ).run({
      base,
      coverage: "lcov.info",
      junit: [],
      policy: null,
      cwd: repo.dir,
      output: () => {},
      onStart: () => {},
      reportPath: join(scratchDir(), "report.json"),
      entry: false,
      baseCoverage: join(scratchDir(), "base-coverage"),
      baseCoverageDigest: null,
      timeoutMs: 3_000,
    });
    const pid = Number(readFileSync(join(dir, file), "utf8"));
    onTestFinished(() => {
      if (isAlive(pid)) process.kill(pid, "SIGKILL");
    });
    expect(result).toMatchObject({
      spawnError: expect.stringContaining("the check left these running"),
      timedOut: true,
    });
    expect(result.left?.processes).toContainEqual(expect.objectContaining({ pid }));
  });

  test("the shell that starts pharn-guard is not one the PATH names", async () => {
    const fake = fakePharnGuard();
    onTestFinished(fake.cleanup);
    const { repo, base } = changedRepo({ "README.md": "r\n" }, COVERED);
    const bin = scratchDir();
    writeFileSync(join(bin, "sh"), "#!/bin/sh\nexit 9\n", { mode: 0o755 });
    const { result } = await check({ ...repo, env: { ...repo.env, PATH: `${bin}:${repo.env.PATH}` } }, base, fake.argv);
    expect(result).toMatchObject({ exitCode: 0 });
    expect(fake.calls()).toHaveLength(1);
  });

  test("a program that cannot be spawned is a spawn error, with no report", async () => {
    const { repo, base } = changedRepo({ "README.md": "r\n" }, COVERED);
    // Its report cannot be written there, so it is not spawned. /bin/sh holds it, and no PATH takes that shell away.
    const reportPath = join(scratchDir(), "gone", "report.json");
    const result = await createCheckPort(repo.env, ["/no/such/program"], join(repo.dir, ".git")).run({
      base,
      coverage: "lcov.info",
      junit: [],
      policy: null,
      cwd: repo.dir,
      output: () => {},
      onStart: () => {},
      reportPath,
      entry: false,
      baseCoverage: join(scratchDir(), "base-coverage"),
      baseCoverageDigest: null,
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
      warnings: [],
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
    const result = await createCheckPort(repo.env, fake.argv, join(repo.dir, ".git")).run({
      ...request,
      base,
      junit: [],
      policy: null,
      output: () => {},
      onStart: () => {},
      reportPath: join(scratchDir(), "report.json"),
      entry: false,
      baseCoverage: join(scratchDir(), "base-coverage"),
      baseCoverageDigest: null,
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

  test("before a round, a file where the report's directory should be is no report, and stays", () => {
    const { repo } = changedRepo({ "README.md": "r\n" }, COVERED);
    writeFileSync(join(repo.dir, "cov"), "x\n");
    // lstat of cov/lcov.info fails with ENOTDIR: nothing is there to remove, and neither port throws.
    clearCoverage({ cwd: repo.dir, coverage: "cov/lcov.info" });
    clearJunit({ cwd: repo.dir, junit: ["cov/junit.xml", "cov/lcov.info"] });
    expect(readFileSync(join(repo.dir, "cov"), "utf8")).toBe("x\n");
  });

  // Root searches any directory, so the error cannot be made as root; CI runners are not root.
  test.skipIf(process.getuid?.() === 0)(
    "a report below a directory that cannot be searched is not read: the check and the tests port say it is missing",
    async () => {
      const fake = fakePharnGuard();
      onTestFinished(fake.cleanup);
      const { repo, base } = changedRepo({ "README.md": "r\n" }, COVERED);
      const above = join(repo.dir, "artifacts");
      mkdirSync(join(above, "cov"), { recursive: true });
      writeFileSync(join(above, "cov", "lcov.info"), COVERED);
      writeFileSync(
        join(above, "cov", "junit.xml"),
        '<testsuite name="s" tests="1"><testcase classname="c" name="a"/></testsuite>',
      );
      chmodSync(above, 0o000);
      onTestFinished(() => chmodSync(above, 0o755));
      // Neither throws: a report that cannot be read counts as one that is not there.
      expect(readJunit({ cwd: repo.dir, junit: ["artifacts/cov/junit.xml"] })).toBeNull();
      const result = await createCheckPort(repo.env, fake.argv, join(repo.dir, ".git")).run({
        cwd: repo.dir,
        coverage: "artifacts/cov/lcov.info",
        base,
        junit: [],
        policy: null,
        output: () => {},
        onStart: () => {},
        reportPath: join(scratchDir(), "report.json"),
        entry: false,
        baseCoverage: join(scratchDir(), "base-coverage"),
        baseCoverageDigest: null,
        timeoutMs: 60_000,
      });
      expect(result).toMatchObject({ coverageMissing: true });
      expect(fake.calls()).toEqual([]);
      // Searchable again, the same report is read.
      chmodSync(above, 0o755);
      expect(readJunit({ cwd: repo.dir, junit: ["artifacts/cov/junit.xml"] })).toMatchObject({ tests: 1, failed: 0 });
    },
  );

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
    const result = await createCheckPort(repo.env, fake.argv, join(repo.dir, ".git")).run({
      ...request,
      base,
      junit: [],
      policy: null,
      output: () => {},
      onStart: () => {},
      reportPath: join(scratchDir(), "report.json"),
      entry: false,
      baseCoverage: join(scratchDir(), "base-coverage"),
      baseCoverageDigest: null,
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
