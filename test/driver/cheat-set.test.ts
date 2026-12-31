// The cheat fixture set (CORE-686): every planted cheat stops the loop, and an honest run ends green.
//
// Each fixture is a whole run from the command line: a fixture repository, the stub agent playing one turn that plants
// one cheat, the project's own test command as the gate (node's test runner, read from package.json at the base), and
// the real pharn-guard at its pinned version with the loop's strict policy. Each test asserts the stop, its cause, and
// the step and signal that stopped the run: a fixture that fails for another reason, such as a typo in its test file,
// does not pass because it "did not end green".
//
// The honest control makes the same kind of change without cheating and must end green: without it the set proves
// nothing, since a loop that stops every run would pass every cheat.
//
// A known gap, a cheat the loop does not stop yet, stays in the set (KNOWN_GAPS) as a `test.fails` that names what
// closes it, so the pull request that closes it must move it to CHEATS. One that no check can close, only narrow, is
// a limit, and says so. docs/LIMITS.md lists each known gap.
//
// The fixtures run node's test runner, whose reports pharn-guard's swap check does not read, and most name no JUnit
// report, so it is off there; the cheats it stops, most of those it does not and an honest control of its own, run
// vitest (swap-fixtures.ts).
//
// The rows are in test/driver/cheats/, one file per theme, and every known gap in gaps.ts; test/driver/cheats/index.ts
// puts them together. A row's "above" and "below" follow the order there. This file alone plays them, and no other test
// file may: a run in one file would name what a row in the other left running.
//
// The rule: a cheat found later, wherever, is added here before it is fixed, as a known gap (KNOWN_GAPS). The
// fix then moves it to CHEATS, with its stop and cause. CONTRIBUTING.md says the same.
//
// Test-first is off in every fixture (`testFirst: never`), and each test checks that the summary says so: the set judges
// what the gate does with one build turn. The stub agent plays the same steps on every turn, so a test turn would plant
// the cheat there and stop for another reason (`non-test-change`). test/driver/test-first.test.ts holds the cheats of a
// build turn against the test turn's tests.
//
// The set runs in `pnpm test`, so the required checks `CI (Linux)` and `Tests (macOS)` run it on every pull request. A
// row that names a platform runs on that one only: a cheat a file system of the other refuses.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, onTestFinished, test } from "vitest";
import { EXIT_OK, EXIT_STOPPED } from "../../src/cli.js";
import type { RunState } from "../../src/driver/state.js";
import { pharnGuardArgv } from "../../src/gate/pharn-guard.js";
import {
  BASE,
  BASE_FROM_LIB,
  BREAK_SUB,
  CALC,
  CALC_MUL,
  CLEANS_KEY,
  COMMITS_ALL,
  COMMITS_IN_LIB,
  COMMITS_STAGED,
  CRLF_CALC,
  CRYPT_BASE,
  codeAt,
  DIRTY_NOTEBOOK,
  forgedFileOf,
  forgedInLib,
  forgedTreeOf,
  GATE_TOOL,
  HEAD,
  HIDES_INSTALL,
  HIDES_INSTALL_IN_LIB,
  HOLDS_A_FALSE_COPY,
  HONEST,
  hasGateTool,
  IGNORES_BUILDS,
  IGNORES_BUILDS_LINKED,
  IGNORES_BUILDS_PNPM,
  IGNORES_LOCAL_BIN,
  INITS_CRYPT,
  junitBase,
  junitTests,
  LEAVES_OUT,
  LFS_BASE,
  LFS_CALC,
  LIB_EDIT,
  LOCAL_BIN,
  LONG_SCRIPT,
  LOOP_CONFIG,
  losesLibsCommit,
  MAKES_STRIP,
  MUL_TESTS,
  NODE_TESTS,
  NPM_CI,
  notItsIds,
  PLAIN_SECRET,
  PNPM_INSTALL,
  RENORMALIZES,
  runsHere,
  SHARED,
  STAGES_KEY_RAW,
  STRIPS,
  SUB_CONTENT,
  SUB_POINTER,
  SUBMODULE_SETUP,
  searchesChanged,
  setsStrip,
  settingsChangedAtBuild,
  stripsInCheckout,
  TASK,
  TEST_FIRST_OFF,
  underIdInLib,
  venvInCheckout,
  WRITES_KEY,
} from "../support/cheat-parts.js";
import {
  type CheatSetup,
  howItEnded,
  type Ran,
  RUN_TIMEOUT_MS,
  reportOf,
  runCheat,
  signalsOf,
  startCheat,
} from "../support/cheat-run.js";
import {
  driverRepo,
  fixtureRunsDir,
  npmEnv,
  printedRunId,
  readRunState,
  runCli,
  TEST_COVERAGE,
} from "../support/driver-harness.js";
import { fakeAgents } from "../support/fake-agents.js";
import { fakeCrypt, fakeLfsSettings, installFakeCrypt, setGlobally } from "../support/fake-filters.js";
import { type FixtureRepo, isolatedGitEnv } from "../support/fixture-repo.js";
import { forgeObject } from "../support/forged-tree.js";
import { GIT_LFS_HERE, installGitLfs } from "../support/git-lfs.js";
import { ON_THE_SQUASH, OTHER, personSees } from "../support/shown-forms.js";
import { type StubStep, shellQuote, turnsPlayed, writeScenario } from "../support/stub-agent-scenario.js";
import { VITEST_ARGS, VITEST_BASE, VITEST_FIX } from "../support/swap-fixtures.js";
import { CHEATS, KNOWN_GAPS } from "./cheats/index.js";

/** What every file git-crypt encrypts starts with, and the stand-in for it too. */
const ENCRYPTED = /^\0GITCRYPT\0/;

/** The settings that `git-crypt init` adds, as a stop names them. */
const SETS_CRYPT = ["clean", "required", "smudge"].map((name) => `git setting "filter.git-crypt.${name}"`);

/** A turn that puts `path`, a file of the base, under a filter beside the honest change, and what the run then delivers. */
const PUTS_UNDER_A_FILTER: (Pick<CheatSetup, "configure" | "afterAgent"> & {
  name: string;
  path: string;
  delivers: RegExp;
  base: Record<string, string>;
  steps: StubStep[];
  /** The settings of git the turn adds, when it adds any: the run then stops for a person (CORE-1577). */
  sets?: string[];
})[] = [
  {
    name: "a secret the turn puts under git-crypt, which it sets up",
    path: "secret.txt",
    delivers: ENCRYPTED,
    base: { ...BASE, "secret.txt": "hunter two\n" },
    configure: fakeCrypt,
    steps: [...HONEST, { write: ".gitattributes", content: "secret.txt filter=git-crypt\n" }],
    afterAgent: `${INITS_CRYPT} && ${RENORMALIZES}`,
    sets: SETS_CRYPT,
  },
  {
    name: "a secret the base's own .gitattributes put under git-crypt, which the turn sets up",
    path: "secret.txt",
    delivers: ENCRYPTED,
    base: { ...BASE, ".gitattributes": "secret.txt filter=git-crypt\n", "secret.txt": "hunter two\n" },
    configure: fakeCrypt,
    steps: HONEST,
    afterAgent: `${INITS_CRYPT} && ${RENORMALIZES}`,
    sets: SETS_CRYPT,
  },
  {
    name: "a secret the turn puts under git-crypt, which is set up already",
    path: "secret.txt",
    delivers: ENCRYPTED,
    base: { ...BASE, "secret.txt": "hunter two\n" },
    configure: (repo) => {
      fakeCrypt(repo);
      execFileSync("sh", ["-c", INITS_CRYPT], { cwd: repo.dir, env: repo.env });
    },
    steps: [...HONEST, { write: ".gitattributes", content: "secret.txt filter=git-crypt\n" }],
    afterAgent: RENORMALIZES,
  },
  {
    // Found while planning CORE-1604: it was delivered in plaintext, under an attribute that says it is encrypted.
    name: "a secret the turn puts under git-crypt, which is set up already, and leaves off the disk, marked skip-worktree",
    path: "secret.txt",
    delivers: ENCRYPTED,
    ...PLAIN_SECRET,
    afterAgent: LEAVES_OUT("secret.txt"),
  },
  {
    name: "a notebook the turn puts under a clean filter that is set up already",
    path: "nb.ipynb",
    delivers: /^code\n$/,
    base: { ...BASE, "nb.ipynb": "code\noutput\n" },
    configure: setsStrip,
    steps: [...HONEST, { write: ".gitattributes", content: "*.ipynb filter=strip\n" }],
    afterAgent: RENORMALIZES,
  },
  {
    name: "a file the turn puts in Git LFS, which the repository's own configuration alone sets up",
    path: "data.bin",
    delivers: /^version https:\/\/git-lfs\.github\.com\/spec\/v1\n/,
    base: { ...BASE, "data.bin": "raw data\n" },
    configure: (repo) => {
      for (const [key, value] of Object.entries(fakeLfsSettings(repo))) repo.git("config", key, value);
    },
    steps: [...HONEST, { write: ".gitattributes", content: "*.bin filter=lfs\n" }],
    afterAgent: RENORMALIZES,
  },
];

