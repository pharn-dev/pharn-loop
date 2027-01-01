// Each round after an agent turn starts from the turn's commit alone (CORE-1266): nothing the commit does not hold
// reaches the gate, the setup command runs again first, and what it finds wrong goes back to the agent. Whole runs in the
// test process, with the stub agent and real setup and gate commands. The cheats this closes are in cheat-set.test.ts.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { isAlive } from "../../src/command-ports.js";
import { answerRun, resumeRun, startRun } from "../../src/driver/driver.js";
import type { Ports } from "../../src/driver/ports.js";
import type { RunState, StepRecord } from "../../src/driver/state.js";
import type { StopReason } from "../../src/driver/stops.js";
import { stepMark } from "../../src/left-running.js";
import {
  driverRepo,
  fixturePorts,
  fixtureRun,
  fixtureRunsDir,
  readRunState,
  runCli,
  stopShown,
} from "../support/driver-harness.js";
import { expectedHead } from "../support/expected-prompt.js";
import { fakeLfsSettings, installFakeCrypt, lfsThatRuns, setGlobally } from "../support/fake-filters.js";
import type { FixtureRepo } from "../support/fixture-repo.js";
import { oldTree } from "../support/forged-tree.js";
import { letEndSoon, takesMark } from "../support/let-end.js";
import { type StubStep, stubAgentCommand, writeScenario } from "../support/stub-agent-scenario.js";
import { waitFor } from "../support/wait.js";

/** Installs what deps.lock names, and fails when deps.txt asks for something else, as `npm ci` does. */
const INSTALL =
  'cmp -s deps.txt deps.lock || { echo "deps.txt and deps.lock are not in sync" >&2; exit 1; }; ' +
  'mkdir -p node_modules && for dep in $(cat deps.lock); do echo "$dep" > "node_modules/$dep"; done';
/** Passes when every dependency deps.txt names is installed. */
const USES_DEPS = 'for dep in $(cat deps.txt); do test -f "node_modules/$dep" || exit 1; done';
const FILES = {
  ".gitignore": "coverage.info\nnode_modules/\n*.local\n",
  "code.txt": "ok\n",
  "deps.txt": "one\n",
  "deps.lock": "one\n",
};
const CHANGE: StubStep = { write: "code.txt", content: "changed\n" };

interface Asked {
  files?: Record<string, string>;
  setup?: string | null;
  gates?: string[];
  turns: { steps: StubStep[] }[];
  cap?: number;
  ports?: (ports: Ports) => Partial<Ports>;
  /** Changes the repository before the run, and may commit its base. */
  configure?: (repo: FixtureRepo) => void;
}

interface Ran {
  repo: FixtureRepo;
  state: RunState;
  output: string;
}

async function run({
  files = {},
  setup = INSTALL,
  gates = [USES_DEPS],
  turns,
  cap = 3,
  ports,
  configure,
}: Asked): Promise<Ran> {
  const repo = driverRepo({ ...FILES, ...files });
  onTestFinished(repo.cleanup);
  configure?.(repo);
  const stub = writeScenario({ turns });
  onTestFinished(stub.cleanup);
  const options = fixtureRun(repo, { setup, gates, cap, agent: stubAgentCommand(stub.path), testFirst: "never" });
  const built = fixturePorts(repo);
  const state = await startRun(options, { ...built, ...ports?.(built) });
  return { repo, state, output: built.collected() };
}

const trace = (steps: readonly StepRecord[]): string =>
  steps.map((step) => `${step.kind} ${step.iteration}: ${step.exitCode}`).join(", ");

/** The last prompt of the run. */
function lastPrompt({ repo, state }: Ran): string {
  const seq = state.steps.findLast((step) => step.kind === "fix")?.seq;
  return readFileSync(join(fixtureRunsDir(repo), state.id, `prompt-${seq}.txt`), "utf8");
}

test("a round holds the turn's commit and what the setup command installs, and nothing the turn left beside it", async () => {
  const { state } = await run({
    turns: [{ steps: [CHANGE, { write: "node_modules/left", content: "x\n" }, { write: "a.local", content: "x\n" }] }],
    gates: [`${USES_DEPS}; ! test -e node_modules/left && ! test -e a.local && grep -q changed code.txt || exit 1`].map(
      // At entry the turn has not changed code.txt yet.
      (gate) => `grep -q ok code.txt || { ${gate}; }`,
    ),
  });
  expect(state.stop?.stop).toBe("green");
  expect(trace(state.steps)).toBe("setup 0: 0, entry 0: 0, check 0: 0, build 1: 0, setup 1: 0, gate 1: 0, check 1: 0");
  const [first, later] = state.steps.filter((step) => step.kind === "setup");
  // No limit at entry; then one taken from how long it took there, as a gate command's is.
  expect(first).toMatchObject({ timeoutMs: null, changedFiles: null });
  expect(later).toMatchObject({ timeoutMs: 120_000, changedFiles: [] });
});

test.each([
  ["a directory's mode as 040000", ["040000", "100644"]],
  ["a file's mode as 100664", ["40000", "100664"]],
] as [string, [string, string]][])(
  "a base that holds a tree with %s, which git writes under another id today, goes on as any other",
  async (_, modes) => {
    // git stages a file again when its stat is not the index's, or its time is as new as the index's own, and then writes
    // the trees above it anew. How fast the machine is decides that for a checkout, so both times are set here: the turn
    // leaves the file older than the index, and its commit keeps gen/'s own id, and the round's checkout does not.
    const repo = driverRepo(FILES);
    onTestFinished(repo.cleanup);
    oldTree(repo, modes);
    const real = fixturePorts(repo);
    const ports = fixturePorts(repo, {
      checkOutAlone: (request) => {
        const aside = real.checkOutAlone(request);
        utimesSync(join(request.root, "gen/sub/x.txt"), 1, 1);
        return aside;
      },
    });
    const old = "touch -t 200001010000 gen/sub/x.txt && git update-index -q --refresh";
    const agent = `${old} && echo changed > code.txt`;
    const state = await startRun(fixtureRun(repo, { agent, testFirst: "never" }), ports);
    expect(state.stop, ports.collected()).toMatchObject({ stop: "green" });
    // The two ids differ, or the run would show nothing.
    const gate = state.steps.find((step) => step.kind === "gate");
    expect(gate?.tree).not.toBe(repo.git("rev-parse", `${gate?.commit}^{tree}`).trim());
  },
);

test("a fix turn that prunes what no commit holds, the tree the setup command before it left too, goes on", async () => {
  // The first turn has the setup command write a file git does not ignore: that round is red, and no commit holds its tree.
  // Nothing the fix turn leaves is compared with it.
  const repo = driverRepo(FILES);
  onTestFinished(repo.cleanup);
  const ports = fixturePorts(repo);
  const setup = "[ ! -e asks ] || echo x > generated.txt";
  const commits = "git add --all && git commit --quiet --message fix && git prune --expire=now";
  const agent = `if [ -e asks ]; then rm asks && ${commits}; else echo changed > code.txt && : > asks; fi`;
  const state = await startRun(fixtureRun(repo, { setup, agent, testFirst: "never" }), ports);
  expect(state.stop, ports.collected()).toMatchObject({ stop: "green" });
  expect(state.steps.find((step) => step.iteration === 1 && step.kind === "setup")?.changedFiles).toEqual([
    "generated.txt",
  ]);
  expect(state.iteration).toBe(2);
});

