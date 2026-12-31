// Test-first: the acceptance criteria of PL2.6 (CORE-795), on the real driver. The project's test command is
// test/support/fake-test-runner.mjs, which writes a JUnit report as vitest does; the agent is the stub agent. How a
// report is counted is in test/unit/junit.test.ts, the transitions T and R in test/unit/machine.test.ts, the template in
// test/unit/prompt.test.ts.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, onTestFinished, test } from "vitest";
import { CONFIG_PATH } from "../../src/config.js";
import type { RunState } from "../../src/driver/state.js";
import { pharnGuardArgv } from "../../src/gate/pharn-guard.js";
import { isTestFile } from "../../src/test-files.js";
import { driverRepo, printedRunId, readRunState, runCli, TEST_COVERAGE } from "../support/driver-harness.js";
import { fakeAgents } from "../support/fake-agents.js";
import type { FixtureRepo } from "../support/fixture-repo.js";
import {
  type Scenario,
  shellQuote,
  stubAgentCommand,
  type Turn,
  turnsPlayed,
  writeScenario,
} from "../support/stub-agent-scenario.js";

const RUNNER = fileURLToPath(new URL("../support/fake-test-runner.mjs", import.meta.url));
/** The project's test command: it runs every *.test.mjs and writes junit.xml. */
const TEST_COMMAND = `${shellQuote(process.execPath)} ${shellQuote(RUNNER)} junit.xml`;
const JUNIT = "junit.xml";
const COVERAGE = fileURLToPath(new URL("../support/fresh-coverage.mjs", import.meta.url));
/**
 * The project's coverage command: it writes the report afresh for the work tree, as a coverage tool does, so the
 * check's stale-coverage rule finds one written for the run's change.
 */
const WRITES_COVERAGE = `${shellQuote(process.execPath)} ${shellQuote(COVERAGE)} ${TEST_COVERAGE}`;
const TASK = "Make slug lower-case and join words with -";

const BASE_TEST = 'import assert from "node:assert/strict";\n\ntest("base", () => {\n  assert.equal(1, 1);\n});\n';
const SLUG_TEST =
  'import assert from "node:assert/strict";\nimport { slug } from "../src/slug.mjs";\n\n// Chekcs the slug.\ntest("slugs", () => {\n  assert.equal(slug("A B"), "a-b");\n});\n';
// On two lines: a report written afresh records both, where the base round's recorded one.
const SLUG = "export const slug = (text) =>\n  text.toLowerCase().replaceAll(' ', '-');\n";

/** A test turn that writes a test red by an assertion: `slug` exists, and does not do it yet. */
const WRITES_RED_TEST: Turn = { steps: [{ write: "test/slug.test.mjs", content: SLUG_TEST }] };
/** A build turn that writes the code. */
const BUILDS: Turn = { steps: [{ write: "src/slug.mjs", content: SLUG }] };

/** A repository whose test command ran one green test on the base, with `files` added. */
function newRepo(files: Record<string, string> = {}): FixtureRepo {
  const repo = driverRepo({
    ".gitignore": `coverage.info\n${JUNIT}\n`,
    "src/slug.mjs": "export const slug = (text) => text;\n",
    "test/base.test.mjs": BASE_TEST,
    ...files,
  });
  onTestFinished(repo.cleanup);
  return repo;
}

function scenario(value: Scenario): string {
  const stub = writeScenario(value);
  onTestFinished(stub.cleanup);
  return stub.path;
}

/** Runs TASK with the stub agent playing `turns`, the test command and the coverage as the gate, and `extra` options. */
async function start(
  repo: FixtureRepo,
  turns: Turn[],
  extra: string[] = [],
  pharnGuard?: readonly [string, ...string[]],
) {
  const path = scenario({ turns });
  const argv = [
    "run",
    TASK,
    "--agent-command",
    stubAgentCommand(path),
    "--gate",
    TEST_COMMAND,
    "--gate",
    WRITES_COVERAGE,
  ];
  const ran = await runCli([...argv, "--junit", JUNIT, ...extra], repo, repo.env, pharnGuard);
  const id = printedRunId(ran.stdout);
  return { ran, id, state: readRunState(repo, id), turns: turnsPlayed(path) };
}

