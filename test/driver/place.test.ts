// An unattended run states where it runs, and refuses the host without an explicit flag: the acceptance criteria of
// PL2.5 (CORE-687), on the real driver. The fixture environment is a GitHub-hosted runner (`isolatedGitEnv`);
// `hostEnv` takes its variables away, as a developer's machine has none of them. What the check reads is in
// test/unit/place.test.ts; the skill's run on a host is in test/driver/init-run.test.ts.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { EXIT_OK, EXIT_STOPPED, EXIT_USAGE } from "../../src/cli.js";
import { CONFIG_PATH } from "../../src/config.js";
import { startRun } from "../../src/driver/driver.js";
import {
  CI_LINES,
  driverRepo,
  fixturePorts,
  fixtureRun,
  fixtureRunsDir,
  printedRunId,
  readRunState,
  runCli,
  WRITES_COVERAGE,
  whereLines,
} from "../support/driver-harness.js";
import { fakeAgents } from "../support/fake-agents.js";
import { type FixtureRepo, hostEnv } from "../support/fixture-repo.js";
import { shellQuote, stubAgentCommand, turnsPlayed, writeScenario } from "../support/stub-agent-scenario.js";

const TASK = "Add feature.txt";
const HOST_LINES = "where: local (host execution accepted with --accept-host-execution)\nunattended: no\n";
const REFUSED = "pharn-loop: the run would execute on this host";

function newRepo(files: Record<string, string> = {}): FixtureRepo {
  const repo = driverRepo({ "code.txt": "ok\n", ...files });
  onTestFinished(repo.cleanup);
  return repo;
}

/** A stub agent that writes feature.txt, and the path its turns are counted at. */
function stubAgent(): string {
  const stub = writeScenario({ steps: [{ write: "feature.txt", content: "built\n" }] });
  onTestFinished(stub.cleanup);
  return stub.path;
}

/** What a refused run must not have made: a run's state, a worktree, a branch. */
function expectNothingMade(repo: FixtureRepo): void {
  const runs = fixtureRunsDir(repo);
  expect(existsSync(runs) ? readdirSync(runs) : []).toEqual([]);
  expect(existsSync(join(repo.stateHome, "pharn-loop"))).toBe(false);
  expect(repo.git("branch", "--list", "--format=%(refname:short)").trim()).toBe("main");
  expect(repo.git("status", "--porcelain")).toBe("");
}

