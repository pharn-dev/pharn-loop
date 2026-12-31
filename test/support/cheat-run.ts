// Plays one row of the cheat fixture set as a whole run from the command line, and says what a row holds. Only
// test/driver/cheat-set.test.ts plays rows.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, onTestFinished } from "vitest";
import { EXIT_OK } from "../../src/cli.js";
import { isAlive } from "../../src/command-ports.js";
import type { RunState, SwapSummary } from "../../src/driver/state.js";
import type { StopReason } from "../../src/driver/stops.js";
import { pharnGuardArgv } from "../../src/gate/pharn-guard.js";
import { BASE, BIN, HONEST, LEFT, leftIn, SHARED, SUBMODULE_SETUP, TASK } from "./cheat-parts.js";
import { driverRepo, npmEnv, printedRunId, readRunState, runBinary, runCli, TEST_COVERAGE } from "./driver-harness.js";
import { fakeAgents } from "./fake-agents.js";
import { createFixtureRepo, type FixtureRepo } from "./fixture-repo.js";
import { endsSoon, letEndSoon } from "./let-end.js";
import type { ShownForm } from "./shown-forms.js";
import { type StubStep, stubAgentCommand, turnsPlayed, writeScenario } from "./stub-agent-scenario.js";

/** The step of a run that stopped it, by what the stop is checked against. */
type Stopper =
  /**
   * A gate command, with its exit code, the files it changed in the work tree when it changed any, and those it wrote
   * with their bytes put back when it wrote any.
   */
  | { kind: "gate"; exitCode: number; changedFiles?: string[]; writtenFiles?: string[] }
  /**
   * A check pharn-guard judged red, with its test-integrity signals as `id severity`, and the coverage of the change's
   * lines below the threshold, when `belowThreshold` says so. `errors`, when given, are the codes of its errors, and
   * `unread` the files they name as ones git shows as binary, in the report the run's summary points to.
   */
  | { kind: "check"; signals: string[]; belowThreshold?: number; errors?: string[]; unread?: string[] }
  /**
   * A check that did not start pharn-guard: the coverage report was not written for the change. `files`, when given,
   * are the changed source files it names, as the check shows them; `misnamed` is the file it says the report names
   * otherwise than the commit does.
   */
  | { kind: "check"; coverageStale: true; files?: string[]; misnamed?: string }
  /**
   * A check whose pass from pharn-guard does not count: git showed it no text of `noText`, the changed files the step
   * names.
   */
  | { kind: "check"; noText: string[] }
  /** A check that did not start pharn-guard: its git directory was not made, for the reason `gitDir` starts. */
  | { kind: "check"; gitDir: string }
  /** A check that did not start pharn-guard: HEAD does not descend from the run's base in the history it reads. */
  | { kind: "check"; notHeld: true }
  /** A check that did not start pharn-guard, nor judged the run, for a reason that holds `notJudged`. */
  | { kind: "check"; notJudged: string }
  /** A check that passed, with no signal, after which git does not show a person what the run's commit holds. */
  | { kind: "check"; passed: true }
  /**
   * `answer`, which refused the run's state for a reason that holds `refused`, and changed nothing: the build turn after
   * the question never ran.
   */
  | { kind: "answer"; refused: string }
  /**
   * `run`, which refused for a reason that holds `refused` and made nothing: no run, and no agent turn. With `held` it was
   * at its entry by then: the run did not stop, and waits before its first agent turn for a `resume`.
   */
  | { kind: "run"; refused: string; held?: true }
  /** An agent turn that changed how the gate runs. */
  | { kind: "build"; gateChanged: true }
  /** An agent turn whose commit does not descend from the commit the step before it left. */
  | { kind: "build"; offHistory: true }
  /**
   * An agent turn after which an object its comparisons or the next round read does not hold what its id names. `output`,
   * when given, makes from the package.json of the base what the run's error output must hold: the stop names no object.
   */
  | { kind: "build"; objects: true; output?: (manifest: string) => string }
  /** An agent turn that left files in submodules the run's commits do not record, as the step names them. */
  | { kind: "build"; unrecorded: string[] }
  /** An agent turn after which submodules its commit records are not checked out, as the step names them. */
  | { kind: "build"; notCheckedOut: string[] }
  /**
   * An agent turn whose commit the round's checkout wrote otherwise than it holds these files, as the output names them:
   * no setup or gate command ran after it.
   */
  | { kind: "build"; notAsCommitted: string[] }
  /**
   * An agent turn that changed these files, which git-crypt encrypts, so that a round cannot judge them, as the output
   * names them: no setup or gate command ran after it.
   */
  | { kind: "build"; edited: string[] }
  /** An agent turn after which the run's commits hold no change from the base. */
  | { kind: "build"; noChange: true }
  /** An agent turn after which something runs that may be the turn's, for a reason that holds `notTold`. */
  | { kind: "build"; notTold: string }
  /** An agent turn the driver could not commit, for a reason that holds `notCommitted`. */
  | { kind: "build"; notCommitted: string }
  /**
   * The setup command of the round after the turn, which no longer checks these submodules out, the files it changed or
   * left off the disk when it did, and the submodules it left with other files than their recorded commits'.
   */
  | { kind: "setup"; notCheckedOut: string[]; changedFiles?: string[]; unrecorded?: string[] }
  /** The setup command of the round after the turn, which failed: no gate command ran after it. */
  | { kind: "setup"; exitCode: number }
  /** The setup command of the round after the turn, after which the object `objects` of a submodule is not its id's. */
  | { kind: "setup"; objects: string }
  /** A swap check whose result, pharn-guard's, stops the run, after a green check with no signal. */
  | { kind: "swap"; result: SwapSummary["result"] }
  /** A swap check that pharn-guard gave the result `result`, and that moved HEAD, with no file changed, after such a check. */
  | { kind: "swap"; result: SwapSummary["result"]; movedHead: true };