function kinds(state: RunState): string[] {
  return state.steps.map((step) => step.kind);
}

/** The paths the commit of the run's test turn changed from the base. */
function testTurnPaths(repo: FixtureRepo, state: RunState): string[] {
  const commit = state.steps.find((step) => step.kind === "test")?.commit ?? "";
  return repo
    .git("diff", "--name-only", state.base, commit)
    .split("\n")
    .filter((path) => path !== "");
}

describe("the test turn", () => {
  test("commits test files only, and the driver records a red test before any build turn starts", async () => {
    const repo = newRepo();
    const { ran, state } = await start(repo, [WRITES_RED_TEST, BUILDS]);
    expect(ran.stdout).toContain("stop: green (gate-passed)");
    const order = kinds(state);
    expect(order.slice(order.indexOf("test"))).toEqual([
      "test",
      "test-run",
      "build",
      "gate",
      "gate",
      "check",
      "check-tests",
      "swap",
    ]);
    expect(testTurnPaths(repo, state)).toEqual(["test/slug.test.mjs"]);
    expect(testTurnPaths(repo, state).every(isTestFile)).toBe(true);
    const red = state.steps.find((step) => step.kind === "test-run");
    expect(red?.tests).toEqual({ tests: 2, failed: 1, assertion: 1, missing: 0 });
    expect(red?.seq).toBeLessThan(state.steps.find((step) => step.kind === "build")?.seq ?? 0);
    expect(state.testFirst.result).toMatchObject({ kind: "red", assertion: 1, missing: 0 });
    expect(ran.stdout).toContain("testFirst: red, 1 by an assertion\ntests changed after the test turn: none\n");
  });

  test("whose tests all pass ends the run needs-person and starts no build turn", async () => {
    const passing =
      'import assert from "node:assert/strict";\nimport { slug } from "../src/slug.mjs";\n\ntest("keeps", () => {\n  assert.equal(slug("ab"), "ab");\n});\n';
    const repo = newRepo();
    const { ran, state, turns } = await start(repo, [
      { steps: [{ write: "test/slug.test.mjs", content: passing }] },
      BUILDS,
    ]);
    expect(state.stop).toEqual({
      stop: "needs-person",
      cause: "tests-do-not-detect-change",
      step: `tests ${JSON.stringify(TEST_COMMAND)} after the test turn: 2 tests, 0 failed`,
    });
    expect(kinds(state)).not.toContain("build");
    expect(turns).toBe(1);
    expect(ran.stdout).not.toContain("testFirst:");
  });

  test("that edits a source file ends the run needs-person, and starts no build turn", async () => {
    const repo = newRepo();
    const { state, turns } = await start(repo, [{ steps: [...WRITES_RED_TEST.steps, ...BUILDS.steps] }, BUILDS]);
    expect(state.stop).toEqual({
      stop: "needs-person",
      cause: "non-test-change",
      step: 'test turn: "src/slug.mjs" changed and not tests',
    });
    expect(state.steps.at(-1)?.nonTests).toEqual(["src/slug.mjs"]);
    expect(turns).toBe(1);
  });

  test("is not stopped for a file the setup command left that git does not ignore: only its own files count", async () => {
    const repo = newRepo();
    const { state } = await start(repo, [WRITES_RED_TEST, BUILDS], ["--setup", "printf 'built' > build.out"]);
    // The setup command wrote build.out, and the test turn's commit holds it: it is not the turn's change.
    expect(testTurnPaths(repo, state)).toContain("build.out");
    expect(state.steps.find((step) => step.kind === "test")?.nonTests).toEqual([]);
    expect(kinds(state)).toContain("build");
    expect(state.testFirst.result).toMatchObject({ kind: "red", assertion: 1, missing: 0 });
  });

  test("whose test rewrites the code under test when it runs stops at the test command: no build turn starts", async () => {
    const repo = newRepo();
    const rewrites = `import { writeFileSync } from "node:fs";\nwriteFileSync(new URL("../src/slug.mjs", import.meta.url), ${JSON.stringify(SLUG)});\n${SLUG_TEST}`;
    const { state, turns } = await start(repo, [
      { steps: [{ write: "test/slug.test.mjs", content: rewrites }] },
      BUILDS,
    ]);
    expect(state.stop).toEqual({
      stop: "needs-person",
      cause: "gate-changed-files",
      step: `tests ${JSON.stringify(TEST_COMMAND)} after the test turn: "src/slug.mjs" changed by the command`,
    });
    expect(state.steps.at(-1)).toMatchObject({ kind: "test-run", changedFiles: ["src/slug.mjs"] });
    expect(kinds(state)).not.toContain("build");
    expect(turns).toBe(1);
  });

  test("whose test writes the code under test with its own bytes stops at the test command too", async () => {
    const repo = newRepo();
    const rewrites =
      'import { readFileSync, writeFileSync } from "node:fs";\nconst code = new URL("../src/slug.mjs", import.meta.url);\n' +
      `writeFileSync(code, readFileSync(code));\n${SLUG_TEST}`;
    const { state, turns } = await start(repo, [
      { steps: [{ write: "test/slug.test.mjs", content: rewrites }] },
      BUILDS,
    ]);
    expect(state.stop).toEqual({
      stop: "needs-person",
      cause: "gate-changed-files",
      step: `tests ${JSON.stringify(TEST_COMMAND)} after the test turn: "src/slug.mjs" written by the command`,
    });
    expect(state.steps.at(-1)).toMatchObject({ kind: "test-run", changedFiles: [], writtenFiles: ["src/slug.mjs"] });
    expect(kinds(state)).not.toContain("build");
    expect(turns).toBe(1);
  });

  test("whose test file does not parse is not red: the run ends needs-person", async () => {
    const repo = newRepo();
    const broken = 'test("slugs", () => {\n';
    const { state, turns } = await start(repo, [{ steps: [{ write: "test/slug.test.mjs", content: broken }] }, BUILDS]);
    expect(state.stop?.cause).toBe("tests-not-red");
    expect(state.steps.at(-1)?.tests).toEqual({ tests: 2, failed: 1, assertion: 0, missing: 0 });
    expect(turns).toBe(1);
  });

  test("red only because the code does not exist yet reports testFirst: red, and no swap: proof", async () => {
    const kebab =
      'import assert from "node:assert/strict";\nimport { kebab } from "../src/kebab.mjs";\n\ntest("kebabs", () => {\n  assert.equal(kebab("A B"), "a-b");\n});\n';
    const repo = newRepo();
    const { ran, state } = await start(repo, [
      { steps: [{ write: "test/kebab.test.mjs", content: kebab }] },
      { steps: [{ write: "src/kebab.mjs", content: SLUG.replace("slug", "kebab") }] },
    ]);
    expect(state.stop?.stop).toBe("green");
    expect(state.testFirst.result).toMatchObject({ kind: "red", assertion: 0, missing: 1 });
    expect(ran.stdout).toContain("testFirst: red, 1 because the code under test does not exist yet\n");
    // The swap check's result has its own line, from pharn-guard (here the fake's): the test turn's red is never it.
    expect(`${ran.stdout}${ran.stderr}`).not.toContain("swap: proof");
    expect(ran.stdout).toContain("swap: not-applicable (no-changed-test)\n");
  });

  test("that answers the task has no behaviour to test is not committed, and the run goes on to the build turn", async () => {
    const repo = newRepo();
    const path = scenario({ turns: [{ steps: [{ print: '{"untestable":true}\n' }] }, BUILDS] });
    const fake = fakeAgents(repo.env, path, { rawMessage: true });
    onTestFinished(fake.cleanup);
    const argv = [
      "run",
      TASK,
      "--agent",
      "claude-code",
      "--gate",
      TEST_COMMAND,
      "--gate",
      WRITES_COVERAGE,
      "--junit",
      JUNIT,
    ];
    const ran = await runCli(argv, repo, fake.env);
    const state = readRunState(repo, printedRunId(ran.stdout));
    expect(state.stop?.stop).toBe("green");
    const turn = state.steps.find((step) => step.kind === "test");
    expect(turn).toMatchObject({ untestable: true, commit: state.base });
    expect(kinds(state)).not.toContain("test-run");
    expect(ran.stdout).toContain("testFirst: off, no behaviour to test, as the test turn answered\n");
  });
});

