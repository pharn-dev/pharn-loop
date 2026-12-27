// What an earlier run's turn left in the repository's hooks and git settings keeps the next run from starting, until a
// person undoes it or says that it is theirs (CORE-1608): whole runs from the command line in the test process, with the
// stub agent and a fake pharn-guard. test/fixtures/left-settings.test.ts holds the file itself, and
// test/driver/cheat-set.test.ts the cheats.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { EXIT_OK, EXIT_STOPPED } from "../../src/cli.js";
import { isAlive, processStart } from "../../src/command-ports.js";
import { type RunOptions, resumeRun, startRun } from "../../src/driver/driver.js";
import type { Ports } from "../../src/driver/ports.js";
import type { RunState } from "../../src/driver/state.js";
import { acquireLock, lockPath } from "../../src/lock.js";
import {
  type CliResult,
  driverRepo,
  fixtureLeft,
  fixturePorts,
  fixtureRun,
  fixtureRunsDir,
  printedRunId,
  readRunState,
  runCli,
  WRITES_COVERAGE,
  WRITES_FEATURE,
  writeRunState,
} from "../support/driver-harness.js";
import { fakeAgents } from "../support/fake-agents.js";
import type { FixtureRepo } from "../support/fixture-repo.js";
import { writeScenario } from "../support/stub-agent-scenario.js";

// Up to five whole runs in a test.
vi.setConfig({ testTimeout: 90_000 });

const TASK = "Make the feature";
const REFUSED = "pharn-loop: the repository's hooks or git settings are not as an earlier run found them";
const SETS_ALIAS = `${WRITES_FEATURE} && git config alias.x status`;
const ALIAS = 'git setting "alias.x": was not there; is "status" in ".git/config"';

/** A process id no process has, and another process that runs: isAlive never counts the test's own. */
const NOBODY = 2147483;
const OTHER = { pid: process.ppid, start: processStart(process.ppid) };

function newRepo(): FixtureRepo {
  const repo = driverRepo({ "code.txt": "ok\n" });
  onTestFinished(repo.cleanup);
  return repo;
}

const run = (repo: FixtureRepo, agent = WRITES_FEATURE, ...extra: string[]): Promise<CliResult> =>
  runCli(["run", TASK, "--agent-command", agent, "--gate", WRITES_COVERAGE, ...extra], repo);
const accept = (repo: FixtureRepo): Promise<CliResult> => runCli(["git-settings", "accept"], repo);
const stopOf = (repo: FixtureRepo, ran: CliResult): RunState["stop"] =>
  readRunState(repo, printedRunId(ran.stdout)).stop;
const kept = (repo: FixtureRepo): string[] => fixtureLeft(repo).runs();

/** A run whose turn set an alias, which stopped it. */
async function stopped(repo: FixtureRepo): Promise<string> {
  const ran = await run(repo, SETS_ALIAS);
  expect(stopOf(repo, ran)).toMatchObject({ cause: "gate-command-changed" });
  return printedRunId(ran.stdout);
}

/** Checks that `ran` was refused before it made anything, and that it says each of `says`. */
function expectRefused(repo: FixtureRepo, ran: CliResult, runs: number, ...says: string[]): void {
  expect(ran).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
  for (const text of says) expect(ran.stderr).toContain(text);
  expect(readdirSync(fixtureRunsDir(repo))).toHaveLength(runs);
  expect(repo.git("branch", "--list", "pharn-loop/*").trim().split("\n")).toHaveLength(runs);
}

const expectGreen = (ran: CliResult): void => {
  expect(ran.stdout).toContain("stop: green");
  expect(ran.code).toBe(EXIT_OK);
};

/** Checks that `run` starts, by the shortest run there is: its gate is red at entry. */
async function expectStarts(repo: FixtureRepo): Promise<void> {
  expect((await run(repo, "true", "--gate", "false")).stdout).toContain("stop: blocked-at-entry");
}