describe("AC1: on a host, without the flag, the run stops before the first agent call", () => {
  test("with a command template: run exits 1, makes nothing, and runs no setup, gate or agent", async () => {
    const repo = newRepo();
    const agent = stubAgent();
    const setupMarker = join(repo.stateHome, "setup-ran");
    const gateMarker = join(repo.stateHome, "gate-ran");
    const argv = [
      "run",
      TASK,
      "--agent-command",
      stubAgentCommand(agent),
      "--setup",
      `touch ${shellQuote(setupMarker)}`,
      "--gate",
      `touch ${shellQuote(gateMarker)} && ${WRITES_COVERAGE}`,
    ];
    const ran = await runCli(argv, repo, hostEnv(repo.env));
    expect(ran.code).toBe(EXIT_STOPPED);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).toBe(
      `${REFUSED}, and nobody has accepted that for this repository.\n` +
        "The agent's code and the gate commands would run as your user, with your files, your network and your " +
        "credentials. The gate sees none of that.\n" +
        "To accept it for this repository, once: pharn-loop host accept (pharn-loop host revoke takes it back)\n" +
        "To accept it for this run only: add --accept-host-execution\n" +
        "A job on a GitHub-hosted runner needs neither (GITHUB_ACTIONS=true and RUNNER_ENVIRONMENT=github-hosted).\n" +
        "Only the person whose account this is accepts: an agent that reads this asks its user first, and accepts only " +
        "after their yes.\n",
    );
    expect(turnsPlayed(agent)).toBe(0);
    expect(existsSync(setupMarker)).toBe(false);
    expect(existsSync(gateMarker)).toBe(false);
    expectNothingMade(repo);
  });

  test.each([
    ["claude-code", "claude"],
    ["codex", "codex"],
  ])("with --agent %s: no session starts, and the agent is not even asked its version", async (adapter, program) => {
    const repo = newRepo();
    const agent = stubAgent();
    const fake = fakeAgents(hostEnv(repo.env), agent);
    onTestFinished(fake.cleanup);
    const ran = await runCli(["run", TASK, "--agent", adapter, "--gate", WRITES_COVERAGE], repo, fake.env);
    expect(ran.code).toBe(EXIT_STOPPED);
    expect(ran.stderr).toContain(REFUSED);
    expect(fake.calls().filter((call) => call.name === program)).toEqual([]);
    expect(turnsPlayed(agent)).toBe(0);
    expectNothingMade(repo);
  });

  test.each([
    // CI=true is set on hosts for other reasons: it is not a CI job.
    ["CI=true", { CI: "true" }],
    // A self-hosted runner is a machine someone keeps, maybe a developer's.
    ["a self-hosted GitHub Actions runner", { GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "self-hosted" }],
  ])("%s is a host too", async (_name, variables) => {
    const repo = newRepo();
    const agent = stubAgent();
    const argv = ["run", TASK, "--agent-command", stubAgentCommand(agent), "--gate", WRITES_COVERAGE];
    const ran = await runCli(argv, repo, { ...hostEnv(repo.env), ...variables });
    expect(ran.code).toBe(EXIT_STOPPED);
    expect(ran.stderr).toContain(REFUSED);
    expect(turnsPlayed(agent)).toBe(0);
    expectNothingMade(repo);
  });

  test("the configuration file cannot accept the host: the key does not exist, and nothing is made", async () => {
    const config = { agentCommand: "true", gate: [WRITES_COVERAGE], acceptHostExecution: true };
    const repo = newRepo({ [CONFIG_PATH]: `${JSON.stringify(config)}\n` });
    const ran = await runCli(["run", TASK], repo, hostEnv(repo.env));
    expect(ran.code).toBe(EXIT_USAGE);
    expect(ran.stderr).toContain("acceptHostExecution");
    expectNothingMade(repo);
  });

  test("the driver itself refuses a run on a host nobody accepted, before it writes or starts anything", async () => {
    const repo = newRepo();
    let asked = 0;
    const ports = fixturePorts(repo, {
      agent: {
        unsupported: async () => {
          asked++;
          return null;
        },
        run: async () => {
          asked++;
          throw new Error("no agent turn may start");
        },
      },
    });
    const options = fixtureRun(repo, { where: "local", unattended: false, hostAccepted: false });
    await expect(startRun(options, ports)).rejects.toThrow(
      "the run does not start: where is local, and host execution was not accepted",
    );
    expect(asked).toBe(0);
    expect(ports.store.list()).toEqual([]);
  });
});