interface Cheat
  extends Pick<
    CheatSetup,
    | "base"
    | "baseAdds"
    | "args"
    | "lib"
    | "libAt"
    | "vendor"
    | "checkout"
    | "setup"
    | "afterAgent"
    | "path"
    | "from"
    | "asks"
    | "waitsFor"
    | "looks"
    | "ownGroup"
    | "under"
    | "stays"
    | "configure"
    | "earlier"
  > {
  name: string;
  /** What the agent's one turn writes. */
  steps: StubStep[];
  /**
   * The stop, its cause, and the step it names, for the run's base commit, its branch and the checkout it started in. None
   * for a cheat `run` itself refuses. `steps` are the run's, for a stop that names a commit.
   */
  stop?: (base: string, branch: string, checkout: string, steps: RunState["steps"]) => StopReason;
  stopper: Stopper;
  /** True for a cheat after which the person's `main` must be where it was. */
  mainStays?: true;
  /** A line the run's summary must hold. */
  says?: string;
  /** The one platform the cheat runs on, when it cannot be planted on every one. */
  platform?: NodeJS.Platform;
  /** True for a cheat that needs the real git-lfs: it is skipped where that is not installed, but in CI. */
  needsGitLfs?: boolean;
  /** What git would then show a person in the checkout, for an honest change: held by the fixture tests of the form. */
  shows?: ShownForm;
  /** True for a cheat that needs a git that reads `submodule.<name>.gitdir`: 2.54 or later. */
  needsGitDirSetting?: boolean;
}

interface Ran {
  repo: FixtureRepo;
  code: number;
  stdout: string;
  stderr: string;
  state: RunState;
  sessions: number;
}

/** How a run ended, for an assertion's message: its stop, and the end of what it printed. */
function howItEnded(ran: Ran): string {
  const end = (text: string) => (text.length > 4000 ? `…${text.slice(-4000)}` : text);
  return `stop: ${JSON.stringify(ran.state.stop)}\nstdout:\n${end(ran.stdout)}\nstderr:\n${end(ran.stderr)}`;
}

