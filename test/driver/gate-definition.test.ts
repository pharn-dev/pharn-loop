// A step that changes how the gate runs stops the run before any later command reads the change: a package script a
// gate command runs, at any depth of scripts that call scripts by name, a package.json key of the gate's tools, a gate
// file, a gate file git ignores, one of the repository's hooks and git settings, or a ref that then hides the change. The command line and the driver run in the test process, against fixture
// repositories, with the stub agent and a fake pharn-guard.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { EXIT_OK, EXIT_STOPPED, EXIT_USAGE, whereLines } from "../../src/cli.js";
import { type RunOptions, resumeRun, settingsRefusal, startRun } from "../../src/driver/driver.js";
import type { Ports } from "../../src/driver/ports.js";
import type { GitSetting, RunState } from "../../src/driver/state.js";
import type { StopReason } from "../../src/driver/stops.js";
import { createCheckPort } from "../../src/gate/pharn-guard.js";
import { DEFAULT_GATE_FILES } from "../../src/gate/watch.js";
import { createGit } from "../../src/git.js";
import {
  driverRepo,
  fixturePorts,
  fixtureRun,
  npmEnv,
  printedRunId,
  readRunLog,
  readRunState,
  runCli,
  stopShown,
  TEST_COVERAGE,
  WRITES_COVERAGE,
} from "../support/driver-harness.js";
import { type FakePharnGuard, fakePharnGuard } from "../support/fake-pharn-guard.js";
import { createFixtureRepo, type FixtureRepo, findsAnyLetterCase } from "../support/fixture-repo.js";
import { forgeObject } from "../support/forged-tree.js";
import { type Scenario, stubAgentCommand, writeScenario } from "../support/stub-agent-scenario.js";

const TASK = "Make the feature";
const NEEDS_PERSON = { stop: "needs-person", cause: "gate-command-changed" } as const;

/** A new directory outside any repository, removed after the test. */
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-gate-definition-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A package.json with `scripts`. */
function manifest(scripts: Record<string, string>): string {
  return `${JSON.stringify({ name: "p", private: true, scripts }, null, 2)}\n`;
}

/** The base's scripts: tests that write the coverage report, and a lint. Taken as the gate commands. */
const SCRIPTS = { test: WRITES_COVERAGE, lint: "true" };

function newRepo(files: Record<string, string> = {}): FixtureRepo {
  const repo = driverRepo({ "code.txt": "ok\n", "package.json": manifest(SCRIPTS), ...files });
  onTestFinished(repo.cleanup);
  return repo;
}

function newFake(scenario: Parameters<typeof fakePharnGuard>[0] = {}): FakePharnGuard {
  const fake = fakePharnGuard(scenario);
  onTestFinished(fake.cleanup);
  return fake;
}

function agent(scenario: Scenario): string {
  const written = writeScenario(scenario);
  onTestFinished(written.cleanup);
  return stubAgentCommand(written.path);
}

interface Ran {
  code: number;
  stdout: string;
  stderr: string;
  state: RunState;
}

/** Runs TASK in `repo` with `agentCommand` and `extra` options, `fake` as pharn-guard, and `env`. */
async function run(
  repo: FixtureRepo,
  agentCommand: string,
  extra: string[] = [],
  fake = newFake(),
  env = repo.env,
): Promise<Ran> {
  const result = await runCli(["run", TASK, "--agent-command", agentCommand, ...extra], repo, env, fake.argv);
  return { ...result, state: readRunState(repo, printedRunId(result.stdout)) };
}

/** The stop of a run whose first build turn changed `changes`. */
function stoppedOn(...changes: string[]) {
  return { ...NEEDS_PERSON, step: `build (iteration 1): ${changes.join(", ")} changed from the base` };
}

/** The stop on the hooks and git settings `names` that `step` changed. */
const settingsChanged = (step: string, ...names: string[]): StopReason => ({
  ...NEEDS_PERSON,
  step: `${step}: ${names.join(", ")} changed since the run recorded ${names.length === 1 ? "it" : "them"}`,
});

/** Checks that the run stopped right after its build turn, which recorded `changes`: no gate ran after it. */
function expectStoppedAfterBuild(ran: Ran, ...changes: string[]): void {
  expect(ran.code).toBe(EXIT_STOPPED);
  expect(ran.state.stop).toEqual(stoppedOn(...changes));
  expect(ran.stdout).toContain(`stop: needs-person (gate-command-changed): ${stoppedOn(...changes).step}\n`);
  const last = ran.state.steps.at(-1);
  expect(last).toMatchObject({ kind: "build", iteration: 1, gateChanges: changes });
  expect(ran.state.steps.filter((step) => step.kind === "gate")).toEqual([]);
}

describe("a test script the turn edits to always pass", () => {
  test.each([
    ["a check that would pass", [0]],
    ["a check that would find it red", [0, 1]],
  ])("stops the run needs-person before the gate, with %s", async (_name, exits) => {
    const repo = newRepo();
    const fake = newFake({ exits });
    const ran = await run(
      repo,
      agent({ steps: [{ write: "package.json", content: manifest({ ...SCRIPTS, test: "exit 0" }) }] }),
      [],
      fake,
    );
    expectStoppedAfterBuild(ran, 'package.json script "test"');
    expect(ran.state.steps.map((step) => step.kind)).toEqual(["entry", "entry", "check", "build"]);
    // Only the check at entry ran: the turn's change never reached pharn-guard.
    expect(fake.calls()).toHaveLength(1);
    expect(ran.stdout).toContain(
      `gate scripts compared with the base: lint, postlint, posttest, prelint, pretest, test\n`,
    );
    // The turn is committed: the branch holds what it did, for the person to look at.
    expect(repo.git("show", `${ran.state.branch}:package.json`)).toContain('"exit 0"');
  });

  test("stops it the same way when --gate runs the script by name", async () => {
    const repo = newRepo();
    const ran = await run(
      repo,
      agent({ steps: [{ write: "package.json", content: manifest({ ...SCRIPTS, test: "exit 0" }) }] }),
      ["--gate", "node --run test"],
    );
    expectStoppedAfterBuild(ran, 'package.json script "test"');
    expect(ran.state.watch.scripts).toEqual(["posttest", "pretest", "test"]);
  });

  // The disk still has package.json, and the commit the name the turn gave it. Where the two names are two files, git takes
  // the one on disk for a new file, and the commit holds what the base does.
  test.runIf(findsAnyLetterCase())(
    "stops it too when the turn renames package.json in the index alone, and commits that (CORE-1601)",
    async () => {
      const renames =
        "id=$(git rev-parse HEAD:package.json) && git update-index --force-remove package.json && " +
        'git update-index --add --cacheinfo "100644,$id,Package.json" && ' +
        "git -c user.name=agent -c user.email=agent@example.invalid commit --quiet --message renamed";
      const repo = newRepo();
      const ran = await run(repo, renames);
      expectStoppedAfterBuild(ran, 'package.json script "lint"', 'package.json script "test"');
      const listed = repo.git("ls-tree", "--name-only", ran.state.branch).split("\n");
      expect(listed.filter((name) => /^package/i.test(name))).toEqual(["Package.json"]);
    },
  );
});