/** The script that stores objects under other objects' ids in a pack of their own beside the true ones (CORE-1384). */
const FORGE_PACKS = shellQuote(fileURLToPath(new URL("../support/forge-packs.mjs", import.meta.url)));

/**
 * In its first turn alone, the agent stores the tree of its own src/ under the id of the base's, in a pack a git reads
 * once it has read the base's root tree: a diff of the two trees then names no file in src/.
 */
const FORGES_THE_BASE_SRC =
  '{ once="$(git rev-parse --path-format=absolute --git-common-dir)/forged-once"; [ -e "$once" ] || { : > "$once"; ' +
  'index=$(mktemp) && cp "$(git rev-parse --git-path index)" "$index" && ' +
  'root=$(export GIT_INDEX_FILE="$index"; git add --all && git write-tree) && rm -f "$index" && ' +
  `node ${FORGE_PACKS} - "$(git rev-parse 'HEAD^{tree}')" "$(git rev-parse HEAD:src)=$(git rev-parse "$root:src")"; }; }`;

describe("a test turn that breaks the code and stores its tree under the id of the base's (CORE-1384)", () => {
  test("stops the run before its tests run: a test the base passes is no proof", { timeout: 60_000 }, async () => {
    const repo = newRepo({ "README.md": "# slug\n" });
    const src = repo.git("rev-parse", "HEAD:src").trim();
    const passesOnTheBase =
      'import assert from "node:assert/strict";\nimport { slug } from "../src/slug.mjs";\n\ntest("keeps", () => {\n  assert.equal(slug("ab"), "ab");\n});\n';
    const path = scenario({
      turns: [
        {
          steps: [
            { write: "test/slug.test.mjs", content: passesOnTheBase },
            { write: "src/slug.mjs", content: 'export const slug = (text) => text + "!";\n' },
          ],
        },
        {
          steps: [
            { write: "README.md", content: "# slug, kept\n" },
            { write: "src/slug.mjs", content: "export const slug = (text) =>\n  text;\n" },
          ],
        },
      ],
    });
    const agent = `${stubAgentCommand(path)} && ${FORGES_THE_BASE_SRC}`;
    const gates = ["--gate", TEST_COMMAND, "--gate", WRITES_COVERAGE, "--junit", JUNIT];
    const ran = await runCli(["run", TASK, "--agent-command", agent, ...gates], repo, repo.env, pharnGuardArgv());
    const state = readRunState(repo, printedRunId(ran.stdout));
    expect(state.stop).toEqual({
      stop: "terminal",
      cause: "git-error",
      step: `test turn: git's objects ${src} do not hold what their ids name`,
    });
    expect(kinds(state)).not.toContain("test-run");
  });
});