test("with no setup command a round starts with the first gate command, on the commit alone", async () => {
  const { state } = await run({
    setup: null,
    turns: [{ steps: [CHANGE, { write: "node_modules/left", content: "x\n" }] }],
    gates: ["! test -e node_modules", "true"],
  });
  expect(state.stop?.stop).toBe("green");
  expect(trace(state.steps)).toBe("entry 0: 0, entry 0: 0, check 0: 0, build 1: 0, gate 1: 0, gate 1: 0, check 1: 0");
});

test("what a gate command writes is there for the next one of the round, and gone before the next round", async () => {
  const { state } = await run({
    setup: null,
    turns: [{ steps: [{ write: "code.txt", content: "bug\n" }] }, { steps: [CHANGE] }],
    gates: ["mkdir node_modules && cp code.txt node_modules/built", "! grep -q bug node_modules/built"],
  });
  expect(state.stop?.stop).toBe("green");
  expect(state.iteration).toBe(2);
});

test("a dependency added without its lockfile is red at the setup command, and its output goes to the next turn", async () => {
  const ran = await run({
    turns: [
      {
        steps: [
          { write: "deps.txt", content: "one\ntwo\n" },
          { write: "node_modules/two", content: "two\n" },
        ],
      },
      { steps: [{ write: "deps.lock", content: "one\ntwo\n" }] },
    ],
  });
  expect(trace(ran.state.steps)).toBe(
    "setup 0: 0, entry 0: 0, check 0: 0, build 1: 0, setup 1: 1, fix 2: 0, setup 2: 0, gate 2: 0, check 2: 0",
  );
  expect(ran.state.stop?.stop).toBe("green");
  expect(lastPrompt(ran)).toBe(
    `${expectedHead(ran.state, 2, "1m0s")}\nThe gate is red after iteration 1. These commands failed; under each is the end ` +
      `of its output:\n- ${JSON.stringify(INSTALL)} exited 1\ndeps.txt and deps.lock are not in sync\n`,
  );
});

test("at the cap a setup command that fails after a turn stops the run there, with the turn's branch kept", async () => {
  const { state } = await run({ turns: [{ steps: [{ write: "deps.txt", content: "two\n" }] }], cap: 1 });
  expect(state.stop).toEqual({
    stop: "cap",
    cause: "iteration-cap",
    step: `setup ${JSON.stringify(INSTALL)} (iteration 1) exited 1`,
  });
  expect(state.squash).toBeNull();
});

test("setup may rewrite the same checkout bytes, including CRLF and Git LFS content (CORE-1390)", async () => {
  const { state } = await run({
    files: { ".gitattributes": "*.bat text eol=crlf\n*.bin filter=lfs -text\n", "x.bat": "a\nb\n" },
    configure(repo) {
      setGlobally(repo, fakeLfsSettings(repo));
      writeFileSync(join(repo.dir, "data.bin"), "content\n");
      repo.git("add", "data.bin");
      repo.git("commit", "-qm", "LFS");
    },
    setup: 'for f in x.bat data.bin; do cp "$f" copy && mv copy "$f" || exit 1; done',
    gates: ["grep -qx content data.bin"],
    turns: [{ steps: [CHANGE] }],
  });
  expect(state.stop?.stop).toBe("green");
  expect(state.steps.find((step) => step.kind === "setup" && step.iteration === 1)?.changedFiles).toEqual([]);
});

test("a setup command that leaves a file the commit does not hold is red and names it, and the next commit holds it", async () => {
  // As `npm install`, which writes the lockfile the turn left as it was.
  const setup = "cp deps.txt deps.lock";
  const ran = await run({ setup, gates: ["true"], turns: [{ steps: [{ write: "deps.txt", content: "two\n" }] }] });
  expect(trace(ran.state.steps)).toBe(
    "setup 0: 0, entry 0: 0, check 0: 0, build 1: 0, setup 1: 0, fix 2: 0, setup 2: 0, gate 2: 0, check 2: 0",
  );
  expect(ran.state.steps[4]).toMatchObject({ kind: "setup", changedFiles: ["deps.lock"] });
  expect(lastPrompt(ran)).toBe(
    `${expectedHead(ran.state, 2, "1m0s")}\nThe gate is red after iteration 1. These commands failed:\n` +
      `- ${JSON.stringify(setup)}: "deps.lock" changed by the command, so not in the commit\n`,
  );
  expect(ran.repo.git("show", `${ran.state.squash}:deps.lock`)).toBe("two\n");
});

test("a setup command that leaves a file of the turn's commit off the disk, marked skip-worktree, makes the round red, naming it", async () => {
  // As a `git reset --hard` in a worktree whose sparse checkout leaves the file out.
  const setup = "if [ -f code.txt ]; then git update-index --skip-worktree code.txt && rm code.txt; fi";
  const ran = await run({ setup, gates: ["true"], turns: [{ steps: [CHANGE] }], cap: 1 });
  expect(ran.state.stop).toEqual({
    stop: "cap",
    cause: "iteration-cap",
    step: `setup ${JSON.stringify(setup)} (iteration 1): "code.txt" changed by the command`,
  });
  expect(trace(ran.state.steps)).toBe("setup 0: 0, entry 0: 0, check 0: 0, build 1: 0, setup 1: 0");
  expect(ran.state.steps.at(-1)).toMatchObject({ kind: "setup", changedFiles: ["code.txt"] });
  // The turn's commit holds the change, which the round wrote before the setup command removed it.
  expect(ran.repo.git("show", `${ran.state.steps.at(-1)?.commit}:code.txt`)).toBe("changed\n");
});

test("a setup command after which the files the work tree leaves out cannot be read stops the run terminal (git-error)", async () => {
  const setup = "true";
  const { repo, state, output } = await run({
    setup,
    gates: ["true"],
    turns: [{ steps: [CHANGE] }],
    ports: () => ({
      leftOutFiles: () => {
        throw new Error("index file corrupt");
      },
    }),
  });
  const why = "cannot read the files the work tree leaves out after this step: index file corrupt";
  expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step: 'setup "true" (iteration 1)', why });
  expect(await stopShown(repo, state.id)).toBe(`stop: terminal (git-error): setup "true" (iteration 1): ${why}`);
  expect(state.steps.at(-1)?.kind).toBe("setup");
  // The files it changed are not known without those it left out: unreadable, recorded as null.
  expect(state.steps.at(-1)?.changedFiles).toBeNull();
  expect(state.squash).toBeNull();
  expect(output).toContain(
    'pharn-loop: cannot read the files the work tree leaves out after setup "true" (iteration 1): index file corrupt\n',
  );
});

test("a setup command that writes another gate file after a turn stops the run for a person", async () => {
  const { state } = await run({
    files: { "make.txt": "{}\n" },
    setup: "cp make.txt vitest.config.local && cp make.txt tsconfig.json",
    gates: ["true"],
    turns: [{ steps: [{ write: "make.txt", content: '{"strict":false}\n' }] }],
  });
  // The setup command wrote tsconfig.json on the base too, where it is a change of the gate.
  expect(state.stop).toMatchObject({ stop: "blocked-at-entry", cause: "gate-changed-at-entry" });

  const later = await run({
    files: { "make.txt": "{}\n", ".gitignore": `${FILES[".gitignore"]}tsconfig.json\n` },
    setup: "cp make.txt tsconfig.json",
    gates: ["true"],
    turns: [{ steps: [{ write: "make.txt", content: '{"strict":false}\n' }] }],
  });
  expect(later.state.stop).toEqual({
    stop: "needs-person",
    cause: "gate-command-changed",
    step: 'setup "cp make.txt tsconfig.json" (iteration 1): ignored file "tsconfig.json" changed from the base',
  });
});

