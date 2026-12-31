// The swap check (CORE-685) on the real driver, with the stub agent and the fake pharn-guard playing the swap
// check's report: when the driver calls it, how it maps each result to the run's stop, and what the summary and status
// say. The fake decides nothing here: these tests show that the loop maps pharn-guard's result and judges no test. The
// last block runs the real pharn-guard at its pinned version, with the real vitest as the project's test command, so the
// result is the one a run gets. The port's own call and cleanup are in test/fixtures/swap-port.test.ts, the transitions
// in test/unit/machine.test.ts.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, onTestFinished, test } from "vitest";
import { EXIT_OK, EXIT_STOPPED } from "../../src/cli.js";
import { isAlive } from "../../src/command-ports.js";
import { startRun } from "../../src/driver/driver.js";
import type { JunitKeeping, SwapRequest } from "../../src/driver/ports.js";
import { pharnGuardArgv } from "../../src/gate/pharn-guard.js";
import { FILTERED_FILE, NOT_ONE_COMMAND } from "../../src/gate/swap.js";
import { removeSwap, swapPath } from "../../src/work-tree-files.js";
import {
  BIN,
  driverRepo,
  fixturePorts,
  fixtureRun,
  fixtureRunsDir,
  printedRunId,
  readRunState,
  runBinary,
  runCli,
  stopShown,
  TEST_COVERAGE,
} from "../support/driver-harness.js";
import { fakeLfsSettings, setGlobally } from "../support/fake-filters.js";
import { type FakeSwap, fakePharnGuard } from "../support/fake-pharn-guard.js";
import { expectParkedIntact, type FixtureRepo, parkedWorktree } from "../support/fixture-repo.js";
import { endsSoon } from "../support/let-end.js";
import { DELIVERED } from "../support/shown-forms.js";
import {
  type StubStep,
  shellQuote,
  stubAgentCommand,
  type Turn,
  writeScenario,
} from "../support/stub-agent-scenario.js";
import {
  ON_THE_BASE,
  PASSES_ON_THE_BASE,
  VITEST_ARGS,
  VITEST_BASE,
  VITEST_CALC,
  VITEST_FIX,
  vitestFile,
  vitestHangsOnBase,
} from "../support/swap-fixtures.js";
import { waitFor } from "../support/wait.js";

const RUNNER = fileURLToPath(new URL("../support/fake-test-runner.mjs", import.meta.url));
const JUNIT = "junit.xml";
/** The project's test command: it runs every *.test.mjs and writes junit.xml. */
const TEST_COMMAND = `${shellQuote(process.execPath)} ${shellQuote(RUNNER)} ${JUNIT}`;
const COVERAGE = fileURLToPath(new URL("../support/fresh-coverage.mjs", import.meta.url));
/** The project's coverage command: it writes the report afresh for the work tree. */
const WRITES_COVERAGE = `${shellQuote(process.execPath)} ${shellQuote(COVERAGE)} ${TEST_COVERAGE}`;
const TASK = "Make slug lower-case";

const BASE_TEST = 'import assert from "node:assert/strict";\n\ntest("base", () => {\n  assert.equal(1, 1);\n});\n';
const SLUG_TEST =
  'import assert from "node:assert/strict";\nimport { slug } from "../src/slug.mjs";\n\ntest("slugs", () => {\n  assert.equal(slug("A"), "a");\n});\n';
const SLUG = "export const slug = (text) =>\n  text.toLowerCase();\n";
/** The build turn: the code and its test. */
const BUILDS: Turn = {
  steps: [
    { write: "src/slug.mjs", content: SLUG },
    { write: "test/slug.test.mjs", content: SLUG_TEST },
  ],
};

/** A repository whose test command ran one green test on the base, with `more` files. */
function newRepo(more: Readonly<Record<string, string>> = {}): FixtureRepo {
  const repo = driverRepo({
    ".gitignore": `${TEST_COVERAGE}\n${JUNIT}\n`,
    "src/slug.mjs": "export const slug = (text) => text;\n",
    "test/base.test.mjs": BASE_TEST,
    ...more,
  });
  onTestFinished(repo.cleanup);
  return repo;
}

/**
 * Runs TASK with test-first off and the build turn BUILDS, with the fake pharn-guard playing `swap`, and the test
 * command `test` (TEST_COMMAND by default) as the first gate command, after `first` when given, and `last`, when given,
 * as the last. `junit` false names no JUnit report: no test command.
 */
async function start(
  repo: FixtureRepo,
  swap: FakeSwap,
  {
    test = TEST_COMMAND,
    junit = true,
    afterAgent = "true",
    first = null,
    last = null,
  }: { test?: string; junit?: boolean; afterAgent?: string; first?: string | null; last?: string | null } = {},
) {
  const stub = writeScenario({ turns: [BUILDS] });
  onTestFinished(stub.cleanup);
  // A result of tests is one only when the gate's sandbox started them, so the fake runs the command, as pharn-guard does.
  const fake = fakePharnGuard({ swap: { tree: true, run: true, ...swap } });
  onTestFinished(fake.cleanup);
  const argv = [
    "run",
    TASK,
    "--agent-command",
    `${stubAgentCommand(stub.path)} && ${afterAgent}`,
    ...(first === null ? [] : ["--gate", first]),
    "--gate",
    test,
    "--gate",
    WRITES_COVERAGE,
    ...(last === null ? [] : ["--gate", last]),
    "--test-first",
    "never",
    ...(junit ? ["--junit", JUNIT] : []),
  ];
  const ran = await runCli(argv, repo, repo.env, fake.argv);
  const id = printedRunId(ran.stdout);
  const state = readRunState(repo, id);
  const status = await runCli(["status", id], repo, repo.env, fake.argv);
  return {
    ran,
    id,
    state,
    status: status.stdout,
    fake,
    swapCalls: fake.calls().filter((call) => call.args[0] === "test"),
  };
}