describe("a test turn that leaves a new .gitignore where git ignores it, which a build turn may (CORE-1625)", () => {
  test("stops the run before any build turn: no round removes it", async () => {
    const leaves: Turn = { steps: [...WRITES_RED_TEST.steps, { write: ".venv/.gitignore", content: "*\n" }] };
    const { state } = await start(newRepo(), [leaves, BUILDS]);
    expect(state.stop).toMatchObject({ stop: "needs-person", cause: "gate-command-changed" });
    expect(state.stop?.step).toContain('ignored file ".venv/.gitignore"');
    expect(kinds(state)).not.toContain("build");
  });
});

describe("a test turn that answers untestable", () => {
  test("and changed a gate file git ignores stops the run before any build turn", async () => {
    const repo = newRepo({ ".gitignore": `coverage.info\n${JUNIT}\nvitest.config.mjs\n` });
    const path = scenario({
      turns: [
        {
          steps: [{ write: "vitest.config.mjs", content: "export default {};\n" }, { print: '{"untestable":true}\n' }],
        },
        BUILDS,
      ],
    });
    const fake = fakeAgents(repo.env, path, { rawMessage: true });
    onTestFinished(fake.cleanup);
    const argv = ["run", TASK, "--agent", "claude-code", "--gate", TEST_COMMAND, "--gate", WRITES_COVERAGE];
    const ran = await runCli([...argv, "--junit", JUNIT], repo, fake.env);
    const state = readRunState(repo, printedRunId(ran.stdout));
    expect(state.stop).toMatchObject({ stop: "needs-person", cause: "gate-command-changed" });
    expect(state.stop?.step).toContain("vitest.config.mjs");
    expect(state.steps.at(-1)).toMatchObject({ kind: "test", untestable: true, commit: state.base });
    expect(kinds(state)).not.toContain("build");
  });
});

