import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Context, type Io, main } from "../../src/cli.js";
import { createCommandPorts, isAlive, processStart } from "../../src/command-ports.js";
import type { Ports } from "../../src/driver/ports.js";
import { createStore, runsDir } from "../../src/driver/run-store.js";
import { parseState, type RunState, type StepRecord } from "../../src/driver/state.js";
import { createGit } from "../../src/git.js";
import { type FixtureRepo, isolatedGitEnv } from "./fixture-repo.js";

// Helpers for driver tests that run in the test process, so that coverage sees the driver's code.

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs the command line in the test process, in `cwd`, with the isolated git environment. */
export async function runCli(argv: readonly string[], cwd: string, env = isolatedGitEnv()): Promise<CliResult> {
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
  const context: Context = { cwd, env };
  const code = await main(argv, io, context);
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
  const env = isolatedGitEnv();
  const git = createGit(env);
  let collected = "";
  return {
    ...createCommandPorts(env),
    store: createStore(join(repo.dir, ".git")),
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