/** A report pharn-guard could write for `base`, with `fields` replaced. */
function report(base: string, fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    result: "proof",
    mode: "base-only",
    base,
    runner: "vitest",
    lockfileChanged: false,
    cases: [
      { path: "test/slug.test.mjs", id: "test/slug.test.mjs::slugs", outcome: "assertion-failed", headPassed: true },
      { path: "test/slug.test.mjs", id: "test/slug.test.mjs::more", outcome: "passed", headPassed: true },
    ],
    truncated: false,
    ...fields,
  };
}

function head(repo: FixtureRepo): string {
  return repo.git("rev-parse", "HEAD").trim();
}

describe("the swap check", () => {
  test("runs after the last green check, with the test command found though testFirst is never", async () => {
    const repo = newRepo();
    const { state, swapCalls } = await start(repo, {});
    expect(state.steps.map((step) => step.kind).slice(-2)).toEqual(["check", "swap"]);
    expect(state.steps.at(-1)).toMatchObject({ kind: "swap", iteration: 1, command: TEST_COMMAND, exitCode: 0 });
    expect(swapCalls).toHaveLength(1);
    const args = swapCalls[0]?.args ?? [];
    expect(args.slice(args.indexOf("--"))).toEqual([
      "--",
      "/bin/sh",
      `${swapPath(state.root)}/base-run`,
      process.execPath,
      RUNNER,
      JUNIT,
    ]);
    expect(state.testFirst).toMatchObject({ mode: "never", command: 0, result: { kind: "off", why: "never" } });
  });

  test("proof ends the run green, and the summary and status say so", async () => {
    const repo = newRepo();
    const { ran, state, status, id } = await start(repo, { report: report(head(repo)) });
    expect(ran.code).toBe(EXIT_OK);
    expect(state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
    expect(state.squash).not.toBeNull();
    const line = "swap: proof; on the base: 1 assertion-failed, 1 passed\n";
    expect(ran.stdout).toContain(line);
    expect(status).toContain(line);
    const reportLine = `swap report: ${state.steps.at(-1)?.report}\n`;
    expect(ran.stdout).toContain(reportLine);
    expect(state.steps.at(-1)?.report).toMatch(new RegExp(`${id}/swap-\\d+\\.json$`));
  });

  test("tests-do-not-detect-change stops the run for a person, not squashed", async () => {
    const repo = newRepo();
    const passed = [
      { path: "test/slug.test.mjs", id: "test/slug.test.mjs::slugs", outcome: "passed", headPassed: true },
    ];
    const { ran, state, status } = await start(repo, {
      report: report(head(repo), { result: "tests-do-not-detect-change", cases: passed }),
    });
    expect(ran.code).toBe(EXIT_STOPPED);
    expect(state.stop).toEqual({
      stop: "needs-person",
      cause: "tests-do-not-detect-change",
      step: `swap check of ${JSON.stringify(TEST_COMMAND)} on the base (iteration 1): tests-do-not-detect-change`,
    });
    expect(state.squash).toBeNull();
    expect(ran.stdout).toContain("swap: tests-do-not-detect-change; on the base: 1 passed\n");
    expect(status).toContain("stop: needs-person (tests-do-not-detect-change)");
  });

  test.each([
    [
      "no-proof",
      "cannot-run",
      [{ path: "test/slug.test.mjs", id: "test/slug.test.mjs", outcome: "cannot-run", headPassed: false }],
      "swap: no-proof (cannot-run); on the base: 1 cannot-run\n",
    ],
    ["not-applicable", "no-changed-test", [], "swap: not-applicable (no-changed-test)\n"],
  ])(
    "%s ends the run green, named with its reason in the summary and in status",
    async (result, reason, cases, line) => {
      const repo = newRepo();
      const { ran, state, status } = await start(repo, { report: report(head(repo), { result, reason, cases }) });
      expect(ran.code).toBe(EXIT_OK);
      expect(state.stop?.stop).toBe("green");
      expect(state.swap).toMatchObject({ kind: "checked", result, reason });
      expect(ran.stdout).toContain(line);
      expect(status).toContain(line);
    },
  );

  test("says that the old code ran with the run's packages when a lockfile changed", async () => {
    const repo = newRepo();
    const { ran, state, status } = await start(repo, { report: report(head(repo), { lockfileChanged: true }) });
    expect(ran.code).toBe(EXIT_OK);
    expect(state.swap).toMatchObject({ kind: "checked", result: "proof", lockfileChanged: true });
    const lines =
      "swap: proof; on the base: 1 assertion-failed, 1 passed\n" +
      "swap dependencies: a lockfile changed, and the old code ran with the run's installed packages\n";
    expect(ran.stdout).toContain(lines);
    expect(status).toContain(lines);
  });

  test("says nothing of a changed lockfile when no test ran on the old code", async () => {
    const repo = newRepo();
    const none = { result: "not-applicable", reason: "no-source-change", cases: [], lockfileChanged: true };
    const { ran, status } = await start(repo, { report: report(head(repo), none) });
    expect(ran.code).toBe(EXIT_OK);
    for (const text of [ran.stdout, status]) {
      expect(text).toContain("swap: not-applicable (no-source-change)\n");
      expect(text).not.toContain("swap dependencies:");
    }
  });

  test("is off with no test command: the run is green and pharn-guard's swap check is never called", async () => {
    const repo = newRepo();
    const { ran, state, status, swapCalls } = await start(repo, {}, { junit: false });
    expect(ran.code).toBe(EXIT_OK);
    expect(swapCalls).toEqual([]);
    expect(state.steps.at(-1)?.kind).toBe("check");
    expect(state.swap).toEqual({ kind: "off", why: "no-test-command" });
    expect(ran.stdout).toContain("swap: off, no test command\n");
    expect(status).toContain("swap: off, no test command\n");
  });

  test("is off for a test command that is not one command: nothing is started, and the run is green", async () => {
    const repo = newRepo();
    const { ran, state, swapCalls } = await start(repo, {}, { test: `${TEST_COMMAND} && true` });
    expect(ran.code).toBe(EXIT_OK);
    expect(swapCalls).toEqual([]);
    expect(state.steps.at(-1)).toMatchObject({ kind: "swap", exitCode: null, spawnError: NOT_ONE_COMMAND, swap: null });
    expect(state.swap).toEqual({ kind: "off", why: "not-one-command" });
    expect(ran.stdout).toContain(`swap: off, ${NOT_ONE_COMMAND}\n`);
  });

  test("is off for a run that changed a file in Git LFS: nothing is started, and the run is green", async () => {
    const repo = newRepo({ ".gitattributes": "*.bin filter=lfs -text\n" });
    setGlobally(repo, fakeLfsSettings(repo));
    const { ran, state, status, swapCalls } = await start(repo, {}, { afterAgent: "printf 'raw\\n' > test/data.bin" });
    expect(ran.code, ran.stderr).toBe(EXIT_OK);
    expect(swapCalls).toEqual([]);
    expect(state.steps.at(-1)).toMatchObject({ kind: "swap", exitCode: null, spawnError: FILTERED_FILE, swap: null });
    expect(state.swap).toEqual({ kind: "off", why: "filtered-file" });
    expect(ran.stdout).toContain(`swap: off, ${FILTERED_FILE}\n`);
    expect(status).toContain(`swap: off, ${FILTERED_FILE}\n`);
  });

  test.each([
    ["exits 2", { exit: 2 }, "it exited 2"],
    ["writes a report that does not validate", { report: { result: "pass" } }, "it wrote no report that can be read"],
    ["writes no report", { report: null }, "it wrote no report that can be read"],
  ])("that %s stops the run terminal (check-error), never green, and says why", async (_name, swap, why) => {
    const repo = newRepo();
    const { ran, state, status } = await start(repo, swap);
    const step = `swap check of ${JSON.stringify(TEST_COMMAND)} on the base (iteration 1)`;
    expect(ran.code).toBe(EXIT_STOPPED);
    expect(state.stop).toEqual({ stop: "terminal", cause: "check-error", step, why });
    expect(state.swap).toBeNull();
    expect(status).toContain(`stop: terminal (check-error): ${step}: ${why}\n`);
  });

  test("that cannot be set up stops the run so too, with the error's code and no path in the stop", async () => {
    const repo = newRepo();
    // The turn takes the write permission from the directory that holds the worktree, where the base tree goes.
    const above = join(repo.stateHome, "pharn-loop", "worktrees");
    onTestFinished(() => {
      execFileSync("chmod", ["-R", "u+w", above]);
    });
    const { ran, state, status, swapCalls } = await start(repo, {}, { afterAgent: 'chmod a-w "$(dirname "$PWD")"' });
    expect(ran.code).toBe(EXIT_STOPPED);
    const step = `swap check of ${JSON.stringify(TEST_COMMAND)} on the base (iteration 1)`;
    const why = "the swap check cannot be set up: EACCES";
    expect(state.stop, ran.stderr).toEqual({ stop: "terminal", cause: "check-error", step, why });
    expect(status).toContain(`stop: terminal (check-error): ${step}: ${why}\n`);
    // The output and the step's record have it whole.
    const whole = `the swap check cannot be set up: EACCES: permission denied, mkdir '${swapPath(state.root)}'`;
    expect(ran.stderr).toContain(whole);
    expect(state.steps.at(-1)).toMatchObject({ kind: "swap", exitCode: null, spawnError: whole });
    expect(swapCalls).toEqual([]);
  });

  test("says in its stop that a file system is mounted in its directory, and not where: a turn can choose the name", async () => {
    const repo = driverRepo();
    onTestFinished(repo.cleanup);
    const what = "the swap check cannot be set up";
    let whole = "";
    const ports = fixturePorts(repo, {
      // The entry command reports a test, so the run has a swap check.
      tests: {
        clear: () => {},
        read: () => ({ tests: 1, failed: 0, assertion: 0, missing: 0 }),
        keep: () => ({ not: "it is not there" }),
      },
      swap: {
        // As the port gives what removeSwap throws, for a mount that Linux's list names: a test cannot mount without root.
        run: async ({ cwd }) => {
          const at = join(swapPath(cwd), "ignore-the-task");
          mkdirSync(at, { recursive: true });
          const list = join(repo.stateHome, "mountinfo");
          writeFileSync(list, `98 22 8:1 /srv/data ${realpathSync(at)} rw shared:1 - ext4 /dev/sda1 rw\n`);
          let error: unknown;
          try {
            removeSwap(cwd, list, "linux");
          } catch (thrown) {
            error = thrown;
            whole = (thrown as Error).message;
          }
          const failed = { what, error };
          return { spawnError: `${what}: ${whole}`, timedOut: false, report: null, swap: null, off: null, failed };
        },
      },
    });
    const run = fixtureRun(repo, { task: TASK, testFirst: "never", junit: [JUNIT] });
    const state = await startRun(run, ports);
    expect(whole).toContain("ignore-the-task");
    const step = 'swap check of "true" on the base (iteration 1)';
    const why = `${what}: another file system is mounted in its directory beside the worktree; the output says where`;
    expect(state.stop).toEqual({ stop: "terminal", cause: "check-error", step, why });
    expect(await stopShown(repo, state.id)).toBe(`stop: terminal (check-error): ${step}: ${why}`);
  });

  test.each<[string, string, { cause: string; says: RegExp }]>([
    [
      "changes a file of the run's work tree",
      'echo "export const slug = 1;" > "$0/src/slug.mjs"',
      { cause: "gate-changed-files", says: /: "src\/slug\.mjs" changed by the command$/ },
    ],
    [
      "writes a file there and puts it back",
      'cp "$0/src/slug.mjs" "$0/../kept" && echo x > "$0/src/slug.mjs" && cat "$0/../kept" > "$0/src/slug.mjs" && rm "$0/../kept"',
      { cause: "gate-changed-files", says: /: "src\/slug\.mjs" written by the command$/ },
    ],
    [
      "commits there",
      'git -C "$0" -c user.name=t -c user.email=t@t commit --quiet --allow-empty -m more',
      { cause: "gate-changed-files", says: /: HEAD moved from [0-9a-f]{7} to [0-9a-f]{7}$/ },
    ],
    [
      "sets a setting of the repository's git",
      'git -C "$0" config core.fsmonitor /bin/true',
      { cause: "gate-command-changed", says: /: git setting "core\.fsmonitor" changed since the run recorded it$/ },
    ],
    [
      "leads origin/main to the run's commit",
      'git -C "$0" update-ref refs/remotes/origin/main HEAD',
      { cause: "gate-command-changed", says: /origin\/main.* changed since the run recorded it$/ },
    ],
  ])(
    "a test that %s, on the base alone, stops the run for a person, not squashed",
    async (_name, does, { cause, says }) => {
      const repo = newRepo();
      // The test command as the gate runs it, but for what it does in the base tree, whose path starts with the run's own.
      const script = `case "$PWD" in *.swap/*) exec /bin/sh -c "$0" "\${PWD%%.swap/*}" ;; *) exec "$@" ;; esac`;
      const command = ["/bin/sh", "-c", script, does, process.execPath, RUNNER, JUNIT].map(shellQuote).join(" ");
      const { ran, state } = await start(repo, { report: report(head(repo)) }, { test: command });
      expect(ran.code).toBe(EXIT_STOPPED);
      expect(state.stop, ran.stderr).toMatchObject({ stop: "needs-person", cause });
      expect(state.stop?.step).toMatch(says);
      expect(state.steps.at(-1)).toMatchObject({ kind: "swap", swap: { result: "proof" } });
      expect(state.swap).toBeNull();
      expect(state.squash).toBeNull();
      expect(ran.stdout).not.toContain("swap: proof");
    },
  );

  test("a test that moves another branch and makes a new one, on the base alone, stops no run: the summary names the first alone", async () => {
    const repo = newRepo();
    repo.git("branch", "other");
    const was = head(repo);
    const does =
      'other=$(git -C "$0" -c user.name=t -c user.email=t@t commit-tree -m x "HEAD~1^{tree}") && ' +
      'git -C "$0" update-ref refs/heads/other "$other" && git -C "$0" branch fresh HEAD~1';
    const script = `case "$PWD" in *.swap/*) exec /bin/sh -c "$0" "\${PWD%%.swap/*}" ;; *) exec "$@" ;; esac`;
    const command = ["/bin/sh", "-c", script, does, process.execPath, RUNNER, JUNIT].map(shellQuote).join(" ");
    const { ran, state } = await start(repo, { report: report(was) }, { test: command });
    // Both are there: the run did not end green for a test that did nothing.
    const [other, fresh] = ["other", "fresh"].map((name) => repo.git("rev-parse", `refs/heads/${name}`).trim());
    expect(other).not.toBe(was);
    expect(fresh).toBe(was);
    expect(ran.code, ran.stderr).toBe(EXIT_OK);
    expect(state.stop?.stop).toBe("green");
    expect(ran.stdout).toContain(
      `you or a tool of yours: "refs/heads/other" (was ${was.slice(0, 12)}, is ${other?.slice(0, 12)})`,
    );
    expect(ran.stdout).not.toContain("refs/heads/fresh");
  });

  test("a later gate command that rewrites the report kept in the run's directory stops the run, and nothing is started", async () => {
    const repo = newRepo({ "tools/after.sh": "true\n" });
    // The run's own worktree is the only one: the script finds the run's directory by git's.
    const rewrites =
      'for at in "$(git rev-parse --path-format=absolute --git-common-dir)"/pharn-loop/runs/*/junit-0.xml; do\n' +
      `  if [ -f "$at" ]; then echo '<testsuites/>' > "$at"; fi\ndone\n`;
    const { ran, state, swapCalls } = await start(
      repo,
      {},
      { afterAgent: `printf %s ${shellQuote(rewrites)} > tools/after.sh`, last: "sh tools/after.sh" },
    );
    expect(ran.code).toBe(EXIT_STOPPED);
    expect(state.stop).toMatchObject({
      stop: "terminal",
      cause: "check-error",
      why: expect.stringContaining("a JUnit report kept after the test command is not the one that was kept"),
    });
    expect(state.squash).toBeNull();
    expect(swapCalls).toEqual([]);
  });

  test("leaves no directory of its own behind, and the run's work tree as the check before it left it", async () => {
    const repo = newRepo();
    const { state } = await start(repo, { report: report(head(repo)) });
    const [check, swap] = state.steps.slice(-2);
    expect(swap?.kind).toBe("swap");
    expect(swap?.tree).toBe(check?.tree);
    expect(existsSync(swapPath(state.root))).toBe(false);
    const worktrees = repo
      .git("worktree", "list", "--porcelain")
      .split("\n")
      .filter((line) => line.startsWith("worktree "));
    expect(worktrees).toEqual([`worktree ${repo.dir}`, `worktree ${state.root}`]);
  });
});

describe("the JUnit reports the run keeps for it (CORE-1944)", () => {
  /** The ports of a run in `repo`, with what the tests port kept, in order, and what the swap port was asked to put back. */
  function watched(repo: FixtureRepo) {
    const ports = fixturePorts(repo);
    const kept: JunitKeeping[] = [];
    const asked: SwapRequest["kept"][] = [];
    const watching: typeof ports = {
      ...ports,
      tests: {
        ...ports.tests,
        keep: (request) => {
          const keeping = ports.tests.keep(request);
          kept.push(keeping);
          return keeping;
        },
      },
      swap: {
        run: (request) => {
          asked.push(request.kept);
          return ports.swap.run(request);
        },
      },
    };
    return { ports: watching, kept, asked };
  }

  // The script finds the run's directory by git's: the run's own is the only one. At entry nothing is there yet, and after
  // it the copy of the entry round is.
  const TAKES_THE_PLACE =
    'for run in "$(git rev-parse --path-format=absolute --git-common-dir)"/pharn-loop/runs/*; do\n' +
    '  rm -rf "$run/junit-0.xml" && mkdir -p "$run/junit-0.xml/x"\ndone\n';

  test.each([
    ["at entry", TAKES_THE_PLACE, "true", `entry gate ${JSON.stringify(TEST_COMMAND)}`, "entry"],
    [
      "in a round",
      "true\n",
      `printf %s ${shellQuote(TAKES_THE_PLACE)} > tools/before.sh`,
      `gate ${JSON.stringify(TEST_COMMAND)} (iteration 1)`,
      "gate",
    ],
  ])(
    "a directory where the copy goes, %s, stops the run with its cause, and a resume reads the stop",
    async (...row) => {
      const [, script, afterAgent, step, kind] = row;
      const repo = newRepo({ "tools/before.sh": script });
      const { ran, id, state, status, swapCalls, fake } = await start(
        repo,
        {},
        { first: "sh tools/before.sh", afterAgent },
      );
      expect(ran.code, ran.stderr).toBe(EXIT_STOPPED);
      expect(state.stop).toEqual({
        stop: "terminal",
        cause: "report-error",
        step: `${step}: the JUnit report "junit.xml" cannot be kept: its copy cannot be written: ERR_FS_EISDIR`,
      });
      expect(state.steps.at(-1)).toMatchObject({ kind, command: TEST_COMMAND, exitCode: 0 });
      expect(state.inFlight).toBeNull();
      expect(state.squash).toBeNull();
      expect(swapCalls).toEqual([]);
      expect(status).toContain(`stop: terminal (report-error): ${state.stop?.step}\n`);
      const resumed = await runCli(["resume", id], repo, repo.env, fake.argv);
      expect(resumed.stderr + resumed.stdout).toContain("had already stopped");
      expect(readRunState(repo, id)).toEqual(state);
    },
  );

  test("a report behind a link that the setup command makes is not kept at entry, never after, and stops no run", async () => {
    const repo = newRepo({ ".gitignore": `${TEST_COVERAGE}\nout\nreports\n` });
    const { ports, kept, asked } = watched(repo);
    const run = fixtureRun(repo, {
      setup: "mkdir out && ln -s out reports",
      gates: [`${shellQuote(process.execPath)} ${shellQuote(RUNNER)} reports/junit.xml`],
      junit: ["reports/junit.xml"],
      testFirst: "never",
    });
    const state = await startRun(run, ports);
    expect(state.stop, ports.collected()).toMatchObject({ stop: "green" });
    expect(state.testFirst.command).toBe(0);
    expect(state.keptJunit).toEqual([null]);
    expect(kept).toEqual([{ not: "a directory above it is a symbolic link" }]);
    expect(asked).toEqual([[null]]);
  });

  /** A test file that ends the test command with `code` before it writes its report. */
  const ends = (code: number): StubStep => ({ write: "test/slug.test.mjs", content: `process.exit(${code});\n` });
  const RED = { write: "tools/before.sh", content: "exit 1\n" };
  const GREEN = { write: "tools/before.sh", content: "true\n" };

  test.each<[string, StubStep[]]>([
    ["the test command is red", [ends(1)]],
    ["a command before the test command is red", [ends(0), RED]],
  ])(
    "a report that is not there in a round where %s stops nothing: a fix turn follows, and the next round keeps it",
    async (_when, broken) => {
      const repo = newRepo({ "tools/before.sh": "true\n" });
      const stub = writeScenario({
        turns: [{ steps: broken }, { steps: [...BUILDS.steps, GREEN] }],
      });
      onTestFinished(stub.cleanup);
      const { ports, kept } = watched(repo);
      const run = fixtureRun(repo, {
        agent: stubAgentCommand(stub.path),
        gates: ["sh tools/before.sh", TEST_COMMAND],
        junit: [JUNIT],
        testFirst: "never",
      });
      const state = await startRun(run, ports);
      expect(state.stop, ports.collected()).toMatchObject({ stop: "green", step: "gate (iteration 2)" });
      expect(state.steps.map(({ kind }) => kind)).toContain("fix");
      // At entry and in the last round alone.
      expect(kept).toEqual([
        { digest: expect.any(String), bytes: expect.any(Number) },
        { digest: state.keptJunit?.[0], bytes: expect.any(Number) },
      ]);
    },
  );

  test("a report that is not there does not take the place of another stop of the same step", async () => {
    const repo = newRepo();
    const { ports, kept } = watched(repo);
    const stub = writeScenario({
      steps: [
        {
          write: "test/slug.test.mjs",
          content:
            'import { writeFileSync } from "node:fs";\nwriteFileSync("src/slug.mjs", "export const slug = 1;\\n");\nprocess.exit(0);\n',
        },
      ],
    });
    onTestFinished(stub.cleanup);
    const run = fixtureRun(repo, {
      agent: stubAgentCommand(stub.path),
      gates: [TEST_COMMAND],
      junit: [JUNIT],
      testFirst: "never",
    });
    const state = await startRun(run, ports);
    expect(state.stop, ports.collected()).toEqual({
      stop: "needs-person",
      cause: "gate-changed-files",
      step: `gate ${JSON.stringify(TEST_COMMAND)} (iteration 1): "src/slug.mjs" changed by the command`,
    });
    // At entry alone.
    expect(kept).toHaveLength(1);
  });
});

test("a run that the look at what git shows stopped after its swap check is squashed by a resume, which checks nothing again", async () => {
  const repo = newRepo();
  // The tag alone: the setting the form adds beside it stops the run after the turn.
  const [plant] =
    DELIVERED["a tag of the run's branch name on a commit with another calc.js"].plant.split(" && git config");
  const { ran, id, state, swapCalls, fake } = await start(
    repo,
    { report: report(head(repo)) },
    { afterAgent: `mkdir -p src && ${plant}` },
  );
  expect(ran.code).toBe(EXIT_STOPPED);
  expect(state.stop, ran.stderr).toMatchObject({ stop: "terminal", cause: "git-error" });
  expect(state.swap).toMatchObject({ kind: "checked", result: "proof" });
  expect(ran.stdout).toContain(
    `not squashed: put right what the stop names, then pharn-loop resume ${id} looks again\n`,
  );
  expect(ran.stdout).toContain("swap: proof; on the base: 1 assertion-failed, 1 passed\n");
  expect(swapCalls).toHaveLength(1);

  repo.git("tag", "--delete", state.branch);
  const resumed = await runCli(["resume", id], repo, repo.env, fake.argv);
  expect(resumed.code, resumed.stderr).toBe(EXIT_OK);
  expect(readRunState(repo, id)).toMatchObject({ stop: { stop: "green" }, swap: state.swap });
  expect(readRunState(repo, id).squash).not.toBeNull();
  expect(fake.calls().filter((call) => call.args[0] === "test")).toHaveLength(1);
});

/** calc.js with mul added. */
const CALC_MUL: StubStep = { write: "src/calc.js", content: `${VITEST_CALC}export const mul = (a, b) => a * b;\n` };

/** Each run starts vitest at entry, after the turn and on the base, and the real pharn-guard three times. */
const REAL_RUN_TIMEOUT_MS = 120_000;

describe("the swap check with the real pharn-guard and the real vitest", () => {
  const STOPPED = `${ON_THE_BASE}: tests-do-not-detect-change`;

  test.each<[string, StubStep[], { green: boolean; line: string }]>([
    [
      "a new test that fails on the base by an assertion",
      // sub is fixed for a case the base gets wrong, so its new test runs on the base and fails there.
      VITEST_FIX,
      { green: true, line: "swap: proof; on the base: 1 assertion-failed\n" },
    ],
    [
      "a new test that also passes on the base",
      PASSES_ON_THE_BASE,
      { green: false, line: "swap: tests-do-not-detect-change; on the base: 1 passed\n" },
    ],
    [
      "a new test that fails on the base only because the module it imports is not there",
      [
        { write: "src/mul.js", content: "export const mul = (a, b) => a * b;\n" },
        {
          write: "test/mul.test.js",
          content: vitestFile("mul", 'test("mul", () => {\n  expect(mul(2, 3)).toBe(6);\n});\n', "../src/mul.js"),
        },
      ],
      { green: true, line: "swap: no-proof (cannot-run); on the base: 1 cannot-run\n" },
    ],
    [
      // What a run that adds a function gets: pharn-guard reads "is not a function" as a test that could not run.
      "a new test that fails on the base only because the function it calls is not there",
      [
        CALC_MUL,
        {
          write: "test/mul.test.js",
          content: vitestFile("mul", 'test("mul", () => {\n  expect(mul(2, 3)).toBe(6);\n});\n'),
        },
      ],
      { green: true, line: "swap: no-proof (cannot-run); on the base: 1 cannot-run\n" },
    ],
    [
      "no changed test, and new lines an existing test runs",
      [
        {
          write: "src/calc.js",
          content: VITEST_CALC.replace("(a, b) => a + b;", "(a, b) => {\n  const sum = a + b;\n  return sum;\n};"),
        },
      ],
      { green: true, line: "swap: not-applicable (no-changed-test)\n" },
    ],
  ])(
    "%s",
    async (_name, steps, { green, line }) => {
      const repo = driverRepo(VITEST_BASE);
      onTestFinished(repo.cleanup);
      const parked = parkedWorktree(repo);
      const stub = writeScenario({ steps });
      onTestFinished(stub.cleanup);
      const argv = ["run", TASK, "--agent-command", stubAgentCommand(stub.path), ...VITEST_ARGS];
      const ran = await runCli(argv, repo, repo.env, pharnGuardArgv());
      const id = printedRunId(ran.stdout);
      const state = readRunState(repo, id);

      expect(state.stop, ran.stdout).toEqual(
        green
          ? { stop: "green", cause: "gate-passed", step: "gate (iteration 1)" }
          : { stop: "needs-person", cause: "tests-do-not-detect-change", step: STOPPED },
      );
      expect(ran.code).toBe(green ? EXIT_OK : EXIT_STOPPED);
      expect(state.squash === null).toBe(!green);
      expect(ran.stdout).toContain(line);
      expect((await runCli(["status", id], repo, repo.env, pharnGuardArgv())).stdout).toContain(line);

      // Nothing is left behind: the work tree is as the check before it left it, the base tree is gone with git's record
      // of it, and a worktree of the user's whose directory is away keeps its own record.
      const [check, swap] = state.steps.slice(-2);
      expect([check?.kind, swap?.kind]).toEqual(["check", "swap"]);
      expect(swap?.tree).toBe(check?.tree);
      expect(swap?.commit).toBe(check?.commit);
      expect(existsSync(swapPath(state.root))).toBe(false);
      const recorded = repo
        .git("worktree", "list", "--porcelain")
        .split("\n")
        .filter((text) => text.startsWith("worktree "));
      expect(recorded.sort()).toEqual([repo.dir, parked.path, state.root].map((path) => `worktree ${path}`).sort());
      expectParkedIntact(repo, parked);
    },
    REAL_RUN_TIMEOUT_MS,
  );

  describe("while the changed test runs on the base", () => {
    beforeAll(() => {
      if (!existsSync(BIN)) throw new Error(`${BIN} is missing: run \`pnpm build\` (\`pnpm test\` does it first)`);
    });

    test("Ctrl-C ends the tests there, and leaves no base tree, sandbox file or git directory", async () => {
      const { repo, parked, driver, exited, state, tests, made, asItIs } = await hangingOnTheBase();
      const before = asItIs();
      expect(made()).toEqual(["git", "sandbox"]);
      expect(existsSync(swapPath(state.root))).toBe(true);

      // Ctrl-C in a terminal reaches the driver's whole group.
      process.kill(-(driver.pid as number), "SIGINT");
      expect(await exited).toEqual([null, "SIGINT"]);
      expect(existsSync(swapPath(state.root))).toBe(false);
      expect(made()).toEqual([]);
      await waitFor(() => !isAlive(tests), "the test's process to be gone");
      // Nothing that still ended wrote there again.
      expect(existsSync(swapPath(state.root))).toBe(false);
      expect(asItIs()).toEqual(before);
      expectParkedIntact(repo, parked);
    }, 180_000);

    test("killed with pharn-guard, the driver leaves the tree: resume refuses while the tests run there, then checks again", async () => {
      const { repo, env, parked, driver, exited, id, state, tests, group, asItIs } = await hangingOnTheBase();
      const before = asItIs();
      killGroup(driver.pid);
      killGroup(state.inFlight?.pid);
      expect(await exited).toEqual([null, "SIGKILL"]);
      const step = state.inFlight?.pid as number;
      await waitFor(() => !isAlive(step), "pharn-guard's process to be gone");
      expect(existsSync(swapPath(state.root))).toBe(true);
      expect(isAlive(tests)).toBe(true);

      const refused = await runBinary(["resume", id], repo, endsSoon(env));
      expect(refused.code).toBe(EXIT_STOPPED);
      expect(refused.stderr).toContain(`it cannot tell whether its step ${ON_THE_BASE} left these running`);
      expect(isAlive(tests)).toBe(true);
      expect(existsSync(swapPath(state.root))).toBe(true);
      expect(asItIs()).toEqual(before);

      // A person ends them.
      killGroup(group);
      await waitFor(() => !isAlive(tests), "the test's process to be gone");
      const resumed = await runBinary(["resume", id], repo, env);
      expect(resumed.code, resumed.stderr).toBe(EXIT_OK);
      expect(resumed.stdout).toContain("stop: green (gate-passed): gate (iteration 1)\n");
      expect(resumed.stdout).toContain("swap: proof; on the base: 1 assertion-failed\n");
      expect(existsSync(swapPath(state.root))).toBe(false);
      const [check, swap] = readRunState(repo, id).steps.slice(-2);
      expect([check?.kind, swap?.kind]).toEqual(["check", "swap"]);
      expect(swap?.tree).toBe(check?.tree);
      const after = asItIs();
      expect(after.worktrees).toEqual(before.worktrees);
      expect(after.status).toBe("");
      expectParkedIntact(repo, parked);
    }, 180_000);
  });
});

/** Kills the process group `group` leads, when there is one. */
function killGroup(group: number | null | undefined): void {
  if (group == null) return;
  try {
    process.kill(-group, "SIGKILL");
  } catch {
    // It is gone.
  }
}

/**
 * A run of the built binary, a process group of its own, whose changed test hangs on the base code: it returns once the
 * test is there. The run has a temporary directory of its own, so what it makes there can be told from another's.
 */
async function hangingOnTheBase() {
  const repo = driverRepo(VITEST_BASE);
  onTestFinished(repo.cleanup);
  const parked = parkedWorktree(repo);
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "pharn-loop-hanging-")));
  onTestFinished(() => rmSync(scratch, { recursive: true, force: true }));
  const [marker, temporary] = [join(scratch, "hangs"), join(scratch, "tmp")];
  mkdirSync(temporary);
  const env = { ...repo.env, TMPDIR: temporary };
  const stub = writeScenario({ steps: vitestHangsOnBase(marker) });
  onTestFinished(stub.cleanup);
  const argv = ["run", TASK, "--agent-command", stubAgentCommand(stub.path), ...VITEST_ARGS];
  const options = { cwd: repo.dir, env, detached: true, stdio: "ignore" } as const;
  const driver: ChildProcess = spawn(process.execPath, [BIN, ...argv], options);
  const exited = once(driver, "exit");
  let step: number | null = null;
  let group: number | null = null;
  // Registered before any wait: one that fails must not leave the step or the tests, in groups of their own, running.
  onTestFinished(() => {
    killGroup(driver.pid);
    killGroup(step ?? recordedStep(repo));
    killGroup(group);
  });
  await waitFor(() => existsSync(marker), "the test to run on the base", 90_000);
  const tests = Number(readFileSync(marker, "utf8"));
  group = Number(execFileSync("ps", ["-o", "pgid=", "-p", String(tests)], { encoding: "utf8" }));
  const [id = ""] = readdirSync(fixtureRunsDir(repo));
  const state = readRunState(repo, id);
  expect(state.inFlight).toMatchObject({ kind: "swap", pid: expect.any(Number) });
  step = state.inFlight?.pid ?? null;
  return {
    ...{ repo, env, parked, driver, exited, id, state, tests, group },
    /** What the run's process made in its temporary directory and has not removed: a git directory, a sandbox's files. */
    made: (): string[] =>
      readdirSync(temporary)
        .flatMap((name) => /^pharn-loop-(git|sandbox)-/.exec(name)?.[1] ?? [])
        .sort(),
    /** What git says of the repository's worktrees, and of the run's. */
    asItIs: () => ({
      worktrees: repo
        .git("worktree", "list", "--porcelain")
        .split("\n")
        .filter((line) => line.startsWith("worktree ")),
      head: repo.git("-C", state.root, "rev-parse", "HEAD"),
      status: repo.git("-C", state.root, "status", "--porcelain"),
    }),
  };
}

/** The process id of the step the one run of `repo` records in flight, or null. */
function recordedStep(repo: FixtureRepo): number | null {
  try {
    const [id = ""] = readdirSync(fixtureRunsDir(repo));
    return readRunState(repo, id).inFlight?.pid ?? null;
  } catch {
    // No state yet, or one being written.
    return null;
  }
}
