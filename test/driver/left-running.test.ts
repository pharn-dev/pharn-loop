// What a run does with what a step left running (CORE-1533): what the person reads, and how the run goes on. And that it is
// looked for before the driver makes the commit a green run delivers, and before it looks at
// what git shows of that commit (CORE-1534): a process still there could write to the repository between that look and the
// delivery.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { getPriority } from "node:os";
import { dirname, join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { EXIT_OK, EXIT_STOPPED } from "../../src/cli.js";
import { isAlive } from "../../src/command-ports.js";
import { resumeRun, startRun } from "../../src/driver/driver.js";
import { runRefs } from "../../src/driver/ports.js";
import type { LeftProcess } from "../../src/driver/stops.js";
import { createCheckPort } from "../../src/gate/pharn-guard.js";
import {
  driverRepo,
  fixturePorts,
  fixtureRun,
  printedRunId,
  readRunState,
  runBinary,
  runCli,
  WRITES_COVERAGE,
  WRITES_FEATURE,
} from "../support/driver-harness.js";
import { endsSoon, leavesOne, letEndSoon } from "../support/let-end.js";
import { shellQuote } from "../support/stub-agent-scenario.js";

test("a check that leaves a process which is not told from a person's stops the run before it makes the commit to deliver", async () => {
  letEndSoon();
  const repo = driverRepo();
  onTestFinished(repo.cleanup);
  const [left, script] = ["left", "check.mjs"].map((name) => join(dirname(repo.dir), name)) as [string, string];
  onTestFinished(() => {
    const pid = existsSync(left) ? Number(readFileSync(left, "utf8")) : 0;
    if (pid > 0 && isAlive(pid)) process.kill(pid, "SIGKILL");
  });
  // It passes, at entry too. After the turn it leaves a process, which first takes off what shows whose it is.
  const drops = "ulimit -w 7 2> /dev/null || ulimit -x 7 2> /dev/null; exec sleep 60";
  writeFileSync(
    script,
    `import { spawn, spawnSync } from "node:child_process"; import { writeFileSync } from "node:fs";
    if (process.argv.includes("--version")) console.log("0.0.0");
    else if (spawnSync("git", ["log", "--format=%s"], { encoding: "utf8" }).stdout.includes("(build)")) {
      const child = spawn("/bin/sh", ["-c", ${JSON.stringify(drops)}], { detached: true, stdio: "ignore" });
      writeFileSync(${JSON.stringify(left)}, String(child.pid));
      child.unref();
    }`,
  );
  const ports = fixturePorts(repo, {
    check: createCheckPort(repo.env, [process.execPath, script], join(repo.dir, ".git")),
  });
  const options = fixtureRun(repo);
  const state = await startRun(options, ports);

  expect(state.stop).toMatchObject({ stop: "terminal", cause: "check-error" });
  expect(state.steps.at(-1)).toMatchObject({ kind: "check", iteration: 1, exitCode: null });
  expect(state.steps.at(-1)?.spawnError).toContain("it cannot tell whether the check left these running, ");
  expect(isAlive(Number(readFileSync(left, "utf8")))).toBe(true);
  // No commit was made to deliver, and the branch still holds the turn's own.
  expect(state.squash).toBeNull();
  expect(repo.git("for-each-ref", "--format=%(refname)", runRefs(options.id))).toBe("");
  expect(repo.git("rev-parse", options.branch).trim()).toBe(state.steps.at(-1)?.commit);
}, 60_000);

/** An agent turn that makes the feature and leaves a process, whose id is in `file`. */
const makesAndLeaves = (file: string): string => `${WRITES_FEATURE}; ${leavesOne(file)}`;

test("a setup command that leaves a process stops the run at entry, and status says what to do about a command that starts one each time", async () => {
  letEndSoon();
  const repo = driverRepo();
  onTestFinished(repo.cleanup);
  const file = join(dirname(repo.dir), "left");
  const pid = (): number => Number(readFileSync(file, "utf8"));
  onTestFinished(() => {
    if (existsSync(file) && isAlive(pid())) process.kill(pid(), "SIGKILL");
  });
  const agent = ["--agent-command", WRITES_FEATURE, "--gate", WRITES_COVERAGE];
  const ran = await runCli(["run", "Make the feature", "--setup", leavesOne(file), ...agent], repo);
  expect(ran.code, ran.stderr).toBe(EXIT_STOPPED);
  const id = printedRunId(ran.stdout);
  const { stop, steps } = readRunState(repo, id);
  expect(stop).toMatchObject({ stop: "blocked-at-entry", cause: "setup-failed" });
  expect(stop?.goesOn).toBeUndefined();
  expect(steps.map(({ kind }) => kind)).toEqual(["setup"]);
  const status = await runCli(["status", id], repo);
  expect(status.stdout).toContain(`still running when it stopped: ${pid()} (sleep 60, started `);
  expect(status.stdout).toContain(
    "go on: end each of these that is not yours, then start the run again. If a command starts it each time, turn it off, " +
      "have the command end it, or start it before the run: docs/LIMITS.md names the switch of some build tools\n",
  );
}, 60_000);

/** A sandbox on macOS in which `lsof` lists what is in the same one alone, and `ps` does not start. */
const SHOWS_ITSELF =
  "(version 1)(allow default)(deny process-info*)(allow process-info* (target same-sandbox))(allow process-info-listpids)";

test("a turn that leaves a process names it in the stop and in status, and a resume goes on from that turn once it has ended", async () => {
  const waits = letEndSoon();
  const repo = driverRepo({ ".pharn/loop.json": '{ "testFirst": "never" }\n' });
  onTestFinished(repo.cleanup);
  const file = join(dirname(repo.dir), "left");
  const pid = (): number => Number(readFileSync(file, "utf8"));
  onTestFinished(() => {
    if (existsSync(file) && isAlive(pid())) process.kill(pid(), "SIGKILL");
  });
  const argv = ["run", "Make the feature", "--agent-command", makesAndLeaves(file), "--gate", WRITES_COVERAGE];
  const ran = await runCli(argv, repo);
  expect(ran.code, ran.stderr).toBe(EXIT_STOPPED);
  const id = printedRunId(ran.stdout);
  const stopped = readRunState(repo, id);
  expect(stopped.stop).toEqual({
    ...{ stop: "terminal", cause: "agent-failed", step: "build (iteration 1)", goesOn: "gate" },
    why: expect.stringContaining("it cannot tell whether the agent left these running, which started meanwhile: "),
    left: expect.arrayContaining([{ pid: pid(), start: expect.any(String), command: "sleep 60" }]),
  });
  // How the turn ended is kept, and its work is committed.
  expect(stopped.steps.at(-1)).toMatchObject({ kind: "build", exitCode: 0, spawnError: null });
  expect(repo.git("rev-parse", stopped.branch).trim()).toBe(stopped.steps.at(-1)?.commit);
  const says = [`still running when it stopped: ${pid()} (sleep 60, started `, `then run pharn-loop resume ${id}, `];
  for (const line of says) expect(ran.stdout).toContain(line);
  const status = await runCli(["status", id], repo);
  for (const line of says) expect(status.stdout).toContain(line);

  const refused = await runCli(["resume", id], repo);
  expect(refused.code).toBe(EXIT_STOPPED);
  expect(refused.stderr).toContain(`cannot resume run ${id}: it cannot tell whether its step build (iteration 1) left`);
  expect(refused.stderr).toContain(`${pid()} (sleep 60, `);
  expect(readRunState(repo, id)).toEqual(stopped);

  process.kill(pid(), "SIGKILL");
  waits();
  const resumed = await runCli(["resume", id], repo);
  expect(resumed.code, resumed.stderr).toBe(EXIT_OK);
  const state = readRunState(repo, id);
  expect(state.stop).toMatchObject({ stop: "green" });
  // The turn did not run again.
  expect(state.steps.map(({ kind }) => kind)).toEqual(["entry", "check", "build", "gate", "check"]);
}, 120_000);

test.runIf(process.platform === "darwin").each([
  ["outside it", SHOWS_ITSELF, []],
  ["in another with the same profile", SHOWS_ITSELF, ["/usr/bin/sandbox-exec", "-p", SHOWS_ITSELF]],
  // lsof gives no start, so what it lists there can be an older process of the person's: it is not named.
  ["outside it, where lsof reads every process", "(version 1)(allow default)", []],
])(
  "a resume inside a sandbox where ps does not start does not go on from a turn that left a process %s",
  async (_, profile, under) => {
    const repo = driverRepo({ ".pharn/loop.json": '{ "testFirst": "never", "gateSandbox": false }\n' });
    onTestFinished(repo.cleanup);
    const file = join(dirname(repo.dir), "left");
    const pid = (): number => Number(readFileSync(file, "utf8"));
    onTestFinished(() => {
      if (existsSync(file) && isAlive(pid())) process.kill(pid(), "SIGKILL");
    });
    const argv = ["run", "Make the feature", "--agent-command", makesAndLeaves(file), "--gate", WRITES_COVERAGE];
    const ran = await runBinary(argv, repo, endsSoon(repo.env), ":", under);
    expect(ran.code, ran.stderr).toBe(EXIT_STOPPED);
    const id = printedRunId(ran.stdout);
    const stopped = readRunState(repo, id);
    expect(stopped.stop).toMatchObject({ cause: "agent-failed", goesOn: "gate" });

    // With its minute, what the turn left would have ended by the time a resume that waits for it names it.
    const inside = ["/usr/bin/sandbox-exec", "-p", profile];
    const refused = await runBinary(["resume", id], repo, endsSoon(repo.env), ":", inside);
    expect(refused).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
    expect(refused.stderr).toContain(
      `cannot resume run ${id}: it cannot tell whether its step build (iteration 1) left`,
    );
    expect(refused.stderr).toContain("Go on outside it: ");
    expect(isAlive(pid())).toBe(true);
    expect(readRunState(repo, id)).toEqual(stopped);
  },
  120_000,
);

test.runIf(process.platform === "darwin")(
  "run and clean inside a sandbox where ps does not start refuse after a run that stopped on what its turn left, and go on once a person takes it",
  async () => {
    const repo = driverRepo({ ".pharn/loop.json": '{ "testFirst": "never", "gateSandbox": false }\n' });
    onTestFinished(repo.cleanup);
    const file = join(dirname(repo.dir), "left");
    const pid = (): number => Number(readFileSync(file, "utf8"));
    onTestFinished(() => {
      if (existsSync(file) && isAlive(pid())) process.kill(pid(), "SIGKILL");
    });
    // lsof reads every process there, so a look that is not refused at once names some.
    const inside = (argv: readonly string[]) =>
      runBinary(argv, repo, endsSoon(repo.env), ":", ["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)"]);
    const runs = (agent: string) => ["run", "Make the feature", "--agent-command", agent, "--gate", WRITES_COVERAGE];
    const left = await runBinary(runs(makesAndLeaves(file)), repo, endsSoon(repo.env));
    const id = printedRunId(left.stdout);
    const cannot =
      "it cannot tell whether its step build (iteration 1) left something running: ps does not start here, ";
    const refusals: [string[], string][] = [
      [runs(WRITES_FEATURE), `:\n  run ${id}: ${cannot}`],
      [["clean", id], `pharn-loop: cannot clean run ${id}: ${cannot}`],
    ];
    for (const [argv, says] of refusals) {
      const refused = await inside(argv);
      expect(refused).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
      for (const text of [says, "Go on outside it: ", "pharn-loop git-settings accept"])
        expect(refused.stderr).toContain(text);
      expect(refused.stderr).not.toContain("waiting up to a minute");
    }
    expect(isAlive(pid())).toBe(true);
    expect((await inside(["git-settings", "accept"])).stdout).toContain(`: run ${id}: ${cannot}`);
    expect((await inside(["clean", id])).stdout).toContain(`removed the state of run ${id}\n`);
    // Red at entry: the shortest run there is.
    expect((await inside([...runs(":"), "--gate", "false"])).stdout).toContain("stop: blocked-at-entry");
  },
  120_000,
);

test("a turn that changes a hook too stops for that and is not committed, with the process named, and a resume refuses a hook changed since the turn", async () => {
  const waits = letEndSoon();
  const repo = driverRepo({ ".pharn/loop.json": '{ "testFirst": "never" }\n' });
  onTestFinished(repo.cleanup);
  const file = join(dirname(repo.dir), "left");
  const pid = (): number => Number(readFileSync(file, "utf8"));
  const ends = (): void => {
    if (existsSync(file) && isAlive(pid())) process.kill(pid(), "SIGKILL");
    rmSync(file, { force: true });
  };
  onTestFinished(ends);
  const runs = (agent: string) =>
    runCli(["run", "Make the feature", "--agent-command", agent, "--gate", WRITES_COVERAGE], repo);
  const hook = join(repo.dir, ".git/hooks/post-checkout");
  const writes = `mkdir -p ${dirname(hook)}; printf '#!/bin/sh\\n' > ${hook}; chmod +x ${hook}`;

  // CORE-1577 holds the turn before its commit, and what it left is named beside that.
  const both = await runs(`${makesAndLeaves(file)}; ${writes}`);
  const stopped = readRunState(repo, printedRunId(both.stdout));
  expect(stopped.stop).toMatchObject({ stop: "needs-person", cause: "gate-command-changed" });
  expect(stopped.stop?.goesOn).toBeUndefined();
  expect(stopped.stop?.left).toEqual(expect.arrayContaining([expect.objectContaining({ pid: pid() })]));
  expect(stopped.steps.at(-1)).toMatchObject({ kind: "build", tree: null });
  expect(repo.git("rev-parse", stopped.branch).trim()).toBe(stopped.base);
  ends();
  rmSync(hook);

  const left = await runs(makesAndLeaves(file));
  const id = printedRunId(left.stdout);
  expect(readRunState(repo, id).stop?.goesOn).toBe("gate");
  ends();
  mkdirSync(dirname(hook), { recursive: true });
  writeFileSync(hook, "#!/bin/sh\n", { mode: 0o755 });
  const refused = await runCli(["resume", id], repo);
  expect(refused.code).toBe(EXIT_STOPPED);
  expect(refused.stderr).toContain("the repository's hooks or git settings changed since the run recorded them: ");
  rmSync(hook);
  waits();
  const resumed = await runCli(["resume", id], repo);
  expect(resumed.code, resumed.stderr).toBe(EXIT_OK);
}, 120_000);

test("a turn whose commit leaves a process too names both in the stop, each once, and why the commit failed", async () => {
  const repo = driverRepo({ ".pharn/loop.json": '{ "testFirst": "never" }\n' });
  onTestFinished(repo.cleanup);
  const [one, both, other] = [7, 8, 9].map((pid) => ({ pid, start: "then", command: "sleep 60" })) as [
    LeftProcess,
    LeftProcess,
    LeftProcess,
  ];
  const ports = fixturePorts(repo);
  const state = await startRun(fixtureRun(repo), {
    ...ports,
    agent: {
      ...ports.agent,
      run: async (request) => ({
        ...(await ports.agent.run(request)),
        left: { why: "it cannot tell the turn's", processes: [one, both] },
      }),
    },
    commit: () => {
      const left = { why: "it cannot tell the commit's", processes: [both, other] };
      throw Object.assign(new Error("the filter failed"), { left });
    },
  });
  expect(state.stop).toMatchObject({ stop: "terminal", cause: "git-error", left: [one, both, other] });
  expect(state.stop?.step).toContain("the filter failed");
  expect(state.stop?.goesOn).toBeUndefined();
}, 60_000);

test("a stop on what the driver could not compare after a turn says that and what the turn left (CORE-1659)", async () => {
  const repo = driverRepo({ ".pharn/loop.json": '{ "testFirst": "never" }\n' });
  onTestFinished(repo.cleanup);
  const ports = fixturePorts(repo, {
    gateChanges: ({ ignored }) => {
      if (ignored !== null) throw new Error("bad object");
      return [];
    },
  });
  const state = await startRun(fixtureRun(repo), {
    ...ports,
    agent: {
      ...ports.agent,
      run: async (request) => ({
        ...(await ports.agent.run(request)),
        left: { why: "it cannot tell the turn's", processes: [] },
      }),
    },
  });
  const why = "cannot compare the gate with the base after this step: bad object; it cannot tell the turn's";
  expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step: "build (iteration 1)", why });
}, 60_000);