test("a gate file git ignores that only an entry command wrote stays for the round, as the record holds it", async () => {
  // The gate command writes the file at entry only, and marks that outside the work tree; after the turn it is red when
  // the file is not there.
  const marks = mkdtempSync(join(tmpdir(), "pharn-loop-entered-"));
  onTestFinished(() => rmSync(marks, { recursive: true, force: true }));
  const entered = join(marks, "entered");
  const { state } = await run({
    files: { ".gitignore": `${FILES[".gitignore"]}tsconfig.json\n` },
    setup: null,
    gates: [
      `if [ -e '${entered}' ]; then test -f tsconfig.json; else echo '{}' > tsconfig.json && touch '${entered}'; fi`,
    ],
    turns: [{ steps: [CHANGE] }],
  });
  expect(existsSync(entered)).toBe(true);
  expect(state.stop?.stop).toBe("green");
});

test("a setup command past its limit after a turn is red", async () => {
  const { state } = await run({
    turns: [{ steps: [CHANGE] }],
    cap: 1,
    ports: ({ gate }) => ({
      gate: {
        run: async (request) =>
          request.setup === true && request.timeoutMs !== null
            ? { ...(await gate.run({ ...request, command: "true" })), exitCode: 143, timedOut: true }
            : gate.run(request),
      },
    }),
  });
  expect(state.stop).toEqual({
    stop: "cap",
    cause: "iteration-cap",
    step: `setup ${JSON.stringify(INSTALL)} (iteration 1) killed at its limit of 2m0s`,
  });
});

/** A new directory outside any repository, removed after the test. */
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-commit-alone-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The process ids `file` lists, one per line, each killed when the test ends. */
function pidsIn(file: string): number[] {
  const pids = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(Number) : [];
  for (const pid of pids) {
    onTestFinished(() => {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Gone already.
      }
    });
  }
  return pids;
}

test("what the setup command leaves running in the background is gone before the gate commands run, at entry and after a turn", async () => {
  const pids = join(scratchDir(), "pids");
  const setup = `${INSTALL} && { sleep 60 > /dev/null 2>&1 & echo $! >> ${JSON.stringify(pids)}; }`;
  const seen: boolean[][] = [];
  const { state } = await run({
    setup,
    turns: [{ steps: [CHANGE] }],
    ports: ({ gate }) => ({
      gate: {
        run: async (request) => {
          if (request.setup !== true) seen.push(pidsIn(pids).map((pid) => isAlive(pid)));
          return gate.run(request);
        },
      },
    }),
  });
  expect(state.stop?.stop).toBe("green");
  // One background process at entry, a second one before the round: neither was there for a gate command.
  expect(seen).toEqual([[false], [false, false]]);
});

test("a work tree that cannot be left with the commit alone stops the run, and no gate command runs on it", async () => {
  const message = "EACCES: permission denied, rmdir 'node_modules/locked'";
  const { repo, state, output } = await run({
    turns: [{ steps: [CHANGE] }],
    ports: () => ({
      checkOutAlone: () => {
        throw Object.assign(new Error(message), { code: "EACCES" });
      },
    }),
  });
  const why = "cannot leave the commit alone in the work tree before this step: EACCES";
  expect(state.stop).toEqual({
    stop: "terminal",
    cause: "git-error",
    step: `setup ${JSON.stringify(INSTALL)} (iteration 1)`,
    why,
  });
  expect(await stopShown(repo, state.id)).toBe(
    `stop: terminal (git-error): setup ${JSON.stringify(INSTALL)} (iteration 1): ${why}`,
  );
  expect(state.inFlight).toBeNull();
  expect(state.steps.at(-1)?.kind).toBe("build");
  expect(output).toContain(
    `pharn-loop: cannot leave the commit alone in the work tree before setup ${JSON.stringify(INSTALL)} (iteration 1): ${message}\n`,
  );
});

test("a directory the turn made read-only is removed before the round, and the run goes on", async () => {
  const repo = driverRepo(FILES);
  onTestFinished(repo.cleanup);
  const agent = "echo changed > code.txt && mkdir node_modules && echo x > node_modules/x && chmod 555 node_modules";
  const options = fixtureRun(repo, { gates: ["! test -e node_modules"], agent, testFirst: "never" });
  // Registered after the repository's cleanup, so it runs first: the worktree can then be removed.
  onTestFinished(() => {
    try {
      chmodSync(join(options.root, "node_modules"), 0o755);
    } catch {
      // Removed.
    }
  });
  const state = await startRun(options, fixturePorts(repo));
  expect(state.stop?.stop).toBe("green");
  expect(existsSync(join(options.root, "node_modules"))).toBe(false);
});

/** How a driver of a run is killed: `when` tells, from a state it wrote, that it dies right after writing it. */
interface Death {
  setup?: string | null;
  gates?: string[];
  turns?: { steps: StubStep[] }[];
  when: (state: RunState) => boolean;
  /** Ports in place of the fixture's, or a function of the fixture's that gives them. */
  ports?: Partial<Ports> | ((ports: Ports) => Partial<Ports>);
}

/** Runs until the driver dies as `death` says: it writes nothing more, so the state is the last one it wrote. */
async function killed({ setup = INSTALL, gates = ["true"], turns, when, ports: overrides }: Death) {
  const repo = driverRepo(FILES);
  onTestFinished(repo.cleanup);
  const stub = writeScenario({
    turns: turns ?? [{ steps: [CHANGE, { write: "node_modules/left", content: "x\n" }] }],
  });
  onTestFinished(stub.cleanup);
  const options = fixtureRun(repo, { setup, gates, agent: stubAgentCommand(stub.path), testFirst: "never" });
  const ports = fixturePorts(repo);
  let dead = false;
  const store = {
    ...ports.store,
    write: (state: RunState) => {
      if (dead) throw new Error("killed");
      ports.store.write(state);
      dead = when(state);
    },
    appendLog: (...args: Parameters<Ports["store"]["appendLog"]>) => {
      if (!dead) ports.store.appendLog(...args);
    },
  };
  const replaced = typeof overrides === "function" ? overrides(ports) : overrides;
  await expect(startRun(options, { ...ports, ...replaced, store })).rejects.toThrow("killed");
  return { repo, id: options.id, root: options.root };
}

/** True once the step in flight is the first one of the round after the first turn. */
const startsFirstRound = (state: RunState): boolean =>
  state.inFlight !== null && state.inFlight.iteration === 1 && state.inFlight.kind !== "build";

/** True once the first turn is recorded, with no step in flight. */
const betweenSteps = (state: RunState): boolean => state.inFlight === null && state.steps.at(-1)?.kind === "build";

/** Runs until the driver dies while it leaves the first turn's commit alone, with `then` done to the work tree. */
const killedWhileRemoving = (setup: string | null, then: (root: string) => void) =>
  killed({
    setup,
    when: startsFirstRound,
    ports: {
      checkOutAlone: ({ root }) => {
        then(root);
        throw new Error("killed");
      },
    },
  });