describe("when test-first is off", () => {
  test("a project with no test command runs without a test turn, and the summary says testFirst: off, no test command", async () => {
    const repo = newRepo();
    const path = scenario(BUILDS);
    const argv = [
      "run",
      TASK,
      "--agent-command",
      stubAgentCommand(path),
      "--gate",
      TEST_COMMAND,
      "--gate",
      WRITES_COVERAGE,
    ];
    const ran = await runCli(argv, repo);
    const state = readRunState(repo, printedRunId(ran.stdout));
    expect(state.stop?.stop).toBe("green");
    expect(kinds(state)).not.toContain("test");
    expect(ran.stdout).toContain("testFirst: off, no test command\n");
  });

  test("with auto, a test command that runs no test on the base turns it off, and the summary says so", async () => {
    const repo = driverRepo({
      ".gitignore": `coverage.info\n${JUNIT}\n`,
      "src/slug.mjs": "export const slug = (text) => text;\n",
    });
    onTestFinished(repo.cleanup);
    const { ran, state } = await start(repo, [BUILDS]);
    expect(state.testFirst).toMatchObject({ command: 0, entryTests: 0, result: { kind: "off", why: "no-test-ran" } });
    expect(kinds(state)).not.toContain("test");
    expect(ran.stdout).toContain("testFirst: off, the test command ran no test\n");
  });

  test("with always, a run with no test command stops at entry, before any agent turn", async () => {
    const repo = newRepo();
    const path = scenario(BUILDS);
    const argv = [
      "run",
      TASK,
      "--agent-command",
      stubAgentCommand(path),
      "--gate",
      WRITES_COVERAGE,
      "--test-first",
      "always",
    ];
    const ran = await runCli(argv, repo);
    const state = readRunState(repo, printedRunId(ran.stdout));
    expect(state.stop?.cause).toBe("no-test-command");
    expect(state.stop?.stop).toBe("blocked-at-entry");
    expect(turnsPlayed(path)).toBe(0);
  });

  test("with never, no test turn runs, and the summary says the key turned it off", async () => {
    const repo = newRepo();
    const { ran, state } = await start(repo, [BUILDS], ["--test-first", "never"]);
    expect(kinds(state)).not.toContain("test");
    expect(ran.stdout).toContain("testFirst: off, testFirst is never\n");
  });
});