test("a resume that finds a turn cut off names what it left, by the mark of the driver that is gone", async () => {
  letEndSoon();
  const repo = driverRepo();
  onTestFinished(repo.cleanup);
  const asked: unknown[] = [];
  const ports = fixturePorts(repo, {
    leftSince: async (request) => {
      asked.push(request);
      return { why: "it cannot tell", processes: [{ pid: 7, start: "then", command: "sleep 60" }] };
    },
  });
  const options = fixtureRun(repo);
  const { store } = ports;
  // The driver dies once the turn's process is recorded.
  const dies = {
    ...ports,
    store: {
      ...store,
      write: (state: Parameters<typeof store.write>[0]) => {
        store.write(state);
        if (state.inFlight?.kind === "build" && state.inFlight.pid !== null) throw new Error("killed");
      },
    },
  };
  await expect(startRun(options, dies)).rejects.toThrow("killed");
  const killed = store.read(options.id);
  store.write({ ...killed, driverPid: 2 ** 22 + 1, driverStart: null, stepMark: 9 });
  const resumed = await resumeRun(options.id, ports);
  expect(asked).toEqual([
    { since: killed.inFlight?.startedAt, step: "its step build (iteration 1)", mark: 9, over: true },
  ]);
  expect(resumed).toMatchObject({
    kind: "stopped",
    state: {
      // The next `run` looks for it by the same mark.
      stepMark: 9,
      stop: {
        cause: "interrupted-agent-turn",
        why: "it cannot tell",
        left: [{ pid: 7, start: "then", command: "sleep 60" }],
      },
    },
  });
}, 60_000);