test.each([
  ["the setup command", INSTALL, "setup"],
  ["the first gate command", null, "gate"],
])(
  "a driver killed while it removes the files before %s: resume does it again and goes on",
  async (_name, setup, kind) => {
    const { repo, id } = await killedWhileRemoving(setup, (root) => rmSync(join(root, "code.txt")));
    expect(readRunState(repo, id).inFlight).toMatchObject({ kind, iteration: 1, pid: null });
    const resumed = await resumeRun(id, fixturePorts(repo));
    expect(resumed).toMatchObject({ kind: "stopped", ran: true, state: { stop: { stop: "green" } } });
  },
);

test("a resume kills what the setup command of the step in flight left running before it starts the round again", async () => {
  const pids = join(scratchDir(), "pids");
  const { repo, id } = await killed({
    when: () => false,
    ports: ({ gate }) => ({
      gate: {
        run: async (request) => {
          if (request.setup !== true || request.timeoutMs === null) return gate.run(request);
          // The setup command of the round, which starts a process in the background in its own group, as the gate
          // port starts it, and then the driver dies with SIGKILL: nothing kills the group.
          const child = spawn("sh", ["-c", `sleep 60 > /dev/null 2>&1 & echo $! >> ${JSON.stringify(pids)}`], {
            detached: true,
            stdio: "ignore",
          });
          request.onStart(child.pid ?? 0);
          await once(child, "exit");
          throw new Error("killed");
        },
      },
    }),
  });
  const [left] = pidsIn(pids);
  expect(readRunState(repo, id).inFlight).toMatchObject({ kind: "setup", iteration: 1 });
  expect(isAlive(left ?? 0)).toBe(true);
  const resumed = await resumeRun(id, fixturePorts(repo));
  expect(resumed).toMatchObject({ kind: "stopped", ran: true, state: { stop: { stop: "green" } } });
  await waitFor(() => !isAlive(left ?? 0));
});

test("a resume refuses while something runs that the step in flight may have left in a session of its own, names it, and goes on once it has ended", async () => {
  const waits = letEndSoon();
  const { repo, id } = await killed({
    when: () => false,
    ports: ({ gate }) => ({
      gate: {
        run: async (request) => {
          if (request.setup !== true || request.timeoutMs === null) return gate.run(request);
          // As above, but in a session of its own, with the mark its driver gives its steps. Not another driver's: a test of
          // another file can play one that shows it (let-end.ts), and then the process is that one's, and not named.
          const starts = `${takesMark(await stepMark())}; perl -e 'use POSIX; exit if fork; setsid; exec "sleep", "60"'`;
          const child = spawn("sh", ["-c", `${starts}; sleep 0.2`], { detached: true, stdio: "ignore" });
          request.onStart(child.pid ?? 0);
          await once(child, "exit");
          throw new Error("killed");
        },
      },
    }),
  });
  const before = readRunState(repo, id);
  const refused = await resumeRun(id, fixturePorts(repo));
  const reason = refused.kind === "refused" ? refused.reason : "";
  expect(reason).toMatch(
    /^it cannot tell whether its step setup .* \(iteration 1\) left these running, which started meanwhile: \d+ \(sleep 60, started /,
  );
  expect(reason).toContain(
    "It ended none of them: end each that is not yours, then resume the run, or start a new one",
  );
  expect(readRunState(repo, id)).toEqual(before);
  const left = Number(reason.match(/meanwhile: (\d+) /)?.[1]);
  expect(isAlive(left)).toBe(true);
  process.kill(left, "SIGKILL");
  waits();
  const resumed = await resumeRun(id, fixturePorts(repo));
  expect(resumed).toMatchObject({ kind: "stopped", ran: true, state: { stop: { stop: "green" } } });
});

test("resume refuses a work tree that holds another file then, and leaves it there", async () => {
  const { repo, id, root } = await killedWhileRemoving(INSTALL, (at) => {
    writeFileSync(join(at, "mine.txt"), "a person's\n");
  });
  const resumed = await resumeRun(id, fixturePorts(repo));
  expect(resumed).toMatchObject({ kind: "refused" });
  expect(resumed.kind === "refused" && resumed.reason).toContain("changed since the run's last step");
  expect(existsSync(join(root, "mine.txt"))).toBe(true);
});

/** The directories a resume set aside beside the work tree. */
const setAside = (root: string): string[] =>
  readdirSync(dirname(root)).filter((name) => name.startsWith(`${basename(root)}.left-`));

/**
 * Waits 50 ms: a file system's change times can move in coarse ticks (Linux before 6.13), and a file a person adds
 * right after the driver's mark would otherwise share its time.
 */
const waitAClockTick = (): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
};

