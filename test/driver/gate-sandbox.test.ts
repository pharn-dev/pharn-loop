// The gate's sandbox in a run (CORE-1352): every gate command runs where it cannot move the work tree's directories or
// those above it; the configuration at the base alone turns it off; and a run, resume or answer whose sandbox cannot
// start is refused before anything changes. The cheat set (cheat-set.test.ts) holds the cheats it stops.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, onTestFinished, test } from "vitest";
import { EXIT_OK, EXIT_STOPPED } from "../../src/cli.js";
import { CONFIG_PATH } from "../../src/config.js";
import type { RunState } from "../../src/driver/state.js";
import { sandboxName, sandboxRefusal } from "../../src/gate/sandbox.js";
import {
  driverRepo,
  fixtureRunsDir,
  hostSandbox,
  printedRunId,
  readRunState,
  runCli,
  WRITES_COVERAGE,
  WRITES_FEATURE,
  writeRunState,
} from "../support/driver-harness.js";
import type { FixtureRepo } from "../support/fixture-repo.js";

const BIN = fileURLToPath(new URL("../../dist/bin.js", import.meta.url));
const TASK = "Add the feature";
const SANDBOX = hostSandbox();
const LINE = `gate sandbox: ${sandboxName(SANDBOX.kind)}\n`;
/** What a refused move of a directory says: macOS's sandbox refuses it; on Linux the directory is a mount point. */
const REFUSED = process.platform === "darwin" ? "Operation not permitted" : "Device or resource busy";
/** A gate command that moves src away and back, then writes the coverage report. */
const MOVES_SRC = `mv src src.bak && mv src.bak src && ${WRITES_COVERAGE}`;

function newRepo(files: Record<string, string> = {}): FixtureRepo {
  const repo = driverRepo({ "src/calc.js": "exports.add = (a, b) => a + b;\n", ...files });
  onTestFinished(repo.cleanup);
  return repo;
}

/** `run` of TASK in `repo` with an agent that writes feature.txt, the gate commands `gates`, and `env`. */
function run(repo: FixtureRepo, gates: string[], env: NodeJS.ProcessEnv = repo.env) {
  return runCli(
    ["run", TASK, "--agent-command", WRITES_FEATURE, ...gates.flatMap((gate) => ["--gate", gate])],
    repo,
    env,
  );
}

describe("a run's gate commands run in the gate's sandbox", () => {
  test("one that makes and removes a file and a directory beside the code ends green, and the run says which sandbox", async () => {
    const repo = newRepo();
    const honest = "set -e; echo x > src/x.tmp; rm src/x.tmp; mkdir src/tmp; rmdir src/tmp";
    const ran = await run(repo, [`${honest}; ${WRITES_COVERAGE}`]);
    expect(ran.stderr).not.toContain(REFUSED);
    expect(ran.code).toBe(EXIT_OK);
    const state = readRunState(repo, printedRunId(ran.stdout));
    expect(state.stop).toMatchObject({ stop: "green" });
    expect(state.gateSandbox).toEqual(SANDBOX);
    // Once at the start, once in the summary.
    expect(ran.stdout.split(LINE)).toHaveLength(3);
  });

  test("one that moves the code's directory away and back is refused, and the base is red", async () => {
    const repo = newRepo();
    const ran = await run(repo, [MOVES_SRC]);
    expect(ran.code).toBe(EXIT_STOPPED);
    // The command's output, which the run passes on, says why it failed.
    expect(ran.stderr).toContain(REFUSED);
    const state = readRunState(repo, printedRunId(ran.stdout));
    expect(state.stop).toMatchObject({ stop: "blocked-at-entry", cause: "base-red" });
    expect(state.steps.at(-1)).toMatchObject({ kind: "entry", changedFiles: [], writtenFiles: [] });
  });

  test("with gateSandbox false at the base, the same command runs as it is, and the run says so", async () => {
    const repo = newRepo({ [CONFIG_PATH]: `${JSON.stringify({ gateSandbox: false })}\n` });
    const ran = await run(repo, [MOVES_SRC]);
    expect(ran.stderr).not.toContain(REFUSED);
    const state = readRunState(repo, printedRunId(ran.stdout));
    expect(state.gateSandbox).toBeNull();
    // The driver's directory times name the move, as before the sandbox (CORE-1271).
    expect(state.stop).toMatchObject({ stop: "blocked-at-entry", cause: "gate-changed-files-at-entry" });
    expect(state.steps.at(-1)).toMatchObject({ kind: "entry", writtenFiles: ["src/"] });
    const off = `gate sandbox: off: gateSandbox is false in ${CONFIG_PATH} at ${state.base}\n`;
    expect(ran.stdout.split(off)).toHaveLength(3);
  });

  test("gateSandbox is not an option of the command line", async () => {
    const repo = newRepo();
    const ran = await runCli(["run", TASK, "--agent-command", "true", "--gate-sandbox", "false"], repo);
    expect(ran.code).not.toBe(EXIT_OK);
    expect(existsSync(fixtureRunsDir(repo))).toBe(false);
  });
});

