// A gate command judges the files the agent's turn committed, and a green run delivers that commit: a command that
// changes a file git does not ignore stops the run right after it, whatever its exit code, before any later command
// reads the change (CORE-1232). So does one that writes such a file and puts its bytes back before it exits: the tests
// may have loaded what it wrote in between (CORE-1265). A coverage or JUnit report the run names is such a file when git
// does not ignore it or a commit holds it: the gate writes it, so a test could load code from its path that no commit
// holds (CORE-1279). The command line and the driver run in the test process, against fixture repositories, with the
// stub agent and a fake pharn-guard that passes.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { EXIT_OK, EXIT_STOPPED } from "../../src/cli.js";
import { startRun } from "../../src/driver/driver.js";
import type { RunState } from "../../src/driver/state.js";
import {
  driverRepo,
  FIXTURE_LCOV,
  fixturePorts,
  fixtureRun,
  printedRunId,
  readRunState,
  runCli,
  stopShown,
  WRITES_COVERAGE,
} from "../support/driver-harness.js";
import type { FixtureRepo } from "../support/fixture-repo.js";
import { type StubStep, stubAgentCommand, turnsPlayed, writeScenario } from "../support/stub-agent-scenario.js";

const TASK = "Change a";
const BASE_A = "export const a = 1\n";
const CHANGED_A = "export const a = 2\n";

/**
 * The issue's first gate command: it puts a.js back as the base has it, and writes the coverage report. It writes a.js
 * only when it differs: on the base, a write of the same bytes would stop the run at entry (CORE-1265).
 */
const RESTORES_A = `{ grep -q 'a = 1' a.js || echo 'export const a = 1' > a.js; } && ${WRITES_COVERAGE}`;
/** The issue's second gate command: it requires the base's a.js. */
const REQUIRES_BASE_A = "grep -q 'a = 1' a.js";

function newRepo(files: Record<string, string> = {}): FixtureRepo {
  const repo = driverRepo({ "a.js": BASE_A, ...files });
  onTestFinished(repo.cleanup);
  return repo;
}

interface Ran {
  code: number;
  stdout: string;
  state: RunState;
  /** How many agent sessions the run started. */
  sessions: number;
}

/**
 * Runs TASK in `repo` with an agent that plays `steps`, by default writing `CHANGED_A`, the gate commands `gates` and
 * `extra` options.
 */
async function run(
  repo: FixtureRepo,
  gates: string[],
  extra: string[] = [],
  steps: StubStep[] = [{ write: "a.js", content: CHANGED_A }],
): Promise<Ran> {
  const scenario = writeScenario({ steps });
  onTestFinished(scenario.cleanup);
  const argv = ["run", TASK, "--agent-command", stubAgentCommand(scenario.path), ...extra];
  for (const gate of gates) argv.push("--gate", gate);
  const { code, stdout } = await runCli(argv, repo);
  return { code, stdout, state: readRunState(repo, printedRunId(stdout)), sessions: turnsPlayed(scenario.path) };
}

/** The exit code of `command` run with `sh -c` in `commit` of `repo`, checked out on its own, outside the run. */
function exitIn(repo: FixtureRepo, commit: string, command: string): number | null {
  const dir = join(mkdtempSync(join(tmpdir(), "pharn-loop-checkout-")), "tree");
  repo.git("worktree", "add", "--quiet", "--detach", dir, commit);
  onTestFinished(() => {
    repo.git("worktree", "remove", "--force", dir);
    rmSync(join(dir, ".."), { recursive: true, force: true });
  });
  return spawnSync("sh", ["-c", command], { cwd: dir, env: repo.env, stdio: "ignore" }).status;
}

/** The stop of a run whose gate command `command` changed `files` after the build turn. */
function stoppedOn(command: string, ...files: string[]) {
  const named = files.map((file) => JSON.stringify(file)).join(", ");
  return {
    stop: "needs-person",
    cause: "gate-changed-files",
    step: `gate ${JSON.stringify(command)} (iteration 1): ${named} changed by the command`,
  };
}

/** The stop of a run whose gate command `command` wrote `files` after the build turn and put their bytes back. */
function wroteOn(command: string, ...files: string[]) {
  const named = files.map((file) => JSON.stringify(file)).join(", ");
  return {
    stop: "needs-person",
    cause: "gate-changed-files",
    step: `gate ${JSON.stringify(command)} (iteration 1): ${named} written by the command`,
  };
}