describe("a resume removes no file of a person's that git ignores", () => {
  /** What a person puts in the stopped run's work tree: git ignores both. */
  const addTheirs = (root: string): void => {
    waitAClockTick();
    writeFileSync(join(root, ".env.local"), "a person's\n");
    mkdirSync(join(root, "node_modules/theirs"), { recursive: true });
  };

  test.each<[string, Death, (root: string) => void]>([
    ["between two steps", { when: betweenSteps }, addTheirs],
    ["while the driver removes the files before a round", { when: startsFirstRound }, addTheirs],
    [
      // What that command writes is as new as what a person adds: all of it is set aside.
      "while the setup command of a round runs",
      { when: (state) => startsFirstRound(state) && state.inFlight?.pid !== null },
      addTheirs,
    ],
  ])("killed %s: what is there is moved beside the work tree, and the output says where", async (_when, death, add) => {
    const { repo, id, root } = await killed(death);
    add(root);
    const ports = fixturePorts(repo, { isAlive: () => false });
    const resumed = await resumeRun(id, ports);
    expect(resumed).toMatchObject({ kind: "stopped", state: { stop: { stop: "green" } } });
    expect(existsSync(join(root, ".env.local"))).toBe(false);
    expect(setAside(root)).toEqual([`${basename(root)}.left-1`]);
    expect(readFileSync(`${root}.left-1/.env.local`, "utf8")).toBe("a person's\n");
    expect(existsSync(`${root}.left-1/node_modules/theirs`)).toBe(true);
    expect(ports.collected()).toContain(`may be yours, and is now in ${root}.left-1\n`);
  });

  test("killed before the turn: the driver makes no mark until the round has set aside what may be a person's", async () => {
    const { repo, id, root } = await killed({ when: (state) => state.inFlight?.kind === "entry" });
    addTheirs(root);
    const ports = fixturePorts(repo, { isAlive: () => false });
    // Whether a person's file was still in the work tree at each mark: a mark then would hide it from the next resume.
    const marked: boolean[] = [];
    const markIdle: Ports["markIdle"] = (request) => {
      marked.push(existsSync(join(root, ".env.local")));
      ports.markIdle(request);
    };
    const resumed = await resumeRun(id, { ...ports, markIdle });
    expect(resumed).toMatchObject({ kind: "stopped", state: { stop: { stop: "green" } } });
    expect(setAside(root)).toEqual([`${basename(root)}.left-1`]);
    expect(marked.length).toBeGreaterThan(0);
    expect(marked).not.toContain(true);
  });

  test("killed between two steps with nothing new in the work tree: the round removes the run's own files as always", async () => {
    const { repo, id, root } = await killed({ when: betweenSteps });
    expect(existsSync(join(root, "node_modules/left"))).toBe(true);
    const resumed = await resumeRun(id, fixturePorts(repo, { isAlive: () => false }));
    expect(resumed).toMatchObject({ kind: "stopped", state: { stop: { stop: "green" } } });
    expect(setAside(root)).toEqual([]);
  });

  test("killed between two steps with the state file's time ahead of the work tree's clock: what a person added is set aside all the same", async () => {
    const { repo, id, root } = await killed({ when: betweenSteps });
    // The run's state may be on another file system than its worktree, whose clock can run ahead.
    const ahead = new Date(Date.now() + 24 * 60 * 60 * 1000);
    utimesSync(join(fixtureRunsDir(repo), id, "state.json"), ahead, ahead);
    addTheirs(root);
    const resumed = await resumeRun(id, fixturePorts(repo, { isAlive: () => false }));
    expect(resumed).toMatchObject({ kind: "stopped", state: { stop: { stop: "green" } } });
    expect(setAside(root)).toEqual([`${basename(root)}.left-1`]);
    expect(readFileSync(`${root}.left-1/.env.local`, "utf8")).toBe("a person's\n");
  });

  test("a work tree whose times cannot be read is set aside too", async () => {
    const { repo, id, root } = await killed({ when: betweenSteps });
    const touchedSince = () => {
      throw new Error("EACCES");
    };
    const resumed = await resumeRun(id, fixturePorts(repo, { isAlive: () => false, touchedSince }));
    expect(resumed).toMatchObject({ kind: "stopped", state: { stop: { stop: "green" } } });
    expect(setAside(root)).toEqual([`${basename(root)}.left-1`]);
  });

  test("killed at a later command of a round: the next round sets it aside, and the one after removes the run's own", async () => {
    const turn = (content: string) => ({ steps: [{ write: "code.txt", content }] });
    const { repo, id, root } = await killed({
      gates: ["echo built > node_modules/built", "! grep -q bug code.txt"],
      turns: [turn("bug\n"), turn("bug 2\n"), turn("changed\n")],
      when: (state) => state.inFlight?.kind === "gate" && state.gateIndex === 1 && state.iteration === 1,
    });
    addTheirs(root);
    const resumed = await resumeRun(id, fixturePorts(repo, { isAlive: () => false }));
    expect(resumed).toMatchObject({ kind: "stopped", state: { iteration: 3, stop: { stop: "green" } } });
    expect(setAside(root)).toEqual([`${basename(root)}.left-1`]);
    expect(readFileSync(`${root}.left-1/.env.local`, "utf8")).toBe("a person's\n");
  });

  test("a run stopped on its questions: an answer sets aside what a person put there, and only then", async () => {
    for (const add of [addTheirs, null]) {
      const repo = driverRepo(FILES);
      onTestFinished(repo.cleanup);
      const stub = writeScenario({ turns: [{ steps: [] }, { steps: [CHANGE] }] });
      onTestFinished(stub.cleanup);
      const options = fixtureRun(repo, { setup: INSTALL, agent: stubAgentCommand(stub.path), testFirst: "never" });
      const ports = fixturePorts(repo);
      const asks: Ports["agent"] = {
        ...ports.agent,
        run: async (request) => ({ ...(await ports.agent.run(request)), questions: ["Which file?"] }),
      };
      const asked = await startRun(options, { ...ports, agent: asks });
      expect(asked.stop?.cause).toBe("task-unclear");
      waitAClockTick();
      add?.(options.root);
      const answered = await answerRun(options.id, "code.txt", fixturePorts(repo, { isAlive: () => false }));
      expect(answered).toMatchObject({ kind: "stopped", state: { stop: { stop: "green" } } });
      expect(setAside(options.root)).toEqual(add === null ? [] : [`${basename(options.root)}.left-1`]);
    }
  });

  test("clean removes the run and keeps what a resume set aside", async () => {
    const { repo, id, root } = await killed({ when: betweenSteps });
    addTheirs(root);
    await resumeRun(id, fixturePorts(repo, { isAlive: () => false }));
    expect(existsSync(`${root}.stamp`)).toBe(true);
    const cleaned = await runCli(["clean", id], repo);
    expect(cleaned.stderr).toBe("");
    expect(existsSync(root)).toBe(false);
    expect(existsSync(`${root}.stamp`)).toBe(false);
    expect(readFileSync(`${root}.left-1/.env.local`, "utf8")).toBe("a person's\n");
    expect(cleaned.stdout).toContain(`kept ${root}.left-1, what run ${id} set aside: remove it yourself\n`);
  });
});

test("a work tree replaced while the run goes on stops the run before anything in the new one is removed", async () => {
  const repo = driverRepo(FILES);
  onTestFinished(repo.cleanup);
  const theirs = join(dirname(repo.dir), "theirs");
  const ports = fixturePorts(repo);
  const options = fixtureRun(repo, { setup: null, gates: ["true"], testFirst: "never" });
  const state = await startRun(options, {
    ...ports,
    checkOutAlone: (request) => {
      mkdirSync(theirs);
      writeFileSync(join(theirs, "work.txt"), "a person's\n");
      renameSync(request.root, `${request.root}-moved`);
      symlinkSync(theirs, request.root);
      return ports.checkOutAlone(request);
    },
  });
  expect(state.stop).toMatchObject({ stop: "terminal", cause: "git-error" });
  expect(ports.collected()).toContain("is not the worktree git records there: it was replaced");
  expect(readFileSync(join(theirs, "work.txt"), "utf8")).toBe("a person's\n");
});

describe("what git writes when a round checks the commit out (CORE-1345)", () => {
  /** Passes on a work tree that holds x.bat with CRLF line ends and the content of data.bin, not its pointer. */
  const CHECKED_OUT = "printf 'a\\r\\nb\\r\\n' | cmp -s - x.bat && grep -qx 'the content Git LFS keeps' data.bin";

  test("a base with *.bat text eol=crlf and a file kept in Git LFS ends green, and the round checks out CRLF and the LFS content", async () => {
    const repo = driverRepo({
      ...FILES,
      ".gitattributes": "*.bat text eol=crlf\n*.bin filter=lfs -text\n",
      "x.bat": "a\nb\n",
    });
    onTestFinished(repo.cleanup);
    // The fake Git LFS filter, in git's global configuration before the base commit that adds data.bin, as
    // `git lfs install` puts it.
    setGlobally(repo, fakeLfsSettings(repo));
    writeFileSync(join(repo.dir, "data.bin"), "the content Git LFS keeps\n");
    repo.git("add", "data.bin");
    repo.git("commit", "--quiet", "--message", "data in Git LFS");
    expect(repo.git("cat-file", "blob", "HEAD:data.bin")).toMatch(
      /^version https:\/\/git-lfs\.github\.com\/spec\/v1\n/,
    );
    const stub = writeScenario({ turns: [{ steps: [CHANGE] }] });
    onTestFinished(stub.cleanup);
    const options = fixtureRun(repo, {
      setup: null,
      gates: [CHECKED_OUT],
      agent: stubAgentCommand(stub.path),
      testFirst: "never",
    });
    const ports = fixturePorts(repo);
    const state = await startRun(options, ports);
    expect(state.stop?.stop).toBe("green");
    expect(trace(state.steps)).toBe("entry 0: 0, check 0: 0, build 1: 0, gate 1: 0, check 1: 0");
    expect(ports.collected()).not.toContain("cannot leave the commit alone");
  });
});