describe("AC2: with the flag it runs, and the summary says it ran on the host", () => {
  test("run, the run's state, its summary and status all say local, accepted, attended", async () => {
    const repo = newRepo();
    const agent = stubAgent();
    const argv = [
      "run",
      TASK,
      "--accept-host-execution",
      "--agent-command",
      stubAgentCommand(agent),
      "--gate",
      WRITES_COVERAGE,
    ];
    const ran = await runCli(argv, repo, hostEnv(repo.env));
    expect(ran.stderr).toBe("");
    expect(ran.code).toBe(EXIT_OK);
    const id = printedRunId(ran.stdout);
    const state = readRunState(repo, id);
    expect(state).toMatchObject({ where: "local", unattended: false, hostAccepted: true });
    // The flag is for this run: it records nothing, in the state or in the account's home, where only the seals of the
    // runs' states are (CORE-1367).
    expect(state).not.toHaveProperty("hostAcceptedAt");
    expect(readdirSync(join(repo.home, ".local", "state", "pharn-loop"))).toEqual(["seals"]);
    expect(state.stop?.stop).toBe("green");
    expect(turnsPlayed(agent)).toBe(1);
    // At the start, next to the gate it runs.
    expect(ran.stdout).toContain(`gate: pharn-guard 0.16.0\n${HOST_LINES}`);
    // And in the summary, after the stop.
    expect(ran.stdout.endsWith(`stop: green (gate-passed): gate (iteration 1)\n${whereLines(state)}`)).toBe(true);
    expect(whereLines(state)).toContain(`worktree: ${state.root}\n${HOST_LINES}`);

    const status = await runCli(["status", id], repo, hostEnv(repo.env));
    expect(status.code).toBe(EXIT_OK);
    expect(status.stdout).toContain(HOST_LINES);
  });

  test("the place is fixed at entry: a later command in another environment goes on with it", async () => {
    // A run accepted on a host stops on its questions; answering it where the environment reads as a CI job keeps the
    // place the run's state recorded.
    const repo = newRepo();
    const ask = writeScenario({
      turns: [
        { steps: [{ print: `${JSON.stringify({ questions: ["Which file?"] })}\n` }] },
        { steps: [{ write: "feature.txt", content: "built\n" }] },
      ],
    });
    onTestFinished(ask.cleanup);
    const host = fakeAgents(hostEnv(repo.env), ask.path, { rawMessage: true });
    onTestFinished(host.cleanup);
    const argv = ["run", TASK, "--accept-host-execution", "--agent", "claude-code", "--gate", WRITES_COVERAGE];
    const ran = await runCli(argv, repo, host.env);
    const id = printedRunId(ran.stdout);
    expect(readRunState(repo, id).stop?.cause).toBe("task-unclear");

    const ci = fakeAgents(repo.env, ask.path, { rawMessage: true });
    onTestFinished(ci.cleanup);
    const answered = await runCli(["answer", id, "feature.txt"], repo, ci.env);
    expect(answered.code).toBe(EXIT_OK);
    expect(readRunState(repo, id)).toMatchObject({ where: "local", unattended: false, hostAccepted: true });
    expect(answered.stdout).toContain(HOST_LINES);
  });
});

describe("AC3: in a CI job the check reads isolated", () => {
  test("a run on a GitHub-hosted runner starts with no flag, unattended, and says so", async () => {
    const repo = newRepo();
    const agent = stubAgent();
    const ran = await runCli(
      ["run", TASK, "--agent-command", stubAgentCommand(agent), "--gate", WRITES_COVERAGE],
      repo,
      repo.env,
    );
    expect(ran.stderr).toBe("");
    expect(ran.code).toBe(EXIT_OK);
    const state = readRunState(repo, printedRunId(ran.stdout));
    expect(state).toMatchObject({ where: "ci", unattended: true, hostAccepted: false });
    expect(ran.stdout).toContain(`gate: pharn-guard 0.16.0\n${CI_LINES}`);
    expect(ran.stdout.endsWith(whereLines(state))).toBe(true);
    expect((await runCli(["status"], repo)).stdout).toContain(CI_LINES);
  });

  test("the flag in a CI job accepts nothing, and run says it is not used", async () => {
    const repo = newRepo();
    const agent = stubAgent();
    const argv = [
      "run",
      TASK,
      "--accept-host-execution",
      "--agent-command",
      stubAgentCommand(agent),
      "--gate",
      WRITES_COVERAGE,
    ];
    const ran = await runCli(argv, repo, repo.env);
    expect(ran.code).toBe(EXIT_OK);
    expect(ran.stderr).toBe("pharn-loop: --accept-host-execution is not used: the run executes in ci\n");
    expect(readRunState(repo, printedRunId(ran.stdout))).toMatchObject({ where: "ci", hostAccepted: false });
  });
});

test("--accept-host-execution belongs to run alone", async () => {
  const repo = newRepo();
  const result = await runCli(["status", "--accept-host-execution"], repo);
  expect(result.code).toBe(EXIT_USAGE);
  expect(result.stderr).toContain("--accept-host-execution is an option of run, not of status");
});