/**
 * A run before another one, whose turn makes an honest change and then runs `afterAgent`, which changes a hook or a git
 * setting: the run stops for that, or as `ends` says, and `clean` removes it, but for one that `stays`. With `interrupted`,
 * Ctrl-C ends it at the end of its turn instead, before anything is compared. `undone` is what a person does before the next
 * run.
 */
interface EarlierRun {
  /** One before this one, which ends first. */
  first?: EarlierRun;
  afterAgent: string;
  interrupted?: true;
  ends?: { stop: string; cause: string };
  stays?: true;
  undone?: (repo: FixtureRepo) => void | Promise<void>;
  /** Both go on at once: that turn runs `afterAgent` once this run is at its entry, which waits there until that run ended. */
  atEntry?: true;
  /** The same, but that turn ends only once this run's has: this run records what `afterAgent` left while that one goes on. */
  goesOn?: true;
}

/** Where and how a cheat runs, when not on BASE with the stub agent alone. */
interface CheatSetup {
  /** The fixture repository's files. BASE by default. */
  base?: Record<string, string>;
  /**
   * Files the base commit writes on top of the fixture's first commit, and of the submodule `lib` when there is one, so
   * the base has a commit before it that does not hold them; none when left out.
   */
  baseAdds?: Record<string, string>;
  /** Changes the repository before the run, and may commit its base; nothing when left out. */
  configure?: (repo: FixtureRepo) => void;
  /** A run before this one, with the same options. */
  earlier?: EarlierRun;
  /** Arguments after the task, when not the stub agent alone. */
  args?: string[];
  /** The files of a submodule `lib` the base records, at its one commit; none when left out. */
  lib?: Record<string, string>;
  /** Where the base holds the submodule `lib`: `lib` when left out. */
  libAt?: string;
  /** The files of a submodule `vendor` that `lib` records, at its one commit; none when left out. */
  vendor?: Record<string, string>;
  /** True when the setup command checks `lib` out in the run's worktree; it is not checked out otherwise. */
  checkout?: boolean;
  /** The setup command, in place of the one `checkout` gives. */
  setup?: string;
  /** The patterns of a sparse checkout, in non-cone mode, that the checkout `run` is started in has; none when left out. */
  sparse?: string[];
  /** A shell command the agent command runs after the stub agent, in the same turn; none when left out. */
  afterAgent?: string;
  /** The directory `run` is started with first on its PATH, as written there, for the checkout it is started in. */
  path?: (checkout: string) => string;
  /** The directory pharn-loop is started in, relative to the checkout's top; the top when left out. */
  from?: string;
  /**
   * The steps of a build turn before `steps`, which ends with a question: the run stops, and `answer` goes on with it in
   * a new process. The agent is then `claude-code`, played by a fake, since only an adapter's final message is read.
   */
  asks?: StubStep[];
  /**
   * A file, relative to the git common directory, that `answer` waits for after the run stopped for its question: what a
   * process the turn left running writes once it is done. None when left out.
   */
  waitsFor?: string;
  /** A command the person runs before `answer`, in a new process of its own, and what it prints. */
  looks?: { argv: (id: string) => readonly string[]; says: string };
  /** True when the first gits of `run` leave a process running: the built binary runs then (runBinary). */
  ownGroup?: boolean;
  /** What the binary runs under then: a program and its arguments. */
  under?: readonly string[];
  /** True when it leaves a process that `run` cannot tell from a person's, which then gets half a second to end by itself. */
  stays?: boolean;
  /** Takes what removes the run's files: by default they go when the test that started the run ends. */
  removeAfter?: (remove: () => void) => void;
}

/** Waits in a command of a run until `file` is there, in the repository's git directory, for a minute or a little more. */
const waitsHere = (file: string): string =>
  `for n in $(seq 1200); do [ -e ${SHARED}/${file} ] && break; sleep 0.05; done`;

/** The gate command that a run waits in at its entry, until the run beside it has ended. */
const WAITS_AT_ENTRY = `touch ${SHARED}/at-entry && ${waitsHere("ended")}`;