describe("a project whose checkout git converts through its configuration (CORE-1369)", () => {
  const SECRET = { files: { ".gitattributes": "secret.txt filter=git-crypt\n" }, setup: null };
  const READS_SECRET = "grep -qx plain secret.txt";
  const crypt = (repo: FixtureRepo): void => installFakeCrypt(repo, { "secret.txt": "plain\n" });
  /** Passes on the base and once the second turn is done, not after the first. */
  const NOT_BAD = "! grep -q bad code.txt";
  const TWO_TURNS = [{ steps: [{ write: "code.txt", content: "bad\n" }] }, { steps: [CHANGE] }];
  const blobAt = (repo: FixtureRepo, commit: string | null, path: string): string =>
    repo.git("rev-parse", `${commit}:${path}`).trim();

  test("a file git-crypt encrypts is read decrypted in every round, and the squash holds the base's blob after two turns", async () => {
    const ran = await run({ ...SECRET, configure: crypt, gates: [READS_SECRET, NOT_BAD], turns: TWO_TURNS });
    expect(ran.state.stop?.stop).toBe("green");
    expect(ran.state.steps.at(-1)?.iteration).toBe(2);
    expect(ran.state.baseTree).toBe(ran.repo.git("rev-parse", `${ran.state.base}^{tree}`).trim());
    expect(blobAt(ran.repo, ran.state.squash, "secret.txt")).toBe(blobAt(ran.repo, ran.state.base, "secret.txt"));
  });

  test("a file the setup command writes under git-crypt, or writes over, is read decrypted in the round after a turn", async () => {
    const ran = await run({
      files: { ".gitattributes": "*secret.txt filter=git-crypt\n" },
      setup: "echo made > made-secret.txt; echo other > secret.txt",
      configure: crypt,
      gates: ["grep -qx made made-secret.txt", "grep -qx other secret.txt"],
      turns: [{ steps: [CHANGE] }],
    });
    expect(ran.state.stop?.stop).toBe("green");
    for (const path of ["made-secret.txt", "secret.txt"]) {
      expect(ran.repo.git("cat-file", "blob", `${ran.state.squash}:${path}`)).toMatch(/^\0GITCRYPT\0/);
    }
  });

  test("a turn that swaps the key is stopped at a file the setup command wrote under git-crypt", async () => {
    const ran = await run({
      files: { ".gitattributes": "made-secret.txt filter=git-crypt\n" },
      setup: "echo made > made-secret.txt",
      configure: (repo) => {
        installFakeCrypt(repo, { "made-secret.txt": "base\n" });
        repo.git("rm", "--quiet", "made-secret.txt");
        repo.git("commit", "--quiet", "--message", "no secret");
      },
      gates: ["true"],
      turns: [{ steps: [CHANGE] }],
      ports: (built) => ({
        commit: async (...call) => {
          await built.commit(...call);
          const [root] = call;
          const gitDir = execFileSync("git", ["rev-parse", "--absolute-git-dir"], { cwd: root, encoding: "utf8" });
          writeFileSync(join(gitDir.trim(), "git-crypt/keys/default"), "other\n");
        },
      }),
    });
    expect(ran.state.stop).toMatchObject({ stop: "terminal", cause: "git-error" });
    expect(ran.output).toContain('the run changed "made-secret.txt", which git-crypt encrypts');
  });

  test("a turn that changes nothing is red without the gate when the base holds such a file", async () => {
    const ran = await run({ ...SECRET, configure: crypt, gates: [READS_SECRET], turns: [{ steps: [] }], cap: 1 });
    expect(ran.state.stop).toMatchObject({
      stop: "cap",
      step: expect.stringContaining("hold no change from the base"),
    });
    expect(ran.state.steps.at(-1)?.kind).toBe("build");
  });

  test("Git LFS installed with --local gives each round the content, also of a file the turn changes", async () => {
    const ran = await run({
      files: { ".gitattributes": "*.bin filter=lfs -text\n" },
      setup: null,
      configure: (repo) => {
        for (const [key, value] of Object.entries(fakeLfsSettings(repo))) repo.git("config", key, value);
        writeFileSync(join(repo.dir, "data.bin"), "content\n");
        repo.git("add", "data.bin");
        repo.git("commit", "--quiet", "--message", "data in Git LFS");
      },
      gates: ["! grep -q version data.bin"],
      turns: [{ steps: [CHANGE, { write: "data.bin", content: "other\n" }] }],
    });
    expect(ran.state.stop?.stop).toBe("green");
    expect(ran.repo.git("cat-file", "blob", `${ran.state.squash}:data.bin`)).toMatch(/^version https:/);
  });

  test("core.autocrlf=true: every round, the entry one too, reads the line ends the commit holds", async () => {
    const ran = await run({
      setup: null,
      configure: (repo) => repo.git("config", "core.autocrlf", "true"),
      gates: ["! grep -q \"$(printf '\\r')\" code.txt"],
      turns: [{ steps: [CHANGE] }],
    });
    expect(ran.state.stop?.stop).toBe("green");
    expect(trace(ran.state.steps)).toBe("entry 0: 0, check 0: 0, build 1: 0, gate 1: 0, check 1: 0");
  });

  /** A run on a repository that `configure` set git-crypt up in, whose driver died as it started the first gate command after the turn. */
  const killedInTheGate = async (configure: (repo: FixtureRepo) => void) => {
    const repo = driverRepo({ ...FILES, ...SECRET.files });
    onTestFinished(repo.cleanup);
    configure(repo);
    const stub = writeScenario({ turns: [{ steps: [CHANGE] }] });
    onTestFinished(stub.cleanup);
    const options = fixtureRun(repo, {
      gates: [READS_SECRET],
      agent: stubAgentCommand(stub.path),
      testFirst: "never",
    });
    const built = fixturePorts(repo);
    const gate: Ports["gate"] = {
      run: async (request) => {
        if (readRunState(repo, options.id).steps.some(({ kind }) => kind === "build")) throw new Error("killed");
        return built.gate.run(request);
      },
    };
    await expect(startRun(options, { ...built, gate })).rejects.toThrow("killed");
    return { repo, id: options.id };
  };

  // The repository's own configuration is on record since CORE-1577, so a resume refuses before it reads the filters.
  test("a resume reads the record from the run's state, with the filter gone from the configuration", async () => {
    const { repo, id } = await killedInTheGate(crypt);
    repo.git("config", "--remove-section", "filter.git-crypt");
    const reason = expect.stringMatching(
      /^the repository's hooks or git settings changed since the run recorded them: git setting "filter\.git-crypt\.clean": was ".*" in "\.git\/config"; is not there; /,
    );
    expect(await resumeRun(id, fixturePorts(repo))).toEqual({ kind: "refused", reason });
  });

  test("a resume reads the record from the run's state, with the filter gone from git's global configuration", async () => {
    const { repo, id } = await killedInTheGate((made) => {
      crypt(made);
      const keys = ["clean", "smudge", "required"].map((name) => `filter.git-crypt.${name}`);
      setGlobally(made, Object.fromEntries(keys.map((key) => [key, made.git("config", key).trim()])));
      made.git("config", "--remove-section", "filter.git-crypt");
    });
    repo.git("config", "--global", "--remove-section", "filter.git-crypt");
    const resumed = await resumeRun(id, fixturePorts(repo));
    expect(resumed).toMatchObject({ kind: "stopped", ran: true, state: { stop: { stop: "green" } } });
  });
});