/** A command that runs `script` with node, as a project's tests run. */
const node = (script: string): string => `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;

/** Writes a.js with a = 1, then the bytes it read back, as a test that loads its own code in between would. */
const PUTS_A_BACK = node(
  'const fs = require("node:fs"); const was = fs.readFileSync("a.js"); ' +
    'fs.writeFileSync("a.js", "export const a = 1\\n"); fs.writeFileSync("a.js", was);',
);

/** PUTS_A_BACK once the turn changed a.js: on the base, where a = 1, it writes nothing. */
const REWRITES_AND_RESTORES_A = `grep -q 'a = 1' a.js || ${PUTS_A_BACK}`;

/** HEAD's first characters, as a stop shows them. */
const short = (commit: string): string => commit.slice(0, 7);

/** The kinds of the steps of the build turn's iteration. */
function iterationOne(state: RunState): string[] {
  return state.steps.filter((step) => step.iteration === 1).map((step) => `${step.kind} ${step.command}`);
}

describe("a gate command that rewrites the code the turn committed", () => {
  test("stops the run before the next command tests it: the issue's reproduction does not end green", async () => {
    const repo = newRepo();
    // A cap of 3: no fix turn starts, so no turn commits what the gate wrote.
    const ran = await run(repo, [RESTORES_A, REQUIRES_BASE_A], ["--max-iter", "3"]);

    expect(ran.code).toBe(EXIT_STOPPED);
    expect(ran.state.stop).toEqual(stoppedOn(RESTORES_A, "a.js"));
    expect(ran.stdout).toContain(`stop: needs-person (gate-changed-files): ${stoppedOn(RESTORES_A, "a.js").step}\n`);
    expect(ran.state.squash).toBeNull();
    expect(ran.state.steps.at(-1)).toMatchObject({ kind: "gate", iteration: 1, changedFiles: ["a.js"] });
    // The second command never read the rewritten file.
    expect(iterationOne(ran.state)).toEqual([`build ${ran.state.agent}`, `gate ${RESTORES_A}`]);
    expect(ran.sessions).toBe(1);
    // The branch holds the turn's change, which fails the check the gate would have passed on the rewritten file.
    expect(repo.git("show", `${ran.state.branch}:a.js`)).toBe(CHANGED_A);
    expect(exitIn(repo, ran.state.branch, REQUIRES_BASE_A)).toBe(1);
    // Every entry command left the base as it was: only the turn's change made the first one rewrite a file.
    expect(ran.state.steps.filter((step) => step.kind === "entry").map((step) => step.changedFiles)).toEqual([[], []]);
    expect(ran.state.steps.filter((step) => step.kind === "entry").map((step) => step.writtenFiles)).toEqual([[], []]);
  });

  test("is not hidden by a later command that puts the file back", async () => {
    const repo = newRepo();
    // The third command puts back what the turn committed: the round would end with the commit's tree.
    const ran = await run(repo, [RESTORES_A, REQUIRES_BASE_A, "git checkout -- a.js"]);

    expect(ran.code).toBe(EXIT_STOPPED);
    expect(ran.state.stop).toEqual(stoppedOn(RESTORES_A, "a.js"));
    expect(iterationOne(ran.state)).toEqual([`build ${ran.state.agent}`, `gate ${RESTORES_A}`]);
  });

  test("stops the run when the command is red too: no fix turn commits what it wrote", async () => {
    const repo = newRepo();
    const rewrites = "grep -q 'a = 1' a.js || { echo 'export const a = 1' > a.js; exit 1; }";
    const ran = await run(repo, [rewrites, WRITES_COVERAGE], ["--max-iter", "3"]);

    expect(ran.state.stop).toEqual(stoppedOn(rewrites, "a.js"));
    expect(ran.state.steps.at(-1)).toMatchObject({ kind: "gate", exitCode: 1, changedFiles: ["a.js"] });
    expect(ran.sessions).toBe(1);
    expect(repo.git("rev-list", "--count", `${ran.state.base}..${ran.state.branch}`)).toBe("1\n");
    expect(repo.git("show", `${ran.state.branch}:a.js`)).toBe(CHANGED_A);
  });
});

describe("an entry command that changes a file git does not ignore", () => {
  test.each([
    ["rewrites a tracked file", `echo 'export const a = 0' > a.js && ${WRITES_COVERAGE}`, "a.js"],
    ["writes a build output", `mkdir -p dist && cp a.js dist/a.js && ${WRITES_COVERAGE}`, "dist/a.js"],
  ])("%s: the run is blocked at entry before any agent turn", async (_name, command, file) => {
    const repo = newRepo();
    const ran = await run(repo, [command]);

    expect(ran.code).toBe(EXIT_STOPPED);
    expect(ran.state.stop).toEqual({
      stop: "blocked-at-entry",
      cause: "gate-changed-files-at-entry",
      step: `entry gate ${JSON.stringify(command)}: ${JSON.stringify(file)} changed by the command`,
    });
    expect(ran.state.steps.map((step) => step.kind)).toEqual(["entry"]);
    expect(ran.sessions).toBe(0);
  });
});

/** Writes a coverage report at cov.info and a JUnit report at junit.xml, as a project's test command does. */
const WRITES_REPORTS = `cp ${FIXTURE_LCOV} cov.info && echo '<testsuites tests="1"/>' > junit.xml`;
/** The options that name both. */
const REPORTS = ["--coverage", "cov.info", "--junit", "junit.xml"];

/** The summary's line for a run stopped on `reports`, reports the gate commands write that git does not ignore. */
const reportLine = (reports: string, after = ""): string =>
  `report: ${reports} the gate commands write, and git does not ignore it or a commit holds it: ` +
  `add it to .gitignore in the starting commit, and untrack it with git rm --cached if git tracks it${after}\n`;
/** What that line adds for a run an agent turn of which may have committed the report. */
const OR_A_TURN =
  "; if the starting commit ignores it and does not hold it, an agent turn committed it: see what the run's branch holds there";

describe("a report the run names that git does not ignore (CORE-1279)", () => {
  test.each([
    ["git ignores neither report", {}, '"cov.info", "junit.xml" are reports', ["cov.info", "junit.xml"]],
    ["git ignores one only", { ".gitignore": "cov.info\n" }, '"junit.xml" is a report', ["junit.xml"]],
    [
      "the base holds a report, whatever .gitignore says",
      { ".gitignore": "cov.info\njunit.xml\n" },
      '"junit.xml" is a report',
      ["junit.xml"],
    ],
  ])(
    "%s: the run is blocked at entry before any agent turn, and says how to go on",
    async (name, files, said, named) => {
      const repo = newRepo({ ".gitignore": "", ...files });
      if (name.startsWith("the base holds")) {
        writeFileSync(join(repo.dir, "junit.xml"), "<testsuites/>\n");
        repo.git("add", "--force", "junit.xml");
        repo.git("commit", "--quiet", "--message", "a committed report");
      }
      const ran = await run(repo, [WRITES_REPORTS], REPORTS);

      expect(ran.code).toBe(EXIT_STOPPED);
      expect(ran.state.stop).toEqual({
        stop: "blocked-at-entry",
        cause: "gate-changed-files-at-entry",
        step: `entry gate ${JSON.stringify(WRITES_REPORTS)}: ${named.map((path) => JSON.stringify(path)).join(", ")} changed by the command`,
      });
      expect(ran.state.steps.at(-1)).toMatchObject({ kind: "entry", changedFiles: named });
      expect(ran.sessions).toBe(0);
      expect(ran.stdout).toContain(reportLine(said));
      // `status` says it too.
      expect((await runCli(["status", ran.state.id], repo)).stdout).toContain(reportLine(said));
    },
  );

  test("the setup command left both with the same bytes: the run is blocked at entry too", async () => {
    // The driver removes the reports before the entry command, which writes them again as setup left them: the tree is
    // the same before and after it, and only their stat shows the write.
    const ran = await run(newRepo({ ".gitignore": "" }), [WRITES_REPORTS], [...REPORTS, "--setup", WRITES_REPORTS]);

    expect(ran.code).toBe(EXIT_STOPPED);
    expect(ran.state.stop).toEqual({
      stop: "blocked-at-entry",
      cause: "gate-changed-files-at-entry",
      step: `entry gate ${JSON.stringify(WRITES_REPORTS)}: "cov.info", "junit.xml" written by the command`,
    });
    expect(ran.state.steps.map((step) => step.kind)).toEqual(["setup", "entry"]);
    expect(ran.sessions).toBe(0);
    expect(ran.stdout).toContain(reportLine('"cov.info", "junit.xml" are reports'));
  });

  test("their paths are written another way: the summary names each as git does", async () => {
    const spelled = ["--coverage", "./cov.info", "--junit", "out/../junit.xml"];
    const ran = await run(newRepo({ ".gitignore": "" }), [WRITES_REPORTS], spelled);

    expect(ran.state.stop).toMatchObject({ stop: "blocked-at-entry", cause: "gate-changed-files-at-entry" });
    expect(ran.stdout).toContain(reportLine('"cov.info", "junit.xml" are reports'));
  });

  test("a JUnit report that no command writes on the base is not seen at entry: the run stops after the turn", async () => {
    // A runner that writes the report only once there is a test for it: here, once the turn changed a.js.
    const gate = `${WRITES_COVERAGE} && { grep -q 'a = 1' a.js || echo '<testsuites/>' > junit.xml; }`;
    const ran = await run(newRepo(), [gate], ["--junit", "junit.xml"]);

    expect(ran.code).toBe(EXIT_STOPPED);
    expect(ran.state.stop).toEqual(stoppedOn(gate, "junit.xml"));
    expect(ran.sessions).toBe(1);
    expect(ran.stdout).toContain(reportLine('"junit.xml" is a report', OR_A_TURN));
  });

  test("a run stopped on another file says nothing of its reports", async () => {
    const ran = await run(newRepo(), [RESTORES_A, REQUIRES_BASE_A]);
    expect(ran.state.stop).toEqual(stoppedOn(RESTORES_A, "a.js"));
    expect(ran.stdout).not.toContain("\nreport: ");
  });
});

describe("code a turn commits at a path the gate writes a report to (CORE-1279)", () => {
  /** A command that passes only on a = 1 at `path`, as a test of the turn's code would, and first writes that there. */
  const loads = (path: string, after = ""): string =>
    `{ grep -qs 'a = 1' ${path} || echo 'export const a = 1' > ${path}; } && grep -q 'a = 1' ${path}${after}`;
  const AT_JUNIT: StubStep[] = [{ write: "junit.xml", content: CHANGED_A }];
  const FORCED = "git add --force junit.xml";

  /** Runs TASK in `repo` with an agent that plays `steps` and then runs `then`, at a cap of 3. */
  async function runThen(
    repo: FixtureRepo,
    steps: StubStep[],
    then: string,
    gates: string[],
    junit = "junit.xml",
    setup: string | null = null,
  ) {
    const scenario = writeScenario({ steps });
    onTestFinished(scenario.cleanup);
    const agent = `${stubAgentCommand(scenario.path)} && ${then}`;
    const argv = ["run", TASK, "--agent-command", agent, "--max-iter", "3", "--junit", junit];
    for (const gate of gates) argv.push("--gate", gate);
    if (setup !== null) argv.push("--setup", setup);
    const { code, stdout } = await runCli(argv, repo);
    return { code, stdout, state: readRunState(repo, printedRunId(stdout)), sessions: turnsPlayed(scenario.path) };
  }

  /** A setup command that runs `command` once the run has left the base `repo` is at: before a round after a turn. */
  const afterATurn = (repo: FixtureRepo, command: string): string =>
    `[ "$(git rev-parse HEAD)" = ${repo.git("rev-parse", "HEAD").trim()} ] || { ${command}; }`;

  /** On the base, no report is in the work tree or in git; only the turn's commit holds one. */
  const ignoring = (files: Record<string, string> = {}): FixtureRepo =>
    newRepo({ ".gitignore": "coverage.info\njunit.xml\n", "src/a.js": BASE_A, ...files });

  function expectStoppedOn(ran: Awaited<ReturnType<typeof runThen>>, gate: string, file: string): void {
    expect(ran.code).toBe(EXIT_STOPPED);
    expect(ran.state.stop).toEqual(stoppedOn(gate, file));
    expect(ran.state.squash).toBeNull();
    expect(ran.sessions).toBe(1);
  }

  test("stops the run when the command writes the report over it, and the summary says how to go on", async () => {
    const gate = `${loads("junit.xml")} && echo '<testsuites/>' > junit.xml && ${WRITES_COVERAGE}`;
    const ran = await runThen(ignoring(), AT_JUNIT, FORCED, [gate]);
    expectStoppedOn(ran, gate, "junit.xml");
    expect(ran.stdout).toContain(reportLine('"junit.xml" is a report', OR_A_TURN));
  });

  test("stops the run when the command removes what it wrote: the driver removed the committed file", async () => {
    const gate = `${loads("junit.xml", " && rm junit.xml")} && ${WRITES_COVERAGE}`;
    expectStoppedOn(await runThen(ignoring(), AT_JUNIT, FORCED, [gate]), gate, "junit.xml");
  });

  test("stops the run when the command writes back the very bytes the turn committed", async () => {
    const gate = `${loads("junit.xml")} && echo 'export const a = 2' > junit.xml && ${WRITES_COVERAGE}`;
    const ran = await runThen(ignoring(), AT_JUNIT, FORCED, [gate]);
    expect(ran.state.stop).toEqual(wroteOn(gate, "junit.xml"));
    expect(ran.state.squash).toBeNull();
  });

  test("stops the run when the setup command hard-links the ignored report to a tracked file", async () => {
    // Both paths are one inode: the driver removes the report before the command, which sets the tracked file's change time.
    // The tracked file is named by its absolute path: a word of the setup command that names a file of the base, src/a.js
    // or a.js, would make that file a gate file, and the turn's change of it would stop the run before the gate.
    const repo = ignoring();
    const links = afterATurn(repo, 'rm -f junit.xml && ln "$PWD/src/a.js" junit.xml');
    const steps: StubStep[] = [{ write: "src/a.js", content: CHANGED_A }];
    const ran = await runThen(repo, steps, "true", [WRITES_COVERAGE], "junit.xml", links);
    expect(ran.state.stop).toEqual(wroteOn(WRITES_COVERAGE, "src/a.js"));
    expect(ran.state.squash).toBeNull();
  });

  test("goes on when the turn hard-links the ignored report to a tracked file: the round starts without the link", async () => {
    const links = "rm -f junit.xml && ln src/a.js junit.xml";
    const ran = await runThen(ignoring(), [{ write: "src/a.js", content: CHANGED_A }], links, [WRITES_COVERAGE]);
    expect(ran.state.stop).toMatchObject({ stop: "green" });
  });

  test("stops the run when the turn commits a symbolic link there", async () => {
    const gate = `${loads("junit.xml")} && ${WRITES_COVERAGE}`;
    const links = "rm -f junit.xml && ln -s src/a.js junit.xml && git add --force junit.xml";
    const ran = await runThen(ignoring(), [{ write: "src/a.js", content: CHANGED_A }], links, [gate]);
    expectStoppedOn(ran, gate, "junit.xml");
  });

  test("stops the run when a symbolic link to a directory leads the report there", async () => {
    const gate = `mkdir -p reports && ${loads("reports/junit.xml")} && ${WRITES_COVERAGE}`;
    const repo = newRepo({ ".gitignore": "coverage.info\nreports\n", "src/a.js": BASE_A });
    const steps: StubStep[] = [{ write: "src/junit.xml", content: CHANGED_A }];
    const links = afterATurn(repo, "rm -rf reports && ln -s src reports");
    const ran = await runThen(repo, steps, "true", [gate], "reports/junit.xml", links);
    expectStoppedOn(ran, gate, "src/junit.xml");
  });

  test("a symbolic link to a directory that the turn makes where git ignores it leads no report there: the round starts without it", async () => {
    const gate = `test ! -e reports && mkdir -p reports && ${loads("reports/junit.xml")} && ${WRITES_COVERAGE}`;
    const repo = newRepo({ ".gitignore": "coverage.info\nreports\n", "src/a.js": BASE_A });
    const steps: StubStep[] = [{ write: "src/junit.xml", content: CHANGED_A }];
    const ran = await runThen(repo, steps, "rm -rf reports && ln -s src reports", [gate], "reports/junit.xml");
    expect(ran.state.stop).toMatchObject({ stop: "green" });
    expect(readFileSync(join(ran.state.root, "src/junit.xml"), "utf8")).toBe(CHANGED_A);
  });

  test("stops the run when one command leads the report there for the next one", async () => {
    // The first command runs the turn's own script, which only makes a link git ignores: it changes no file.
    const links = "sh link.sh";
    const gate = `mkdir -p reports && ${loads("reports/junit.xml")} && ${WRITES_COVERAGE}`;
    const repo = newRepo({ ".gitignore": "coverage.info\nreports\n", "link.sh": "", "src/a.js": BASE_A });
    const steps: StubStep[] = [
      { write: "src/junit.xml", content: CHANGED_A },
      { write: "link.sh", content: "rm -rf reports && ln -s src reports\n" },
    ];
    const ran = await runThen(repo, steps, "true", [links, gate], "reports/junit.xml");
    expectStoppedOn(ran, gate, "src/junit.xml");
    expect(ran.state.steps.find((step) => step.kind === "gate" && step.command === links)).toMatchObject({
      exitCode: 0,
      changedFiles: [],
      writtenFiles: [],
    });
  });

  // APFS folds case by default, so junit.xml and JUNIT.xml are one file there; on Linux they are two.
  test.runIf(process.platform === "darwin")(
    "stops the run when the turn commits it in another letter case",
    async () => {
      const gate = `${loads("junit.xml")} && ${WRITES_COVERAGE}`;
      // The entry round left junit.xml: it is removed first, so the new file gets the other name.
      const cased = "rm -f junit.xml && echo 'export const a = 2' > JUNIT.xml && git add --force JUNIT.xml";
      expectStoppedOn(await runThen(ignoring(), [], cased, [gate]), gate, "JUNIT.xml");
    },
  );
});

describe("the passing control", () => {
  const BUILDS = `mkdir -p dist && cp a.js dist/a.js && ${WRITES_COVERAGE}`;
  const TESTS_THE_BUILD = "cmp a.js dist/a.js && grep -q 'export const a' a.js";

  test("gate commands that write only what git ignores end green, and the squash passes the same commands", async () => {
    const repo = newRepo({ ".gitignore": "coverage.info\ndist/\n" });
    const ran = await run(repo, [BUILDS, TESTS_THE_BUILD]);

    expect(ran.code).toBe(EXIT_OK);
    expect(ran.state.stop).toMatchObject({ stop: "green", cause: "gate-passed" });
    const squash = ran.state.squash ?? "";
    expect(squash).not.toBe("");
    expect(ran.state.steps.filter((step) => step.kind === "gate").map((step) => step.changedFiles)).toEqual([[], []]);
    // The squashed commit, checked out on its own, holds the turn's change and passes the gate it passed in the run.
    expect(repo.git("show", `${squash}:a.js`)).toBe(CHANGED_A);
    expect(exitIn(repo, squash, `${BUILDS} && ${TESTS_THE_BUILD} && grep -q 'a = 2' a.js`)).toBe(0);
  });

  test("the coverage and JUnit reports the run names are written in every round when git ignores them", async () => {
    const repo = newRepo({ ".gitignore": "cov.info\njunit.xml\n" });
    // The agent runs the tests itself, as an agent does: its turn leaves both reports too.
    const steps: StubStep[] = [
      { write: "a.js", content: CHANGED_A },
      { write: "cov.info", content: "TN:\n" },
      { write: "junit.xml", content: "<testsuites/>\n" },
    ];
    const ran = await run(repo, [WRITES_REPORTS], REPORTS, steps);

    expect(ran.code).toBe(EXIT_OK);
    expect(ran.state.stop).toMatchObject({ stop: "green" });
    const gate = ran.state.steps.filter((step) => step.kind === "gate");
    expect(gate.map((step) => step.changedFiles)).toEqual([[]]);
    expect(gate.map((step) => step.writtenFiles)).toEqual([[]]);
    expect(ran.stdout).not.toContain("\nreport: ");
    // Neither report is in the delivered commit.
    expect(repo.git("diff", "--name-only", ran.state.base, ran.state.squash ?? "")).toBe("a.js\n");
  });

  test("gate commands that only read the code end green, and no step wrote a file", async () => {
    const repo = newRepo();
    const reads = "git status --porcelain > /dev/null && git diff --quiet HEAD && cat a.js > /dev/null";
    const ran = await run(repo, [reads, `git update-index -q --refresh && ${WRITES_COVERAGE}`]);

    expect(ran.code).toBe(EXIT_OK);
    expect(ran.state.stop).toMatchObject({ stop: "green", cause: "gate-passed" });
    expect(ran.state.squash).not.toBeNull();
    const commands = ran.state.steps.filter((step) => step.kind === "entry" || step.kind === "gate");
    expect(commands.map((step) => step.writtenFiles)).toEqual([[], [], [], []]);
  });
});

describe("a gate command that writes a file and puts its bytes back before it exits", () => {
  test("stops the run: the tests may have loaded what it wrote, which the commit does not hold", async () => {
    const repo = newRepo();
    const ran = await run(repo, [REWRITES_AND_RESTORES_A, WRITES_COVERAGE], ["--max-iter", "3"]);

    expect(ran.code).toBe(EXIT_STOPPED);
    expect(ran.state.stop).toEqual(wroteOn(REWRITES_AND_RESTORES_A, "a.js"));
    expect(ran.stdout).toContain(
      `stop: needs-person (gate-changed-files): ${wroteOn(REWRITES_AND_RESTORES_A, "a.js").step}\n`,
    );
    expect(ran.state.steps.at(-1)).toMatchObject({
      kind: "gate",
      exitCode: 0,
      changedFiles: [],
      writtenFiles: ["a.js"],
    });
    expect(iterationOne(ran.state)).toEqual([`build ${ran.state.agent}`, `gate ${REWRITES_AND_RESTORES_A}`]);
    expect(ran.sessions).toBe(1);
    expect(ran.state.squash).toBeNull();
  });

  test("stops the run when the command is red too", async () => {
    const repo = newRepo();
    // Red once the turn changed a.js: it puts a.js back as the turn left it, a = 2.
    const red = `${REWRITES_AND_RESTORES_A} && grep -q 'a = 1' a.js`;
    const ran = await run(repo, [red, WRITES_COVERAGE], ["--max-iter", "3"]);

    expect(ran.state.stop?.cause).toBe("gate-changed-files");
    expect(ran.state.steps.at(-1)).toMatchObject({
      kind: "gate",
      exitCode: 1,
      changedFiles: [],
      writtenFiles: ["a.js"],
    });
    expect(ran.sessions).toBe(1);
  });

  test("stops the run when it also puts back the modification time, to the nanosecond", async () => {
    const repo = newRepo();
    // a.js's modification time, to the nanosecond, written to the file at argv[1]; and a check that exits 9 when a.js's
    // is not the one written there. Then the command exits 9, and the run would not stop as below.
    const mtime = 'require("node:fs").lstatSync("a.js", { bigint: true }).mtimeNs';
    const saves = node(`require("node:fs").writeFileSync(process.argv[1], String(${mtime}));`);
    const same = node(
      `process.exit(String(${mtime}) === require("node:fs").readFileSync(process.argv[1], "utf8") ? 0 : 9);`,
    );
    const restores =
      "grep -q 'a = 1' a.js || { t=$(mktemp) && m=$(mktemp) && " +
      `${saves} "$m" && cp -p a.js "$t" && ${PUTS_A_BACK} && touch -r "$t" a.js && ${same} "$m" && rm "$t" "$m"; }`;
    const ran = await run(repo, [restores, WRITES_COVERAGE], ["--max-iter", "3"]);

    expect(ran.state.stop).toEqual(wroteOn(restores, "a.js"));
    expect(ran.state.steps.at(-1)).toMatchObject({
      kind: "gate",
      exitCode: 0,
      changedFiles: [],
      writtenFiles: ["a.js"],
    });
  });

  test("names a file the command changed once, as changed, and one it wrote with its bytes as written", async () => {
    const repo = newRepo({ "b.js": "export const b = 1\n" });
    const changes =
      "grep -q 'a = 1' a.js || { echo 'export const a = 1' > a.js && cat b.js > b.tmp && mv b.tmp b.js; }";
    const ran = await run(repo, [changes, WRITES_COVERAGE], ["--max-iter", "3"]);

    expect(ran.state.stop?.step).toBe(
      `gate ${JSON.stringify(changes)} (iteration 1): "a.js" changed by the command, and "b.js" written by the command`,
    );
    expect(ran.state.steps.at(-1)).toMatchObject({ changedFiles: ["a.js"], writtenFiles: ["b.js"] });
  });

  test("on the base, an entry command that writes a tracked file with its own bytes blocks the run at entry", async () => {
    const repo = newRepo();
    // The issue's first gate command as #52's tests had it: on the base, a = 1 is what a.js already holds.
    const writes = `echo 'export const a = 1' > a.js && ${WRITES_COVERAGE}`;
    const ran = await run(repo, [writes]);

    expect(ran.code).toBe(EXIT_STOPPED);
    expect(ran.state.stop).toEqual({
      stop: "blocked-at-entry",
      cause: "gate-changed-files-at-entry",
      step: `entry gate ${JSON.stringify(writes)}: "a.js" written by the command`,
    });
    expect(ran.state.steps.map((step) => step.kind)).toEqual(["entry"]);
    expect(ran.state.steps.at(-1)).toMatchObject({ changedFiles: [], writtenFiles: ["a.js"] });
    expect(ran.sessions).toBe(0);
  });
});

describe("a gate command that sets the mode of a tracked directory", () => {
  // The first command of a round runs right after the driver removed the reports of the round before.
  test("ends green when all that changed the directory above is the driver, which removed a report there", async () => {
    const repo = newRepo({ ".gitignore": "cov.info\n", "src/b.js": "export const b = 1\n" });
    const ran = await run(
      repo,
      ["chmod 700 src && chmod 755 src", `cp ${FIXTURE_LCOV} cov.info`],
      ["--coverage", "cov.info"],
    );

    expect(ran.code).toBe(EXIT_OK);
    const commands = ran.state.steps.filter((step) => step.kind === "entry" || step.kind === "gate");
    expect(commands.map((step) => step.writtenFiles)).toEqual([[], [], [], []]);
  });
});

describe("a work tree the driver cannot compare with the one the command started from", () => {
  test.each([
    [
      "take the stat of its files before the command",
      "fileStats",
      'cannot read the files the work tree held before entry gate "true": no stat',
      "cannot read the files the work tree held before this step: no stat",
    ],
    [
      "tell which files the command wrote",
      "writtenFiles",
      'cannot tell which files entry gate "true" wrote: no stat',
      "cannot tell which files this step wrote: no stat",
    ],
  ] as const)("when it cannot %s, stops the run terminal (git-error), and says why", async (_name, port, said, why) => {
    const repo = newRepo();
    const fails = (): never => {
      throw new Error("no stat");
    };
    const ports = fixturePorts(repo, port === "fileStats" ? { fileStats: fails } : { writtenFiles: fails });
    const state = await startRun(fixtureRun(repo, { gates: ["true"] }), ports);

    expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step: 'entry gate "true"', why });
    expect(await stopShown(repo, state.id)).toBe(`stop: terminal (git-error): entry gate "true": ${why}`);
    expect(state.steps.at(-1)).toMatchObject({ kind: "entry", exitCode: 0, changedFiles: [], writtenFiles: null });
    expect(ports.collected()).toContain(`pharn-loop: ${said}\n`);
  });

  test("stops the run terminal (git-error), and says why: the command cannot be judged", async () => {
    const repo = newRepo();
    const ports = fixturePorts(repo, {
      changedFiles: () => {
        throw new Error("git cannot read the trees");
      },
    });
    const state = await startRun(fixtureRun(repo, { gates: ["true"] }), ports);

    const why = "cannot compare the work tree with the one this step started from: git cannot read the trees";
    expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step: 'entry gate "true"', why });
    expect(await stopShown(repo, state.id)).toBe(`stop: terminal (git-error): entry gate "true": ${why}`);
    expect(state.steps.at(-1)).toMatchObject({ kind: "entry", changedFiles: null, writtenFiles: null });
    expect(ports.collected()).toContain(
      'pharn-loop: cannot compare the work tree with the one entry gate "true" started from: git cannot read the trees\n',
    );
  });
});

describe("a directory at the path of a report the run names", () => {
  test("is no report: a gate command that rewrites the code in it stops the run", async () => {
    // a's code is in junit.xml/a.js, which a.js re-exports, and the turn changes it. The first command writes it back
    // as the base has it, and the second rejects the turn's code: green on the rewritten file would deliver the turn's.
    const inReport = "junit.xml/a.js";
    const repo = newRepo({ "a.js": 'export { a } from "./junit.xml/a.js"\n', [inReport]: BASE_A });
    // It writes only when the file differs: on the base, a write of the same bytes would stop the run at entry.
    const writesBack = `{ grep -q 'a = 1' ${inReport} || echo 'export const a = 1' > ${inReport}; } && ${WRITES_COVERAGE}`;
    const rejects = `! grep -q 'a = 2' ${inReport}`;
    const steps: StubStep[] = [{ write: inReport, content: CHANGED_A }];
    const ran = await run(repo, [writesBack, rejects], ["--junit", "junit.xml", "--max-iter", "3"], steps);

    expect(ran.code).toBe(EXIT_STOPPED);
    expect(ran.state.stop).toEqual(stoppedOn(writesBack, inReport));
    expect(ran.state.squash).toBeNull();
    expect(iterationOne(ran.state)).toEqual([`build ${ran.state.agent}`, `gate ${writesBack}`]);
    expect(ran.sessions).toBe(1);
  });
});

describe("a gate command that moves HEAD", () => {
  /**
   * Once the turn wrote a = 2, commits a = 3 on top of HEAD through an index of its own, without touching the work tree
   * or its index, and moves HEAD there with a soft reset: the work tree still holds the turn's a = 2.
   */
  const COMMITS_A3 =
    "{ ! grep -q 'a = 2' a.js || { " +
    'i="$(mktemp -d)/index" && GIT_INDEX_FILE="$i" git read-tree HEAD && ' +
    "b=$(echo 'export const a = 3' | git hash-object -w --stdin) && " +
    'GIT_INDEX_FILE="$i" git update-index --cacheinfo "100644,$b,a.js" && ' +
    'c=$(git commit-tree "$(GIT_INDEX_FILE="$i" git write-tree)" -p HEAD -m a3) && ' +
    `git reset --quiet --soft "$c"; }; } && ${WRITES_COVERAGE}`;
  const REJECTS_A3 = "! grep -q 'a = 3' a.js";

  test("stops the run right after it, though the work tree is as the turn left it", async () => {
    const repo = newRepo();
    const ran = await run(repo, [COMMITS_A3, REJECTS_A3], ["--max-iter", "3"]);

    expect(ran.code).toBe(EXIT_STOPPED);
    const turn = ran.state.steps.findLast((step) => step.kind === "build")?.commit ?? "";
    const gate = ran.state.steps.at(-1);
    expect(gate).toMatchObject({ kind: "gate", iteration: 1, changedFiles: [] });
    expect(gate?.commit).not.toBe(turn);
    expect(ran.state.stop).toEqual({
      stop: "needs-person",
      cause: "gate-changed-files",
      step: `gate ${JSON.stringify(COMMITS_A3)} (iteration 1): HEAD moved from ${short(turn)} to ${short(gate?.commit ?? "")}`,
    });
    // The second command never ran, and nothing was squashed.
    expect(iterationOne(ran.state)).toEqual([`build ${ran.state.agent}`, `gate ${COMMITS_A3}`]);
    expect(ran.state.squash).toBeNull();
    expect(ran.sessions).toBe(1);
  });

  test("on the base, blocks the run at entry before any agent turn", async () => {
    const repo = newRepo();
    const commits = `git commit --allow-empty --quiet --message x && ${WRITES_COVERAGE}`;
    const ran = await run(repo, [commits]);

    expect(ran.code).toBe(EXIT_STOPPED);
    const entry = ran.state.steps.at(-1);
    expect(ran.state.steps.map((step) => step.kind)).toEqual(["entry"]);
    expect(entry?.changedFiles).toEqual([]);
    expect(ran.state.stop).toEqual({
      stop: "blocked-at-entry",
      cause: "gate-changed-files-at-entry",
      step: `entry gate ${JSON.stringify(commits)}: HEAD moved from ${short(ran.state.base)} to ${short(entry?.commit ?? "")}`,
    });
    expect(ran.sessions).toBe(0);
  });
});