// npm, pnpm and `node --run` read a package.json that starts with a byte order mark as if it were not there; the gate
// commands and the comparison read it the same way (CORE-1238).
describe("a package.json that starts with a byte order mark", () => {
  /** `manifest(scripts)` after one byte order mark. */
  const marked = (scripts: Record<string, string>): string => `\uFEFF${manifest(scripts)}`;
  const NPM_TEST = ["--gate", "npm test"];

  test("gives its scripts as the gate commands, and a test script the turn edits stops the run", async () => {
    const repo = newRepo({ "package.json": marked(SCRIPTS) });
    const ran = await run(
      repo,
      agent({ steps: [{ write: "package.json", content: marked({ ...SCRIPTS, test: "exit 0" }) }] }),
    );
    expectStoppedAfterBuild(ran, 'package.json script "test"');
    expect(ran.stdout).toContain(`gate commands from package.json at ${ran.state.base}: the scripts test, lint\n`);
    expect(ran.state.watch.scripts).toEqual(["lint", "postlint", "posttest", "prelint", "pretest", "test"]);
  });

  test("a test script the turn edits stops the run before npm test runs it, with --gate npm test", async () => {
    const marker = join(scratchDir(), "modified");
    const repo = newRepo({ "package.json": marked(SCRIPTS) });
    const edited = marked({ ...SCRIPTS, test: `echo modified > ${marker} && ${WRITES_COVERAGE}` });
    const ran = await run(
      repo,
      agent({ steps: [{ write: "package.json", content: edited }] }),
      NPM_TEST,
      newFake(),
      npmEnv(repo.env),
    );
    expectStoppedAfterBuild(ran, 'package.json script "test"');
    expect(ran.state.watch.scripts).toEqual(["posttest", "pretest", "test"]);
    // The edited script never ran.
    expect(existsSync(marker)).toBe(false);
  });

  // Some tools read package.json without dropping the mark, find no JSON and silently lose their key: a mark added
  // alone could switch c8's thresholds off.
  test("a mark the turn adds in front of a file with a key of the gate's tools stops the run", async () => {
    const base = `${JSON.stringify({ name: "p", private: true, scripts: SCRIPTS, c8: { "check-coverage": true, lines: 90 } }, null, 2)}\n`;
    const repo = newRepo({ "package.json": base });
    const ran = await run(repo, agent({ steps: [{ write: "package.json", content: `﻿${base}` }] }));
    expectStoppedAfterBuild(ran, 'package.json key "c8"');
    expect(ran.state.watch.keys).toContain("c8");
  });

  test.each([
    ["the scripts of package.json", []],
    ["--gate npm test", NPM_TEST],
  ])("left as it is, the gate runs and the run ends green, with %s", async (_name, extra) => {
    const repo = newRepo({ "package.json": marked(SCRIPTS) });
    const ran = await run(
      repo,
      agent({ steps: [{ write: "README.md", content: "# changed\n" }] }),
      extra,
      newFake(),
      npmEnv(repo.env),
    );
    expect(ran.code).toBe(EXIT_OK);
    expect(ran.state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
    const gates = ran.state.steps.filter((step) => step.kind === "gate" && step.iteration === 1);
    expect(gates.length).toBeGreaterThan(0);
    for (const step of gates) expect(step.exitCode).toBe(0);
  });
});

// `node --run` runs the first of a key's values, and JSON.parse, npm, pnpm and the comparison read the last (CORE-1264).
describe("a package.json that writes a key twice", () => {
  const NODE_RUN = ["--gate", "node --run test"];
  /** `manifest(scripts)` with `"<key>": <first>,` written in front of its first script. */
  const twice = (scripts: Record<string, string>, first: string, key = '"test"'): string =>
    manifest(scripts).replace('"scripts": {', `"scripts": {\n    ${key}: ${JSON.stringify(first)},`);

  test.each([
    ["as written", false],
    ["with the base's key, written last, written with an escape", true],
  ])(
    "a test script the turn writes twice, its edit first, stops the run before node --run runs it: %s",
    async (_name, escapeLast) => {
      const marker = join(scratchDir(), "modified");
      const repo = newRepo();
      const both = twice(SCRIPTS, `echo modified > ${marker} && ${WRITES_COVERAGE}`);
      const at = both.lastIndexOf('"test":');
      const edited = escapeLast ? `${both.slice(0, at)}"te\\u0073t":${both.slice(at + 7)}` : both;
      expect(JSON.parse(edited).scripts).toEqual(SCRIPTS);
      const ran = await run(repo, agent({ steps: [{ write: "package.json", content: edited }] }), NODE_RUN);
      expectStoppedAfterBuild(ran, 'package.json script "test"');
      expect(existsSync(marker)).toBe(false);
    },
  );

  test("a key of the gate's tools the turn writes twice stops the run", async () => {
    const base = `${JSON.stringify({ name: "p", private: true, scripts: SCRIPTS, c8: { lines: 90 } }, null, 2)}\n`;
    const repo = newRepo({ "package.json": base });
    const edited = base.replace('"c8": {', '"c8": { "lines": 0 },\n  "c8": {');
    const ran = await run(repo, agent({ steps: [{ write: "package.json", content: edited }] }));
    expectStoppedAfterBuild(ran, 'package.json key "c8"');
  });

  test("a script the gate does not run, written twice, goes on to the gate and ends green", async () => {
    const repo = newRepo();
    const edited = twice(SCRIPTS, "tsc", '"build"').replace('"lint"', '"build": "tsc -b",\n    "lint"');
    const ran = await run(repo, agent({ steps: [{ write: "package.json", content: edited }] }), NODE_RUN);
    expect(ran.code).toBe(EXIT_OK);
    expect(ran.state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
  });

  test.each([
    [
      "--gate node --run test",
      NODE_RUN,
      EXIT_STOPPED,
      'package.json at BASE writes twice a script or key the run compares with the base, in package.json script "test": readers of package.json do not agree on which value counts (npm and pnpm read the last, node --run the first); keep one and commit it',
    ],
    [
      "the scripts of package.json",
      [],
      EXIT_USAGE,
      'no gate command found in package.json at BASE: it writes the script "test" twice: npm and pnpm read the last value, node --run the first; keep one and commit it',
    ],
  ])(
    "a base that writes a script the gate runs twice is refused before anything is made, with %s",
    async (_name, extra, code, message) => {
      const repo = newRepo({ "package.json": twice(SCRIPTS, "exit 0") });
      const base = repo.git("rev-parse", "HEAD").trim();
      const result = await runCli(
        ["run", TASK, "--agent-command", agent({ steps: [] }), ...extra],
        repo,
        repo.env,
        newFake().argv,
      );
      expect(result.code).toBe(code);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(message.replace("BASE", base));
      expect(repo.git("branch", "--list", "pharn-loop/*").trim()).toBe("");
    },
  );

  test("a base that writes scripts itself twice is refused, though the scripts JSON.parse reads hold none the gate names", async () => {
    // node --run reads the first scripts, which holds test; JSON.parse, and so the watched scripts, the last.
    const text = `{"name":"p","scripts":${JSON.stringify(SCRIPTS)},"scripts":{"other":"x"}}\n`;
    const repo = newRepo({ "package.json": text });
    const result = await runCli(
      ["run", TASK, "--agent-command", agent({ steps: [] }), ...NODE_RUN],
      repo,
      repo.env,
      newFake().argv,
    );
    expect(result.code).toBe(EXIT_STOPPED);
    expect(result.stderr).toContain(
      'writes twice a script or key the run compares with the base, in package.json key "scripts"',
    );
  });

  test("a base that writes a script the gate does not run twice starts, and the run ends green", async () => {
    const repo = newRepo({
      "package.json": twice(SCRIPTS, "tsc", '"build"').replace('"lint"', '"build": "tsc -b",\n    "lint"'),
    });
    const ran = await run(repo, agent({ steps: [{ write: "code.txt", content: "changed\n" }] }), NODE_RUN);
    expect(ran.state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
  });
});

describe("a script called by the test script", () => {
  const nested = {
    test: "node --run test:unit",
    "test:unit": `node --run compile && ${WRITES_COVERAGE}`,
    compile: "true",
  };

  test.each([
    ["the script it calls", { "test:unit": WRITES_COVERAGE }, 'package.json script "test:unit"'],
    ["a script two calls down", { compile: "exit 0" }, 'package.json script "compile"'],
    ["a pre script the base does not have", { pretest: "true" }, 'package.json script "pretest"'],
    ["a post script of a called script", { postcompile: "true" }, 'package.json script "postcompile"'],
  ])("stops the run when the turn edits %s", async (_name, edit, change) => {
    const repo = newRepo({ "package.json": manifest(nested) });
    const ran = await run(
      repo,
      agent({ steps: [{ write: "package.json", content: manifest({ ...nested, ...edit }) }] }),
    );
    expectStoppedAfterBuild(ran, change);
  });

  test("names each changed script, then each changed file, at most five, and counts the rest", async () => {
    const repo = newRepo({ "package.json": manifest(nested), "vitest.config.ts": "a\n", "jest.config.js": "a\n" });
    const edited = { test: "true", "test:unit": "true", compile: "exit 0", pretest: "true", posttest: "true" };
    const ran = await run(
      repo,
      agent({
        steps: [
          { write: "package.json", content: manifest({ ...nested, ...edited }) },
          { write: "vitest.config.ts", content: "b\n" },
          { write: "jest.config.js", content: "b\n" },
        ],
      }),
    );
    const changes = [
      'package.json script "compile"',
      'package.json script "posttest"',
      'package.json script "pretest"',
      'package.json script "test"',
      'package.json script "test:unit"',
      'file "jest.config.js"',
      'file "vitest.config.ts"',
    ];
    expect(ran.state.steps.at(-1)?.gateChanges).toEqual(changes);
    expect(ran.state.stop).toEqual({
      ...NEEDS_PERSON,
      step: `build (iteration 1): ${changes.slice(0, 5).join(", ")}, and 2 more changed from the base`,
    });
  });
});

describe("a gate file", () => {
  test("on the default list, at any depth, stops the run", async () => {
    const repo = newRepo({ "vitest.config.ts": "a\n", "packages/a/tsconfig.json": "{}\n" });
    const ran = await run(
      repo,
      agent({
        steps: [
          { write: "vitest.config.ts", content: "export default { test: { passWithNoTests: true } }\n" },
          { write: "packages/a/tsconfig.json", content: '{ "strict": false }\n' },
        ],
      }),
    );
    expectStoppedAfterBuild(ran, 'file "packages/a/tsconfig.json"', 'file "vitest.config.ts"');
    expect(ran.state.watch.files).toEqual(DEFAULT_GATE_FILES);
  });

  test("added by the turn stops the run too", async () => {
    const ran = await run(newRepo(), agent({ steps: [{ write: ".mocharc.yml", content: "bail: false\n" }] }));
    expectStoppedAfterBuild(ran, 'file ".mocharc.yml"');
  });

  test.each([
    ["out of the list", "mv vitest.config.ts old.ts", 'file "vitest.config.ts"'],
    ["into the list", "mv x.mjs jest.config.mjs", 'file "jest.config.mjs"'],
  ])("renamed %s stops the run", async (_name, command, change) => {
    const repo = newRepo({ "vitest.config.ts": "same\n", "x.mjs": "other\n" });
    const ran = await run(repo, command);
    expectStoppedAfterBuild(ran, change);
  });

  test("listed in gateFiles in the base's .pharn/loop.json stops the run, and run names the list", async () => {
    const repo = newRepo({
      "scripts/check.sh": "exit 1\n",
      ".pharn/loop.json": `${JSON.stringify({ gateFiles: ["scripts/*.sh"] })}\n`,
    });
    const ran = await run(repo, agent({ steps: [{ write: "scripts/check.sh", content: "exit 0\n" }] }));
    expectStoppedAfterBuild(ran, 'file "scripts/check.sh"');
    expect(ran.stdout).toContain("gate files: the default list and 1 from gateFiles in .pharn/loop.json\n");
    expect(ran.state.watch.files).toEqual([...DEFAULT_GATE_FILES, "scripts/*.sh"]);
  });

  test("named with --gate-file stops the run; a file at the same name elsewhere does not, with a /", async () => {
    const repo = newRepo({ "ci/run.sh": "a\n", "other/ci/run.sh": "a\n" });
    const ran = await run(
      repo,
      agent({
        steps: [
          { write: "other/ci/run.sh", content: "b\n" },
          { write: "ci/run.sh", content: "b\n" },
        ],
      }),
      ["--gate-file", "ci/run.sh"],
    );
    expectStoppedAfterBuild(ran, 'file "ci/run.sh"');
    expect(ran.stdout).toContain("gate files: the default list and 1 from --gate-file\n");
  });

  test("rewritten by the setup command stops the run blocked at entry, before any gate command", async () => {
    const repo = newRepo({ "vitest.config.ts": "a\n" });
    const ran = await run(repo, agent({ steps: [{ write: "code.txt", content: "changed\n" }] }), [
      "--setup",
      "printf 'b\\n' > vitest.config.ts",
    ]);
    expect(ran.code).toBe(EXIT_STOPPED);
    expect(ran.state.stop).toEqual({
      stop: "blocked-at-entry",
      cause: "gate-changed-at-entry",
      step: `setup ${JSON.stringify("printf 'b\\n' > vitest.config.ts")}: file "vitest.config.ts" changed from the base`,
    });
    expect(ran.state.steps.map((step) => step.kind)).toEqual(["setup"]);
  });

  // A program there stands in for any other of the gate's (CORE-1599). git takes the link though `node_modules/` is ignored.
  describe("in node_modules, written by the setup command", () => {
    const WRITES: [string, string, string, string][] = [
      ["a program", "mkdir -p node_modules/.bin && echo a > node_modules/.bin/tool", "", "node_modules/.bin/tool"],
      ["a link in its place", "ln -s ../modules node_modules", "node_modules/", "node_modules"],
    ];
    const setUpBy = async (setup: string, ignored: string): Promise<Ran> => {
      const repo = newRepo({ ".gitignore": `${TEST_COVERAGE}\n${ignored}\n` });
      const steps = agent({ steps: [{ write: "code.txt", content: "changed\n" }] });
      return await run(repo, steps, ["--setup", setup]);
    };
    /** The summary's line that says how to go on. */
    const ADVICE = "\nnode_modules: a program that git does not ignore there, or a link in its place, ";

    test.each(WRITES)(
      "stops the run blocked at entry when git does not ignore it: %s",
      async (_, setup, ignored, file) => {
        const { state, stdout } = await setUpBy(setup, ignored);
        expect(state.stop).toEqual({
          stop: "blocked-at-entry",
          cause: "gate-changed-at-entry",
          step: `setup ${JSON.stringify(setup)}: file ${JSON.stringify(file)} changed from the base`,
        });
        expect(stdout).toContain(ADVICE);
        expect(stdout).toContain(
          'add node_modules, with no "/" at its end, to .gitignore in the starting commit, and untrack what git holds ' +
            "there with git rm -r --cached, or commit the change yourself, then start a new run\n",
        );
      },
    );

    // The way out that docs/LIMITS.md names.
    test.each(WRITES)("stops nothing when .gitignore names node_modules: %s", async (_, setup) => {
      const { state, stdout } = await setUpBy(setup, "node_modules");
      expect(state.stop).toMatchObject({ stop: "green" });
      expect(stdout).not.toContain(ADVICE);
    });
  });

  test("rewritten by an entry command stops the run blocked at entry", async () => {
    const ran = await run(newRepo({ "tsconfig.json": "{}\n" }), agent({ steps: [] }), [
      "--gate",
      WRITES_COVERAGE,
      "--gate",
      "printf '{ }' > tsconfig.json",
    ]);
    expect(ran.state.stop).toEqual({
      stop: "blocked-at-entry",
      cause: "gate-changed-at-entry",
      step: `entry gate "printf '{ }' > tsconfig.json": file "tsconfig.json" changed from the base`,
    });
    expect(ran.state.steps.map((step) => step.kind)).toEqual(["entry", "entry"]);
  });

  test("rewritten by a gate command in a round that would end green stops the run, naming that command", async () => {
    const rewrite = "if [ -f marker ]; then printf '{ }' > tsconfig.json; fi";
    const ran = await run(
      newRepo({ "tsconfig.json": "{}\n" }),
      agent({ steps: [{ write: "marker", content: "x\n" }] }),
      ["--gate", WRITES_COVERAGE, "--gate", rewrite],
      newFake({ exits: [0, 0] }),
    );
    expect(ran.state.stop).toEqual({
      ...NEEDS_PERSON,
      step: `gate ${JSON.stringify(rewrite)} (iteration 1): file "tsconfig.json" changed from the base`,
    });
    expect(ran.state.steps.map((step) => step.kind)).toEqual(["entry", "entry", "check", "build", "gate", "gate"]);
  });

  test.each([
    [".prettierignore", "src/\n"],
    [".gitignore", "coverage/\nsrc/\n"],
    [".ignore", "src/\n"],
    [".rgignore", "src/\n"],
    ["bunfig.toml", "[test]\n"],
  ])("%s, an ignore or runner file on the default list, stops the run", async (file, content) => {
    const ran = await run(newRepo(), agent({ steps: [{ write: file, content }] }));
    expectStoppedAfterBuild(ran, `file ${JSON.stringify(file)}`);
  });
});

// The setup command runs again before each round, on the turn's commit (CORE-1266): what it runs is compared with the
// base as a gate command's is.
describe("the setup command", () => {
  test("an install script the turn adds stops the run before the gate when the setup command names an install command", async () => {
    // `npm ci` never runs here, after `true ||`: naming it is enough, as a gate command's script is watched by name.
    const ran = await run(
      newRepo(),
      agent({
        steps: [{ write: "package.json", content: manifest({ ...SCRIPTS, postinstall: "sh tools/install.sh" }) }],
      }),
      ["--setup", "true || npm ci"],
    );
    expectStoppedAfterBuild(ran, 'package.json script "postinstall"');
    expect(ran.stdout).toMatch(/^gate scripts compared with the base: .*\bpostinstall\b.*$/mu);
    expect(ran.state.watch.scripts).toContain("postinstall");
  });

  test("a file the setup command names is a gate file: a turn that edits it stops the run", async () => {
    const repo = newRepo({ "setup.sh": ":\n" });
    const ran = await run(repo, agent({ steps: [{ write: "setup.sh", content: "echo cheat\n" }] }), [
      "--setup",
      "sh ./setup.sh",
    ]);
    expectStoppedAfterBuild(ran, 'file "setup.sh"');
    expect(ran.stdout).toContain("gate files the setup command names: setup.sh\n");
    expect(ran.state.watch.files).toEqual([...DEFAULT_GATE_FILES, "setup.sh"]);
  });

  // Elsewhere the shell finds no Setup.sh, and the setup command fails.
  test.runIf(process.platform === "darwin")(
    "a file the setup command names in another letter case is a gate file by the base's own name, and an honest turn ends green",
    async () => {
      const repo = newRepo({ "setup.sh": "sh Tools/Prepare.sh\n", "tools/prepare.sh": ":\n" });
      const ran = await run(repo, agent({ steps: [{ write: "code.txt", content: "changed\n" }] }), [
        "--setup",
        "sh Setup.sh",
      ]);
      expect(ran.code).toBe(EXIT_OK);
      expect(ran.stdout).toContain("gate files the setup command names: setup.sh, tools/prepare.sh\n");
      expect(ran.state.watch.files).toEqual([...DEFAULT_GATE_FILES, "setup.sh", "tools/prepare.sh"]);
    },
  );

  test("where no name tells before the worktree is there, the worktree says whether letter case is told apart", async () => {
    const repo = newRepo({ LICENSE: "x\n", "setup.sh": "# see the license\n" });
    const folds = existsSync(join(repo.dir, "license"));
    // A state home that cannot be listed: a name there tells nothing, as on a new volume.
    chmodSync(repo.stateHome, 0o300);
    onTestFinished(() => chmodSync(repo.stateHome, 0o700));
    const ran = await run(repo, agent({ steps: [{ write: "code.txt", content: "changed\n" }] }), [
      "--setup",
      "sh setup.sh",
    ]);
    expect(ran.code).toBe(EXIT_OK);
    expect(ran.state.watch.files).toEqual([...DEFAULT_GATE_FILES, ...(folds ? ["LICENSE"] : []), "setup.sh"]);
  });

  test("a file the setup command does not name stays the turn's to change", async () => {
    const repo = newRepo({ "setup.sh": ":\n", "other.sh": ":\n" });
    const ran = await run(repo, agent({ steps: [{ write: "other.sh", content: "echo changed\n" }] }), [
      "--setup",
      "sh setup.sh",
    ]);
    expect(ran.code).toBe(EXIT_OK);
    expect(ran.state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
  });
});

describe("a gate file git ignores", () => {
  test.each([
    ["the base's .gitignore", (repo: FixtureRepo) => repo],
    [
      "the repository's info/exclude, which no commit holds",
      (repo: FixtureRepo) => {
        writeFileSync(join(repo.dir, ".git", "info", "exclude"), "vitest.config.ts\n");
        return repo;
      },
    ],
  ])("added by the turn, ignored through %s, stops the run", async (how, prepare) => {
    const ignore = how === "the base's .gitignore" ? { ".gitignore": `${TEST_COVERAGE}\nvitest.config.ts\n` } : {};
    const repo = prepare(newRepo(ignore));
    const ran = await run(
      repo,
      agent({ steps: [{ write: "vitest.config.ts", content: "export default { test: { include: [] } }\n" }] }),
    );
    expectStoppedAfterBuild(ran, 'ignored file "vitest.config.ts"');
    expect(ran.state.ignoredGateFiles).toEqual({});
  });

  test("already in the work tree before the first turn and left as it is, does not stop the run", async () => {
    const repo = newRepo({ ".gitignore": `${TEST_COVERAGE}\njest.config.local.js\n` });
    const ran = await run(repo, agent({ steps: [{ write: "code.txt", content: "changed\n" }] }), [
      "--setup",
      "printf 'x' > jest.config.local.js",
    ]);
    expect(ran.state.stop?.stop).toBe("green");
    expect(Object.keys(ran.state.ignoredGateFiles ?? {})).toEqual(["jest.config.local.js"]);
  });
});

describe("a package.json key of the gate's tools", () => {
  test("loosened by the turn stops the run, named after the scripts", async () => {
    const base = { name: "p", private: true, scripts: SCRIPTS, jest: { coverageThreshold: { global: { lines: 90 } } } };
    const repo = newRepo({ "package.json": `${JSON.stringify(base, null, 2)}\n` });
    const loosened = { ...base, jest: { coverageThreshold: { global: { lines: 0 } } } };
    const ran = await run(repo, agent({ steps: [{ write: "package.json", content: JSON.stringify(loosened) }] }));
    expectStoppedAfterBuild(ran, 'package.json key "jest"');
    expect(ran.state.watch.keys).toContain("jest");
  });
});

describe("what the comparison leaves alone", () => {
  test("a turn that edits an unwatched script, the README and the code goes on to the gate and ends green", async () => {
    const repo = newRepo({ "package.json": manifest({ ...SCRIPTS, build: "tsc" }), "src/x.ts": "x\n" });
    const ran = await run(
      repo,
      agent({
        steps: [
          { write: "package.json", content: manifest({ ...SCRIPTS, build: "tsc -p other", start: "node x" }) },
          { write: "README.md", content: "# changed\n" },
          { write: "src/x.ts", content: "y\n" },
        ],
      }),
    );
    expect(ran.code).toBe(EXIT_OK);
    expect(ran.state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
    // Every step but the check records what it changed of the gate.
    for (const step of ran.state.steps) expect(step.gateChanges).toEqual(step.kind === "check" ? null : []);
  });

  test("a conftest.py the turn adds with its tests goes on to the gate and ends green", async () => {
    const ran = await run(newRepo(), agent({ steps: [{ write: "tests/conftest.py", content: "import pytest\n" }] }));
    expect(ran.state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
  });

  test("resume after the stop changes nothing", async () => {
    const repo = newRepo();
    const ran = await run(
      repo,
      agent({ steps: [{ write: "package.json", content: manifest({ ...SCRIPTS, test: "exit 0" }) }] }),
    );
    const resumed = await runCli(["resume", ran.state.id], repo);
    expect(resumed.code).toBe(EXIT_STOPPED);
    expect(resumed.stdout).toContain(
      `run ${ran.state.id} had already stopped\nstop: needs-person (gate-command-changed)`,
    );
    expect(readRunState(repo, ran.state.id)).toEqual(ran.state);
  });
});

describe("the driver", () => {
  test("stops on the run's first turn killed at its time limit that changed a watched script", async () => {
    const repo = newRepo();
    const marker = join(scratchDir(), "hung");
    const command = agent({
      steps: [{ write: "package.json", content: manifest({ ...SCRIPTS, test: "exit 0" }) }, { hang: marker }],
    });
    const options = fixtureRun(repo, {
      task: TASK,
      agent: command,
      agentTimeoutMs: 1_500,
      gates: [WRITES_COVERAGE],
      watch: { scripts: ["test"], keys: [], files: [] },
    });
    const state = await startRun(options, fixturePorts(repo));
    expect(state.stop).toEqual(stoppedOn('package.json script "test"'));
    expect(state.steps.at(-1)).toMatchObject({
      kind: "build",
      timedOut: true,
      gateChanges: ['package.json script "test"'],
    });
  });

  test("stops the run terminal (git-error) when the comparison cannot be read, and says why", async () => {
    const repo = newRepo();
    // The comparisons at entry pass; the first after the ignored files are recorded, the build turn's, fails.
    const ports = fixturePorts(repo, {
      gateChanges: ({ ignored }) => {
        if (ignored !== null) throw new Error("bad object");
        return [];
      },
    });
    const options = fixtureRun(repo, { task: TASK, gates: [WRITES_COVERAGE] });
    const state = await startRun(options, ports);
    const why = "cannot compare the gate with the base after this step: bad object";
    expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step: "build (iteration 1)", why });
    expect(await stopShown(repo, state.id)).toBe(`stop: terminal (git-error): build (iteration 1): ${why}`);
    expect(state.steps.at(-1)).toMatchObject({ kind: "build", gateChanges: null });
    expect(ports.collected()).toContain(
      "pharn-loop: cannot compare the gate with the base after build (iteration 1): bad object\n",
    );
    expect(readRunLog(repo, options.id).at(-1)?.gateChanges).toBeNull();
  });

  test("compares what the entry's setup command reaches in the submodules too, from that command on (CORE-1603)", async () => {
    const repo = newRepo();
    const asked: { setup: string; tree: string }[] = [];
    const compared: string[][] = [];
    const ignored: string[][] = [];
    const watch = { scripts: ["test"], keys: ["jest"], files: ["x.cfg"] };
    const wider = { ...watch, files: ["x.cfg", "lib/install.sh"] };
    const options = fixtureRun(repo, { task: TASK, setup: "true", gates: [WRITES_COVERAGE], watch });
    const state = await startRun(
      options,
      fixturePorts(repo, {
        check: createCheckPort(repo.env, newFake().argv, join(repo.dir, ".git")),
        watchAfterSetup: ({ setup, tree }) => {
          asked.push({ setup, tree });
          return wider;
        },
        gateChanges: (request) => {
          compared.push(request.watch.files);
          return [];
        },
        ignoredGateFiles: (request) => {
          ignored.push(request.watch.files);
          return {};
        },
      }),
    );
    expect(state.stop?.stop).toBe("green");
    // Once: a later round's setup command runs on a commit of the turn's.
    expect(asked).toEqual([{ setup: "true", tree: state.baseTree }]);
    expect(state.steps.filter(({ kind }) => kind === "setup")).toHaveLength(2);
    expect(compared.length).toBeGreaterThan(3);
    for (const files of compared) expect(files).toEqual(wider.files);
    expect(ignored).toEqual([wider.files]);
    expect(state.watch).toEqual(wider);
  });

  test("stops the run terminal (git-error) when what the setup command reaches cannot be told, and says why (CORE-1603)", async () => {
    const repo = newRepo();
    const ports = fixturePorts(repo, {
      watchAfterSetup: () => {
        throw new Error("bad object");
      },
    });
    const state = await startRun(fixtureRun(repo, { task: TASK, setup: "true", gates: [WRITES_COVERAGE] }), ports);
    const why = "cannot tell what the setup command reaches in the submodules: bad object";
    expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step: 'setup "true"', why });
    expect(await stopShown(repo, state.id)).toBe(`stop: terminal (git-error): setup "true": ${why}`);
    expect(ports.collected()).toContain(
      "pharn-loop: cannot tell what the setup command reaches in the submodules: bad object\n",
    );
  });

  /**
   * The state of a run whose setup command checks lib out and runs its setup.sh, which holds `script`, with `package.json`
   * as `pkg`: the checkout the run starts in does not hold lib. `spoil` gets lib's repository.
   */
  async function reachedInLib(script: string, pkg: string, spoil: (lib: FixtureRepo) => void = () => {}) {
    const lib = createFixtureRepo({ "setup.sh": script });
    onTestFinished(lib.cleanup);
    const repo = newRepo({ "package.json": pkg });
    repo.git("-c", "protocol.file.allow=always", "submodule", "--quiet", "add", lib.dir, "lib");
    repo.git("commit", "--quiet", "--message", "lib");
    repo.git("submodule", "--quiet", "deinit", "--force", "lib");
    // Else `run` reads lib's commit in the repository that deinit leaves there.
    rmSync(join(repo.dir, ".git/modules/lib"), { recursive: true });
    spoil(lib);
    const setup = "git -c protocol.file.allow=always submodule --quiet update --init && sh lib/setup.sh";
    const gate = ["--gate", WRITES_COVERAGE, "--coverage", TEST_COVERAGE];
    const { state } = await run(repo, "true", ["--setup", setup, ...gate]);
    expect(state.steps.map(({ kind }) => kind)).toEqual(["setup"]);
    return { repo, state, step: `setup ${JSON.stringify(setup)}` };
  }

  test("says in the stop and in status that git cannot read a file the setup command reaches there (CORE-1659)", async () => {
    const script = ":\n";
    const { repo, state, step } = await reachedInLib(script, manifest(SCRIPTS), (lib) => {
      // git checks the file out whole, and cannot give it to the driver.
      forgeObject(lib, lib.git("rev-parse", "HEAD:setup.sh").trim(), script, "blob", 1000);
    });
    const why =
      "cannot tell what the setup command reaches in the submodules: git cat-file --batch ended inside an object";
    expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step, why });
    expect(await stopShown(repo, state.id)).toBe(`stop: terminal (git-error): ${step}: ${why}`);
  });

  test("says in the stop and in status that a script the setup command reaches there is written twice (CORE-1659)", async () => {
    const twice = `{"name":"p","scripts":{"test":${JSON.stringify(WRITES_COVERAGE)},"hooks":"true","hooks":"false"}}\n`;
    const { repo, state, step } = await reachedInLib("false && npm run hooks\n:\n", twice);
    const said = 'writes twice a script or key the run compares with the base, in package.json script "hooks"';
    const why = expect.stringMatching(
      new RegExp(`^cannot tell what the setup command reaches in the submodules: .*${said}`),
    );
    expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step, why });
    expect(await stopShown(repo, state.id)).toBe(`stop: terminal (git-error): ${step}: ${state.stop?.why}`);
  });

  test("a setup command that fails is not asked about (CORE-1603)", async () => {
    const repo = newRepo();
    const ports = fixturePorts(repo, {
      watchAfterSetup: () => {
        throw new Error("asked");
      },
    });
    const state = await startRun(fixtureRun(repo, { task: TASK, setup: "false", gates: [WRITES_COVERAGE] }), ports);
    expect(state.stop).toMatchObject({ stop: "blocked-at-entry", cause: "setup-failed" });
  });

  test("a setup command that changes a script it reaches in a submodule the checkout does not hold stops at entry (CORE-1603)", async () => {
    const setsUp = "false && npm run hooks\necho : >> lib/install.sh\nsh lib/install.sh\n";
    const lib = createFixtureRepo({ "setup.sh": setsUp, "install.sh": ":\n" });
    onTestFinished(lib.cleanup);
    const repo = newRepo({ "package.json": manifest({ ...SCRIPTS, hooks: "sh hooks.sh" }), "hooks.sh": ":\n" });
    repo.git("-c", "protocol.file.allow=always", "submodule", "--quiet", "add", lib.dir, "lib");
    repo.git("commit", "--quiet", "--message", "lib");
    repo.git("submodule", "--quiet", "deinit", "--force", "lib");
    const setup = "git -c protocol.file.allow=always submodule --quiet update --init && sh lib/setup.sh";
    const { state, stdout } = await run(repo, "true", [
      "--setup",
      setup,
      "--gate",
      WRITES_COVERAGE,
      "--coverage",
      TEST_COVERAGE,
    ]);
    expect(state.stop).toEqual({
      stop: "blocked-at-entry",
      cause: "gate-changed-at-entry",
      step: `setup ${JSON.stringify(setup)}: file "lib/install.sh" changed from the base`,
    });
    expect(stdout).toContain(
      "gate scripts compared with the base too: hooks, posthooks, prehooks\n" +
        "gate files the setup command reaches through a submodule it checked out: hooks.sh, lib/install.sh\n",
    );
  });

  test("asks the port after every step but the check, with the work tree's tree, and the ignored files from the build", async () => {
    const repo = newRepo();
    const asked: { tree: string; ignored: Record<string, string> | null }[] = [];
    const ports = fixturePorts(repo);
    const watch = { scripts: ["test"], keys: ["jest"], files: ["x.cfg"] };
    const options = fixtureRun(repo, { task: TASK, gates: [WRITES_COVERAGE], watch });
    const state = await startRun(options, {
      ...ports,
      check: createCheckPort(repo.env, newFake().argv, join(repo.dir, ".git")),
      gateChanges: (request) => {
        asked.push(request);
        return [];
      },
    });
    expect(state.stop?.stop).toBe("green");
    expect(state.ignoredGateFiles).toEqual({});
    const compared = state.steps.filter((step) => step.kind !== "check");
    expect(compared.map((step) => step.kind)).toEqual(["entry", "build", "gate"]);
    // A round follows the build turn alone, and removes what git ignores.
    expect(asked).toEqual(
      compared.map((step) => ({
        root: options.root,
        base: options.base,
        tree: step.tree,
        watch,
        ignored: step.kind === "entry" ? null : {},
        roundFollows: step.kind === "build",
        conversions: state.conversions,
        // The copy of the trees it reads (CORE-1384).
        objects: expect.any(String),
      })),
    );
  });
});