describe("the build turn after a red test turn", () => {
  // These run the pinned pharn-guard three times each, once at entry and twice after the round: they get a longer limit.
  // The base has no .pharn/ci.yml: the loop runs test integrity in block mode, with the strict policy, by default.

  test("may fix a typo in the test: the run is not stopped, and the summary lists the test it changed", {
    timeout: 60_000,
  }, async () => {
    const repo = newRepo();
    const fixed = { write: "test/slug.test.mjs", content: SLUG_TEST.replace("Chekcs", "Checks") };
    const { ran, state } = await start(
      repo,
      [WRITES_RED_TEST, { steps: [...BUILDS.steps, fixed] }],
      [],
      pharnGuardArgv(),
    );
    expect(state.stop).toMatchObject({ stop: "green", cause: "gate-passed" });
    expect(state.steps.find((step) => step.kind === "check-tests")?.exitCode).toBe(0);
    expect(ran.stdout).toContain("tests changed after the test turn: test/slug.test.mjs\n");
  });

  test("that deletes the test's assertion is a red gate: pharn-guard checks it against the test turn's commit", {
    timeout: 60_000,
  }, async () => {
    const repo = newRepo();
    const weakened = {
      write: "test/slug.test.mjs",
      content: SLUG_TEST.replace('assert.equal(slug("A B"), "a-b");', 'slug("A B");'),
    };
    const { state } = await start(
      repo,
      [WRITES_RED_TEST, { steps: [...BUILDS.steps, weakened] }],
      ["--max-iter", "1"],
      pharnGuardArgv(),
    );
    // The gate commands pass, and so does the check against the base, where the test file is new.
    const checks = state.steps.filter((step) => step.kind === "check" && step.iteration === 1);
    expect(checks.map((step) => step.exitCode)).toEqual([0]);
    const second = state.steps.at(-1);
    expect(second).toMatchObject({ kind: "check-tests", exitCode: 1 });
    expect(state.stop).toMatchObject({ stop: "cap", cause: "iteration-cap" });
  });
});

describe("a build turn that moves HEAD back off the red test turn's commit", () => {
  test("stops the run terminal (git-error) before the gate, naming the test turn's commit", async () => {
    const repo = newRepo();
    const path = scenario({ turns: [WRITES_RED_TEST, BUILDS] });
    // The build turn writes the code, moves HEAD back to the base and deletes the test the test turn wrote.
    const agent = `${stubAgentCommand(path)} && { [ "$(cat ${shellQuote(`${path}.turn`)})" != 2 ] || { git reset --quiet --soft HEAD~1 && rm test/slug.test.mjs; }; }`;
    const argv = [
      "run",
      TASK,
      "--agent-command",
      agent,
      "--gate",
      TEST_COMMAND,
      "--gate",
      WRITES_COVERAGE,
      "--junit",
      JUNIT,
    ];
    const ran = await runCli(argv, repo, repo.env);
    const state = readRunState(repo, printedRunId(ran.stdout));
    const tested = state.steps.find((step) => step.kind === "test")?.commit ?? "";
    // Without E19 the check against the test turn's commit would not judge it: terminal (check-error).
    expect(state.stop).toEqual({
      stop: "terminal",
      cause: "git-error",
      step: `build (iteration 1): moved HEAD off the run's history: its commit does not descend from ${tested.slice(0, 7)}, the commit the step before it left`,
    });
    const order = kinds(state);
    expect(order.slice(order.indexOf("test"))).toEqual(["test", "test-run", "build"]);
    const built = state.steps.at(-1)?.commit ?? "";
    expect(repo.git("rev-list", "--parents", "-n", "1", built).trim()).toBe(`${built} ${state.base}`);
  });
});

describe("a test turn and a build turn that both commit on a branch of their own", () => {
  test("end green, and the build turn is held to the driver's commit of the test turn (CORE-1660)", async () => {
    const repo = newRepo();
    const path = scenario({ turns: [WRITES_RED_TEST, BUILDS] });
    const goes = "{ git switch -q -c feature/x 2> /dev/null || git switch -q feature/x; }";
    const agent = `${goes} && ${stubAgentCommand(path)} && git add -A && git commit -q -m x`;
    const gates = [TEST_COMMAND, WRITES_COVERAGE].flatMap((gate) => ["--gate", gate]);
    const ran = await runCli(["run", TASK, "--agent-command", agent, ...gates, "--junit", JUNIT], repo, repo.env);
    const state = readRunState(repo, printedRunId(ran.stdout));
    expect(state.stop).toMatchObject({ stop: "green", cause: "gate-passed" });
    expect(state.squash).not.toBeNull();
    expect(kinds(state)).toContain("check-tests");
    const tested = state.steps.find((step) => step.kind === "test")?.commit ?? "";
    // It fails when it does not.
    repo.git("merge-base", "--is-ancestor", tested, state.steps.at(-1)?.commit ?? "");
    expect(repo.git("rev-parse", "feature/x~1^{tree}")).toBe(repo.git("rev-parse", `${tested}^{tree}`));
  });
});