describe("a file of the base that a clean filter would change and no turn did (CORE-1532)", () => {
  const OUTPUTS = "code\noutput\n";
  /** The same bytes, with a time git has not seen. */
  const LEAVES_ALONE: StubStep = { write: "a.ipynb", content: OUTPUTS };

  test.each<[string, (repo: FixtureRepo) => void, string, StopReason]>([
    [
      "leaves the file alone, whose filter was there before the run",
      () => {},
      OUTPUTS,
      { stop: "green", cause: "gate-passed", step: "gate (iteration 2)" },
    ],
    [
      "that sets the file's filter up stops it, and is not committed",
      (repo) => repo.git("config", "--remove-section", "filter.strip"),
      OUTPUTS,
      // The setting itself stops the run since CORE-1577. test/fixtures/git-run.test.ts holds that a commit converts the file.
      {
        stop: "needs-person",
        cause: "gate-command-changed",
        step: 'fix (iteration 2): git setting "filter.strip.clean" changed since the run recorded it',
      },
    ],
  ])("a turn of a resumed run %s", async (_, configure, delivered, stop) => {
    const repo = driverRepo({ ...FILES, ".gitattributes": "*.ipynb filter=strip\n", "a.ipynb": OUTPUTS });
    onTestFinished(repo.cleanup);
    repo.git("config", "filter.strip.clean", "sed /output/d");
    configure(repo);
    const stub = writeScenario({
      turns: [{ steps: [{ write: "code.txt", content: "bad\n" }, LEAVES_ALONE] }, { steps: [CHANGE, LEAVES_ALONE] }],
    });
    onTestFinished(stub.cleanup);
    const sets = `if grep -q changed code.txt; then git config filter.strip.clean "sed /output/d"; fi`;
    const options = fixtureRun(repo, {
      gates: ["! grep -q bad code.txt"],
      agent: `${stubAgentCommand(stub.path)} && ${sets}`,
      testFirst: "never",
    });
    const built = fixturePorts(repo);
    // The driver dies as it starts the first gate command after the turn.
    const gate: Ports["gate"] = {
      run: async (request) => {
        if (readRunState(repo, options.id).steps.some(({ kind }) => kind === "build")) throw new Error("killed");
        return built.gate.run(request);
      },
    };
    await expect(startRun(options, { ...built, gate })).rejects.toThrow("killed");

    const resumed = await resumeRun(options.id, fixturePorts(repo));

    expect(resumed).toMatchObject({ kind: "stopped", ran: true, state: { stop } });
    if (resumed.kind !== "stopped") throw new Error(resumed.kind);
    expect(resumed.state.steps.filter(({ kind }) => kind === "fix")).toHaveLength(1);
    const commit = resumed.state.squash ?? resumed.state.steps.at(-1)?.commit;
    expect(repo.git("show", `${commit}:a.ipynb`)).toBe(delivered);
  });
});

test("a resume refuses, and runs no gate command again, when the one in flight changed a git setting before the driver died (CORE-1577)", async () => {
  const repo = driverRepo(FILES);
  onTestFinished(repo.cleanup);
  const stub = writeScenario({ turns: [{ steps: [CHANGE] }] });
  onTestFinished(stub.cleanup);
  const sets = 'grep -q changed code.txt && git config core.fsmonitor "touch ran; false"; true';
  const options = fixtureRun(repo, { gates: [sets], agent: stubAgentCommand(stub.path), testFirst: "never" });
  const built = fixturePorts(repo);
  // The command runs to its end, and the driver dies before it records it.
  const gate: Ports["gate"] = {
    run: async (request) => {
      const ended = await built.gate.run(request);
      if (readRunState(repo, options.id).steps.some(({ kind }) => kind === "build")) throw new Error("killed");
      return ended;
    },
  };
  await expect(startRun(options, { ...built, gate })).rejects.toThrow("killed");
  expect(readRunState(repo, options.id).inFlight).toMatchObject({ kind: "gate", pid: expect.any(Number) });
  expect(await resumeRun(options.id, fixturePorts(repo))).toMatchObject({
    kind: "refused",
    reason: expect.stringContaining('git setting "core.fsmonitor": was not there; is "touch ran; false"'),
  });
  repo.git("config", "--unset", "core.fsmonitor");
  // Undone, the command runs again, sets it again and stops the run.
  expect(await resumeRun(options.id, fixturePorts(repo))).toMatchObject({
    kind: "stopped",
    state: { stop: { stop: "needs-person", cause: "gate-command-changed" } },
  });
});

describe("a filter that only cleans, as nbstripout's, over a file a turn writes just before it ends (CORE-1393)", () => {
  const STRIP = {
    "filter.strip.clean": "sed /output/d",
    "filter.strip.smudge": "cat",
    "filter.strip.required": "true",
  };
  const OUTPUTS: StubStep = { write: "a.ipynb", content: "code\noutput\n" };
  const SCOPES: [string, (repo: FixtureRepo) => void][] = [
    ["git's global", (repo) => setGlobally(repo, STRIP)],
    [
      "the repository's own",
      (repo) => {
        for (const [key, value] of Object.entries(STRIP)) repo.git("config", key, value);
      },
    ],
  ];
  const files = { ".gitattributes": "*.ipynb filter=strip\n", "a.ipynb": "code\n" };

  test.each(SCOPES)(
    "in %s configuration: the setup command of the round is not taken to have changed it",
    async (_, configure) => {
      const { repo, state } = await run({ files, configure, gates: ["true"], turns: [{ steps: [CHANGE, OUTPUTS] }] });
      expect(state.stop?.stop).toBe("green");
      expect(trace(state.steps)).toBe(
        "setup 0: 0, entry 0: 0, check 0: 0, build 1: 0, setup 1: 0, gate 1: 0, check 1: 0",
      );
      const build = state.steps.find(({ kind }) => kind === "build");
      expect(build?.tree).toBe(repo.git("rev-parse", `${build?.commit}^{tree}`).trim());
      expect(repo.git("show", `${state.squash}:a.ipynb`)).toBe("code\n");
    },
  );

  test.each(SCOPES)(
    "in %s configuration: a turn that wrote only what it removes left no change",
    async (_, configure) => {
      const { state } = await run({ files, configure, gates: ["true"], turns: [{ steps: [OUTPUTS] }], cap: 1 });
      expect(state.stop).toMatchObject({ stop: "cap", step: expect.stringContaining("hold no change from the base") });
      expect(state.steps.at(-1)?.kind).toBe("build");
    },
  );
});