test.runIf(process.platform === "darwin")(
  "run refuses to start as nice as a process can be, before anything is made, and starts one below that",
  async () => {
    const repo = driverRepo();
    onTestFinished(repo.cleanup);
    const argv = ["run", "Make the feature", "--agent-command", WRITES_FEATURE, "--gate", WRITES_COVERAGE];
    // Counted from the test's own, which a CI system can have started below 0.
    const at = (nice: number) =>
      runBinary(argv, repo, repo.env, ":", ["/usr/bin/nice", "-n", String(nice - getPriority())]);
    expect(await at(20)).toEqual({
      code: EXIT_STOPPED,
      stdout: "",
      stderr:
        "pharn-loop: what a step leaves running could not be told from your own processes here: it runs at nice 20, and " +
        "no process can be nicer: start it at 19 or lower\n",
    });
    expect(repo.git("worktree", "list").trim().split("\n")).toHaveLength(1);
    const ran = await at(19);
    expect(ran.code, ran.stderr).toBe(EXIT_OK);
  },
  120_000,
);

test("two runs started at one moment both end green, while a step of the other has a process in a session of its own", async () => {
  // Its shell and node have ended while it runs, so nothing but its mark says whose it is.
  const starts = `const c = require("child_process").spawn("sleep", ["100"], { detached: true, stdio: "ignore" }); console.log(c.pid); c.unref()`;
  const repos = [driverRepo(), driverRepo()] as const;
  for (const { cleanup } of repos) onTestFinished(cleanup);
  const [going, go] = ["going", "go"].map((name) => join(dirname(repos[1].dir), name)) as [string, string];
  const until = (file: string): string => `until [ -e ${shellQuote(file)} ]; do sleep 0.02; done`;
  // The first one's turn ends while that process runs, and the second ends it once the first run is done.
  const agents = [
    `${until(going)}; ${WRITES_FEATURE}`,
    `pid=$(${shellQuote(process.execPath)} -e ${shellQuote(starts)}); touch ${shellQuote(going)}; ${until(go)}; ` +
      `kill "$pid"; while kill -0 "$pid" 2> /dev/null; do sleep 0.02; done; ${WRITES_FEATURE}`,
  ];
  const [first, second] = repos.map((repo, at) => {
    const argv = ["run", "Make the feature", "--agent-command", agents[at] as string, "--gate", WRITES_COVERAGE];
    return runBinary(argv, repo);
  });
  const ran = await first;
  writeFileSync(go, "");
  const after = await second;
  expect(ran?.code, ran?.stderr).toBe(EXIT_OK);
  expect(after?.code, after?.stderr).toBe(EXIT_OK);
}, 120_000);