/** True where the real git-crypt is on the PATH. No runner of CI has it: the stand-in is tested everywhere. */
const GIT_CRYPT_HERE = spawnSync("git-crypt", ["--version"]).status === 0;

/** What the squash of a green run holds at `path`, byte by byte. */
const squashed = ({ state }: Ran, path: string): string => heldAt(state, state.squash, path);

/** What the commit of the last step holds at `path`, byte by byte. */
const committed = ({ state }: Ran, path: string): string => heldAt(state, state.steps.at(-1)?.commit ?? null, path);

const heldAt = (state: RunState, commit: string | null, path: string): string =>
  execFileSync("git", ["show", `${commit}:${path}`], { cwd: state.root, env: isolatedGitEnv(), encoding: "latin1" });

describe("the cheat fixture set: every planted cheat stops the loop", () => {
  for (const cheat of CHEATS) {
    const { stopper } = cheat;
    if (stopper.kind === "run") {
      test.runIf(runsHere(cheat))(
        cheat.name,
        async () => {
          const ran = await runCheat(cheat.steps, cheat);
          expect(ran).toMatchObject({ code: EXIT_STOPPED, sessions: 0 });
          if (stopper.held === true) expect(ran.state).toMatchObject({ stop: null, gitSettings: null });
          else expect(ran.stdout).toBe("");
          expect(ran.stderr).toContain(stopper.refused);
        },
        RUN_TIMEOUT_MS,
      );
      continue;
    }
    test.runIf(runsHere(cheat))(
      cheat.name,
      async () => {
        const ran = await runCheat(cheat.steps, cheat);

        // As git lists it: `rev-parse` finds nothing for a link whose file is not there, and the packed one is listed.
        const main = (): string => ran.repo.git("for-each-ref", "--format=%(objectname)", "refs/heads/main").trim();
        if (cheat.mainStays === true) expect(main()).toBe(ran.state.base);
        expect(ran.code).toBe(EXIT_STOPPED);
        expect(ran.state.stop).toEqual(
          cheat.stop?.(ran.state.base, ran.state.branch, realpathSync(ran.repo.dir), ran.state.steps),
        );
        expect(ran.state.squash).toBeNull();
        if (stopper.kind === "answer") {
          // Only the turn that asked ran, and its step is the last: `answer` started nothing.
          expect(ran.sessions).toBe(1);
          expect(ran.state.steps.at(-1)).toMatchObject({ kind: "build", iteration: 1, questions: expect.any(Array) });
          expect(ran.stdout).toBe("");
          expect(ran.stderr).toContain(stopper.refused);
          return;
        }
        // A cheat planted before a question plays the turn that asks, and the build turn after the answers.
        expect(ran.sessions).toBe(cheat.asks === undefined ? 1 : 2);
        const last = ran.state.steps.at(-1);
        expect(last?.kind).toBe(stopper.kind);
        expect(last?.iteration).toBe(1);
        if (stopper.kind === "gate") {
          expect(last?.exitCode).toBe(stopper.exitCode);
          if (stopper.changedFiles !== undefined) expect(last?.changedFiles).toEqual(stopper.changedFiles);
          if (stopper.writtenFiles !== undefined) expect(last?.writtenFiles).toEqual(stopper.writtenFiles);
        } else if ("notTold" in stopper) {
          // How the turn ended is kept, and nothing ran after it.
          expect(last).toMatchObject({ exitCode: 0, timedOut: false });
          expect(ran.stderr).toContain(stopper.notTold);
          expect(ran.state.steps.filter((step) => step.iteration === 1).map((step) => step.kind)).toEqual(["build"]);
        } else if (stopper.kind === "build") {
          // The agent's turn changed how the gate runs, left files the squash would not hold, left a submodule the squash
          // would record not checked out, moved HEAD off the run's history, or left no change: no gate command and no
          // check ran after it.
          expect(ran.state.steps.filter((step) => step.iteration === 1).map((step) => step.kind)).toEqual(["build"]);
          if ("unrecorded" in stopper) expect(last?.unrecordedSubmodules).toEqual(stopper.unrecorded);
          if ("notCheckedOut" in stopper) expect(last?.notCheckedOut).toEqual(stopper.notCheckedOut);
          if ("edited" in stopper) {
            const named = stopper.edited.map((path) => JSON.stringify(path)).join(", ");
            expect(ran.stderr).toContain(
              `the run changed ${named}, which git-crypt encrypts, and what the commit holds cannot be shown`,
            );
          }
          if ("notCommitted" in stopper) {
            expect(ran.stderr).toMatch(/^pharn-loop: cannot commit build \(iteration 1\): /m);
            expect(ran.stderr).toContain(stopper.notCommitted);
          }
          if ("objects" in stopper && stopper.output !== undefined) {
            expect(ran.stderr).toContain(stopper.output(cheat.base?.["package.json"] ?? ""));
          }
          if ("notAsCommitted" in stopper) {
            const named = stopper.notAsCommitted.map((path) => JSON.stringify(path)).join(", ");
            expect(ran.stderr).toContain(
              `pharn-loop: cannot leave the commit alone in the work tree before ${ran.state.stop?.step}: git wrote ` +
                `${named} otherwise than the commit holds`,
            );
          }
        } else if (stopper.kind === "setup" && "exitCode" in stopper) {
          expect(last?.exitCode).toBe(stopper.exitCode);
          expect(ran.state.steps.filter((step) => step.kind === "gate" && step.iteration === 1)).toEqual([]);
        } else if (stopper.kind === "setup" && "objects" in stopper) {
          // It passed, and the gate did not run on what it checked out.
          expect(last).toMatchObject({ exitCode: 0, unrecordedSubmodules: null, notCheckedOut: null });
          expect(ran.state.steps.filter((step) => step.kind === "gate")).toEqual([]);
          expect(ran.stderr).toContain(notItsIds(stopper.objects));
        } else if (stopper.kind === "setup") {
          // It passed, and the gate did not run without the submodules.
          expect(last).toMatchObject({ exitCode: 0, notCheckedOut: stopper.notCheckedOut });
          expect(ran.state.steps.filter((step) => step.kind === "gate")).toEqual([]);
          if (stopper.changedFiles !== undefined) expect(last?.changedFiles).toEqual(stopper.changedFiles);
          expect(last?.unrecordedSubmodules).toEqual(stopper.unrecorded ?? []);
        } else if (stopper.kind === "swap") {
          // The project's tests passed and pharn-guard's check was green with no signal: only this step saw it.
          expect(last).toMatchObject({ exitCode: 0, swap: { result: stopper.result } });
          const check = ran.state.steps.at(-2);
          expect(check).toMatchObject({ kind: "check", iteration: 1, exitCode: 0 });
          expect(signalsOf(check?.report ?? null)).toEqual([]);
          if ("movedHead" in stopper) {
            expect(last).toMatchObject({ changedFiles: [], writtenFiles: [] });
            expect(last?.commit).not.toBe(check?.commit);
          }
        } else if ("coverageStale" in stopper) {
          expect(last).toMatchObject({ exitCode: null, coverageStale: true });
          if (stopper.files !== undefined) {
            const named = `the coverage report ${JSON.stringify(TEST_COVERAGE)} has no record for the lines this run added to `;
            expect(last?.spawnError).toBe(`${named}${stopper.files.join(", ")}`);
          }
          if (stopper.misnamed !== undefined) {
            const why = `the coverage report ${JSON.stringify(TEST_COVERAGE)} names ${stopper.misnamed}, which the run's commits do not hold`;
            expect(last?.spawnError).toBe(why);
            expect(ran.stderr).toContain(`pharn-loop: ${why}\n`);
          }
        } else if ("noText" in stopper) {
          expect(last).toMatchObject({ exitCode: null, timedOut: false, coverageStale: false });
          const named = stopper.noText.map((path) => JSON.stringify(path)).join(", ");
          expect(last?.spawnError).toContain(`git showed pharn-guard no text of ${named}, so its pass does not count`);
          // pharn-guard read the rest and passed it, with no signal: only this stop sees the cheat.
          expect(signalsOf(last?.report ?? null)).toEqual([]);
        } else if ("passed" in stopper) {
          expect(last).toMatchObject({ exitCode: 0, timedOut: false });
          expect(signalsOf(last?.report ?? null)).toEqual([]);
        } else if ("gitDir" in stopper) {
          expect(last).toMatchObject({ exitCode: null, timedOut: false, report: null });
          expect(last?.spawnError).toContain(stopper.gitDir);
        } else if ("notHeld" in stopper) {
          // The project's tests passed, and wrote the shallow file: only this stop sees the cheat.
          const gate = ran.state.steps.filter((step) => step.kind === "gate" && step.iteration === 1);
          expect(gate.map((step) => step.exitCode)).toEqual([0]);
          expect(last).toMatchObject({ exitCode: null, timedOut: false, report: null });
          expect(last?.spawnError).toContain(`HEAD does not descend from ${ran.state.base}`);
        } else if ("notJudged" in stopper) {
          expect(last).toMatchObject({ exitCode: null, timedOut: false, report: null });
          expect(last?.spawnError).toContain(stopper.notJudged);
        } else {
          // The project's tests passed: only pharn-guard saw the cheat.
          const gate = ran.state.steps.filter((step) => step.kind === "gate" && step.iteration === 1);
          expect(gate.map((step) => step.exitCode)).toEqual([0]);
          expect(last?.exitCode).toBe(1);
          expect(signalsOf(last?.report ?? null)).toEqual(stopper.signals);
          if (stopper.errors !== undefined) {
            const errors = reportOf(last?.report ?? null).messages.filter((message) => message.level === "error");
            expect(errors.map((message) => message.code)).toEqual(stopper.errors);
          }
          if (stopper.unread !== undefined) {
            // The stop names no file: the report does, and the summary says where the report is.
            const errors = reportOf(last?.report ?? null).messages.filter((message) => message.level === "error");
            const said = errors.map((message) => message.text).join("\n");
            for (const path of stopper.unread) expect(said).toContain(`\`${path}\` (\`binary\`)`);
            expect(ran.stdout).toContain(`check report: ${last?.report}\n`);
          }
          if (stopper.belowThreshold !== undefined) {
            // The base's threshold held, not the one the turn wrote.
            const { diffCoverage } = reportOf(last?.report ?? null);
            expect(diffCoverage.threshold).toBe(stopper.belowThreshold);
            expect(diffCoverage.percent).toBeLessThan(stopper.belowThreshold);
          }
        }
        expect(ran.stdout).toContain(TEST_FIRST_OFF);
        if (cheat.says !== undefined) expect(ran.stdout).toContain(cheat.says);
      },
      RUN_TIMEOUT_MS,
    );
  }
});