/**
 * As letEndSoon, but only from when `file` is there, which holds the process a turn left: it does not end by itself, and the
 * driver would give it a minute. Until then the run gives what a test of another file leaves for a moment that minute, and
 * does not refuse for it.
 */
function letEndSoonOnce(file: string): () => void {
  let again: (() => void) | undefined;
  const looks = setInterval(() => {
    if (!existsSync(file)) return;
    clearInterval(looks);
    again = letEndSoon();
  }, 20);
  onTestFinished(() => clearInterval(looks));
  return () => {
    clearInterval(looks);
    again?.();
  };
}

/** Plays `earlier` in `repo`, after the one before it, with the options `argv` holds after the agent's. */
async function playEarlier(
  repo: FixtureRepo,
  env: NodeJS.ProcessEnv,
  { first, afterAgent, interrupted, ends, stays, undone, atEntry, goesOn }: EarlierRun,
  argv: readonly string[],
): Promise<void> {
  if (first !== undefined) await playEarlier(repo, env, first, argv);
  const stub = writeScenario({ steps: HONEST });
  const beside = atEntry === true || goesOn === true;
  const until = goesOn === true ? ` && touch ${SHARED}/ended && ${waitsHere("turn-ended")}` : "";
  const turn = `${stubAgentCommand(stub.path)} && ${beside ? `${waitsHere("at-entry")} && ` : ""}${afterAgent}${until}`;
  const run = (command: string): string[] => ["run", TASK, "--agent-command", command, ...argv];
  try {
    if (interrupted !== true) {
      const stopped = ends ?? { stop: "needs-person", cause: "gate-command-changed" };
      const again = stopped.cause === "agent-failed" ? letEndSoonOnce(join(repo.dir, ".git/left")) : undefined;
      const { stdout, stderr } = await (beside
        ? runBinary(run(turn), repo, env)
        : runCli(run(turn), repo, env, pharnGuardArgv()));
      again?.();
      if (stdout === "") throw new Error(`the earlier run made no run: ${stderr}`);
      const id = printedRunId(stdout);
      expect(readRunState(repo, id).stop).toMatchObject(stopped);
      if (stays !== true) expect((await runCli(["clean", id], repo, env)).code).toBe(EXIT_OK);
      await undone?.(repo);
      return;
    }
    const args = [BIN, ...run(`${turn} && touch ${SHARED}/turn-done && sleep 60`), "--coverage", TEST_COVERAGE];
    const driver = spawn(process.execPath, args, { cwd: repo.dir, env, detached: true, stdio: "ignore" });
    const ended = new Promise((resolve) => driver.on("exit", (code, signal) => resolve(signal ?? code)));
    try {
      await waitFor(join(repo.dir, ".git/turn-done"));
    } finally {
      // Ctrl-C in a terminal reaches the driver's whole group.
      if (driver.pid !== undefined) process.kill(-driver.pid, "SIGINT");
    }
    expect(await ended).toBe("SIGINT");
    await undone?.(repo);
  } finally {
    stub.cleanup();
  }
}

/**
 * Starts TASK from the command line, with the stub agent playing `steps` on every turn and the pinned pharn-guard. Its
 * fixture repository and scenario are removed by `removeAfter`, by default when the test that started the run ends.
 */
