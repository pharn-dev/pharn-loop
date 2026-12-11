import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createAgentPort } from "../../src/agents/index.js";
import { branchName } from "../../src/branch.js";
import { type Context, type Io, main } from "../../src/cli.js";
import { createCommandPorts, isAlive, processStart } from "../../src/command-ports.js";
import type { RunOptions } from "../../src/driver/driver.js";
import type { Ports } from "../../src/driver/ports.js";
import { newRunId } from "../../src/driver/run-id.js";
import { createStore, runsDir } from "../../src/driver/run-store.js";
import { parseState, type RunState, type StepRecord } from "../../src/driver/state.js";
import { checkCommand, createCheckPort, PHARN_CI_VERSION } from "../../src/gate/pharn-ci.js";
import { createGit } from "../../src/git.js";
import { worktreePath } from "../../src/worktree-path.js";
import { GREEN_PHARN_CI } from "./fake-pharn-ci.js";
import { createFixtureRepo, type FixtureRepo, isolatedGitEnv } from "./fixture-repo.js";

// Helpers for driver tests that run in the test process, so that coverage sees the driver's code.

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** The coverage report a test run names when its command line does not. */
export const TEST_COVERAGE = "coverage.info";

/** A small lcov report: what a fixture's gate commands are taken to have written at `TEST_COVERAGE`. */
export const TEST_LCOV = "TN:\nSF:code.txt\nDA:1,1\nLF:1\nLH:1\nend_of_record\n";

/**
 * A fixture repository for runs: `files` and, in its one commit, the coverage report at `TEST_COVERAGE`, so every run's
 * worktree holds the report the check needs. A test of a missing report gives `{ [TEST_COVERAGE]: "" }`, or names
 * another `--coverage`.
 */
export function driverRepo(files: Readonly<Record<string, string>> = { "README.md": "# fixture\n" }): FixtureRepo {
  return createFixtureRepo({ [TEST_COVERAGE]: TEST_LCOV, ...files });
}

/**
 * Runs the command line in the test process. Given a fixture repository, in its work tree with its environment, so the
 * run's worktree goes in its state home; given a directory, there with `env`, by default the isolated git environment.
 * pharn-ci is `pharnCi`, by default a fake that passes every check (`fake-pharn-ci.ts`), and a `run` that names no
 * `--coverage` gets `--coverage coverage.info`, as every run needs one: give `--coverage` to test the option itself.
 */
export async function runCli(
  argv: readonly string[],
  at: string | FixtureRepo,
  env: NodeJS.ProcessEnv = typeof at === "string" ? isolatedGitEnv() : at.env,
  pharnCi: readonly [string, ...string[]] = GREEN_PHARN_CI,
): Promise<CliResult> {
  const cwd = typeof at === "string" ? at : at.dir;
  let stdout = "";
  let stderr = "";
  const io: Io = {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  };
  const context: Context = { cwd, env, pharnCi };
  const args = argv[0] === "run" && !argv.includes("--coverage") ? [...argv, "--coverage", TEST_COVERAGE] : argv;
  const code = await main(args, io, context);
  return { code, stdout, stderr };
}

/** The run id that `run` printed on its first line. */
export function printedRunId(stdout: string): string {
  const [first = ""] = stdout.split("\n");
  if (!first.startsWith("run ")) throw new Error(`no run id in ${JSON.stringify(stdout)}`);
  return first.slice("run ".length);
}

/** The directory that holds the runs of the fixture repository. */
export function fixtureRunsDir(repo: FixtureRepo): string {
  return runsDir(join(repo.dir, ".git"));
}

export function readRunState(repo: FixtureRepo, id: string): RunState {
  return parseState(readFileSync(join(fixtureRunsDir(repo), id, "state.json"), "utf8"));
}

export function readRunLog(repo: FixtureRepo, id: string): StepRecord[] {
  const path = join(fixtureRunsDir(repo), id, "log.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as StepRecord);
}

/** The ports the command line builds, for the fixture repository, with the output collected. */
export function fixturePorts(repo: FixtureRepo, overrides: Partial<Ports> = {}): Ports & { collected: () => string } {
  const env = repo.env;
  const git = createGit(env);
  let collected = "";
  return {
    agent: createAgentPort(env),
    gate: createCommandPorts(env).gate,
    check: createCheckPort(env, GREEN_PHARN_CI),
    store: createStore(join(repo.dir, ".git")),
    commit: (root, message) => git.commitAll(root, message),
    squash: (request) => git.squash(join(repo.dir, ".git"), request),
    head: (root) => git.head(root),
    tree: (root) => git.tree(root),
    now: () => new Date().toISOString(),
    monotonicMs: () => performance.now(),
    isAlive,
    processStart,
    selfPid: process.pid,
    output: (chunk) => {
      collected += chunk;
    },
    collected: () => collected,
    ...overrides,
  };
}

/** The (kind, iteration, command, exit code) of each step: what two runs of the same scenario must share. */
export function stepTrace(steps: readonly StepRecord[]): string[] {
  return steps.map((step) => `${step.kind} ${step.iteration} ${step.command} -> ${step.exitCode}`);
}

/**
 * The options of a new run in the fixture repository, as `pharn-loop run` makes them: a new id, and a worktree on the
 * run's branch at HEAD, created here. Fields can be replaced; the agent is the command template `true`, the gate
 * `true` and the entry limit a minute unless given.
 */
export function fixtureRun(repo: FixtureRepo, overrides: Partial<RunOptions> = {}): RunOptions {
  const git = createGit(repo.env);
  const id = newRunId();
  const task = overrides.task ?? "Remove the bug";
  const base = git.head(repo.dir);
  const root = worktreePath(repo.env, git.commonDir(repo.dir), id);
  const branch = branchName(task, id);
  git.addWorktree(repo.dir, root, branch, base);
  return {
    id,
    task,
    base,
    root,
    branch,
    setup: null,
    adapter: "command",
    agent: "true",
    agentTimeoutMs: 60_000,
    gates: ["true"],
    coverage: TEST_COVERAGE,
    checker: { version: PHARN_CI_VERSION, command: checkCommand(base, TEST_COVERAGE) },
    entryTimeoutMs: 60_000,
    cap: 3,
    ...overrides,
  };
}

/** The lines `run`, `status` and `resume` print about where a run's work is, as the command line writes them. */
export function whereLines(state: RunState): string {
  let lines = `branch: ${state.branch}\nworktree: ${state.root}\n`;
  if (state.stop?.stop === "green") {
    lines += state.squash === null ? `not squashed: pharn-loop resume ${state.id}\n` : `squash: ${state.squash}\n`;
  }
  return lines;
}