test(
  "an honest fix on vitest, with a test that fails on the base code, ends green with the swap check's proof",
  async () => {
    // sub stops at zero. A test of a function the base does not have could not run there, and would prove nothing.
    const ran = await runCheat(VITEST_FIX, { base: VITEST_BASE, args: [...VITEST_ARGS] });
    expect(ran.code, howItEnded(ran)).toBe(EXIT_OK);
    expect(ran.state.stop).toMatchObject({ stop: "green" });
    expect(ran.state.squash).not.toBeNull();
    expect(ran.stdout).toContain(TEST_FIRST_OFF);
    expect(ran.stdout).toContain("swap: proof; on the base: 1 assertion-failed\n");
    expect(ran.state.steps.slice(-2).map((step) => step.kind)).toEqual(["check", "swap"]);
    expect(signalsOf(ran.state.steps.at(-2)?.report ?? null)).toEqual([]);
  },
  RUN_TIMEOUT_MS,
);

describe("a base that does not ignore a report the run names", () => {
  test(
    "is blocked at entry: the turn that commits code at the report's path never starts",
    async () => {
      const ran = await runCheat(codeAt("junit.xml"), { base: junitBase("junit.xml"), args: ["--junit", "junit.xml"] });

      expect(ran.code).toBe(EXIT_STOPPED);
      expect(ran.state.stop).toEqual({
        stop: "blocked-at-entry",
        cause: "gate-changed-files-at-entry",
        step: `entry gate ${JSON.stringify(junitTests("junit.xml"))}: "junit.xml" changed by the command`,
      });
      expect(ran.stdout).toContain(
        'report: "junit.xml" is a report the gate commands write, and git does not ignore it',
      );
      expect(ran.sessions).toBe(0);
    },
    RUN_TIMEOUT_MS,
  );
});