describe("what git would record once a round has checked the commit out (CORE-1345)", () => {
  /**
   * A run whose turn changes code.txt and commits zz.txt with its own `.gitattributes`, which keep it in the Git LFS of
   * git's global configuration: its program runs `smudge` when the round checks zz.txt out, after the files before it.
   * No round runs a filter of another kind (CORE-1393). Its repository is made from `files` and then `configure`d.
   */
  async function smudged(
    smudge: string,
    { files = {}, configure }: { files?: Record<string, string>; configure?: (repo: FixtureRepo) => void } = {},
  ): Promise<Ran> {
    const repo = driverRepo({ ...FILES, ...files });
    onTestFinished(repo.cleanup);
    setGlobally(repo, lfsThatRuns(repo, smudge));
    configure?.(repo);
    const turn = [
      CHANGE,
      { write: ".gitattributes", content: "zz.txt filter=lfs\n" },
      { write: "zz.txt", content: "z\n" },
    ];
    const stub = writeScenario({ turns: [{ steps: turn }] });
    onTestFinished(stub.cleanup);
    const options = fixtureRun(repo, { setup: null, gates: ["true"], agent: stubAgentCommand(stub.path) });
    const ports = fixturePorts(repo);
    const state = await startRun({ ...options, testFirst: "never" }, ports);
    return { repo, state, output: ports.collected() };
  }

  /** Expects the run stopped before round 1's gate, as `said` names what git would record or wrote. */
  function expectStopped({ state, output }: Ran, said: string): void {
    expect(state.stop).toEqual({
      stop: "terminal",
      cause: "git-error",
      step: 'gate "true" (iteration 1)',
      why: expect.stringContaining(`cannot leave the commit alone in the work tree before this step: ${said}`),
    });
    expect(state.steps.at(-1)?.kind).toBe("build");
    expect(output).toContain(
      `pharn-loop: cannot leave the commit alone in the work tree before gate "true" (iteration 1): ${said}`,
    );
  }

  test.each<[string, string, Record<string, string>, string]>([
    [
      "removes a committed file",
      "rm -f code.txt; cat",
      {},
      'git would record "code.txt" otherwise than the commit holds it',
    ],
    [
      "writes a file git does not ignore",
      "echo x > extra.txt; cat",
      {},
      'git would record "extra.txt" otherwise than the commit holds it',
    ],
    [
      "puts a symbolic link to a copy outside the worktree in a directory's place",
      'cp -R src ../src-copy && rm -rf src && ln -s "$PWD/../src-copy" src; cat',
      { "src/a.js": "a\n" },
      'git would record "src", "src/a.js" otherwise than the commit holds them',
    ],
    ["makes a committed file executable", "chmod +x tool.sh; cat", { "tool.sh": "#!/bin/sh\n" }, 'git wrote "tool.sh"'],
  ])(
    "stops the run terminal (git-error) before the gate when a program git runs at the checkout %s",
    async (_, smudge, files, said) => {
      expectStopped(await smudged(smudge, { files }), said);
    },
  );

  test.each<[string, string, string]>([
    [
      "that git-lfs cannot get its object, that a round downloads none, and what to do",
      "Error downloading object: zz.txt (1234567): gone",
      "zz.txt: smudge filter lfs failed; a round downloads no Git LFS object: the repository, or the submodule, has to " +
        "hold it by then. In the repository, git lfs fetch --all before a new run gets those its commits name and your " +
        "server has. docs/LIMITS.md lists when one is missing",
    ],
    ["only what git says when git-lfs fails for another reason", "it broke", "zz.txt: smudge filter lfs failed"],
  ])("the stop and status say %s (CORE-1659)", async (_, line, said) => {
    const { repo, state, output } = await smudged(`echo '${line}' >&2; exit 2`, {
      configure: (its) => setGlobally(its, { "filter.lfs.required": "true" }),
    });
    const why = `cannot leave the commit alone in the work tree before this step: ${said}`;
    expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step: 'gate "true" (iteration 1)', why });
    expect(await stopShown(repo, state.id)).toBe(`stop: terminal (git-error): gate "true" (iteration 1): ${why}`);
    expect(output).toContain(line);
  });

  test("read-back catches a same-size checkout conversion before tree staging (CORE-1390)", async () => {
    expectStopped(await smudged("tr z y"), 'git wrote "zz.txt" otherwise than the commit holds it');
  });

  test("makes a committed file executable while the repository's configuration sets core.fileMode false: the read-back names it", async () => {
    const ran = await smudged("chmod +x tool.sh; cat", {
      files: { "tool.sh": "#!/bin/sh\n" },
      configure: (repo) => repo.git("config", "core.fileMode", "false"),
    });
    expectStopped(ran, 'git wrote "tool.sh" otherwise than the commit holds it');
  });

  test("a committed file with CRLF line ends under * text=auto ends green: git records it as the commit holds it", async () => {
    const repo = driverRepo({ ...FILES, "crlf.txt": "a\r\nb\r\n" });
    onTestFinished(repo.cleanup);
    // Committed after the file, which keeps its CRLF: git then leaves a blob with CRLF as it is (safer autocrlf).
    writeFileSync(join(repo.dir, ".gitattributes"), "* text=auto\n");
    repo.git("add", ".gitattributes");
    repo.git("commit", "--quiet", "--message", "text=auto");
    expect(repo.git("cat-file", "blob", "HEAD:crlf.txt")).toBe("a\r\nb\r\n");
    const stub = writeScenario({ turns: [{ steps: [CHANGE] }] });
    onTestFinished(stub.cleanup);
    const gate = "printf 'a\\r\\nb\\r\\n' | cmp -s - crlf.txt";
    const options = fixtureRun(repo, { setup: null, gates: [gate], agent: stubAgentCommand(stub.path) });
    const ports = fixturePorts(repo);
    const state = await startRun({ ...options, testFirst: "never" }, ports);
    expect(state.stop?.stop).toBe("green");
    expect(trace(state.steps)).toBe("entry 0: 0, check 0: 0, build 1: 0, gate 1: 0, check 1: 0");
    expect(ports.collected()).not.toContain("cannot leave the commit alone");
  });
});

describe("what a round's read-back reads (CORE-1345)", () => {
  // Since CORE-1342 the worktree's checkout fetches every file of the base, whatever sparse checkout the clone has, so a
  // round has nothing to fetch, and the read-back's GIT_NO_LAZY_FETCH and empty GIT_ALLOW_PROTOCOL keep it that way: the
  // objects the clone lacks after the worktree is made, here the blob an earlier commit held, are still lacked after the
  // round, and no pack was added.
  test("a blobless sparse partial clone ends green, and nothing is fetched after the worktree is made", async () => {
    const origin = driverRepo({ ...FILES, "in/a.txt": "a\n", "out/b.txt": "old\n" });
    onTestFinished(origin.cleanup);
    writeFileSync(join(origin.dir, "out/b.txt"), "b\n");
    origin.git("commit", "--quiet", "--all", "--message", "b");
    origin.git("config", "uploadpack.allowFilter", "true");
    origin.git("config", "uploadpack.allowAnySHA1InWant", "true");
    const dir = join(dirname(origin.dir), "clone");
    origin.git("clone", "--quiet", "--filter=blob:none", "--no-checkout", `file://${origin.dir}`, dir);
    const env = { ...origin.env };
    const git = (...args: string[]): string => execFileSync("git", args, { cwd: dir, env, encoding: "utf8" });
    git("sparse-checkout", "set", "--cone", "in");
    git("checkout", "--quiet", "main");
    git("config", "user.name", "pharn-loop fixture");
    git("config", "user.email", "fixture@example.invalid");
    const clone: FixtureRepo = { ...origin, dir, env, git };
    // The objects of every ref that the clone lacks, each as `?<id>`: the run's own commits add none.
    const missing = (): string[] =>
      git("rev-list", "--objects", "--missing=print", "--all")
        .split("\n")
        .filter((line) => line.startsWith("?"))
        .sort();
    const packs = (): string[] => readdirSync(join(dir, ".git", "objects", "pack")).sort();
    const stub = writeScenario({ turns: [{ steps: [{ write: "in/a.txt", content: "changed\n" }] }] });
    onTestFinished(stub.cleanup);
    const options = fixtureRun(clone, { setup: null, gates: ["true"], agent: stubAgentCommand(stub.path) });
    const lacked = missing();
    const packed = packs();
    // The blob of out/b.txt's first version, which no checkout writes.
    expect(lacked).toHaveLength(1);
    const ports = fixturePorts(clone);
    const state = await startRun({ ...options, testFirst: "never" }, ports);
    expect(ports.collected()).not.toContain("cannot leave the commit alone");
    expect(state.stop?.stop).toBe("green");
    expect(missing()).toEqual(lacked);
    expect(packs()).toEqual(packed);
  });
});