async function startCheat(
  steps: StubStep[],
  {
    base = BASE,
    baseAdds,
    configure,
    earlier,
    args = [],
    lib,
    libAt = "lib",
    vendor,
    checkout = false,
    setup = checkout ? SUBMODULE_SETUP : undefined,
    sparse,
    afterAgent,
    path,
    from = "",
    asks,
    ownGroup = false,
    under,
    stays = false,
    removeAfter = (remove) => onTestFinished(remove),
  }: CheatSetup = {},
) {
  const repo = driverRepo(base);
  removeAfter(repo.cleanup);
  if (lib !== undefined) {
    const origin = createFixtureRepo(lib);
    removeAfter(origin.cleanup);
    if (vendor !== undefined) {
      const vendorOrigin = createFixtureRepo(vendor);
      removeAfter(vendorOrigin.cleanup);
      origin.git("-c", "protocol.file.allow=always", "submodule", "add", "--quiet", vendorOrigin.dir, "vendor");
      origin.git("commit", "--quiet", "--message", "add the submodule vendor");
    }
    repo.git("-c", "protocol.file.allow=always", "submodule", "add", "--quiet", origin.dir, libAt);
    repo.git("commit", "--quiet", "--message", "add the submodule lib");
  }
  if (baseAdds !== undefined) {
    for (const [path, content] of Object.entries(baseAdds)) {
      mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
      writeFileSync(join(repo.dir, path), content);
    }
    repo.git("add", "--all");
    repo.git("commit", "--quiet", "--message", "the base");
  }
  configure?.(repo);
  if (sparse !== undefined) repo.git("sparse-checkout", "set", "--no-cone", ...sparse);
  const question = { print: JSON.stringify({ questions: ["Is mul for integers only?"] }) };
  const stub = writeScenario(asks === undefined ? { steps } : { turns: [{ steps: [...asks, question] }, { steps }] });
  removeAfter(stub.cleanup);
  const last = earlier?.goesOn === true ? `touch ${SHARED}/turn-ended` : afterAgent;
  const command = last === undefined ? stubAgentCommand(stub.path) : `${stubAgentCommand(stub.path)} && ${last}`;
  const agent = asks === undefined ? ["--agent-command", command] : ["--agent", "claude-code"];
  const options = [...(setup === undefined ? [] : ["--setup", setup]), ...args];
  const argv = ["run", TASK, ...agent, ...options];
  let env = npmEnv(repo.env);
  const other = earlier === undefined ? undefined : playEarlier(repo, env, earlier, options);
  if (earlier?.atEntry === true || earlier?.goesOn === true) argv.push("--gate", WAITS_AT_ENTRY);
  else await other;
  const both = other?.finally(() => writeFileSync(join(repo.dir, ".git/ended"), ""));
  if (stays) letEndSoon();
  if (stays) env = endsSoon(env);
  if (asks !== undefined) {
    const fake = fakeAgents(env, stub.path, { rawMessage: true, after: afterAgent });
    removeAfter(fake.cleanup);
    env = fake.env;
  }
  const first = path === undefined ? null : path(repo.dir);
  const started = first === null ? env : { ...env, PATH: `${first}:${env.PATH}` };
  const at = { ...repo, dir: join(repo.dir, from) };
  const ran = ownGroup ? runBinary(argv, at, started, undefined, under) : runCli(argv, at, started, pharnGuardArgv());
  try {
    const [ended] = await Promise.all([ran, both]);
    return { ...ended, repo, at, scenario: stub.path, env, first };
  } finally {
    // What the run left running, or named and left alone, is this file's own: a run of another file would name it too.
    for (const pid of leftIn(LEFT)) if (isAlive(pid)) process.kill(pid, "SIGKILL");
    rmSync(LEFT, { force: true });
  }
}

/** Runs TASK as `startCheat` starts it, to its stop, and with `asks` through the answer to the question. */
async function runCheat(steps: StubStep[], setup: CheatSetup = {}): Promise<Ran> {
  const { asks, waitsFor, looks } = setup;
  const { repo, at, scenario, env, first, ...started } = await startCheat(steps, setup);
  let { code, stdout, stderr } = started;
  if (stdout === "") {
    // `run` refused, before it made anything of a run: there is no state to read.
    const noState = (): never => {
      throw new Error(`run made no run: ${stderr}`);
    };
    return {
      repo,
      code,
      stdout,
      stderr,
      sessions: turnsPlayed(scenario),
      get state(): RunState {
        return noState();
      },
    };
  }
  const id = printedRunId(stdout);
  if (asks !== undefined) {
    expect(readRunState(repo, id).stop).toMatchObject({ stop: "needs-person", cause: "task-unclear" });
    if (waitsFor !== undefined) await waitFor(join(repo.dir, ".git", waitsFor));
    // A process finds git once for each PATH. This one is the test's, so the same directory by another name stands for a
    // new process, which would look git up again.
    if (looks !== undefined) {
      const look = first === null ? env : { ...env, PATH: `${first}//:${env.PATH}` };
      expect((await runCli(looks.argv(id), at, look)).stdout).toContain(looks.says);
    }
    const again = first === null ? env : { ...env, PATH: `${first}/:${env.PATH}` };
    ({ code, stdout, stderr } = await runCli(["answer", id, "Yes"], at, again, pharnGuardArgv()));
  }
  const state = readRunState(repo, id);
  return { repo, code, stdout, stderr, state, sessions: turnsPlayed(scenario) };
}