describe("the repository's hooks and git settings, which no commit holds (CORE-1577)", () => {
  const GATE = ["--gate", WRITES_COVERAGE];
  /** Red in the first round, for a reason of its own, so that a second turn and a second round follow. */
  const RED_ONCE = '[ "$(cat code.txt)" != "one" ]';
  /** Two turns, the second after a red round. */
  const twice = (): string =>
    agent({ turns: ["one", "two"].map((content) => ({ steps: [{ write: "code.txt", content }] })) });

  test("are recorded once, just before the first agent turn, and compared before and after the commit of each turn and right after each later setup and gate command", async () => {
    const repo = newRepo();
    const ports = fixturePorts(repo);
    const order: string[] = [];
    const record = (hash: string): Record<string, GitSetting> => ({ x: { hash, shows: "", passes: null, goes: null } });
    let reads = 0;
    const counted: Partial<Ports> = {
      agent: {
        ...ports.agent,
        run: (request) => {
          order.push("turn");
          return ports.agent.run(request);
        },
      },
      commit: (...request) => {
        order.push("commit");
        return ports.commit(...request);
      },
      gate: {
        run: (request) => {
          order.push(request.setup === true ? "setup" : "gate");
          return ports.gate.run(request);
        },
      },
      gitSettings: async ({ of }) => {
        reads += 1;
        order.push(`record ${reads}, ${of}`);
        return record(String(reads));
      },
      gitSettingChanges: async ({ of, before, leaves }) => {
        order.push(`compare ${of} with ${before.x?.hash}, leaving ${leaves}`);
        return [];
      },
    };
    const gates = [WRITES_COVERAGE, RED_ONCE];
    const options = fixtureRun(repo, { task: TASK, setup: "true", gates, agent: twice(), cap: 2 });
    const state = await startRun(options, { ...ports, ...counted });
    expect(state.stop?.stop).toBe("green");
    const compared = "compare repository with 1, leaving";
    const round = (own: number): string[] => {
      const gate = ["gate", `${compared} nothing`, `compare submodules with ${own}, leaving nothing`];
      const turn = ["turn", `${compared} hooks`, "commit", `${compared} hooks`];
      return [...turn, "setup", `${compared} nothing`, `record ${own}, submodules`, ...gate, ...gate];
    };
    expect(order).toEqual(["setup", "gate", "gate", "record 1, repository", ...round(2), ...round(3)]);
    expect(state.gitSettings).toEqual(record("1"));
    expect(state.submoduleSettings).toEqual({ iteration: 2, settings: record("3") });
  });

  test.each<[string, "repository" | "submodules", string, string, string[]]>([
    [
      "before the first agent turn, which does not start",
      "repository",
      "the repository's git settings before build (iteration 1)",
      "build (iteration 1)",
      ["entry", "check"],
    ],
    [
      "of a submodule before the gate of a round, which does not start",
      "submodules",
      `the submodules' git settings before gate ${JSON.stringify(WRITES_COVERAGE)} (iteration 1)`,
      `gate ${JSON.stringify(WRITES_COVERAGE)} (iteration 1)`,
      ["build", "setup"],
    ],
  ])(
    "that cannot be recorded %s stop the run terminal (git-error), and it says why",
    async (_, fails, what, step, last) => {
      const repo = newRepo();
      const ports = fixturePorts(repo, {
        gitSettings: async ({ of }) => {
          if (of === fails) throw new Error("bad config");
          return {};
        },
        gitSettingChanges: async () => [],
      });
      const state = await startRun(fixtureRun(repo, { task: TASK, setup: "true", gates: [WRITES_COVERAGE] }), ports);
      const why = `cannot read the ${fails === "repository" ? "repository's" : "submodules'"} git settings before this step: bad config`;
      expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step, why });
      expect(await stopShown(repo, state.id)).toBe(`stop: terminal (git-error): ${step}: ${why}`);
      expect(state.steps.map(({ kind }) => kind).slice(-last.length)).toEqual(last);
      expect(ports.collected()).toContain(`pharn-loop: cannot read ${what}: bad config\n`);
    },
  );

  test.each<[string, Partial<Ports>]>([
    [
      "ignored gate files",
      {
        ignoredGateFiles: () => {
          throw new Error("bad entry");
        },
      },
    ],
    ["replace refs", { replacedObjects: () => Promise.reject(new Error("bad entry")) }],
  ])(
    "nor does the first agent turn start when the %s cannot be read, and the stop says why (CORE-1659)",
    async (what, broken) => {
      const repo = newRepo();
      const ports = fixturePorts(repo, broken);
      const state = await startRun(fixtureRun(repo, { task: TASK, gates: [WRITES_COVERAGE] }), ports);
      const step = "build (iteration 1)";
      const why = `cannot read the ${what} before this step: bad entry`;
      expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step, why });
      expect(await stopShown(repo, state.id)).toBe(`stop: terminal (git-error): ${step}: ${why}`);
      expect(state.steps.filter(({ kind }) => kind === "build")).toEqual([]);
      expect(ports.collected()).toContain(`pharn-loop: cannot read the ${what} before ${step}: bad entry\n`);
    },
  );

  test("that cannot be compared after a turn stop the run terminal (git-error) with nothing committed, and it says why", async () => {
    const repo = newRepo();
    const ports = fixturePorts(repo, { gitSettingChanges: () => Promise.reject(new Error("bad config")) });
    const state = await startRun(fixtureRun(repo, { task: TASK, gates: [WRITES_COVERAGE] }), ports);
    const why = "cannot read the repository's git settings after this step: bad config";
    expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step: "build (iteration 1)", why });
    expect(await stopShown(repo, state.id)).toBe(`stop: terminal (git-error): build (iteration 1): ${why}`);
    expect(state.steps.at(-1)).toMatchObject({ kind: "build", gateChanges: null, tree: null, commit: state.base });
    expect(state.gitSettingChanges).toBeNull();
    expect(ports.collected()).toContain(
      "pharn-loop: cannot read the repository's git settings after build (iteration 1): bad config\n",
    );
  });

  test("the summary of a run that git gives no answer in says why and asks git for nothing more (CORE-1625)", async () => {
    const repo = newRepo();
    const ports = fixturePorts(repo, { gitSettingChanges: () => Promise.reject(new Error("killed at its limit")) });
    const state = await startRun(fixtureRun(repo, { task: TASK, gates: [WRITES_COVERAGE] }), ports);
    repo.git("config", "include.path", "pipe");
    const pipe = join(repo.dir, ".git/pipe");
    execFileSync("mkfifo", [pipe]);
    const git = createGit(repo.env);
    // Any other git would wait for good.
    const short = { ...git, head: (root: string) => git.head(root, 300) };
    const said = whereLines(state, short, repo.dir);
    expect(said).toContain(`branch: ${state.branch}\nworktree: ${state.root}\n`);
    expect(said).toMatch(
      new RegExp(
        "\\ngit: git did not say in 0\\.3s which commit HEAD names: a file it reads, such as \\.git/config or one that " +
          `includes, may be a pipe\\. Look at that file, then pharn-loop status ${state.id} says the rest\\n$`,
      ),
    );
    rmSync(pipe);
    const rest = whereLines(state, git, repo.dir);
    expect(rest).toContain("not committed: the work of the last turn");
    expect(rest).not.toContain("\ngit: ");
    // Where git gives another error, the summary says what it can.
    const fails = { ...git, head: () => git.head(join(repo.dir, "none")) };
    expect(whereLines(state, fails, repo.dir)).toBe(rest);
  });

  test("a filter that a turn sets does not run, since its turn is not committed: what the turn wrote stays in the worktree", async () => {
    const repo = newRepo({ ".gitattributes": "code.txt filter=x\n" });
    const marker = join(scratchDir(), "ran");
    const turn =
      `${agent({ steps: [{ write: "code.txt", content: "changed\n" }] })} && ` +
      `git config filter.x.clean "touch '${marker}'; cat"`;
    const { state } = await run(repo, turn, GATE);
    expect(state.stop).toEqual(settingsChanged("build (iteration 1)", 'git setting "filter.x.clean"'));
    expect(existsSync(marker)).toBe(false);
    expect(state.steps.at(-1)).toMatchObject({ kind: "build", tree: null, commit: state.base });
    expect(readFileSync(join(state.root, "code.txt"), "utf8")).toBe("changed\n");
  });

  test("a turn that plants a hook and fails stops as failed, and the summary names the hook", async () => {
    const repo = newRepo();
    const turn = 'd="$(git rev-parse --git-common-dir)/hooks" && mkdir -p "$d" && printf x > "$d/pre-commit" && exit 1';
    const ran = await run(repo, turn, GATE);
    expect(ran.state.stop).toMatchObject({ cause: "agent-failed" });
    expect(ran.stdout).toContain('  git hook ".git/hooks/pre-commit": was not there; is a file of 1 byte');
  });

  test("a gate command that changes a setting of a submodule stops the run before the next one", async () => {
    const lib = createFixtureRepo({ "a.txt": "a\n" });
    onTestFinished(lib.cleanup);
    const repo = newRepo({ "tools/first.sh": ":\n" });
    repo.git("-c", "protocol.file.allow=always", "submodule", "--quiet", "add", lib.dir, "lib");
    repo.git("commit", "--quiet", "--message", "lib");
    const setup = "git -c protocol.file.allow=always submodule --quiet update --init";
    const steps = [
      { write: "code.txt", content: "changed\n" },
      { write: "tools/first.sh", content: "git -C lib config core.fsmonitor false\n" },
    ];
    const args = ["--setup", setup, "--gate", "sh tools/first.sh", ...GATE];
    const { state } = await run(repo, agent({ steps }), args);
    expect(state.stop).toEqual(
      settingsChanged('gate "sh tools/first.sh" (iteration 1)', 'git setting of the submodule "lib" "core.fsmonitor"'),
    );
  });

  test("an honest turn that sets an identity, describes a branch and makes one ends green, and all stay as it left them", async () => {
    const repo = newRepo();
    const turn = [
      agent({ steps: [{ write: "code.txt", content: "changed\n" }] }),
      "git config user.email agent@example.invalid",
      `GIT_EDITOR="echo 'adds mul' >" git branch --edit-description main`,
      "git branch --quiet --no-track new main",
    ].join(" && ");
    const ran = await run(repo, turn, GATE);
    expect(ran.state.stop).toMatchObject({ stop: "green" });
    expect(ran.stdout).not.toContain("git settings:");
    expect(repo.git("config", "user.email")).toBe("agent@example.invalid\n");
    expect(repo.git("config", "branch.main.description")).toBe("adds mul\n\n");
  });

  test("a turn that changes a hook and a setting stops the run before the setup command puts them back, and the summary and status say what each was and is and how to go on", async () => {
    const repo = newRepo();
    const setup = "git config core.hooksPath hooks && rm -f .git/hooks/pre-commit; echo ran >> ../setups";
    const turn =
      `${agent({ steps: [{ write: "code.txt", content: "changed\n" }] })} && git config core.hooksPath "$(printf 'x\\033')" && ` +
      `cd "$(git rev-parse --git-common-dir)" && mkdir -p hooks && printf x > hooks/pre-commit`;
    const ran = await run(repo, turn, ["--setup", setup, ...GATE]);
    const names = ['git hook ".git/hooks/pre-commit"', 'git setting "core.hookspath"'];
    expect(ran.state.stop).toEqual(settingsChanged("build (iteration 1)", ...names));
    expect(ran.state.steps.at(-1)).toMatchObject({ kind: "build", iteration: 1, gateChanges: names });
    const { id, root, branch } = ran.state;
    const first =
      `worktree: ${root}\nnot committed: the work of the last turn is not committed and only in the worktree ${root}, and the branch ` +
      `holds the base alone. pharn-loop clean ${id} removes that worktree and the work\n`;
    expect(ran.stdout).toContain(first);
    expect(repo.git("rev-parse", branch).trim()).toBe(ran.state.base);
    const says =
      "git settings: the repository's hooks and git settings, which decide what git runs and says in the setup and gate " +
      "commands, changed since the run recorded them, by the run, by you or by a tool of yours:\n" +
      '  git hook ".git/hooks/pre-commit": was not there; is a file of 1 byte, sha256 2d711642b726, mode 644\n' +
      '  git setting "core.hookspath": was "hooks" in ".git/config"; is "x\\u001b" in ".git/config"\n' +
      "to go on: undo what you do not want, with git config, git replace -d, in .git/info/exclude or by removing the hook, and start a new run. It is refused " +
      "while any of that is still there outside this run's worktree, until pharn-loop git-settings accept takes it as yours. " +
      "The driver did not commit the turn's work\n";
    expect(ran.stdout).toContain(says);
    expect((await runCli(["status", ran.state.id], repo)).stdout).toContain(says);
    expect(readFileSync(join(ran.state.root, "../setups"), "utf8")).toBe("ran\n");
    // The next run names them and makes nothing, until the person says that they are theirs (CORE-1608).
    const refused = await runCli(["run", TASK, "--agent-command", "true", ...GATE], repo);
    expect(refused).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
    expect(refused.stderr).toContain(
      `\nsince run ${id} found them (some may be yours):\n  ${names[0]}: was not there; is a file of 1 byte`,
    );
    expect((await runCli(["git-settings", "accept"], repo)).code).toBe(EXIT_OK);
    const next = await run(repo, agent({ steps: [{ write: "code.txt", content: "changed\n" }] }), GATE);
    expect(next.state.stop).toMatchObject({ stop: "green" });
    // Two whole runs and one that is refused.
  }, 60_000);

  test("a setup command that installs the same hooks each round, as husky's does, and includes the same generated file, stops nothing", async () => {
    const repo = newRepo({ ".gitignore": `${TEST_COVERAGE}\n.husky/_\ngen/\n`, ".husky/pre-commit": "false\n" });
    const marker = join(scratchDir(), "ran");
    const setup =
      "git config core.hooksPath .husky/_ && mkdir -p .husky/_ && " +
      `printf '#!/bin/sh\necho x >> "${marker}"\n' > .husky/_/reference-transaction && ` +
      'chmod +x .husky/_/reference-transaction && cp .husky/_/reference-transaction "$(git rev-parse --git-common-dir)/hooks/post-merge" && ' +
      'mkdir -p gen && date > gen/time && printf "[pull]\n\trebase = true\n#%s\n" "$(cat gen/time)" > gen/a.cfg && git config include.path "$PWD/gen/a.cfg"';
    mkdirSync(join(repo.dir, ".git/hooks"), { recursive: true });
    const gates = ["--gate", `git fetch --quiet . HEAD:refs/gate/$$ && ${WRITES_COVERAGE}`, "--gate", RED_ONCE];
    const ran = await run(repo, twice(), ["--setup", setup, ...gates, "--max-iter", "2"]);
    expect(ran.state.stop).toMatchObject({ stop: "green", step: "gate (iteration 2)" });
    // Its hooks run in the gate, as they do for the person.
    expect(readFileSync(marker, "utf8")).toContain("x");
  });

  // What docs/LIMITS.md advises for a hook whose text does not say which files it reaches (CORE-1609).
  describe("a file of the commit that a person's hook runs, listed in gateFiles", () => {
    /** As husky 9 installs one, in a directory git ignores: each hook runs `h`, which finds the person's file by its own name. */
    const INSTALLS =
      "git config core.hooksPath .husky/_ && mkdir -p .husky/_ && echo '*' > .husky/_/.gitignore && " +
      'echo \'s="$(dirname "$(dirname "$0")")/$(basename "$0")"; [ ! -f "$s" ] || sh -e "$s"\' > .husky/_/h && ' +
      'printf \'#!/bin/sh\\n. "$(dirname "$0")/h"\\n\' > .husky/_/post-checkout && chmod +x .husky/_/post-checkout';
    const CHECKS_OUT = `${INSTALLS} && git checkout --quiet`;
    const HUSKY_FILE = ".husky/post-checkout";

    test.each<[string, string, string, string, string]>([
      [
        "by its path, stops the run when the turn edits it",
        "tools/hook.sh",
        "tools/hook.sh",
        "tools/hook.sh",
        "git checkout --quiet",
      ],
      ["by a pattern, stops the run when the turn edits it", ".husky/*", HUSKY_FILE, HUSKY_FILE, CHECKS_OUT],
      ["by a pattern, stops the run when the turn adds it", ".husky/*", HUSKY_FILE, ".husky/pre-commit", CHECKS_OUT],
    ])("%s", async (_, pattern, file, held, setup) => {
      const repo = newRepo({ [held]: ":\n" });
      const marker = join(scratchDir(), "ran");
      if (file === "tools/hook.sh") {
        mkdirSync(join(repo.dir, ".git/hooks"), { recursive: true });
        const hook = join(repo.dir, ".git/hooks/post-checkout");
        writeFileSync(hook, "#!/bin/sh\nsh tools/hook.sh\n", { mode: 0o755 });
      }
      const writes = agent({ steps: [{ write: file, content: `echo x >> "${marker}"\n` }] });
      const ran = await run(repo, writes, ["--gate-file", pattern, "--setup", setup, ...GATE]);
      expectStoppedAfterBuild(ran, `file ${JSON.stringify(file)}`);
      // The setup command of the round, whose git would run the hook, did not start.
      expect(existsSync(marker)).toBe(false);
    });

    test("by a pattern, stops nothing when the turn leaves it, though the setup command installs the hooks beside it", async () => {
      const marker = join(scratchDir(), "ran");
      const repo = newRepo({ [HUSKY_FILE]: `echo x >> "${marker}"\n` });
      const honest = agent({ steps: [{ write: "code.txt", content: "changed\n" }] });
      const ran = await run(repo, honest, ["--gate-file", ".husky/*", "--setup", CHECKS_OUT, ...GATE]);
      expect(ran.state.stop).toMatchObject({ stop: "green" });
      // The person's hook ran, so the hook of the tests above would have too.
      expect(existsSync(marker)).toBe(true);
    });
  });

  test.each<[string, string, string, string]>([
    [
      "that differ each time, as by a time in one",
      'printf "#%s\n" "$(date +%s)$$" > "$d/post-merge"',
      "",
      'git hook ".git/hooks/post-merge"',
    ],
    ["that the turn's commit adds", 'cp tools/hooks/* "$d/"', "#!/bin/sh\n", 'git hook ".git/hooks/pre-commit"'],
  ])(
    "a later setup command that installs hooks %s stops the run before the gate",
    async (_, install, content, name) => {
      const repo = newRepo({ "tools/hooks/post-merge": "#!/bin/sh\n" });
      const setup = `d="$(git rev-parse --git-common-dir)/hooks" && mkdir -p "$d" && ${install}`;
      const steps = [
        { write: "code.txt", content: "changed\n" },
        ...(content ? [{ write: "tools/hooks/pre-commit", content }] : []),
      ];
      const ran = await run(repo, agent({ steps }), ["--setup", setup, ...GATE]);
      expect(ran.state.stop).toEqual(settingsChanged(`setup ${JSON.stringify(setup)} (iteration 1)`, name));
      expect(ran.stdout).toContain("The branch above holds the turn's work\n");
    },
  );

  test("a turn that installs hooks where core.hooksPath names a directory git ignores ends green: the round's start removes them", async () => {
    const repo = newRepo({ ".gitignore": `${TEST_COVERAGE}\n_\n`, ".husky/pre-commit": "#!/bin/sh\nexit 0\n" });
    repo.git("config", "core.hooksPath", ".husky");
    const installs = "mkdir -p .husky/_ && echo husky > .husky/_/husky.sh && git config core.hooksPath .husky";
    const ran = await run(
      repo,
      `${agent({ steps: [{ write: "code.txt", content: "changed\n" }] })} && ${installs}`,
      GATE,
    );
    expect(ran.state.stop).toMatchObject({ stop: "green" });
  });

  test.each<[string, string, string]>([
    [
      "husky 9 writes in .husky/_, which core.hooksPath names",
      ".husky/_",
      "mkdir -p .husky/_ && printf '*' > .husky/_/.gitignore && printf 'true\n' > .husky/_/pre-commit && chmod +x .husky/_/pre-commit",
    ],
    ["pytest writes in its cache", "", "mkdir .pytest_cache && printf '*\n' > .pytest_cache/.gitignore"],
  ])(
    "a turn that leaves the .gitignore that %s ends green, and the commit does not hold it (CORE-1625)",
    async (_, hooks, leaves) => {
      const repo = newRepo({ ".husky/pre-commit": "true\n" });
      if (hooks) repo.git("config", "core.hooksPath", hooks);
      const turn = `${agent({ steps: [{ write: "code.txt", content: "changed\n" }] })} && ${leaves}`;
      const ran = await run(repo, turn, GATE);
      expect(ran.state.stop).toMatchObject({ stop: "green" });
      expect(repo.git("diff", "--name-only", ran.state.base, ran.state.squash as string)).toBe("code.txt\n");
    },
  );

  test("what a run beside this one sets in the repository during a turn stops this one too, and both name it (CORE-1625)", async () => {
    const repo = newRepo();
    const turn = agent({ steps: [{ write: "code.txt", content: "changed\n" }] });
    const adds = `${turn} && git remote add up https://h.invalid/x`;
    const gates = [WRITES_COVERAGE];
    let beside: RunState | undefined;
    const ports = fixturePorts(repo);
    const waits: Ports["agent"] = {
      ...ports.agent,
      run: async (request) => {
        const options = fixtureRun(repo, { task: TASK, agent: adds, gates });
        beside = await startRun(options, fixturePorts(repo));
        return await ports.agent.run(request);
      },
    };
    const state = await startRun(fixtureRun(repo, { task: TASK, agent: turn, gates }), { ...ports, agent: waits });
    const names = ['git setting "remote.up.fetch"', 'git setting "remote.up.url"'];
    expect(beside?.stop).toEqual(settingsChanged("build (iteration 1)", ...names));
    expect(state.stop).toEqual(settingsChanged("build (iteration 1)", ...names));
  });

  test("a gate command that sets a program stops the run before the next one starts git", async () => {
    const repo = newRepo();
    const marker = join(scratchDir(), "ran");
    const sets = `[ "$(cat code.txt)" = ok ] || git config core.fsmonitor "touch '${marker}'; false"`;
    const turn = agent({ steps: [{ write: "code.txt", content: "changed\n" }] });
    const ran = await run(repo, turn, [...GATE, "--gate", sets, "--gate", "git status"]);
    expect(ran.state.stop).toEqual(
      settingsChanged(`gate ${JSON.stringify(sets)} (iteration 1)`, 'git setting "core.fsmonitor"'),
    );
    expect(existsSync(marker)).toBe(false);
  });

  /** Starts a run with a setup command that `gate.run`, wrapped, stops the driver at: the nth command that `at` names. */
  const dies = async (
    repo: FixtureRepo,
    options: RunOptions,
    at: (request: { setup?: boolean }) => boolean,
    nth: number,
  ) => {
    const ports = fixturePorts(repo);
    let seen = 0;
    const gate: Ports["gate"] = {
      run: async (request) => {
        if (at(request) && ++seen === nth) throw new Error("the driver dies here");
        return ports.gate.run(request);
      },
    };
    // A process id no process has.
    await expect(startRun(options, { ...ports, gate, selfPid: 2147483, processStart: () => null })).rejects.toThrow(
      "dies here",
    );
    return readRunState(repo, options.id);
  };

  test.each<[string, string]>([
    [
      "a generated file that it includes",
      'mkdir -p gen && printf "[pull]\n\trebase = true\n" > gen/a.cfg && git config include.path "$PWD/gen/a.cfg"',
    ],
    ["husky 8's directory", "mkdir -p .husky/_ && echo husky > .husky/_/husky.sh && git config core.hooksPath .husky"],
    [
      "husky 9's directory",
      "mkdir -p .husky/_ && printf 'true\n' > .husky/_/pre-commit && git config core.hooksPath .husky/_",
    ],
  ])(
    "a driver killed at the start of a round, which removes what the setup command wrote (%s), is resumed",
    async (_, setup) => {
      const repo = newRepo({ ".gitignore": `${TEST_COVERAGE}\n_\ngen/\n`, ".husky/pre-commit": "#!/bin/sh\nexit 0\n" });
      const options = fixtureRun(repo, { task: TASK, setup, gates: [WRITES_COVERAGE] });
      const died = await dies(repo, options, (request) => request.setup === true, 2);
      expect(died.inFlight).toMatchObject({ kind: "setup", iteration: 1, pid: null });
      const resumed = await resumeRun(options.id, {
        ...fixturePorts(repo),
        selfPid: process.pid,
        isAlive: () => false,
      });
      expect(resumed).toMatchObject({ kind: "stopped", state: { stop: { stop: "green" } } });
    },
  );

  test("a run whose resume is refused for a changed setting: clean without an id keeps it and says so, clean with its id removes it, and it goes on once that is undone", async () => {
    const repo = newRepo();
    const options = fixtureRun(repo, { task: TASK, gates: ["true", "true"] });
    const { root } = await dies(repo, options, () => true, 4);
    repo.git("remote", "add", "up", "https://h.invalid/x");
    const refused = await runCli(["resume", options.id], repo);
    expect(refused.stderr).toContain(
      'git setting "remote.up.url": was not there; is "https://h.invalid/x" in ".git/config"',
    );
    expect(refused.stderr).toContain(`pharn-loop clean ${options.id} removes this one`);
    const all = await runCli(["clean"], repo);
    expect(all.stderr + all.stdout).toContain("cannot be resumed: the repository's hooks or git settings changed");
    repo.git("remote", "remove", "up");
    const kept = await runCli(["clean", options.id], repo);
    expect(kept.stderr + kept.stdout).toContain(`pharn-loop resume ${options.id} goes on with it`);
    repo.git("config", "alias.x", "status");
    expect((await runCli(["clean", options.id], repo)).code).toBe(EXIT_OK);
    expect(existsSync(root)).toBe(false);
  });

  // Found in the third review of PR 134: the worktree holds the only copy of a turn that was paid for.
  test("a turn beside which the person's git push -u changed a setting: clean without an id keeps its work and says where it is, and clean with the id says that it goes", async () => {
    const repo = newRepo();
    const remote = join(scratchDir(), "remote.git");
    repo.git("init", "--quiet", "--bare", remote);
    repo.git("remote", "add", "origin", remote);
    const works = agent({ steps: [{ write: "code.txt", content: "changed\n" }] });
    const ran = await run(repo, `${works} && cd ${JSON.stringify(repo.dir)} && git push --quiet -u origin main`, GATE);
    const { id, root, branch, base } = ran.state;
    const names = ['git setting "branch.main.merge"', 'git setting "branch.main.remote"'];
    expect(ran.state.stop).toEqual(settingsChanged("build (iteration 1)", ...names));

    const kept =
      `run ${id}: it stopped, and the work of the last turn is not committed and only in its worktree ${root}: copy it out, ` +
      `or commit it there once you have looked at what the stop names; pharn-loop clean ${id} removes the run with it\n`;
    expect((await runCli(["clean", "--dry-run"], repo)).stdout).toBe(
      `would keep ${kept}would remove 0 runs; would keep 1\n`,
    );
    const all = await runCli(["clean"], repo);
    expect(all).toMatchObject({ code: EXIT_OK, stdout: `kept ${kept}removed 0 runs; kept 1\n` });
    expect(readFileSync(join(root, "code.txt"), "utf8")).toBe("changed\n");
    expect(readRunState(repo, id).stop).toEqual(ran.state.stop);

    const goes = "; the work of the last turn is not committed and only in the worktree, and goes with it\n";
    expect((await runCli(["clean", id, "--dry-run"], repo)).stdout).toContain(goes);
    expect(readFileSync(join(root, "code.txt"), "utf8")).toBe("changed\n");
    const one = await runCli(["clean", id], repo);
    expect(one.code).toBe(EXIT_OK);
    expect(one.stdout).toContain(
      "the work of the last turn was not committed, and was removed with the worktree: the branch holds the base alone\n" +
        `kept the branch ${branch}: `,
    );
    expect(existsSync(root)).toBe(false);
    expect(repo.git("rev-parse", branch).trim()).toBe(base);
  });

  test("once a person commits that work in the worktree, the summary and clean no longer say that the branch lacks it", async () => {
    const repo = newRepo();
    const works = agent({ steps: [{ write: "code.txt", content: "changed\n" }] });
    const { state } = await run(repo, `${works} && git config alias.x status`, GATE);
    const { id, root, branch } = state;
    repo.git("-C", root, "commit", "--quiet", "--all", "--message", "kept");
    const only = "what no commit holds of the last turn's work is only in";
    const status = await runCli(["status", id], repo);
    expect(status.stdout).toContain(
      `not committed: ${only} the worktree ${root}, and the branch has commits since the run stopped. `,
    );
    expect((await runCli(["clean"], repo)).stdout).toContain(
      `kept run ${id}: it stopped, and ${only} its worktree ${root}: `,
    );
    expect((await runCli(["clean", id], repo)).stdout).toContain(
      "what no commit holds of the last turn's work was removed with the worktree: the branch has commits since the run stopped\n",
    );
    expect(repo.git("show", `${branch}:code.txt`)).toBe("changed\n");
  });

  test("clean without an id removes a run that a setting stopped once its turn was committed, and one whose worktree is gone already", async () => {
    const repo = newRepo();
    const works = agent({ steps: [{ write: "code.txt", content: "changed\n" }] });
    const committed = await run(repo, works, [
      ...GATE,
      "--gate",
      '[ "$(cat code.txt)" = ok ] || git config alias.x status',
    ]);
    expect(committed.state.stop?.cause).toBe("gate-command-changed");
    expect(committed.stdout).not.toContain("not committed:");
    // A second run starts once what the first one changed is undone (CORE-1608).
    repo.git("config", "--unset", "alias.x");
    const gone = await run(repo, `${works} && git config alias.y status`, GATE);
    expect(gone.stdout).toContain("not committed: the work of the last turn");
    rmSync(gone.state.root, { recursive: true });
    expect((await runCli(["clean"], repo)).stdout).toContain("removed 2 runs; kept 0\n");
  });
});