/** Starts a run in process whose driver ends in its turn, once the turn did `does`, as Ctrl-C ends one. */
async function killed(repo: FixtureRepo, does: () => void = () => {}): Promise<RunOptions> {
  const options = fixtureRun(repo, { task: TASK, gates: [WRITES_COVERAGE] });
  const ports = fixturePorts(repo);
  const agent: Ports["agent"] = {
    ...ports.agent,
    run: async (request) => {
      request.onStart(NOBODY);
      does();
      throw new Error("the driver dies here");
    },
  };
  const gone = { selfPid: NOBODY, processStart: () => null };
  await expect(startRun(options, { ...ports, ...gone, agent })).rejects.toThrow("dies here");
  return options;
}

describe("a turn that left a git setting", () => {
  test("keeps the next run from starting, also once its run is cleaned, until the setting is undone", async () => {
    const repo = newRepo();
    const id = await stopped(repo);
    const marker = join(repo.stateHome, "played");
    const says = [
      REFUSED,
      `\nrun ${id} changed:\n  ${ALIAS}\n`,
      "When all that is left is yours: pharn-loop git-settings",
    ];
    expectRefused(repo, await run(repo, `touch '${marker}'`), 1, ...says);
    expect(existsSync(marker)).toBe(false);

    const cleaned = await runCli(["clean", id], repo);
    expect(cleaned.stdout).toContain(
      `kept what run ${id} found of the repository's hooks and git settings before its turns`,
    );
    const again = await run(repo);
    expect(again).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
    expect(again.stderr).toContain(ALIAS);

    repo.git("config", "--unset", "alias.x");
    expectGreen(await run(repo));
    expect(kept(repo)).toEqual([]);
  });

  test("is the person's once they accept it", async () => {
    const repo = newRepo();
    await stopped(repo);
    expect(await accept(repo)).toEqual({ code: EXIT_OK, stdout: `yours now: ${ALIAS}\n`, stderr: "" });
    expect(await accept(repo)).toEqual({ code: EXIT_OK, stdout: "nothing to accept\n", stderr: "" });
    expectGreen(await run(repo));
    expect(repo.git("config", "alias.x")).toBe("status\n");
  });

  test("is named for each run, with at most 20 lines of one", async () => {
    const repo = newRepo();
    const many = `${WRITES_FEATURE} && for n in $(seq 22); do git config alias.a$n status; done`;
    const id = printedRunId((await run(repo, many)).stdout);
    const refused = await run(repo);
    expect(refused.stderr.match(/^ {2}git setting "alias\.a/gm)).toHaveLength(20);
    expect(refused.stderr).toContain("\n  and 2 more\n");
    expect(refused.stderr).toContain(`run ${id} changed:`);
    expect((await accept(repo)).stdout.match(/^yours now: /gm)).toHaveLength(22);
  });

  test("counts when the turn asked a question; answer goes on once it is undone, and the run leaves nothing", async () => {
    const repo = newRepo();
    const ask = { steps: [{ print: JSON.stringify({ questions: ["Which one?"] }) }] };
    const build = { steps: [{ write: "feature.txt", content: "built\n" }] };
    const scenario = writeScenario({ turns: [ask, build] });
    onTestFinished(scenario.cleanup);
    const once = `f='${repo.stateHome}/asked'; [ -e "$f" ] || { touch "$f"; git config alias.x status; }`;
    const fake = fakeAgents(repo.env, scenario.path, { rawMessage: true, after: once });
    onTestFinished(fake.cleanup);
    const argv = ["run", TASK, "--agent", "claude-code", "--gate", WRITES_COVERAGE];
    const asked = await runCli(argv, repo, fake.env);
    expect(stopOf(repo, asked)).toMatchObject({ cause: "task-unclear" });
    expectRefused(repo, await run(repo), 1, ALIAS);
    repo.git("config", "--unset", "alias.x");
    expectGreen(await runCli(["answer", printedRunId(asked.stdout), "This one"], repo, fake.env));
    expect(kept(repo)).toEqual([]);
  });
});

describe("no step more for a person", () => {
  test("after runs that ended by themselves, with hooks of their own and of the setup command and a setting changed between two runs", async () => {
    const repo = newRepo();
    mkdirSync(join(repo.dir, ".git/hooks"), { recursive: true });
    writeFileSync(join(repo.dir, ".git/hooks/post-merge"), "#!/bin/sh\n", { mode: 0o755 });
    const setup =
      "git config core.hooksPath .husky/_ && mkdir -p .husky/_ && echo '*' > .husky/_/.gitignore && echo x > .husky/_/pre-commit";
    expectGreen(await run(repo, WRITES_FEATURE, "--setup", setup));
    expect(kept(repo)).toEqual([]);
    repo.git("config", "alias.mine", "status");
    expectGreen(await run(repo, WRITES_FEATURE, "--setup", setup));
    const red = "[ ! -e feature.txt ]";
    expect(stopOf(repo, await run(repo, WRITES_FEATURE, "--gate", red, "--max-iter", "1"))).toMatchObject({
      stop: "cap",
    });
    expect(stopOf(repo, await run(repo, WRITES_FEATURE, "--gate", "false"))).toMatchObject({
      stop: "blocked-at-entry",
    });
    expect(kept(repo)).toEqual([]);
    expectGreen(await run(repo));
  });
});

describe("a run that ended before it compared", () => {
  test("leaves nothing to say when nothing changed", async () => {
    const repo = newRepo();
    const { id } = await killed(repo);
    expect(kept(repo)).toEqual([id]);
    expectGreen(await run(repo));
    expect(kept(repo)).toEqual([]);
  });

  test("has every change since counted, and resume says nothing of it", async () => {
    const repo = newRepo();
    const { id } = await killed(repo, () => repo.git("config", "alias.x", "status"));
    const resumed = await runCli(["resume", id], repo);
    expect(resumed.stdout).toContain("interrupted-agent-turn");
    const since = `\nsince run ${id}, which could not compare them at its end (some may be yours):\n  ${ALIAS}\n`;
    expectRefused(repo, await run(repo), 1, REFUSED, since);
  });

  test("leaves nothing once a resume takes it to its end", async () => {
    const repo = newRepo();
    const options = fixtureRun(repo, { task: TASK, gates: [WRITES_COVERAGE] });
    const ports = fixturePorts(repo);
    let gates = 0;
    const gate: Ports["gate"] = {
      run: async (request) => {
        if (++gates === 2) throw new Error("the driver dies here");
        return ports.gate.run(request);
      },
    };
    const gone = { selfPid: NOBODY, processStart: () => null };
    await expect(startRun(options, { ...ports, ...gone, gate })).rejects.toThrow("dies here");
    expect(kept(repo)).toEqual([options.id]);
    const resumed = await resumeRun(options.id, fixturePorts(repo));
    expect(resumed).toMatchObject({ kind: "stopped", state: { stop: { stop: "green" } } });
    expect(kept(repo)).toEqual([]);
  });

  test("keeps its file while a process of its step still runs, though nothing changed yet", async () => {
    const repo = newRepo();
    const { id } = await killed(repo);
    const state = readRunState(repo, id);
    if (state.inFlight === null) throw new Error("no step in flight");
    writeRunState(repo, {
      ...state,
      inFlight: { ...state.inFlight, pid: OTHER.pid, pidStart: OTHER.start },
    });
    await expectStarts(repo);
    expect(kept(repo)).toEqual([id]);
    // Nothing says whether one runs when the state cannot be read.
    writeFileSync(join(fixtureRunsDir(repo), id, "state.json"), "{}");
    await expectStarts(repo);
    expect(kept(repo)).toEqual([id]);
  });
});

describe("what the driver says at the end of a run", () => {
  /** The `changed` that `close` is called with, in a run with `overrides`. */
  const closedWith = async (overrides: (ports: Ports) => Partial<Ports>): Promise<(boolean | null)[]> => {
    const repo = newRepo();
    const ports = fixturePorts(repo);
    const closed: (boolean | null)[] = [];
    const settingsLeft: Ports["settingsLeft"] = {
      open: async () => {},
      close: async (_, changed) => {
        closed.push(changed);
      },
    };
    const options = fixtureRun(repo, { task: TASK, gates: [WRITES_COVERAGE] });
    await startRun(options, { ...ports, settingsLeft, ...overrides(ports) });
    return closed;
  };

  test("nothing changed, when its last step was compared", async () => {
    expect(await closedWith(() => ({}))).toEqual([false]);
  });

  test("it does not know, when it could not compare", async () => {
    const gitSettingChanges = () => Promise.reject(new Error("bad config"));
    expect(await closedWith(() => ({ gitSettingChanges }))).toEqual([null]);
  });

  test("it does not know, while something that the turn started may run", async () => {
    const left = { why: "it cannot tell", processes: [] };
    const agent = (ports: Ports): Ports["agent"] => ({
      ...ports.agent,
      run: async (request) => ({ ...(await ports.agent.run(request)), left }),
    });
    expect(await closedWith((ports) => ({ agent: agent(ports) }))).toEqual([null]);
  });

  test("something may have changed, when the turn's commit failed after its filters ran", async () => {
    const commit = () => Promise.reject(new Error("a filter failed"));
    expect(await closedWith(() => ({ commit }))).toEqual([true]);
  });

  test("a run that cannot keep them does not start its turn, and is resumed later", async () => {
    const repo = newRepo();
    const ports = fixturePorts(repo);
    const settingsLeft: Ports["settingsLeft"] = {
      ...ports.settingsLeft,
      open: () => Promise.reject(new Error("disk full")),
    };
    const options = fixtureRun(repo, { task: TASK, gates: [WRITES_COVERAGE] });
    const gone = { selfPid: NOBODY, processStart: () => null };
    await expect(startRun(options, { ...ports, ...gone, settingsLeft })).rejects.toThrow("disk full");
    expect(readRunState(repo, options.id)).toMatchObject({ stop: null, gitSettings: null });
    expect(await resumeRun(options.id, fixturePorts(repo))).toMatchObject({ state: { stop: { stop: "green" } } });
  });
});

describe("a run that goes on beside this one", () => {
  const holder = (run: string) => ({ ...OTHER, run });

  test("is passed over by run and by accept", async () => {
    const repo = newRepo();
    const { id } = await killed(repo, () => repo.git("config", "alias.x", "status"));
    writeRunState(repo, { ...readRunState(repo, id), driverPid: OTHER.pid, driverStart: OTHER.start });
    const lock = acquireLock(lockPath(join(repo.dir, ".git"), id), holder(id), isAlive);
    if (lock.kind !== "held") throw new Error("the lock is taken");
    await expectStarts(repo);
    expect((await accept(repo)).stdout).toBe(`run ${id} still goes on: nothing of it is accepted\n`);
    expect(kept(repo)).toEqual([id]);
    lock.release();
    expectRefused(repo, await run(repo), 2, ALIAS);
  });

  test("is told by its state too: a lock that a turn wrote for its own run hides nothing", async () => {
    const repo = newRepo();
    const id = await stopped(repo);
    const dir = lockPath(join(repo.dir, ".git"), id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "99"), JSON.stringify(holder(id)));
    expectRefused(repo, await run(repo), 1, ALIAS);
    rmSync(dir, { recursive: true });
    writeFileSync(dir, "");
    expectRefused(repo, await run(repo), 1, ALIAS);
    expect((await accept(repo)).stdout).toBe(`yours now: ${ALIAS}\n`);
  });
});

test("a file that cannot be read stops run, which names it, and accept goes on without it", async () => {
  const repo = newRepo();
  const id = await stopped(repo);
  const dir = join(repo.home, ".local/state/pharn-loop/seals");
  const [seals = ""] = readdirSync(dir);
  const file = join(dir, seals, `${id}.git-settings.json`);
  writeFileSync(file, readFileSync(file, "utf8").replace('"version":1', '"version":0'));
  const why = `${file} is not one this pharn-loop writes`;
  expectRefused(
    repo,
    await run(repo),
    1,
    `cannot compare the repository's hooks and git settings with what run ${id} found: ${why}; pharn-loop git-settings accept goes on without it`,
  );
  expect((await accept(repo)).stdout).toBe(
    `cannot say what run ${id} changed: ${why}; the next run goes on without it\n`,
  );
  expectGreen(await run(repo));
});