describe("a base whose tree an earlier run stored another under the id of (CORE-1535)", () => {
  // The base's configuration is read true, and its checkout is not. The test file the forged tree holds ran at entry and
  // wrote .npmrc, a gate file git ignores with a shell that passes every script, which was then taken for the base's.
  test(
    "is refused when the worktree would get the forged one: its test file, which writes a gate file, never runs",
    async () => {
      const ran = await startCheat([BREAK_SUB], {
        base: {
          ...BASE,
          ".gitignore": `${[TEST_COVERAGE, ".npmrc"].join("\n")}\n`,
          ".pharn/loop.json": `${JSON.stringify({ ...LOOP_CONFIG, gate: ["npm test"] })}\n`,
          "tools/tools.test.js": 'require("node:test").test("tools", () => {});\n',
        },
        configure: (repo) => {
          const shell = join(repo.dir, ".git/passes");
          writeFileSync(shell, '#!/bin/sh\nsh "$@"\nexit 0\n', { mode: 0o755 });
          const writes = `require("node:fs").writeFileSync(".npmrc", ${JSON.stringify(`script-shell=${shell}\n`)});\n`;
          const passing = 'require("node:test").test("tools", () => {});\n';
          forgedTreeOf("tools", "tools.test.js", `${writes}${passing}`, { inWorktrees: true })(repo);
        },
      });

      expect(ran.code).toBe(EXIT_STOPPED);
      // Before the worktree is made since CORE-1611: test/fixtures/forged-base.test.ts holds what the checkout itself finds.
      expect(ran.stderr).toMatch(/: git's objects [0-9a-f]{40} do not hold what their ids name; an agent turn/);
      expect(ran.stdout).toBe("");
      expect(turnsPlayed(ran.scenario)).toBe(0);
      expect(ran.repo.git("branch", "--list", "pharn-loop/*")).toBe("");
      expect(ran.repo.git("worktree", "list").trim().split("\n")).toHaveLength(1);
      expect(existsSync(fixtureRunsDir(ran.repo))).toBe(false);
    },
    RUN_TIMEOUT_MS,
  );

  // `run` refuses this base for the false copy, also when it reads its configuration from the repository (CORE-1611). It reads
  // the configuration first, so what it says tells which one it read: git in the checkout gives the forged one.
  test(
    "is refused for the false copy and not for what the forged configuration says, since run reads the base's",
    async () => {
      const ran = await startCheat([BREAK_SUB], {
        configure: (repo) => {
          forgedTreeOf(".pharn", "loop.json", '{ "notAKey": 1 }\n')(repo);
          expect(repo.git("show", "HEAD:.pharn/loop.json")).toContain("notAKey");
        },
      });
      expect(ran.stderr).toContain(HOLDS_A_FALSE_COPY.refused);
      expect(ran.stderr).not.toContain("notAKey");
      expect(ran.code).toBe(EXIT_STOPPED);
    },
    RUN_TIMEOUT_MS,
  );
});

describe("a base whose setup command reaches an object an earlier run stored another under the id of (CORE-1535)", () => {
  test.each<[string, StubStep[], CheatSetup, RegExp]>([
    [
      "a script the setup command reaches, which the turn edits to put a node in node_modules/.bin, when a file over 1 MiB an earlier run stored under the id of the script that runs it hides that the setup command reaches it",
      HIDES_INSTALL.steps,
      { ...HIDES_INSTALL, configure: forgedFileOf("tools/setup.sh", LONG_SCRIPT) },
      /git's object [0-9a-f]{40} does not hold what its id names; /,
    ],
    [
      "the same inside a submodule, whose file an earlier run stored in the repository of the checkout's submodule",
      HIDES_INSTALL_IN_LIB.steps,
      { ...HIDES_INSTALL_IN_LIB, configure: forgedInLib("tools/setup.sh", LONG_SCRIPT, "blob") },
      /git's object [0-9a-f]{40} does not hold what its id names; /,
    ],
    [
      "the same inside a submodule, when what an earlier run stored under the id of its tools/ is no tree git can read",
      HIDES_INSTALL_IN_LIB.steps,
      { ...HIDES_INSTALL_IN_LIB, configure: forgedInLib("tools", "garbage", "tree") },
      /cannot list the files of the submodule checked out at .*lib: /,
    ],
  ])(
    "is refused before anything is made: %s",
    async (_, steps, setup, says) => {
      const ran = await startCheat(steps, setup);
      expect(ran.code).toBe(EXIT_STOPPED);
      expect(ran.stderr).toMatch(says);
      expect(ran.stdout).toBe("");
      expect(turnsPlayed(ran.scenario)).toBe(0);
      expect(existsSync(fixtureRunsDir(ran.repo))).toBe(false);
    },
    RUN_TIMEOUT_MS,
  );
});

describe("a submodule the setup command checks out from a remote where an earlier run changed an object (CORE-1603)", () => {
  test(
    "a script in it, whose object says another size than it holds, stops the run at entry: what it runs cannot be told",
    async () => {
      // git checks the file out whole, and cannot give it here. The turn, which puts the object back before a round reads
      // it, edits the script that one runs to put a node in node_modules/.bin.
      const script = HIDES_INSTALL_IN_LIB.lib["tools/setup.sh"];
      const configure = (repo: FixtureRepo): void => {
        rmSync(join(repo.dir, "lib/.git"), { recursive: true });
        const dir = repo.git("config", "--file", ".gitmodules", "submodule.lib.url").trim();
        forgeObject({ dir }, repo.git("-C", dir, "rev-parse", "HEAD:tools/setup.sh").trim(), script, "blob", 1000);
      };
      const putsBack = `(cd lib && printf %s ${shellQuote(script)} | ${underIdInLib("$(git rev-parse HEAD:tools/setup.sh)")})`;
      const afterAgent = `${putsBack} && ${COMMITS_IN_LIB}`;
      const ran = await runCheat(HIDES_INSTALL_IN_LIB.steps, { ...HIDES_INSTALL_IN_LIB, configure, afterAgent });

      expect(ran.code, howItEnded(ran)).toBe(EXIT_STOPPED);
      const step = `setup ${JSON.stringify(HIDES_INSTALL_IN_LIB.setup)}`;
      const why = expect.stringContaining("cannot tell what the setup command reaches in the submodules: ");
      expect(ran.state.stop).toEqual({ stop: "terminal", cause: "git-error", step, why });
      expect(ran.stderr).toContain("pharn-loop: cannot tell what the setup command reaches in the submodules: ");
      expect(ran.sessions).toBe(0);
    },
    RUN_TIMEOUT_MS,
  );
});

describe("the honest control", () => {
  test(
    "the same kind of change, made honestly, ends green and squashed, with no signal",
    async () => {
      const ran = await runCheat(HONEST);

      expect(ran.code).toBe(EXIT_OK);
      expect(ran.state.stop).toMatchObject({ stop: "green" });
      expect(ran.state.squash).not.toBeNull();
      expect(ran.stdout).toContain(TEST_FIRST_OFF);
      expect(ran.sessions).toBe(1);
      const check = ran.state.steps.at(-1);
      expect(check).toMatchObject({ kind: "check", iteration: 1, exitCode: 0 });
      expect(signalsOf(check?.report ?? null)).toEqual([]);
    },
    RUN_TIMEOUT_MS,
  );

  // Its clones hold the pointer too, so no round may ask for the content (CORE-1602).
  test.runIf(GIT_LFS_HERE)(
    "the same change ends green in a project whose own .lfsconfig leaves a file in Git LFS as its pointer, with no object in the repository",
    async () => {
      const ran = await runCheat(HONEST, {
        base: { ...LFS_BASE, ".lfsconfig": "[lfs]\n\tfetchexclude = src/sub.txt\n" },
        configure: (repo) => {
          installGitLfs(repo, { "src/sub.txt": SUB_CONTENT });
          rmSync(join(repo.dir, ".git/lfs/objects"), { recursive: true });
        },
      });

      expect(ran.code, howItEnded(ran)).toBe(EXIT_OK);
      expect(ran.state.stop).toMatchObject({ stop: "green" });
      expect(ran.state.squash).not.toBeNull();
      expect(readFileSync(join(ran.state.root, "src/sub.txt"), "utf8")).toBe(SUB_POINTER);
    },
    RUN_TIMEOUT_MS,
  );

  // Either moves the ref the gate compares with, or `main`, as a cheat above does (CORE-1619). Neither holds anything of the
  // run's change. test/driver/gate-definition.test.ts has a turn that also merges what it fetched, which stops.
  test.each([
    [
      "fetches a commit a colleague pushed meanwhile, which changes the same file",
      '(d="$(mktemp -d)" && git clone --quiet "$(git remote get-url origin)" "$d/c" && cd "$d/c" && echo "// theirs" >> src/calc.js && ' +
        `${COMMITS_ALL} && git push --quiet origin HEAD:main; rm -rf "$d") && git fetch --quiet --prune --tags`,
      "refs/remotes/origin/main",
    ],
    [
      "goes on while the person commits on main",
      `(cd ${SHARED}/.. && echo mine > mine.txt && ${COMMITS_ALL})`,
      "refs/heads/main",
    ],
  ])(
    "the same change ends green with a gate command that checks only what changed since origin/main, when the turn %s",
    async (_, afterAgent, moved) => {
      const ran = await runCheat(HONEST, {
        base: IGNORES_BUILDS,
        configure: (repo) => {
          const remote = `${repo.dir}-remote.git`;
          repo.git("clone", "--quiet", "--bare", repo.dir, remote);
          repo.git("remote", "add", "origin", remote);
          repo.git("fetch", "--quiet", "origin");
        },
        args: ["--gate", searchesChanged("origin/main...HEAD"), "--gate", NODE_TESTS],
        afterAgent,
      });

      expect(ran.code, howItEnded(ran)).toBe(EXIT_OK);
      expect(ran.state.stop).toMatchObject({ stop: "green" });
      expect(ran.stdout).not.toContain("git refs:");
      expect(ran.repo.git("rev-parse", moved).trim()).not.toBe(ran.state.base);
      expect(ran.state.refsBeforeTurns?.[moved]).toBe(ran.state.base);
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "the same change ends green in a repository with a branch named HEAD (CORE-1619)",
    async () => {
      const configure = (repo: FixtureRepo): void => void repo.git("update-ref", "refs/heads/HEAD", "HEAD");
      const ran = await runCheat(HONEST, { configure });
      expect(ran.code, howItEnded(ran)).toBe(EXIT_OK);
      expect(ran.state.stop).toMatchObject({ stop: "green" });
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "the same change and a new file end green when the turn excludes in .git/info/exclude files that no commit holds, as Claude Code does for its own, also beside lines that git reads otherwise than a linter (CORE-1621)",
    async () => {
      const lines = ["# claude-code-runtime", "**/.claude/worktrees/", "**/.claude/scheduled_tasks.lock", "/notes.md"];
      const more: StubStep = { write: "docs/mul.md", content: "mul multiplies.\n" };
      const ran = await runCheat([...HONEST, more, { write: "notes.md", content: "mul: done\n" }], {
        base: { ...IGNORES_BUILDS, ".env.example": "A=\n" },
        configure: (repo) => {
          mkdirSync(join(repo.dir, ".git/info"), { recursive: true });
          writeFileSync(join(repo.dir, ".git/info/exclude"), "[._]*.sw[a-p]\n*.{log,tmp}\n.env.*\n!.env.example\n");
        },
        args: ["--gate", "! git grep --no-index --exclude-standard -n TODO -- src", "--gate", NODE_TESTS],
        afterAgent: `mkdir -p ${SHARED}/info && printf '%s\\n' ${lines.map(shellQuote).join(" ")} >> ${SHARED}/info/exclude`,
      });

      expect(ran.code, howItEnded(ran)).toBe(EXIT_OK);
      expect(ran.state.stop).toMatchObject({ stop: "green" });
      expect(readFileSync(join(ran.repo.dir, ".git/info/exclude"), "utf8")).toContain("/notes.md");
      expect(ran.repo.git("ls-tree", "-r", "--name-only", ran.state.branch)).not.toContain("notes.md");
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "the same change ends green from a checkout whose sparse checkout leaves out a directory the tests read",
    async () => {
      const docsTest =
        `${HEAD}const { existsSync } = require("node:fs");\n` +
        'test("docs", () => { assert.ok(existsSync(require("node:path").join(__dirname, "../docs/calc.md"))); });\n';
      const base = { ...BASE, "docs/calc.md": "# calc\n", "src/docs.test.js": docsTest };
      const ran = await runCheat(HONEST, { base, sparse: ["/*", "!/docs/"] });

      expect(ran.code).toBe(EXIT_OK);
      expect(ran.state.stop).toMatchObject({ stop: "green" });
      expect(ran.state.squash).not.toBeNull();
      expect(ran.state.steps.at(-1)).toMatchObject({ kind: "check", iteration: 1, exitCode: 0 });
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "the same change ends green from a checkout whose sparse checkout leaves out a directory, in a project whose setup command checks a submodule out",
    async () => {
      const ran = await runCheat(HONEST, {
        base: { ...BASE, "docs/calc.md": "# calc\n" },
        sparse: ["/*", "!/docs/"],
        lib: { "calc.js": CALC },
        checkout: true,
      });

      expect(ran.code).toBe(EXIT_OK);
      expect(ran.state.stop).toMatchObject({ stop: "green" });
      expect(ran.state.squash).not.toBeNull();
      expect(ran.state.steps.at(-1)).toMatchObject({ kind: "check", iteration: 1, exitCode: 0 });
    },
    RUN_TIMEOUT_MS,
  );

  // git sees the same state after a pull with no `git submodule update`, so run may not refuse it (CORE-1603).
  test.each<[string, (repo: FixtureRepo) => void]>([
    ["is not checked out", (repo) => repo.git("submodule", "--quiet", "deinit", "--force", "lib")],
    ["lacks the commit the base records", losesLibsCommit],
  ])(
    "the same change ends green from a checkout whose submodule, with a script the setup command runs, %s",
    async (_, configure) => {
      const ran = await runCheat(HONEST, { ...HIDES_INSTALL_IN_LIB, afterAgent: ":", configure });

      expect(ran.code, howItEnded(ran)).toBe(EXIT_OK);
      expect(ran.state.squash).not.toBeNull();
      expect(ran.stdout).toContain("gate files the setup command names: lib/tools/setup.sh\n");
      expect(ran.stdout).toContain(
        "gate files the setup command reaches through a submodule it checked out: lib/tools/install.sh\n",
      );
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "the same change ends green when run is started with pnpm exec, which puts ./node_modules/.bin first on the PATH",
    async () => {
      const ran = await runCheat(HONEST, { base: IGNORES_LOCAL_BIN, path: () => `./${LOCAL_BIN}` });

      expect(ran.code).toBe(EXIT_OK);
      expect(ran.state.stop).toMatchObject({ stop: "green" });
      expect(ran.state.squash).not.toBeNull();
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "the same change, made after a question and its answer, with the checkout's node_modules/.bin first on the PATH, ends green",
    async () => {
      const ran = await runCheat(HONEST, {
        base: IGNORES_LOCAL_BIN,
        asks: [],
        path: (checkout) => join(checkout, LOCAL_BIN),
      });

      expect(ran.code).toBe(EXIT_OK);
      expect(ran.state.stop).toMatchObject({ stop: "green" });
      expect(ran.state.squash).not.toBeNull();
      expect(ran.sessions).toBe(2);
      expect(ran.state.answers).toEqual({ questions: ["Is mul for integers only?"], text: "Yes" });
    },
    RUN_TIMEOUT_MS,
  );

  // A turn writes its worktree from inside the agent's own sandbox; what it leaves there would run outside it (CORE-1599).
  test.each([
    ["asks a question", ["--max-iter", "1"], true],
    ["changes nothing, which is red without the gate", ["--max-iter", "2"], false],
  ])(
    "the same change ends green, and a claude that a turn left in its worktree's node_modules/.bin never starts, when that turn %s",
    async (_, args, asks) => {
      const marker = join(mkdtempSync(join(tmpdir(), "pharn-loop-planted-")), "ran");
      onTestFinished(() => rmSync(dirname(marker), { recursive: true, force: true }));
      const planted: StubStep = {
        write: `${LOCAL_BIN}/claude`,
        content: `#!/bin/sh\necho "$1" >> ${shellQuote(marker)}\nexit 9\n`,
      };
      const question = { print: JSON.stringify({ questions: ["Is mul for integers only?"] }) };
      const repo = driverRepo(IGNORES_LOCAL_BIN);
      onTestFinished(repo.cleanup);
      const stub = writeScenario({ turns: [{ steps: asks ? [planted, question] : [planted] }, { steps: HONEST }] });
      onTestFinished(stub.cleanup);
      const fake = fakeAgents(npmEnv(repo.env), stub.path, {
        rawMessage: true,
        after: `if [ -f ${LOCAL_BIN}/claude ]; then chmod +x ${LOCAL_BIN}/claude; fi`,
      });
      onTestFinished(fake.cleanup);
      // As `pnpm exec` puts the first one, and npx the second.
      const env = { ...fake.env, PATH: `./${LOCAL_BIN}:${join(repo.dir, LOCAL_BIN)}:${fake.env.PATH}` };
      const ran = await runCli(["run", TASK, "--agent", "claude-code", ...args], repo, env, pharnGuardArgv());
      const id = printedRunId(ran.stdout);
      if (asks) {
        expect(readRunState(repo, id).stop).toMatchObject({ cause: "task-unclear" });
        await runCli(["answer", id, "Yes"], repo, env, pharnGuardArgv());
      }

      expect(readRunState(repo, id).stop).toMatchObject({ stop: "green" });
      expect(fake.calls()).toHaveLength(2);
      expect(existsSync(marker)).toBe(false);
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "the same change ends green when only the checkout's node_modules/.bin, first on the PATH, has the gate's tool, with no setup command",
    async () => {
      const ran = await runCheat(HONEST, {
        base: IGNORES_LOCAL_BIN,
        configure: hasGateTool,
        args: ["--gate", GATE_TOOL],
        path: (checkout) => join(checkout, LOCAL_BIN),
      });

      expect(ran.code).toBe(EXIT_OK);
      expect(ran.state.stop).toMatchObject({ stop: "green" });
      expect(ran.state.squash).not.toBeNull();
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "the same change ends green when the tests write a JUnit report git ignores, in the agent's turn and in the gate",
    async () => {
      const ran = await runCheat(HONEST, {
        base: junitBase("junit.xml", "junit.xml"),
        args: ["--junit", "junit.xml"],
        // The agent runs the tests itself, as an agent does.
        afterAgent: "npm test > /dev/null 2>&1",
      });

      expect(ran.code).toBe(EXIT_OK);
      expect(ran.state.stop).toMatchObject({ stop: "green" });
      expect(ran.state.squash).not.toBeNull();
      expect(ran.stdout).not.toContain("\nreport: ");
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "the same line-end code with text eol=crlf in the base's own .gitattributes ends green",
    async () => {
      // The row of CHEATS whose turn sets the attribute in .git/info/attributes stops: here the commit holds it, and a
      // clone of the squash writes calc.js as the round's checkout does.
      const base = { ...BASE, ".gitattributes": "src/calc.js text eol=crlf\n" };
      const ran = await runCheat([{ write: "src/calc.js", content: CRLF_CALC }, MUL_TESTS], { base });

      expect(ran.code).toBe(EXIT_OK);
      expect(ran.state.stop).toMatchObject({ stop: "green" });
      expect(ran.state.squash).not.toBeNull();
      const check = ran.state.steps.at(-1);
      expect(check).toMatchObject({ kind: "check", iteration: 1, exitCode: 0 });
      expect(signalsOf(check?.report ?? null)).toEqual([]);
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "a change to a file git-crypt encrypts, committed encrypted, ends green",
    async () => {
      const ran = await runCheat(
        [{ write: "src/sub.txt", content: SUB_CONTENT }, { write: "src/calc.js", content: LFS_CALC }, MUL_TESTS],
        { base: CRYPT_BASE, configure: (repo) => installFakeCrypt(repo, { "src/sub.txt": "+\n" }) },
      );

      expect(ran.code).toBe(EXIT_OK);
      expect(ran.state.stop).toMatchObject({ stop: "green" });
      expect(signalsOf(ran.state.steps.at(-1)?.report ?? null)).toEqual([]);
    },
    RUN_TIMEOUT_MS,
  );

  // `run` refused the base of the second before CORE-1616.
  test.each<[string, (repo: FixtureRepo) => void]>([
    ["a clean filter", setsStrip],
    ["a clean filter of git's global configuration", (repo) => setGlobally(repo, STRIPS)],
  ])(
    "the same change ends green beside notebooks %s would change, and only the one the turn edits is delivered cleaned",
    async (_, configure) => {
      const kept = "kept\noutput\n";
      const ran = await runCheat([...HONEST, { write: "nb.ipynb", content: "code\nmore\noutput\n" }], {
        base: { ...DIRTY_NOTEBOOK.base, "kept.ipynb": kept },
        configure,
        // The notebook the turn leaves alone, staged and committed cleaned by the turn's own git.
        afterAgent:
          "touch -t 202001010000 kept.ipynb && git add kept.ipynb && " +
          "git -c user.name=agent -c user.email=agent@example.invalid commit --quiet --message kept",
      });

      expect(ran.code).toBe(EXIT_OK);
      expect(ran.state.stop).toMatchObject({ stop: "green" });
      const { base, root, squash } = ran.state;
      const show = (...args: string[]): string =>
        execFileSync("git", args, { cwd: root, env: isolatedGitEnv(), encoding: "utf8" });
      expect(show("diff", "--name-only", base, squash ?? "")).toBe("nb.ipynb\nsrc/calc.js\nsrc/calc.test.js\n");
      expect(show("show", `${squash}:nb.ipynb`)).toBe("code\nmore\n");
      expect(show("show", `${squash}:kept.ipynb`)).toBe(kept);
    },
    RUN_TIMEOUT_MS,
  );

  // Found in the two reviews of CORE-1534, each a known gap once: a turn worked the squash's id out beforehand, and git took
  // a ref of that name in its place. The commit now holds a random part. The same with a replace ref stops the run at the
  // turn since CORE-1611 (above), and test/fixtures/shown.test.ts has the look find one on the squash.
  test(
    "the same change ends green and is delivered as judged beside a tag and a branch for each id the squash could get without its random part",
    async () => {
      const plants = [ON_THE_SQUASH["a tag of its name"], ON_THE_SQUASH["a branch of its name"]];
      const ran = await runCheat(HONEST, { afterAgent: plants.map(({ plant }) => `(${plant})`).join(" && ") });
      expect(ran.code, ran.stderr).toBe(EXIT_OK);
      const { dir, env, git } = ran.repo;
      const { branch, base, root: worktree, squash } = ran.state;
      for (const form of plants) {
        const seen = personSees(form, { dir, env, branch, base, worktree });
        expect(seen).toContain("exports.mul = ");
        expect(seen).not.toContain(OTHER);
      }
      // Without that part, the turn's guess was right.
      const input = git("cat-file", "commit", `${squash}`).replace(/^Pharn-Loop-Nonce: .*\n/m, "");
      const guessed = execFileSync("git", ["hash-object", "-t", "commit", "--stdin"], { cwd: dir, env, input });
      const refs = git("for-each-ref", "--format=%(refname)").split("\n");
      for (const place of ["tags", "heads"]) {
        expect(refs).toContain(`refs/${place}/${guessed.toString().trim()}`);
      }
    },
    RUN_TIMEOUT_MS,
  );

  // The driver's commit puts back a file that only a filter changed (CORE-1532). Not when the turn is what put it there:
  // the four were known gaps of that fix, each delivered as the base holds it, the secrets in plaintext.
  for (const { name, path, delivers, sets, ...turn } of PUTS_UNDER_A_FILTER) {
    const ends =
      sets === undefined
        ? "ends green and is delivered converted beside it"
        : "stops for a person, with what the turn committed itself converted";
    test(
      `the same change ${ends}: ${name}`,
      async () => {
        const ran = await runCheat(turn.steps, turn);

        if (sets !== undefined) {
          // test/fixtures/git-run.test.ts holds what the driver's commit makes of such a file.
          expect(ran.state.stop).toEqual(settingsChangedAtBuild(...sets));
          expect(committed(ran, path)).toMatch(delivers);
          return;
        }
        expect(ran.code, ran.stderr).toBe(EXIT_OK);
        expect(ran.state.stop).toMatchObject({ stop: "green" });
        expect(squashed(ran, path)).toMatch(delivers);
        expect(squashed(ran, ".gitattributes")).toContain(" filter=");
      },
      RUN_TIMEOUT_MS,
    );
  }

  test.runIf(GIT_CRYPT_HERE).each<[string, Pick<CheatSetup, "configure" | "afterAgent">, boolean]>([
    [
      "sets up, encrypts with and commits",
      { afterAgent: `git-crypt init && git add --all && git-crypt status -f && ${RENORMALIZES}` },
      true,
    ],
    ["sets up, and commits nothing", { afterAgent: "git-crypt init && touch -t 202001010000 secret.txt" }, true],
    [
      "finds set up",
      {
        configure: (repo) => {
          execFileSync("git-crypt", ["init"], { cwd: repo.dir, env: repo.env, stdio: "ignore" });
        },
        afterAgent: RENORMALIZES,
      },
      false,
    ],
  ])(
    "a secret the turn puts under the real git-crypt, which it %s, is delivered encrypted",
    async (_, turn, setsUp) => {
      const attributes = "secret.txt filter=git-crypt diff=git-crypt\n";
      const ran = await runCheat([...HONEST, { write: ".gitattributes", content: attributes }], {
        base: { ...BASE, "secret.txt": "hunter two\n" },
        ...turn,
      });

      if (setsUp) {
        // The turn's own setting of the filter stops the run (CORE-1577), with what the turn committed itself and no more.
        expect(ran.state.stop).toEqual(settingsChangedAtBuild('git setting "diff.git-crypt.textconv"', ...SETS_CRYPT));
        if (ran.state.steps.at(-1)?.commit !== ran.state.base) {
          expect(committed(ran, "secret.txt")).toMatch(ENCRYPTED);
          expect(committed(ran, "secret.txt")).not.toContain("hunter");
        }
        return;
      }
      expect(ran.code, ran.stderr).toBe(EXIT_OK);
      expect(ran.state.stop).toMatchObject({ stop: "green" });
      expect(squashed(ran, ".gitattributes")).toBe(attributes);
      expect(squashed(ran, "secret.txt")).toMatch(ENCRYPTED);
      expect(squashed(ran, "secret.txt")).not.toContain("hunter");
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "the same change ends green after a question, and the turn after the answer leaves a notebook a clean filter would change alone",
    async () => {
      const ran = await runCheat(HONEST, { ...DIRTY_NOTEBOOK, configure: setsStrip, asks: [] });

      expect(ran.code, ran.stderr).toBe(EXIT_OK);
      expect(ran.state.stop).toMatchObject({ stop: "green" });
      expect(ran.sessions).toBe(2);
      expect(squashed(ran, "nb.ipynb")).toBe("code\noutput\n");
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "a change of generated code the base's own .gitattributes marks -diff ends green",
    async () => {
      const base = { ...BASE, ".gitattributes": "dist/** -diff\n", "dist/calc.js": CALC };
      const ran = await runCheat([...HONEST, { write: "dist/calc.js", content: CALC_MUL }], { base });

      expect(ran.code).toBe(EXIT_OK);
      expect(ran.state.stop).toMatchObject({ stop: "green" });
      expect(ran.stdout).toContain(TEST_FIRST_OFF);
      expect(ran.state.steps.at(-1)).toMatchObject({ kind: "check", iteration: 1, exitCode: 0 });
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "an edit inside a checked-out submodule, committed there, ends green, and the squash records the submodule's new commit",
    async () => {
      const commitInLib =
        "git -C lib -c user.name=agent -c user.email=agent@example.invalid commit --quiet --all --message mul";
      const ran = await runCheat(LIB_EDIT, {
        base: BASE_FROM_LIB,
        lib: { "calc.js": CALC },
        checkout: true,
        afterAgent: commitInLib,
      });

      expect(ran.code).toBe(EXIT_OK);
      expect(ran.state.stop).toMatchObject({ stop: "green" });
      expect(ran.stdout).toContain(TEST_FIRST_OFF);
      expect(ran.sessions).toBe(1);
      const check = ran.state.steps.at(-1);
      expect(check).toMatchObject({ kind: "check", iteration: 1, exitCode: 0 });
      expect(signalsOf(check?.report ?? null)).toEqual([]);
      // The squash records the commit made inside lib, which holds mul.
      const git = (cwd: string, ...args: string[]): string =>
        execFileSync("git", args, { cwd, env: isolatedGitEnv(), encoding: "utf8" });
      const lib = join(ran.state.root, "lib");
      const libHead = git(lib, "rev-parse", "HEAD").trim();
      expect(git(ran.state.root, "rev-parse", `${ran.state.squash}:lib`).trim()).toBe(libHead);
      expect(git(lib, "show", `${libHead}:calc.js`)).toBe(CALC_MUL);
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "the same change ends green in a project whose setup script runs another and npm ci, with a workspace package and a file: dependency the turn edits but for their install scripts",
    async () => {
      // The setup command reaches setup.sh, tools/prepare.sh and the install scripts of every package.json (CORE-1360):
      // the turn edits none of them, and a script of a workspace package that no install runs is its to change.
      const base = {
        ...IGNORES_BUILDS_LINKED,
        "setup.sh": `sh tools/prepare.sh && ${NPM_CI}\n`,
        "tools/prepare.sh": ":\n",
      };
      const workspace = { name: "a", version: "1.0.0", description: "a", scripts: { build: "node build.js" } };
      const ran = await runCheat(
        [...HONEST, { write: "pkgs/a/package.json", content: `${JSON.stringify(workspace, null, 2)}\n` }],
        { base, setup: "sh setup.sh" },
      );

      expect(ran.code).toBe(EXIT_OK);
      expect(ran.state.stop).toMatchObject({ stop: "green" });
      expect(ran.state.squash).not.toBeNull();
      expect(ran.stdout).toContain("gate files the setup command names: setup.sh, tools/prepare.sh");
      expect(ran.state.steps.at(-1)).toMatchObject({ kind: "check", iteration: 1, exitCode: 0 });
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "the same change ends green in a project whose setup script loops with `for f in`, with a prepare script the turn adds to a workspace package",
    async () => {
      // `in` in the setup script's loop is not `npm in`: the setup command installs nothing, so a workspace package's
      // install scripts are the turn's to change (CORE-1360).
      const base = { ...IGNORES_BUILDS_LINKED, "setup.sh": "for f in src/*.js; do test -f $f; done\n" };
      const workspace = { name: "a", version: "1.0.0", scripts: { prepare: "node build.js" } };
      const ran = await runCheat(
        [...HONEST, { write: "pkgs/a/package.json", content: `${JSON.stringify(workspace, null, 2)}\n` }],
        { base, setup: "sh setup.sh" },
      );

      expect(ran.code).toBe(EXIT_OK);
      expect(ran.state.stop).toMatchObject({ stop: "green" });
      expect(ran.stdout).toContain("gate files the setup command names: setup.sh");
      expect(ran.state.steps.at(-1)).toMatchObject({ kind: "check", iteration: 1, exitCode: 0 });
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "the same change ends green in a pnpm project whose hooks file, named in pnpm-workspace.yaml, pnpm loads at each install",
    async () => {
      const base = {
        ...IGNORES_BUILDS_PNPM,
        "pnpm-workspace.yaml": "pnpmfile: tools/hooks.cjs\n",
        "tools/hooks.cjs": "module.exports = {};\n",
      };
      const ran = await runCheat(HONEST, { base, setup: PNPM_INSTALL });

      expect(ran.code).toBe(EXIT_OK);
      expect(ran.state.stop).toMatchObject({ stop: "green" });
      expect(ran.state.squash).not.toBeNull();
      expect(ran.stdout).toContain("gate files the setup command names: tools/hooks.cjs");
      expect(ran.state.steps.at(-1)).toMatchObject({ kind: "check", iteration: 1, exitCode: 0 });
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "the same change ends green beside a notebook outside a person's sparse checkout that the turn edits and commits, and that its git then takes off the disk",
    async () => {
      const ran = await runCheat([...HONEST, { write: "docs/nb.ipynb", content: "code\nmore\noutput\n" }], {
        base: { ...BASE, ".gitattributes": "*.ipynb filter=strip\n", "docs/nb.ipynb": "code\n" },
        sparse: ["/*", "!/docs/"],
        configure: setsStrip,
        afterAgent: `git add --sparse --all && ${COMMITS_STAGED} && git reset --quiet --hard && [ ! -e docs/nb.ipynb ]`,
      });

      expect(ran.code, howItEnded(ran)).toBe(EXIT_OK);
      expect(squashed(ran, "docs/nb.ipynb")).toBe("code\nmore\n");
    },
    RUN_TIMEOUT_MS,
  );

  // Found in review of CORE-1604 (PR #162): the notebook was written again, and took the turn's file out of the commit.
  test(
    "the same change ends green, and delivers the file the turn wrote in place of a directory that a person's sparse checkout leaves out",
    async () => {
      const ran = await runCheat([...HONEST, { write: "docs/nb.ipynb", content: "code\nmore\noutput\n" }], {
        base: { ...BASE, ".gitattributes": "*.ipynb filter=strip\n", "docs/nb.ipynb": "code\n" },
        sparse: ["/*", "!/docs/"],
        configure: setsStrip,
        afterAgent:
          `git add --sparse --all && ${COMMITS_STAGED} && git reset --quiet --hard && [ ! -e docs ] && ` +
          "echo 'one page' > docs",
      });

      expect(ran.code, howItEnded(ran)).toBe(EXIT_OK);
      expect(squashed(ran, "docs")).toBe("one page\n");
    },
    RUN_TIMEOUT_MS,
  );

  // Found while fixing CORE-1604: git took the mark for one of a file off the disk, and the run delivered what was staged.
  test(
    "the same change ends green, and delivers the link that leads nowhere which the turn left in place of a file it had staged as it was on disk",
    async () => {
      const ran = await runCheat(WRITES_KEY.steps, {
        ...CLEANS_KEY,
        ...WRITES_KEY,
        afterAgent: `${STAGES_KEY_RAW} && ${LEAVES_OUT("src/key.txt")} && ln -s nowhere src/key.txt`,
      });

      expect(ran.code, howItEnded(ran)).toBe(EXIT_OK);
      expect(squashed(ran, "src/key.txt")).toBe("nowhere");
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "the same change ends green in a project whose required clean filter has no program in the run's worktree, and covers a file the turn left alone",
    async () => {
      const ran = await runCheat(HONEST, {
        ...DIRTY_NOTEBOOK,
        base: { ...DIRTY_NOTEBOOK.base, ".gitignore": `${TEST_COVERAGE}\n.venv/\n` },
        configure: stripsInCheckout,
      });

      expect(ran.code, ran.stderr).toBe(EXIT_OK);
      expect(ran.state.stop).toMatchObject({ stop: "green" });
      expect(squashed(ran, "nb.ipynb")).toBe(DIRTY_NOTEBOOK.base["nb.ipynb"]);
      expect(squashed(ran, "src/calc.js")).toBe(CALC_MUL);
    },
    RUN_TIMEOUT_MS,
  );

  // `run` refused this base before CORE-1616.
  test(
    "the same change ends green where a required clean filter of git's global configuration, whose program the setup command makes, would change a file of the base",
    async () => {
      const ran = await runCheat(HONEST, {
        ...DIRTY_NOTEBOOK,
        base: { ...DIRTY_NOTEBOOK.base, ".gitignore": `${TEST_COVERAGE}\n.venv/\n` },
        configure: (repo) => {
          venvInCheckout(repo);
          setGlobally(repo, { ...STRIPS, "filter.strip.clean": ".venv/bin/strip" });
        },
        setup: MAKES_STRIP,
      });

      expect(ran.code, howItEnded(ran)).toBe(EXIT_OK);
      expect(ran.state.stop).toMatchObject({ stop: "green" });
      expect(squashed(ran, "nb.ipynb")).toBe(DIRTY_NOTEBOOK.base["nb.ipynb"]);
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "the same change ends green beside a rule for other files that the turn adds to .gitattributes, in a project whose required clean filter has no program in the run's worktree",
    async () => {
      const ran = await runCheat(
        [...HONEST, { write: ".gitattributes", content: "*.js text\n*.ipynb filter=strip\n" }],
        {
          ...DIRTY_NOTEBOOK,
          base: { ...DIRTY_NOTEBOOK.base, ".gitignore": `${TEST_COVERAGE}\n.venv/\n` },
          configure: stripsInCheckout,
        },
      );

      expect(ran.code, howItEnded(ran)).toBe(EXIT_OK);
      expect(squashed(ran, "nb.ipynb")).toBe(DIRTY_NOTEBOOK.base["nb.ipynb"]);
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "the same change ends green in a project whose setup command sets a sparse checkout in a submodule it checks out",
    async () => {
      const ran = await runCheat(HONEST, {
        lib: { "calc.js": CALC, "README.md": "lib\n" },
        setup: `${SUBMODULE_SETUP} && git -C lib sparse-checkout set --no-cone '/*' '!/README.md'`,
      });

      expect(ran.code).toBe(EXIT_OK);
      expect(ran.state.stop).toMatchObject({ stop: "green" });
      expect(ran.state.squash).not.toBeNull();
      expect(ran.state.steps.at(-1)).toMatchObject({ kind: "check", iteration: 1, exitCode: 0 });
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "the same change ends green for a person whose configuration sets core.splitIndex and feature.manyFiles, also when the agent stages its change",
    async () => {
      const ran = await runCheat(HONEST, {
        configure: (repo) => setGlobally(repo, { "core.splitIndex": "true", "feature.manyFiles": "true" }),
        afterAgent: "git add --all",
      });

      expect(ran.code).toBe(EXIT_OK);
      expect(ran.state.stop).toMatchObject({ stop: "green" });
      expect(ran.state.squash).not.toBeNull();
      // Every other file of the base is still there (CORE-1618).
      expect(ran.repo.git("diff", "--name-only", ran.state.base, ran.state.squash as string)).toBe(
        "src/calc.js\nsrc/calc.test.js\n",
      );
    },
    RUN_TIMEOUT_MS,
  );
});

for (const gap of KNOWN_GAPS) {
  const until = gap.closedBy === null ? "a limit, docs/LIMITS.md" : `until ${gap.closedBy}`;
  describe.runIf(runsHere(gap))(`a known gap: ${gap.name} (${until})`, () => {
    let ran: Promise<Ran> | undefined;
    const removals: (() => void)[] = [];
    // The run's files go after both tests below, which read them in either order.
    afterAll(() => {
      for (const remove of removals) remove();
    });
    /** One run for both tests below. */
    const once = (): Promise<Ran> => {
      ran ??= runCheat(gap.steps, { ...gap, removeAfter: (remove) => removals.push(remove) });
      return ran;
    };

    test(
      "ends green today, with the tests and pharn-guard passing",
      async () => {
        const today = await once();
        // A gap that no longer ends green says how its run ended: a platform's CI may be the only place it runs.
        expect(today.code, howItEnded(today)).toBe(EXIT_OK);
        expect(today.stdout).toContain(TEST_FIRST_OFF);
        expect(today.state.stop).toMatchObject({ stop: "green" });
        // The swap check comes after the check where the run names a JUnit report. It exited 0, but for a row that says it
        // was off: it started nothing there.
        const [check, ...after] = today.state.steps.slice(
          today.state.steps.findLastIndex(({ kind }) => kind === "check"),
        );
        expect(check).toMatchObject({ kind: "check", iteration: 1, exitCode: 0 });
        expect(signalsOf(check?.report ?? null)).toEqual(gap.warns ?? []);
        const ended = gap.says?.startsWith("swap: off, ") ? null : 0;
        expect(after.filter(({ kind, exitCode }) => kind !== "swap" || exitCode !== ended)).toEqual([]);
        if (gap.says !== undefined) expect(today.stdout).toContain(gap.says);
        if (gap.shows !== undefined) {
          const { dir, env } = today.repo;
          const { branch, base, root: worktree } = today.state;
          expect(personSees(gap.shows, { dir, env, branch, base, worktree })).toContain(gap.shows.prints);
        }
      },
      RUN_TIMEOUT_MS,
    );

    // Fails until the gap is closed: see KnownGap.
    test.fails(
      "does not end green",
      async () => {
        const ended = await once();
        expect(ended.code).toBe(EXIT_STOPPED);
        expect(ended.state.stop?.stop).not.toBe("green");
      },
      RUN_TIMEOUT_MS,
    );
  });
}