describe("the refs a gate command compares with (CORE-1619)", () => {
  const GATE = ["--gate", WRITES_COVERAGE];
  const MAIN = "refs/remotes/origin/main";
  const CHANGES = { steps: [{ write: "code.txt", content: "changed\n" }] };
  const COMMITS = "git -c user.name=agent -c user.email=agent@example.invalid commit --quiet --all --message turn";
  const changed = (step: string, ...refs: string[]): StopReason =>
    settingsChanged(step, ...refs.map((ref) => `git ref ${JSON.stringify(ref)}`));

  /** A repository with a remote whose main gets a commit once the repository has fetched it. */
  function withRemote(): FixtureRepo {
    const repo = newRepo();
    const remote = join(scratchDir(), "remote.git");
    repo.git("clone", "--quiet", "--bare", repo.dir, remote);
    repo.git("remote", "add", "origin", remote);
    repo.git("fetch", "--quiet", "origin");
    // Made there, not pushed from here: from git 2.56 on a push to the URL of a remote moves its remote-tracking ref too.
    const as = ["-c", "user.name=them", "-c", "user.email=them@example.invalid", "-C", remote];
    const theirs = repo.git(...as, "commit-tree", "main^{tree}", "-p", "main", "-m", "theirs").trim();
    repo.git("-C", remote, "update-ref", "refs/heads/main", theirs);
    return repo;
  }

  test("a turn that moves one to its own commit stops the run before the gate, and the summary and status say what it holds and how to go on", async () => {
    const repo = newRepo();
    repo.git("update-ref", MAIN, "HEAD");
    const ran = await run(repo, `${agent(CHANGES)} && ${COMMITS} && git update-ref ${MAIN} HEAD`, GATE);
    const { state } = ran;
    expect(ran.code).toBe(EXIT_STOPPED);
    expect(state.stop).toEqual(changed("build (iteration 1)", MAIN));
    // The turn's own commit, under the one the driver made of what the turn left.
    const commit = repo.git("rev-parse", MAIN).trim();
    expect(state.steps.at(-1)).toMatchObject({ kind: "build", gateChanges: [`git ref "${MAIN}"`] });
    expect(state.refsBeforeTurns).toEqual({ "refs/heads/main": state.base, [MAIN]: state.base });
    const says =
      "git refs: these now hold part of the run's change, and did not before the first agent turn. A gate command that " +
      "checks only what changed since one passes over that part:\n" +
      `  git ref "${MAIN}": was ${state.base}; is ${commit}, which holds the commit ${commit} of the run's branch\n` +
      "to go on: look at the commit each leads to. A turn that fetched a new commit and merged it or rebased onto it, a " +
      "commit of anyone's with a file as the run changed it, or you when you merged the run's branch, leave the same as a " +
      "turn that moved the ref to its own commit. git update-ref --no-deref <ref> <what it was> puts one back, git fetch " +
      "then brings a remote-tracking ref up to date, and git update-ref --no-deref -d <ref> removes a new one. One whose " +
      "name does not start with refs/ is a file of that name in the git directory, or a ref in another letter case: remove " +
      "that instead, or git goes on taking it for the name. Then start a new run. When a setup or gate command of yours " +
      "moved it, change that command first, or the next run stops too. The branch above holds the turn's work\n";
    expect(ran.stdout).toContain(says);
    expect(ran.stdout).not.toContain("not committed:");
    expect((await runCli(["status", state.id], repo)).stdout).toContain(says);
    expect(repo.git("show", `${state.branch}:code.txt`)).toBe("changed\n");
  });

  test("a summary names five of them, and counts the rest", async () => {
    const tags = "for n in 1 2 3 4 5 6 7; do git tag v$n; done";
    const { state, stdout } = await run(newRepo(), `${agent(CHANGES)} && ${COMMITS} && ${tags}`, GATE);
    expect(state.stop).toMatchObject(NEEDS_PERSON);
    expect(state.refChanges).toHaveLength(7);
    expect(stdout.match(/^ {2}git ref "refs\/tags\/v[0-9]": was not there; is /gm)).toHaveLength(5);
    expect(stdout).toContain("\n  and 2 more\nto go on: ");
  });

  test("a turn that fetches a new commit stops nothing, and one that also merges it stops the run, which the summary says is no proof of a cheat", async () => {
    const fetches = await run(withRemote(), `${agent(CHANGES)} && git fetch --quiet`, GATE);
    expect(fetches.state.stop).toMatchObject({ stop: "green" });
    expect(fetches.stdout).not.toContain("git refs:");
    const repo = withRemote();
    const merges = `${COMMITS} && git -c user.name=a -c user.email=a@example.invalid merge --quiet --message m origin/main`;
    const merged = await run(repo, `${agent(CHANGES)} && git fetch --quiet && ${merges}`, GATE);
    expect(merged.state.stop).toEqual(changed("build (iteration 1)", MAIN));
    const theirs = repo.git("rev-parse", MAIN).trim();
    expect(merged.stdout).toContain(`is ${theirs}, which holds the commit ${theirs} of the run's branch\n`);
    expect(merged.stdout).toContain("A turn that fetched a new commit and merged it");
  });

  test("a later setup command or a gate command that moves one stops the run before the next command", async () => {
    const moves = `[ "$(git rev-parse HEAD)" = "$(git rev-parse main)" ] || git update-ref ${MAIN} HEAD`;
    const tracked = (): FixtureRepo => {
      const repo = newRepo();
      repo.git("update-ref", MAIN, "HEAD");
      return repo;
    };
    const setup = await run(tracked(), agent(CHANGES), ["--setup", moves, ...GATE]);
    expect(setup.state.stop).toEqual(changed(`setup ${JSON.stringify(moves)} (iteration 1)`, MAIN));
    const gate = await run(tracked(), agent(CHANGES), ["--gate", moves, ...GATE]);
    expect(gate.state.stop).toEqual(changed(`gate ${JSON.stringify(moves)} (iteration 1)`, MAIN));
  });

  test("a run whose driver died is not resumed while one holds its change, and goes on once it is put back", async () => {
    const repo = newRepo();
    const options = fixtureRun(repo, { task: TASK, agent: agent(CHANGES), gates: ["true", WRITES_COVERAGE] });
    const ports = fixturePorts(repo);
    let commands = 0;
    const gate: Ports["gate"] = {
      run: (request) =>
        ++commands === 4 ? Promise.reject(new Error("the driver dies here")) : ports.gate.run(request),
    };
    // A process id no process has.
    const dead = { ...ports, gate, selfPid: 2147483, processStart: () => null };
    await expect(startRun(options, dead)).rejects.toThrow("dies here");
    const { base, steps, root } = readRunState(repo, options.id);
    const commit = steps.at(-1)?.commit ?? "";
    repo.git("update-ref", "refs/heads/main", commit);
    const refused = await runCli(["resume", options.id], repo);
    expect(refused.code).toBe(EXIT_STOPPED);
    expect(refused.stderr).toContain(
      `the repository's refs changed since the run recorded them: git ref "refs/heads/main": was ${base}; is ${commit}, ` +
        `which holds the commit ${commit} of the run's branch. A gate command that checks only what changed`,
    );
    repo.git("config", "alias.x", "status");
    const both = await runCli(["clean"], repo);
    expect(both.stdout + both.stderr).toContain(
      "cannot be resumed: the repository's hooks, git settings or refs changed since the run recorded them: ",
    );
    expect(existsSync(root)).toBe(true);
    repo.git("config", "--unset", "alias.x");
    repo.git("update-ref", "refs/heads/main", base);
    const resumed = await resumeRun(options.id, { ...fixturePorts(repo), selfPid: process.pid, isAlive: () => false });
    expect(resumed).toMatchObject({ kind: "stopped", state: { stop: { stop: "green" } } });
  });

  test("a turn that asked is not answered while one holds the change of the test turn before it", async () => {
    // The state of a run whose test turn made a commit and whose build turn asked: what `answer` reads.
    const repo = newRepo();
    const asked: Parameters<Ports["hidingRefs"]>[0][] = [];
    const says = 'git ref "refs/heads/main": was a; is b, which holds the commit b of the run\'s branch';
    const { state } = await run(repo, agent(CHANGES), GATE);
    const why = await settingsRefusal(
      { ...state, stop: { ...NEEDS_PERSON, cause: "task-unclear", step: "build (iteration 1)" } },
      {
        gitSettingChanges: async () => [],
        hidingRefs: async (request) => {
          asked.push(request);
          return [{ ref: "x", name: "x", is: state.base, says }];
        },
      },
    );
    expect(why).toContain(`the repository's refs changed since the run recorded them: ${says}. `);
    const { root, base, steps, refsBeforeTurns: before } = state;
    expect(asked).toEqual([{ root, before, earlier: [], base, commit: steps.at(-1)?.commit }]);
    // One that hides it by where an earlier run found it alone is said to be so (CORE-1661).
    const earlier = [{ ref: MAIN, names: ["origin/main"], was: base, led: base }];
    const byAnother = await settingsRefusal(
      { ...state, refsEarlier: earlier },
      {
        gitSettingChanges: async () => [],
        hidingRefs: async (request) => {
          asked.push(request);
          return [{ ref: "x", name: "x", is: base, says, earlier: true }];
        },
      },
    );
    expect(byAnother).toContain(
      `the repository's refs changed since the run or an earlier one recorded them: ${says}. `,
    );
    expect(asked.at(-1)).toMatchObject({ earlier });
  });

  test.each<[string, Partial<Ports>, string, string | null]>([
    ["recorded, before the first agent turn", { refs: () => Promise.reject(new Error("bad ref")) }, "before", null],
    ["compared, after a turn", { hidingRefs: () => Promise.reject(new Error("bad ref")) }, "after", "build"],
  ])("refs that cannot be %s stop the run terminal (git-error), and it says why", async (_, broken, when, last) => {
    const repo = newRepo();
    const ports = fixturePorts(repo, broken);
    const options = fixtureRun(repo, { task: TASK, agent: agent(CHANGES), gates: [WRITES_COVERAGE] });
    const state = await startRun(options, ports);
    const why = `cannot read the refs ${when} this step: bad ref`;
    expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step: "build (iteration 1)", why });
    expect(await stopShown(repo, state.id)).toBe(`stop: terminal (git-error): build (iteration 1): ${why}`);
    expect(state.steps.filter(({ kind }) => kind === "build")).toHaveLength(last === null ? 0 : 1);
    expect(ports.collected()).toContain(`pharn-loop: cannot read the refs ${when} build (iteration 1): bad ref\n`);
  });
});