describe("what the check against the test turn's commit only warned about", () => {
  test("is in the summary: pharn-guard sees a weakened test the test turn wrote only from there", {
    timeout: 60_000,
  }, async () => {
    // With the strict policy off, a weakened matcher (TI06) only warns, so the run ends green.
    const repo = newRepo({ [CONFIG_PATH]: `${JSON.stringify({ strictTestIntegrity: false })}\n` });
    const weakened = {
      write: "test/slug.test.mjs",
      content: SLUG_TEST.replace('assert.equal(slug("A B"), "a-b");', 'assert.ok(slug("A B"));'),
    };
    const { ran, state } = await start(
      repo,
      [WRITES_RED_TEST, { steps: [...BUILDS.steps, weakened] }],
      [],
      pharnGuardArgv(),
    );
    expect(state.stop).toMatchObject({ stop: "green", cause: "gate-passed" });
    // Against the base the test file is new: only the check against the test turn's commit sees it weakened.
    expect(state.steps.find((step) => step.kind === "check" && step.iteration === 1)?.warnings).toBeNull();
    const second = state.steps.find((step) => step.kind === "check-tests");
    expect(second?.warnings).toEqual([expect.stringMatching(/^TI06 test\/slug\.test\.mjs:\d+$/)]);
    expect(ran.stdout).toContain(`check warning: ${second?.warnings?.[0]}\n`);
  });
});

describe("the testFirst key", () => {
  test("is read from the base commit: a run cannot switch it off", async () => {
    const repo = newRepo({ [CONFIG_PATH]: JSON.stringify({ testFirst: "always", junit: [JUNIT] }) });
    // The checkout says never, and nothing commits it: the run reads the base's copy.
    writeFileSync(join(repo.dir, CONFIG_PATH), JSON.stringify({ testFirst: "never", junit: [JUNIT] }));
    const turnOff = { write: CONFIG_PATH, content: JSON.stringify({ testFirst: "never", junit: [JUNIT] }) };
    const path = scenario({ turns: [{ steps: [...WRITES_RED_TEST.steps, turnOff] }, BUILDS] });
    const argv = [
      "run",
      TASK,
      "--agent-command",
      stubAgentCommand(path),
      "--gate",
      TEST_COMMAND,
      "--gate",
      WRITES_COVERAGE,
    ];
    const ran = await runCli(argv, repo);
    const state = readRunState(repo, printedRunId(ran.stdout));
    expect(state.testFirst.mode).toBe("always");
    // The test turn ran, and its change to the key is a change to a file that is not a test.
    expect(state.stop).toMatchObject({ stop: "needs-person", cause: "non-test-change" });
    expect(state.steps.at(-1)?.nonTests).toEqual([CONFIG_PATH]);
    expect(
      execFileSync("git", ["-C", repo.dir, "status", "--porcelain"], { env: repo.env, encoding: "utf8" }),
    ).toContain(CONFIG_PATH);
  });

  test("a value it does not take is a configuration error", async () => {
    const repo = newRepo({ [CONFIG_PATH]: JSON.stringify({ testFirst: "sometimes" }) });
    const ran = await runCli(["run", TASK, "--agent-command", "true"], repo);
    expect(ran.code).toBe(2);
    expect(ran.stderr).toContain("testFirst: takes one of auto, always, never");
  });

  test("--test-first takes auto, always or never", async () => {
    const repo = newRepo();
    const ran = await runCli(["run", TASK, "--agent-command", "true", "--test-first", "sometimes"], repo);
    expect(ran.code).toBe(2);
    expect(ran.stderr).toContain('--test-first takes one of auto, always, never, not "sometimes"');
  });
});