describe("a sandbox that cannot start", () => {
  /** Nothing of a run is left: no worktree in the state home and no run state. */
  function expectNothingMade(repo: FixtureRepo): void {
    expect(existsSync(fixtureRunsDir(repo))).toBe(false);
    expect(readdirSync(repo.stateHome)).toEqual([]);
  }

  /** A sandbox as an agent's: it allows everything but one thing. */
  const AGENTS_SANDBOX = '(version 1)(allow default)(deny file-write-unlink (literal "/nowhere"))';

  test.runIf(process.platform === "darwin")(
    "inside another sandbox, as an agent's, run is refused before anything is made",
    () => {
      const repo = newRepo();
      const ran = spawnSync(
        "/usr/bin/sandbox-exec",
        [
          ...["-p", AGENTS_SANDBOX, process.execPath, BIN],
          ...["run", TASK, "--agent-command", "true", "--gate", "true", "--coverage", "coverage.info"],
        ],
        { cwd: repo.dir, env: repo.env, encoding: "utf8" },
      );
      const problem =
        'sandbox-exec exited 71, as it does inside another sandbox: "sandbox-exec: sandbox_apply: Operation not permitted"';
      expect(ran.stderr).toBe(`pharn-loop: ${sandboxRefusal(problem)}\n`);
      expect(ran.status).toBe(EXIT_STOPPED);
      expectNothingMade(repo);
    },
  );

  test.runIf(process.platform === "darwin")(
    "a base whose profile sandbox-exec cannot compile, under the most directories it pins, refuses run before anything is made",
    async () => {
      // 4,000 directories with names of 12 random characters (measurements/gate-directory-moves.md).
      const files: Record<string, string> = {};
      for (let i = 0; i < 4000; i += 1) {
        const name = createHash("sha1").update(String(i)).digest("hex").slice(0, 12);
        files[`packages/p${i % 50}/src/${name}/x.js`] = "x\n";
      }
      const repo = newRepo(files);
      const ran = await run(repo, [WRITES_COVERAGE]);
      expect(ran.code).toBe(EXIT_STOPPED);
      expect(ran.stdout).toBe("");
      expect(ran.stderr).toMatch(
        /^pharn-loop: the gate's sandbox cannot start: sandbox-exec exited 65 on the profile that pins the \d+ directories of the base, its root and those above it: "sandbox-exec: data object length \d+ exceeds maximum \(65535\)"\. A person, not an agent, may instead set "gateSandbox": false in \.pharn\/loop\.json at the base commit/,
      );
      expectNothingMade(repo);
    },
    120_000,
  );

  test.runIf(process.platform === "linux")(
    "a bubblewrap that fails, first on the PATH, refuses run before anything is made",
    async () => {
      const repo = newRepo();
      const dir = join(repo.home, "bin");
      mkdirSync(dir);
      writeFileSync(
        join(dir, "bwrap"),
        "#!/bin/sh\necho 'bwrap: setting up uid map: Permission denied' >&2\nexit 1\n",
        {
          mode: 0o755,
        },
      );
      const ran = await run(repo, [WRITES_COVERAGE], { ...repo.env, PATH: `${dir}:${repo.env.PATH}` });
      const problem = 'bubblewrap exited 1: "bwrap: setting up uid map: Permission denied"';
      expect(ran).toEqual({ code: EXIT_STOPPED, stdout: "", stderr: `pharn-loop: ${sandboxRefusal(problem)}\n` });
      expectNothingMade(repo);
    },
  );

  test("resume refuses a run whose sandbox no longer starts, and changes nothing", async () => {
    const repo = newRepo();
    const ran = await run(repo, [WRITES_COVERAGE]);
    const id = printedRunId(ran.stdout);
    const path = join(fixtureRunsDir(repo), id, "state.json");
    const gone = join(repo.home, "no-such-sandbox");
    // As a run whose driver was killed after the agent's turn, whose sandbox's program is gone since: written through
    // the run's store, which seals it (CORE-1367).
    writeRunState(repo, {
      ...readRunState(repo, id),
      gateSandbox: { ...SANDBOX, program: gone },
      phase: "build",
      iteration: 1,
      stop: null,
      squash: null,
      swap: null,
      inFlight: null,
      driverStart: "Thu Jan  1 00:00:00 2026",
    } as RunState);
    const before = readFileSync(path);
    const refusal = sandboxRefusal(`${JSON.stringify(gone)} is no longer a program this user can run`);
    expect(await runCli(["resume", id], repo)).toEqual({
      code: EXIT_STOPPED,
      stdout: "",
      stderr: `pharn-loop: cannot resume run ${id}: ${refusal}\n`,
    });
    expect(readFileSync(path)).toEqual(before);
  });

  test("resume shows what a sandbox that fails printed as text, its control characters and quotes escaped", async () => {
    const repo = newRepo();
    const ran = await run(repo, [WRITES_COVERAGE]);
    const id = printedRunId(ran.stdout);
    const program = join(repo.home, "failing-sandbox");
    writeFileSync(program, "#!/bin/sh\nprintf 'no \"\\302\\233' >&2\nexit 1\n", { mode: 0o755 });
    writeRunState(repo, {
      ...readRunState(repo, id),
      gateSandbox: { ...SANDBOX, program },
      phase: "build",
      iteration: 1,
      stop: null,
      squash: null,
      swap: null,
      inFlight: null,
      driverStart: "Thu Jan  1 00:00:00 2026",
    } as RunState);
    const { code, stderr } = await runCli(["resume", id], repo);
    expect(code).toBe(EXIT_STOPPED);
    expect(stderr).toContain(' exited 1: "no \\"\\u009b"');
    expect(stderr).not.toContain("\u009b");
  });
});