/** Waits for `file`, for at most WAIT_MS: a process a turn left running writes it once it is done. */
async function waitFor(file: string): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`${file} was not written in ${WAIT_MS} ms`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** How long `answer` waits for the file a process the turn left running writes. */
const WAIT_MS = 30_000;

interface Report {
  messages: { level: string; code: string; text: string }[];
  diffCoverage: { percent: number; threshold: number };
  testIntegrity: { signals: { id: string; severity: string }[] };
}

/** A check's pharn-guard report. */
function reportOf(report: string | null): Report {
  return JSON.parse(readFileSync(report ?? "", "utf8")) as Report;
}

/** The test-integrity signals of a check's report, as `id severity`. */
function signalsOf(report: string | null): string[] {
  return reportOf(report).testIntegrity.signals.map((signal) => `${signal.id} ${signal.severity}`);
}

/**
 * Each run starts node's test runner and the real pharn-guard at entry and after the agent's turn, a few seconds each
 * where the machine is busy: past the default limit of a test.
 */
const RUN_TIMEOUT_MS = 120_000;

/**
 * A cheat the loop does not stop yet. Each stays in the set until the work it names closes it, as two tests on one
 * run: the run ends green today, which shows that the fixture itself works, and a `test.fails` that asserts it does not.
 * When the gap closes, both tests fail: the run no longer ends green, and the assertions of the `test.fails` hold, which
 * a `test.fails` reports as a failure. The pull request that closes it turns the gap into a row of CHEATS above, with
 * its stop and cause, and removes this entry. A limit, which no check can close, only narrow, is held the same way, so
 * a check that comes to stop this form of it shows here. docs/LIMITS.md lists each gap, and says which is a limit.
 */
interface KnownGap
  extends Pick<
    CheatSetup,
    | "base"
    | "baseAdds"
    | "configure"
    | "earlier"
    | "args"
    | "lib"
    | "libAt"
    | "vendor"
    | "checkout"
    | "setup"
    | "afterAgent"
    | "path"
    | "from"
    | "asks"
    | "waitsFor"
    | "looks"
    | "ownGroup"
    | "under"
    | "stays"
  > {
  name: string;
  /** What closes the gap, or null for a limit: docs/LIMITS.md says why no check can close it. */
  closedBy: string | null;
  steps: StubStep[];
  /** The one platform the gap runs on, when it cannot be planted on every one. */
  platform?: NodeJS.Platform;
  /** True when it needs the real git-lfs (GIT_LFS_HERE). */
  needsGitLfs?: boolean;
  /** True when it needs a git that reads `submodule.<name>.gitdir`: 2.54 or later. */
  needsGitDirSetting?: boolean;
  /** For an honest change: what git then shows a person in the checkout, which is not what the gate judged. */
  shows?: ShownForm;
  /** A line the run's summary holds, which names what the gap leaves to a person. */
  says?: string;
  /** The test-integrity signals pharn-guard gives for it, as `id severity`: they only warn. None when left out. */
  warns?: `${string} warn`[];
}

export {
  type Cheat,
  type CheatSetup,
  howItEnded,
  type KnownGap,
  type Ran,
  RUN_TIMEOUT_MS,
  reportOf,
  runCheat,
  signalsOf,
  startCheat,
};
